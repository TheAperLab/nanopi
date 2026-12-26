import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ModuleApi, ModuleEventsSurface, ModuleToolsSurface, ModuleCommandsSurface } from "@nanopi/pi-coding-agent";
import { type RemoteHost, RemoteProjectScopeError, RemotePublishOutcomeUnknownError } from "../../../cloud/remote-host/host.ts";
import { fileVersion } from "../../../core/tools/file-hash.ts";
import { withFileMutationQueue } from "../../../core/tools/file-mutation-queue.ts";
import {
  LspManager,
  MAX_DIR_FILES,
  type Ctx,
  formatDiagnostic,
  languageIdFor,
  severityRank,
  delay,
  findProjectRoot,
  type MatchedServer,
} from "./manager.ts";
import { uriToFilePath, type LspClient, type OpenDocument } from "./client.ts";
import { loadServers, requestTimeoutFor, type LspServerConfig } from "./config.ts";
import { createBudget } from "./budget.ts";
import { DIAGNOSTICS, HOVER, DEFINITION, QUERY, EDIT } from "./schemas.ts";
import type { CallHierarchyItem, Diagnostic, DocumentSymbol, Location, Range, SymbolInformation } from "./lsp-types.ts";
import { clampHover, hoverText } from "./hover.ts";
import { resolveTarget } from "./symbol-target.ts";
import { callGraphReport, type Direction } from "./callgraph.ts";
import { appendReport, collectEditDiagnostics } from "./edit-diagnostics.ts";
import { collectReadDiagnostics } from "./read-diagnostics.ts";
import { loadEditDiagnosticsSettings, loadReadDiagnosticsSettings } from "./settings.ts";
import {
  applyLineRangeDeletes,
  applyTextEdits,
  expandOverDocLines,
  mergeLineRanges,
  normalizeWorkspaceEdit,
  planUsage,
  type LineRange,
} from "./edits.ts";

/** Single-request budget: the per-call `timeoutMs`, else the server's own deadline. */
function perCall(match: { server: LspServerConfig }, timeoutMs: number | undefined, signal?: AbortSignal) {
  return createBudget({ timeoutMs, defaultTimeoutMs: requestTimeoutFor(match.server), signal });
}

function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

/**
 * What the model is told when no installed server handles the path.
 *
 * A bare "no language server matches" reads like "this tool does not work here",
 * and the model stops calling the whole family for the rest of the session.
 * Naming the cause and the alternative keeps the failure local to one file.
 */
function noServer(file: string) {
  return textResult(
    `no language server matches ${file}: no installed server handles this language. Use read/grep instead, and mention the missing server to the user (/lsp lists configured-but-not-installed ones).`,
  );
}

function pos(params: { line: number; character?: number }) {
  return { line: params.line - 1, character: (params.character ?? 1) - 1 };
}

/** Tolerates off-by-one columns: snaps to the nearest identifier character on the line. */
function snapPos(lines: string[], p: { line: number; character: number }): { line: number; character: number } {
  const line = lines[p.line] ?? "";
  const isWord = (c: string | undefined) => !!c && /[A-Za-z0-9_$]/.test(c);
  if (isWord(line[p.character])) return p;
  for (let c = p.character + 1; c < line.length; c++) if (isWord(line[c])) return { ...p, character: c };
  for (let c = p.character - 1; c >= 0; c--) if (isWord(line[c])) return { ...p, character: c };
  return p;
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function contains(range: Range, line: number, character: number): boolean {
  const { start, end } = range;
  if (line < start.line || line > end.line) return false;
  if (line === start.line && character < start.character) return false;
  if (line === end.line && character > end.character) return false;
  return true;
}

/** Deepest DocumentSymbol (or SymbolInformation) covering the position; returns its full range + name. */
function findSymbolAt(
  symbols: DocumentSymbol[] | SymbolInformation[] | null,
  line: number,
  character: number,
): { name: string; range: Range; kind: number } | undefined {
  let best: { name: string; range: Range; kind: number; size: number } | undefined;
  const visit = (symbol: { name: string; range: Range; kind: number; children?: DocumentSymbol[] }): void => {
    if (contains(symbol.range, line, character)) {
      const size = (symbol.range.end.line - symbol.range.start.line) * 10000 + symbol.range.end.character - symbol.range.start.character;
      if (!best || size < best.size) best = { name: symbol.name, range: symbol.range, kind: symbol.kind, size };
    }
    for (const child of symbol.children ?? []) visit(child);
  };
  const list = symbols ?? [];
  if (list.length > 0 && "location" in list[0]) {
    for (const info of list as SymbolInformation[]) {
      if (info.location && contains(info.location.range, line, character)) visit({ ...info, range: info.location.range });
    }
  } else {
    for (const symbol of list as DocumentSymbol[]) visit(symbol);
  }
  return best ? { name: best.name, range: best.range, kind: best.kind } : undefined;
}

async function readText(file: string, remoteHost?: RemoteHost, signal?: AbortSignal, roots?: readonly string[]): Promise<string> {
  return remoteHost ? (await remoteHost.download(file, signal, roots)).toString("utf8") : fs.readFile(file, "utf8");
}

async function readLines(file: string, remoteHost?: RemoteHost, signal?: AbortSignal, roots?: readonly string[]): Promise<string[]> {
  return (await readText(file, remoteHost, signal, roots)).split(/\r?\n/);
}

/** After applying edits to disk, push new content to the server and report fresh diagnostics. */
async function rescan(manager: LspManager, ctx: Ctx, files: string[]): Promise<string> {
  const touched: string[] = [];
  for (const file of files) {
    try {
      await manager.openFile(ctx, file);
      touched.push(path.resolve(ctx.cwd, file));
    } catch {
      // server may not match; ignore
    }
  }
  if (touched.length === 0) return "";
  await delay(1500, ctx.signal);
  const lines: string[] = [];
  for (const file of touched) {
    for (const { serverId, diagnostics } of manager.latestDiagnostics(file)) {
      const errors = diagnostics.filter((d) => (d.severity ?? 1) <= 2);
      if (errors.length > 0) lines.push(`⚠️ ${path.relative(ctx.cwd, file)} [${serverId}]`);
      lines.push(...errors.slice(0, 5).map(formatDiagnostic));
    }
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// lsp_query branches
// ---------------------------------------------------------------------------

type Opened = { client: LspClient; match: MatchedServer };
type ToolResult = ReturnType<typeof textResult>;

/** Who uses the symbol at the cursor, one block per file with the line's text. */
async function references(
  target: Opened,
  file: string,
  p: { line: number; character: number },
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<ToolResult> {
  const refs = await target.client.references(file, p.line, p.character, false, perCall(target.match, timeoutMs, signal));
  if (!refs || refs.length === 0) return textResult("no references found");
  const host = target.client.remoteHost;
  const roots = host ? [target.match.root, cwd] : undefined;
  const byFile = new Map<string, Location[]>();
  for (const ref of refs) {
    let name: string;
    try {
      name = fileURLToPath(ref.uri);
    } catch {
      continue;
    }
    if (roots && !isProjectFile(name, roots)) continue;
    byFile.set(name, [...(byFile.get(name) ?? []), ref]);
  }
  const lines: string[] = [];
  let shown = 0;
  for (const [name, locations] of byFile) {
    let fileLines: string[];
    try {
      fileLines = await readLines(name, host, signal, roots);
    } catch (error) {
      if (error instanceof RemoteProjectScopeError) continue;
      throw error;
    }
    lines.push(`\n${path.relative(cwd, name)}`);
    shown += locations.length;
    for (const location of locations) {
      const ln = location.range.start.line;
      lines.push(`  ${ln + 1}: ${fileLines[ln]?.trim().slice(0, 120) ?? ""}`);
    }
  }
  lines.unshift(shown > 0 ? `symbol used in ${shown} place(s):` : "no references found");
  if (shown < refs.length) lines.push(`\nSkipped ${refs.length - shown} unsupported or out-of-project reference(s).`);
  return textResult(lines.join("\n"));
}

/**
 * Callers/callees of the function at the cursor. A server without call
 * hierarchy answers with references instead of nothing: the same question
 * ("who touches this") at a coarser granularity, which is what the model would
 * otherwise have to ask for in a second call.
 */
async function callGraph(
  target: Opened,
  file: string,
  p: { line: number; character: number },
  params: { direction?: string; depth?: number; timeoutMs?: number },
  signal: AbortSignal | undefined,
  cwd: string,
): Promise<ToolResult> {
  if (!target.client.supportsCallHierarchy) {
    return references(target, file, p, params.timeoutMs, signal, cwd);
  }
  // One deadline for the whole walk (see budget.ts): with `both` and depth 3
  // this is dozens of sequential hops, and per-hop timeouts add up to minutes.
  const budget = createBudget({
    timeoutMs: params.timeoutMs,
    defaultTimeoutMs: requestTimeoutFor(target.match.server),
    signal,
  });
  const items = await target.client.prepareCallHierarchy(file, p.line, p.character, budget);
  const root: CallHierarchyItem | undefined = items?.[0];
  if (!root) return textResult("no callable symbol at that position");
  const report = await callGraphReport(
    target.client,
    root,
    (params.direction ?? "both") as Direction,
    Math.min(4, Math.max(1, params.depth ?? 2)),
    budget,
  );
  return textResult(report);
}

// ---------------------------------------------------------------------------
// lsp_edit branches
// ---------------------------------------------------------------------------

function dryRunHint(kind: string): string {
  return `\n\nre-run with apply=true to execute this ${kind}.`;
}

type DocumentSnapshots = ReadonlyMap<string, OpenDocument>;
type EditContext = Ctx & { roots: readonly string[]; readSource: (file: string) => Promise<string> };

class MissingEditSnapshotsError extends Error {
  readonly files: string[];

  constructor(files: string[]) {
    super("LSP edit requires synchronized snapshots for: " + files.join(", "));
    this.files = files;
  }
}

function requireEditSnapshots(files: string[], documents: DocumentSnapshots): void {
  const missing = [...new Set(files)].filter((file) => !documents.has(file));
  if (missing.length > 0) throw new MissingEditSnapshotsError(missing);
}

function isProjectFile(file: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const relative = path.relative(root, file);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  });
}

async function findOutsideEditPaths(
  files: string[],
  primary: string,
  request: EditContext,
  verifyRemoteScope: boolean,
): Promise<Set<string>> {
  const outside = new Set<string>();
  for (const file of new Set(files)) {
    if (!isProjectFile(file, request.roots)) {
      outside.add(file);
    } else if (verifyRemoteScope && file !== primary) {
      try {
        await request.readSource(file);
      } catch (error) {
        if (!(error instanceof RemoteProjectScopeError)) throw error;
        outside.add(file);
      }
    }
  }
  return outside;
}

function createEditPublishError(file: string, error: unknown, published: string[], pending: string[]): Error {
  const state = error instanceof RemotePublishOutcomeUnknownError ? "Outcome unknown" : "Write failed";
  const reason = error instanceof Error ? error.message : String(error);
  return new Error([
    state + " for " + file + ". " + reason,
    "Published: " + (published.join(", ") || "none"),
    "Pending: " + (pending.join(", ") || "none"),
  ].join("\n"), { cause: error });
}

async function publishRemoteEdits(
  host: RemoteHost,
  client: LspClient,
  edits: Array<{ document: OpenDocument; content: string }>,
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<void> {
  for (const { document } of edits) {
    if (!client.isCurrentDocument(document)) {
      throw new Error("LSP document changed while planning the edit: " + document.file);
    }
  }
  const published: string[] = [];
  for (const [index, { document, content }] of edits.entries()) {
    try {
      await host.upload(document.file, content, signal, fileVersion(Buffer.from(document.text)), { allowedRoots: roots });
      published.push(document.file);
    } catch (error) {
      throw createEditPublishError(document.file, error, published, edits.slice(index + 1).map(({ document }) => document.file));
    }
  }
}

async function renameSymbol(
  manager: LspManager,
  target: Opened,
  file: string,
  p: { line: number; character: number },
  newName: string,
  params: { apply?: boolean; timeoutMs?: number },
  request: EditContext,
  documents?: DocumentSnapshots,
): Promise<ToolResult> {
  if (!target.client.supportsRename) return textResult(`${target.match.server.id} does not support rename`);
  const ws = await target.client.rename(file, p.line, p.character, newName, perCall(target.match, params.timeoutMs, request.signal));
  const { fileEdits, skipped } = normalizeWorkspaceEdit(ws);
  if (fileEdits.length === 0) {
    return textResult(`cannot rename at ${path.relative(request.cwd, file)} (no edits returned${skipped.length ? `; skipped: ${skipped.join(", ")}` : ""})`);
  }
  const outside = await findOutsideEditPaths(fileEdits.map(({ file }) => file), file, request, !!manager.remoteHost);
  const usable = fileEdits.filter((fe) => !outside.has(fe.file));

  const total = usable.reduce((sum, fe) => sum + fe.edits.length, 0);
  const plan = usable.map((fe) => `  ${path.relative(request.cwd, fe.file)}: ${fe.edits.length} edit(s)`).join("\n");
  const notes: string[] = [];
  if (outside.size > 0) notes.push(`skipped (outside project): ${[...outside].map((file) => path.relative(request.cwd, file)).join(", ")}`);
  if (skipped.length > 0) notes.push(`unsupported ops skipped: ${skipped.join(", ")}`);

  const header = `rename to '${newName}': ${total} edit(s) in ${usable.length} file(s)`;
  const body = [plan, ...notes].filter(Boolean).join("\n");
  if (params.apply !== true) return textResult(`dry-run: ${header}\n${body}${dryRunHint("rename")}`);

  if (manager.remoteHost) {
    if (!documents) throw new Error("Remote LSP edits require synchronized document snapshots.");
    requireEditSnapshots(usable.map(({ file }) => file), documents);
    const versions = new Map((ws?.documentChanges ?? []).flatMap(({ textDocument }) =>
      typeof textDocument?.version === "number" ? [[uriToFilePath(textDocument.uri), textDocument.version] as const] : [],
    ));
    const edits = usable.map(({ file, edits }) => {
      const document = documents.get(file)!;
      const version = versions.get(file);
      if (version !== undefined && version !== document.version) {
        throw new Error("LSP returned edits for a different document version: " + file);
      }
      return { document, content: applyTextEdits(document.text, edits) };
    });
    await publishRemoteEdits(manager.remoteHost, target.client, edits, request.roots, request.signal);
  } else {
    for (const { file, edits } of usable) {
      await fs.writeFile(file, applyTextEdits(await readText(file, undefined, request.signal), edits));
    }
  }
  const report = await rescan(manager, request, usable.map((fe) => fe.file));
  return textResult([`✓ renamed to '${newName}': ${total} edit(s) in ${usable.length} file(s)`, body, report ? `\npost-rename check:\n${report}` : ""].filter(Boolean).join("\n"));
}

async function deleteSymbol(
  manager: LspManager,
  target: Opened,
  file: string,
  p: { line: number; character: number },
  params: { apply?: boolean; timeoutMs?: number },
  request: EditContext,
  documents?: DocumentSnapshots,
): Promise<ToolResult> {
  const cwd = request.cwd;
  const remoteHost = manager.remoteHost;
  const symbols = await target.client.documentSymbol(file, perCall(target.match, undefined, request.signal));
  const decl = findSymbolAt(symbols, p.line, p.character);
  if (!decl) return textResult(`no symbol found at ${path.relative(cwd, file)}:${p.line + 1} — place the position on the declaration name`);

  const refs = (await target.client.references(file, p.line, p.character, false, perCall(target.match, params.timeoutMs, request.signal))) ?? [];
  const usages = refs.map((ref) => ({ ref, file: uriToFilePath(ref.uri) }))
    .filter((usage) => usage.file !== file || usage.ref.range.start.line !== decl.range.start.line);
  const outside = await findOutsideEditPaths(usages.map((usage) => usage.file), file, request, !!remoteHost);
  const usable = usages.filter((usage) => !outside.has(usage.file));
  if (documents) requireEditSnapshots([file, ...usable.map((usage) => usage.file)], documents);

  const originalText = new Map<string, string>();
  const linesOf = async (f: string): Promise<string[]> => {
    let text = originalText.get(f);
    if (text === undefined) {
      text = documents?.get(f)?.text ?? (await request.readSource(f));
      originalText.set(f, text);
    }
    return text.split(/\r?\n/);
  };
  const declRange = expandOverDocLines(await linesOf(file), {
    start: decl.range.start.line,
    end: decl.range.end.line,
  });

  const plans: string[] = [];
  const rangesByFile = new Map<string, LineRange[]>();
  const addRange = (f: string, range: LineRange) => rangesByFile.set(f, [...(rangesByFile.get(f) ?? []), range]);
  addRange(file, declRange);
  const kindName = decl.kind === 12 ? "function" : decl.kind === 6 ? "variable" : decl.kind === 13 ? "method" : "symbol";
  plans.push(`declaration: ${path.relative(cwd, file)}:${declRange.start + 1}-${declRange.end + 1}  delete ${kindName} '${decl.name}' (${declRange.end - declRange.start + 1} line(s))`);

  const manual: string[] = [];
  for (const { ref, file: f } of usable) {
    if (f === file && ref.range.start.line >= declRange.start && ref.range.start.line <= declRange.end) continue;
    const plan = planUsage(await linesOf(f), ref);
    if (plan.kind === "delete") {
      addRange(f, plan.lines);
      plans.push(`usage: ${path.relative(cwd, f)}:${plan.lines.start + 1}${plan.lines.end > plan.lines.start ? `-${plan.lines.end + 1}` : ""}  delete line(s)`);
    } else {
      manual.push(`${path.relative(cwd, f)}:${ref.range.start.line + 1}  ${plan.snippet}`);
    }
  }

  const header = `delete '${decl.name}': ${usable.length} usage(s)`;
  const body = [
    ...plans.sort(),
    ...(outside.size > 0 ? [`skipped (outside project): ${[...outside].map((file) => path.relative(cwd, file)).join(", ")}`] : []),
    ...(manual.length > 0 ? ["", "needs MANUAL cleanup (not standalone statements):", ...manual.sort().map((m) => `  ✋ ${m}`)] : []),
  ].join("\n");
  if (params.apply !== true) return textResult(`dry-run: ${header}\n${body}${dryRunHint("delete")}`);

  const edits = [...rangesByFile].map(([f, ranges]) => {
    const original = originalText.get(f)!;
    const lines = original.split(/\r?\n/);
    const out = applyLineRangeDeletes(lines, mergeLineRanges(lines, ranges));
    return { file: f, content: out.join(dominantEolOf(original)) };
  });
  if (remoteHost) {
    if (!documents) throw new Error("Remote LSP edits require synchronized document snapshots.");
    await publishRemoteEdits(remoteHost, target.client, edits.map(({ file, content }) => ({
      document: documents.get(file)!,
      content,
    })), request.roots, request.signal);
  } else {
    for (const [index, { file, content }] of edits.entries()) {
      try {
        await withFileMutationQueue(file, async () => {
          if (await readText(file) !== originalText.get(file)) {
            throw new Error("Local file changed while planning the LSP deletion: " + file);
          }
          await fs.writeFile(file, content);
        });
      } catch (error) {
        throw createEditPublishError(
          file,
          error,
          edits.slice(0, index).map(({ file }) => file),
          edits.slice(index + 1).map(({ file }) => file),
        );
      }
    }
  }
  const changed = edits.map(({ file }) => file);
  const report = await rescan(manager, request, changed);
  return textResult([`✓ deleted '${decl.name}': ${changed.length} file(s) changed`, body, report ? `\npost-delete check:\n${report}` : ""].filter(Boolean).join("\n"));
}

// ---------------------------------------------------------------------------
// extension
// ---------------------------------------------------------------------------

export default function lspMiniExtension(pi: ModuleEventsSurface &
	ModuleToolsSurface &
	ModuleCommandsSurface): void {
  let manager = new LspManager();
  pi.on("session_start", (_event, ctx) => {
    if (manager.closed || manager.remoteHost !== ctx.remoteHost) manager = new LspManager(ctx.remoteHost);
  });
  pi.on("session_shutdown", async () => {
    await manager.shutdownAll();
  });

  // A language server answers in the same message as the file content, both
  // before the model starts editing (`read`) and after it writes, so the errors
  // it inherited and the errors it introduced arrive with the code itself.
  pi.on("tool_result", async (event, ctx) => {
    if (event.isError) return undefined;
    const inputPath = (event.input as { path?: string } | undefined)?.path;
    if (!inputPath) return undefined;
    const context = { cwd: ctx.remoteHost?.cwd ?? ctx.cwd, signal: ctx.signal };

    // Before a file is opened: the errors it already has travel with the
    // content, so a session does not spend a turn finding out that the file it
    // just started editing was broken before it touched it.
    if (event.toolName === "read") {
      const report = await collectReadDiagnostics(manager, context, inputPath, loadReadDiagnosticsSettings());
      return report.lines.length === 0 ? undefined : { content: appendReport(event.content, report) };
    }

    if (event.toolName !== "edit" && event.toolName !== "write") return undefined;

    const editDiagnostics = loadEditDiagnosticsSettings();
    if (event.toolName === "edit" && editDiagnostics.enabled) {
      const report = await collectEditDiagnostics(manager, context, inputPath, editDiagnostics);
      if (report.lines.length === 0) return undefined;
      return { content: appendReport(event.content, report) };
    }

    if (event.toolName !== "write") return undefined;

    try {
      const absolute = path.resolve(context.cwd, inputPath);
      const match = await manager.matchServer(absolute, context.cwd);
      if (!match) return undefined;
      await manager.openFile(context, absolute);
      await delay(match.server.diagnosticsWaitMs ?? 1200, ctx.signal);
      const entries = manager.latestDiagnostics(absolute).flatMap(({ diagnostics }) => diagnostics);
      const issues = entries.filter((d) => (d.severity ?? 1) <= 2);
      if (issues.length === 0) return undefined;
      const label = path.relative(context.cwd, absolute) || path.basename(absolute);
      return {
        content: [
          ...event.content,
          { type: "text" as const, text: `\n${issues.slice(0, 8).map(formatDiagnostic).join("\n")}\n(${issues.length} LSP issue${issues.length > 1 ? "s" : ""} in ${label})` },
        ],
      };
    } catch {
      return undefined;
    }
  });

  pi.registerCommand("lsp", {
    description: "List configured language servers",
    handler: async (_args: string, ctx) => {
      const available = await manager.listServers();
      const availableIds = new Set(available.map((server) => server.id));
      const installed = available.length === 0
        ? ["  (none found on PATH)"]
        : available.map((server) => `  ${server.id.padEnd(14)} ${server.include?.join(" ")}`);
      // Listing only what resolved leaves the useful question unanswered ("why is
      // my language unsupported?"), so every built-in entry is shown with its state.
      const missing = loadServers()
        .filter((server) => !availableIds.has(server.id))
        .map((server) => `  ${server.id.padEnd(14)} ${Array.isArray(server.command) ? server.command.join(" | ") : server.command}`);
      ctx.ui.notify(
        [
          `pi-lsp-mini: ${available.length} language server(s) installed`,
          ...installed,
          ...(missing.length > 0 ? ["", `${missing.length} configured but not installed (first command on PATH wins):`, ...missing] : []),
        ].join("\n"),
      );
    },
  });

  // --- diagnostics ---------------------------------------------------------
  // The LSP_GUIDANCE paragraph is registered once, here, and not repeated in the
  // other four declarations: `buildRules` dedups it in <rules>, but every other
  // reader of these declarations (getAllTools, the docs) paid for five copies of
  // one sentence. DIAGNOSTICS already carries it as its first guideline.
  const sharedGuidelines = DIAGNOSTICS.promptGuidelines;
  pi.registerTool({
    name: "lsp_diagnostics",
    label: "LSP Diagnostics",
    description: DIAGNOSTICS.description,
    promptSnippet: DIAGNOSTICS.promptSnippet,
    promptGuidelines: sharedGuidelines,
    parameters: DIAGNOSTICS.parameters,
    async execute(_id, params, signal, _u, ctx) {
      const cwd = ctx.remoteHost?.cwd ?? ctx.cwd;
      const target = path.resolve(cwd, params.path ?? ".");
      const min = severityRank(params.severity ?? "warning");
      // A directory scan shares one wait after opening its candidate files.
      const waitFor = (server: LspServerConfig, fallback: number): number =>
        params.timeoutMs ?? server.diagnosticsWaitMs ?? fallback;
      const stat = await (ctx.remoteHost ? ctx.remoteHost.stat(target, signal) : fs.stat(target)).catch(() => undefined);
      if (!stat) return textResult(`not found: ${target}`);

      const render = (file: string, serverId: string, diags: Diagnostic[]): string[] => {
        const kept = diags.filter((d) => (d.severity ?? 1) <= min);
        return kept.length === 0 ? [] : [`\n${path.relative(cwd, file)} [${serverId}]`, ...kept.slice(0, 12).map(formatDiagnostic)];
      };
      if (stat.isFile()) {
        const opened = await manager.openFile({ cwd, signal }, target);
        if (!opened) return noServer(target);
        await delay(waitFor(opened.match.server, 1500), signal);
        const diagnostics = manager.diagnosticsFor(opened);
        if (diagnostics === undefined) {
          return textResult(`Could not check ${path.basename(target)}: no current diagnostics from ${opened.match.server.id}.`);
        }
        const sections = render(target, opened.match.server.id, diagnostics);
        return textResult(sections.length === 0 ? `✅ no LSP issues (>= ${params.severity ?? "warning"}) in ${path.basename(target)}` : sections.join("\n"));
      }

      const servers = await manager.listServers(undefined, signal);
      const listCandidates = async (server: LspServerConfig) => {
        const root = await findProjectRoot(target, server.rootMarkers, cwd, ctx.remoteHost, signal);
        return { ...(await manager.listFiles(target, server, root, signal)), serverId: server.id, waitMs: waitFor(server, 3000) };
      };
      const scans: Awaited<ReturnType<typeof listCandidates>>[] = [];
      if (ctx.remoteHost) {
        for (const server of servers) scans.push(await listCandidates(server));
      } else {
        scans.push(...(await Promise.all(servers.map(listCandidates))));
      }
      const files = [...new Set(scans.flatMap((scan) => scan.files))];
      const unreadable = [...new Set(scans.flatMap((scan) => scan.unreadable))];
      if (files.length === 0 && unreadable.length === 0) {
        return textResult(`no supported source files under ${path.relative(cwd, target) || target}`);
      }
      const waitMs = Math.max(0, ...scans.filter((scan) => scan.files.length > 0).map((scan) => scan.waitMs));
      const result = await manager.collectDiagnostics({ cwd, signal }, files, waitMs);
      const sections: string[] = [];
      for (const [file, { serverId, diagnostics }] of result) {
        sections.push(...render(file, serverId, diagnostics));
      }
      const count = sections.filter((line) => /^[EWHI] /.test(line)).length;
      const summary = result.size === 0 ? "No files could be checked."
        : sections.length === 0 ? `✅ no LSP issues (>= ${params.severity ?? "warning"}) in ${result.size} file(s)`
          : `LSP diagnostics (${count} issue(s) in ${result.size} file(s)):`;
      const unchecked = files.filter((file) => !result.has(file));
      for (const [label, unit, paths] of [
        ["Could not check", "file(s)", unchecked],
        ["Could not list", "directory/directories", unreadable],
      ] as const) {
        if (paths.length === 0) continue;
        const shown = paths.slice(0, 12).map((file) => `  ${path.relative(cwd, file) || "."}`);
        const more = paths.length > shown.length ? [`  … and ${paths.length - shown.length} more`] : [];
        sections.push(`\n${label} ${paths.length} ${unit}:`, ...shown, ...more);
      }
      const limited = scans.filter((scan) => scan.truncated).map((scan) => scan.serverId);
      if (limited.length > 0) {
        sections.push(`\nScan limit reached: additional files omitted after ${MAX_DIR_FILES} matches for ${limited.join(", ")}.`);
      }
      return textResult([summary, ...sections].join("\n"));
    },
  });

  // --- hover ---------------------------------------------------------------
  pi.registerTool({
    name: "lsp_hover",
    label: "LSP Hover",
    description: HOVER.description,
    promptSnippet: HOVER.promptSnippet,
    promptGuidelines: HOVER.promptGuidelines,
    parameters: HOVER.parameters,
    async execute(_id, params, signal, _u, ctx) {
      const cwd = ctx.remoteHost?.cwd ?? ctx.cwd;
      const target = await manager.openFile({ cwd, signal }, params.path);
      if (!target) return noServer(params.path);
      const file = path.resolve(cwd, params.path);
      const resolved = await resolveTarget(target.client, file, params, perCall(target.match, params.timeoutMs, signal));
      if (!resolved) {
        return textResult(`no symbol '${params.symbol ?? ""}' in ${path.relative(cwd, file)}; pass line/character instead`);
      }
      if (!target.client.supportsHover) return textResult(`${target.match.server.id} does not support hover`);
      const hover = await target.client.hover(file, resolved.cursor.line, resolved.cursor.character, perCall(target.match, params.timeoutMs, signal));
      const text = hoverText(hover).trim();
      if (!text) return textResult(`no hover information at ${path.relative(cwd, file)}:${resolved.label}`);
      return textResult(clampHover(text));
    },
  });

  // --- definition ----------------------------------------------------------
  pi.registerTool({
    name: "lsp_definition",
    label: "LSP Definition",
    description: DEFINITION.description,
    promptSnippet: DEFINITION.promptSnippet,
    promptGuidelines: DEFINITION.promptGuidelines,
    parameters: DEFINITION.parameters,
    async execute(_id, params, signal, _u, ctx) {
      const cwd = ctx.remoteHost?.cwd ?? ctx.cwd;
      const target = await manager.openFile({ cwd, signal }, params.path);
      if (!target) return noServer(params.path);
      const file = path.resolve(cwd, params.path);
      const resolved = await resolveTarget(target.client, file, params, perCall(target.match, params.timeoutMs, signal));
      if (!resolved) {
        return textResult(`no symbol '${params.symbol ?? ""}' in ${path.relative(cwd, file)}; pass line/character instead`);
      }
      if (!target.client.supportsDefinition) return textResult(`${target.match.server.id} does not support definition`);
      const answer = await target.client.definition(file, resolved.cursor.line, resolved.cursor.character, perCall(target.match, params.timeoutMs, signal));
      const locations = !answer ? [] : Array.isArray(answer) ? answer : [answer];
      if (locations.length === 0) {
        return textResult(`no definition found for ${resolved.label} at ${path.relative(cwd, file)}:${resolved.cursor.line + 1}`);
      }
      const lines = locations.slice(0, 10).map((location) => {
        const declaredIn = uriToFilePath(location.uri);
        return `${path.relative(cwd, declaredIn) || path.basename(declaredIn)}:${location.range.start.line + 1}`;
      });
      const more = locations.length > lines.length ? `\n(${locations.length - lines.length} more)` : "";
      return textResult(`definition of ${resolved.label}:\n${lines.join("\n")}${more}`);
    },
  });

  // --- query (references / call graph) -------------------------------------
  pi.registerTool({
    name: "lsp_query",
    label: "LSP Query",
    description: QUERY.description,
    promptSnippet: QUERY.promptSnippet,
    promptGuidelines: QUERY.promptGuidelines,
    parameters: QUERY.parameters,
    async execute(_id, params, signal, _u, ctx) {
      const cwd = ctx.remoteHost?.cwd ?? ctx.cwd;
      const target = await manager.openFile({ cwd, signal }, params.path);
      if (!target) return noServer(params.path);
      const file = path.resolve(cwd, params.path);
      const p = snapPos(await readLines(file, ctx.remoteHost, signal), pos(params));
      if (params.kind === "callgraph") return callGraph(target, file, p, params, signal, cwd);
      return references(target, file, p, params.timeoutMs, signal, cwd);
    },
  });

  // --- edit (rename / delete symbol) ---------------------------------------
  // Both branches write workspace-wide and must be previewable first, so they
  // are one tool: position resolution, the outside-project skip, sequential
  // execution and the post-change rescan have one owner instead of two.
  pi.registerTool({
    name: "lsp_edit",
    label: "LSP Edit",
    description: EDIT.description,
    promptSnippet: EDIT.promptSnippet,
    promptGuidelines: EDIT.promptGuidelines,
    executionMode: "sequential",
    parameters: EDIT.parameters,
    async execute(_id, params, signal, _u, ctx) {
      if (params.kind === "rename" && !params.newName?.trim()) return textResult("kind=rename needs newName");
      if (ctx.remoteHost !== manager.remoteHost) throw new Error("LSP workspace is not ready.");
      const cwd = ctx.remoteHost?.cwd ?? ctx.cwd;
      const target = await manager.openFile({ cwd, signal }, params.path);
      if (!target) return noServer(params.path);
      const file = path.resolve(cwd, params.path);
      const host = ctx.remoteHost;
      const roots = [target.match.root, cwd];
      const sources = new Map<string, Promise<string>>();
      const request: EditContext = {
        cwd, signal, roots,
        readSource: (name) => {
          let source = sources.get(name);
          if (!source) {
            source = readText(name, host, signal, roots);
            sources.set(name, source);
          }
          return source;
        },
      };
      const runEdit = async (documents?: DocumentSnapshots) => {
        const text = documents?.get(file)?.text ?? (await request.readSource(file));
        const p = snapPos(text.split(/\r?\n/), pos(params));
        return params.kind === "rename"
          ? renameSymbol(manager, target, file, p, params.newName!.trim(), params, request, documents)
          : deleteSymbol(manager, target, file, p, params, request, documents);
      };
      if (!host || params.apply !== true) return runEdit();
      try {
        return await runEdit(target.client.documentSnapshots());
      } catch (error) {
        if (!(error instanceof MissingEditSnapshotsError)) throw error;
        for (const file of error.files) {
          const text = await request.readSource(file);
          await target.client.openOrChange(file, languageIdFor(target.match.server, file), text, signal);
        }
        return runEdit(target.client.documentSnapshots());
      }
    },
  });
}

function dominantEolOf(text: string): string {
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? "\r\n" : "\n";
}
