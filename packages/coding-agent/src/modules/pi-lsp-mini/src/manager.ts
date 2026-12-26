import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { quoteRemoteArgument, type RemoteHost } from "../../../cloud/remote-host/host.ts";
import { raceWithAbortSignal } from "../../../utils/abort.ts";
import { loadServers, type LspServerConfig } from "./config.ts";
import { LspClient, type OpenDocument } from "./client.ts";
import { firstWord, isExecutableAvailable, resolveExecutable } from "./executables.ts";
import type { Diagnostic } from "./lsp-types.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", "vendor", "dist", "build", "target", ".venv", "venv", "__pycache__", ".cache", "out"]);
export const MAX_DIR_FILES = 200;
// Leave room in the multiplexed SSH connection for the language servers themselves.
const SSH_SCAN_CONCURRENCY = 4;
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

export interface Ctx {
  cwd: string;
  signal?: AbortSignal;
}

export interface MatchedServer {
  server: LspServerConfig;
  root: string;
}

interface OpenedFile {
  client: LspClient;
  match: MatchedServer;
  document: OpenDocument;
  diagnosticMark: number;
}

const BUILD_DIR_PATTERN = /^(build|builddir|out|build-.+|cmake-build-.+)$/;

/** Finds compile_commands.json in a non-standard build subdirectory under root (clangd's built-in
 *  detection only covers a plain "build/" directory). Returns undefined when root already has one
 *  or nothing is found. */
export async function probeCompileCommandsDir(root: string, remote?: RemoteHost, signal?: AbortSignal): Promise<string | undefined> {
  if (await workspaceExists(path.join(root, "compile_commands.json"), remote, signal)) return undefined;
  let entries: Awaited<ReturnType<typeof workspaceDirectory>>;
  try {
    entries = await workspaceDirectory(root, remote, signal);
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !BUILD_DIR_PATTERN.test(entry.name)) continue;
    const candidate = path.join(root, entry.name);
    if (await workspaceExists(path.join(candidate, "compile_commands.json"), remote, signal)) return candidate;
  }
  return undefined;
}

async function workspaceExists(file: string, remote?: RemoteHost, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  try {
    await (remote ? remote.stat(file, signal) : fs.stat(file));
    return true;
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

function workspaceDirectory(dir: string, remote?: RemoteHost, signal?: AbortSignal) {
  signal?.throwIfAborted();
  return remote ? remote.listDirectory(dir, signal) : fs.readdir(dir, { withFileTypes: true });
}

/**
 * A root marker is a file name, a directory, or a glob (`*.sln`, `*.csproj`).
 * Java and .NET projects use glob markers for variable configuration file names.
 */
async function markerExists(dir: string, marker: string, remote?: RemoteHost, signal?: AbortSignal): Promise<boolean> {
  const candidate = path.join(dir, marker);
  if (!marker.includes("*")) return workspaceExists(candidate, remote, signal);
  let entries: Awaited<ReturnType<typeof workspaceDirectory>>;
  try {
    entries = await workspaceDirectory(dir, remote, signal);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
  const pattern = new RegExp(`^${marker.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return entries.some((entry) => pattern.test(entry.name));
}

export async function findProjectRoot(file: string, markers: string[] | undefined, cwd: string, remote?: RemoteHost, signal?: AbortSignal): Promise<string> {
  let dir = path.dirname(file);
  const stop = path.parse(dir).root;
  while (true) {
    for (const marker of markers ?? []) {
      if (await markerExists(dir, marker, remote, signal)) return dir;
    }
    if (dir === stop || dir === path.dirname(dir)) break;
    dir = path.dirname(dir);
  }
  return cwd;
}

export class LspManager {
  readonly remoteHost?: RemoteHost;
  private readonly lifetime = new AbortController();
  private readonly clients = new Map<string, LspClient>();
  private readonly starting = new Map<string, Promise<LspClient>>();
  private readonly backoff = new Map<string, { retryAt: number; reason: string; failures: number }>();
  /** file+server -> latest publish. `revision` increases with every publish for that
   *  document, which is how a caller separates "diagnostics for the content I just
   *  wrote" from the pre-write snapshot a server publishes on its own. */
  private readonly diagnostics = new Map<string, DiagnosticsEntry>();
  /** Every document some server has published for, including publishes that
   *  reported nothing: a clean file is being tracked too, and "nobody has looked
   *  at this yet" has to stay distinguishable from "looked, found nothing". */
  private readonly published = new Set<string>();
  private revision = 0;

  constructor(remoteHost?: RemoteHost) {
    this.remoteHost = remoteHost;
  }

  get closed(): boolean {
    return this.lifetime.signal.aborted;
  }

  private async availableCommands(candidates: string[], signal?: AbortSignal): Promise<Set<string>> {
    signal?.throwIfAborted();
    if (!this.remoteHost) return new Set(candidates.filter((candidate) => isExecutableAvailable(candidate)));
    if (candidates.length === 0) return new Set();
    const checks = candidates.map((candidate, index) =>
      `if command -v ${quoteRemoteArgument(firstWord(candidate))} >/dev/null 2>&1; then printf '%s\\n' ${index}; fi`);
    const output = await this.remoteHost.run(checks.join("; "), { signal });
    return new Set(output.split("\n").filter(Boolean).map((index) => candidates[Number(index)]).filter(Boolean));
  }

  async listServers(extension?: string, signal?: AbortSignal): Promise<LspServerConfig[]> {
    const servers = loadServers().filter((server) => !extension || !server.include || server.include.includes(extension));
    const commands = await this.availableCommands(servers.flatMap((server) => server.command), signal);
    return servers.filter((server) => (Array.isArray(server.command) ? server.command : [server.command]).some((candidate) => commands.has(candidate)));
  }

  async matchServer(file: string, cwd: string, signal?: AbortSignal): Promise<MatchedServer | undefined> {
    const ext = path.extname(file).toLowerCase();
    for (const server of await this.listServers(ext, signal)) {
      if (server.include && !server.include.includes(ext)) continue;
      const root = await findProjectRoot(file, server.rootMarkers, cwd, this.remoteHost, signal);
      const rel = path.relative(root, file);
      if (rel.startsWith("..")) continue; // file outside this root
      return { server, root };
    }
    return undefined;
  }

  private clientKey(serverId: string, root: string): string {
    return `${serverId}\u0000${root}`;
  }

  private async getClient(match: MatchedServer, signal?: AbortSignal): Promise<LspClient> {
    const key = this.clientKey(match.server.id, match.root);
    const backoff = this.backoff.get(key);
    if (backoff && Date.now() < backoff.retryAt) {
      throw new Error(`${match.server.id}: unavailable (${backoff.reason}); retry after ${Math.ceil((backoff.retryAt - Date.now()) / 1000)}s`);
    }

    signal?.throwIfAborted();
    const client = this.clients.get(key);
    if (client && !client.dead) return client;
    let pending = this.starting.get(key);
    if (!pending) {
      pending = this.startClient(match, key).finally(() => this.starting.delete(key));
      this.starting.set(key, pending);
    }
    return raceWithAbortSignal(pending, signal);
  }

  private async startClient(match: MatchedServer, key: string): Promise<LspClient> {
    const signal = this.lifetime.signal;
    let client: LspClient | undefined;
    try {
      const candidates = Array.isArray(match.server.command) ? match.server.command : [match.server.command];
      const available = await this.availableCommands(candidates, signal);
      const chosen = candidates.find((candidate) => available.has(candidate)) ?? candidates[0];
      const parts = chosen.trim().split(/\s+/);
      // Spawn the absolute path: on Windows the executable on PATH is a
      // `name.cmd` shim, which `spawn(name)` cannot start (no shell involved).
      const bin = this.remoteHost ? parts[0] : resolveExecutable(firstWord(chosen)) ?? parts[0];
      const extraArgs: string[] = [];
      if (match.server.compileCommandsProbe) {
        const cdbDir = await probeCompileCommandsDir(match.root, this.remoteHost, signal);
        if (cdbDir) extraArgs.push(`--compile-commands-dir=${cdbDir}`);
      }
      signal.throwIfAborted();
      client = new LspClient(match.server, match.root, { bin, args: [...parts.slice(1), ...(match.server.args ?? []), ...extraArgs] }, (file, diags) => {
        // Keep an empty publish instead of deleting it: "the new content has no
        // issues" is the answer a post-edit check is waiting for, and a deleted
        // entry is indistinguishable from "no publish yet".
        const key = `${match.server.id}\u0000${file}`;
        this.published.add(key);
        this.diagnostics.set(key, { diagnostics: diags, revision: ++this.revision });
      }, this.remoteHost);
      await raceWithAbortSignal(client.ensureStarted(), signal);
      signal.throwIfAborted();
      this.clients.set(key, client);
      this.backoff.delete(key);
      return client;
    } catch (error) {
      await client?.shutdown().catch(() => {});
      signal.throwIfAborted();
      const reason = (error as Error).message;
      // Count consecutive failures, not "has ever failed": reading retryAt as a
      // truthy flag pinned the delay at 2s forever, so a server that keeps
      // dying was retried every two seconds instead of backing off.
      const failures = (this.backoff.get(key)?.failures ?? 0) + 1;
      const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(failures - 1, 6));
      this.backoff.set(key, { retryAt: Date.now() + wait, reason, failures });
      throw error;
    }
  }

  /** Opens the file on its matching server (starting one if needed). Returns undefined when no server matches. */
  async openFile(ctx: Ctx, file: string): Promise<OpenedFile | undefined> {
    const lifetime = this.lifetime.signal;
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, lifetime]) : lifetime;
    const absolute = path.resolve(ctx.cwd, file);
    const match = await this.matchServer(absolute, ctx.cwd, signal);
    if (!match) return undefined;
    signal.throwIfAborted();
    const text = this.remoteHost ? (await this.remoteHost.download(absolute, signal)).toString("utf8") : await fs.readFile(absolute, { encoding: "utf8", signal });
    const client = await this.getClient(match, signal);
    const languageId = languageIdFor(match.server, absolute);
    signal.throwIfAborted();
    const diagnosticMark = this.revision;
    const document = await raceWithAbortSignal(client.openOrChange(absolute, languageId, text, signal), signal);
    return { client, match, document, diagnosticMark };
  }

  /** An empty diagnostic list is a report. No current publish leaves the file unchecked. */
  diagnosticsFor({ client, match, document, diagnosticMark }: OpenedFile): Diagnostic[] | undefined {
    if (!client.isCurrentDocument(document)) return undefined;
    const entry = this.diagnostics.get(`${match.server.id}\u0000${document.file}`);
    return entry && entry.revision > diagnosticMark ? entry.diagnostics : undefined;
  }

  latestDiagnostics(file: string): { serverId: string; diagnostics: Diagnostic[]; revision: number }[] {
    const absolute = path.resolve(file);
    const out: { serverId: string; diagnostics: Diagnostic[]; revision: number }[] = [];
    for (const [key, entry] of this.diagnostics) {
      const [serverId, f] = key.split("\u0000");
      if (f === absolute) out.push({ serverId, diagnostics: entry.diagnostics, revision: entry.revision });
    }
    return out;
  }

  /** Highest publish revision seen so far, for any file. */
  currentRevision(): number {
    return this.revision;
  }

  /**
   * Newest publish counter across the servers watching `file`. Take it before
   * touching the file and pass it to `diagnosticsSince` to accept only reports
   * that describe the new content.
   */
  markFor(file: string): number {
    const absolute = path.resolve(file);
    let mark = 0;
    for (const [key, entry] of this.diagnostics) {
      if (fileOf(key) === absolute && entry.revision > mark) mark = entry.revision;
    }
    return mark;
  }

  /** How many servers have ever published for `file`; used to decide when a wait has an answer from everyone. */
  serverCountFor(file: string): number {
    const absolute = path.resolve(file);
    let count = 0;
    for (const key of this.published) {
      if (fileOf(key) === absolute) count += 1;
    }
    return count;
  }

  /**
   * Diagnostics published after `mark`. A publish that reported nothing comes
   * back as an empty list with a newer mark, which is an answer ("clean") and
   * not a missing one, so a caller can tell the two apart.
   */
  diagnosticsSince(file: string, mark: number): { serverId: string; diagnostics: Diagnostic[]; mark: number }[] {
    const absolute = path.resolve(file);
    const out: { serverId: string; diagnostics: Diagnostic[]; mark: number }[] = [];
    for (const key of this.published) {
      if (fileOf(key) !== absolute) continue;
      const entry = this.diagnostics.get(key);
      if (!entry || entry.revision <= mark) continue;
      const [serverId] = key.split("\u0000");
      out.push({ serverId, diagnostics: entry.diagnostics, mark: entry.revision });
    }
    return out;
  }

  /**
   * Waits until the file has a publish newer than `sinceRevision`.
   *
   * A server normally publishes once for the pre-edit content it was holding,
   * then again for the content just pushed. Returning the first publish would
   * report the pre-edit state as the result of the edit, so the revision gate
   * skips it. Resolves false on timeout (or abort) — never throws.
   */
  async waitForDiagnosticsAfter(
    file: string,
    sinceRevision: number,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const absolute = path.resolve(file);
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      const fresh = this.latestDiagnostics(absolute).some((entry) => entry.revision > sinceRevision);
      if (fresh) return true;
      await delay(Math.min(60, Math.max(1, deadline - Date.now())), signal).catch(() => undefined);
    }
    return false;
  }

  /** Opens the scan's candidates, then waits once for the servers to publish. */
  async collectDiagnostics(ctx: Ctx, files: string[], waitMs: number) {
    const opened = new Map<string, OpenedFile>();
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, this.lifetime.signal]) : this.lifetime.signal;
    const pending = files.values();
    const openFiles = async () => {
      for (const file of pending) {
        signal.throwIfAborted();
        try {
          const target = await this.openFile({ cwd: ctx.cwd, signal }, file);
          if (target) opened.set(file, target);
        } catch {
          signal.throwIfAborted();
        }
      }
    };
    const workers = this.remoteHost ? Math.min(files.length, SSH_SCAN_CONCURRENCY) : files.length;
    await Promise.all(Array.from({ length: workers }, openFiles));
    signal.throwIfAborted();
    if (opened.size > 0) await delay(waitMs, signal);
    const result = new Map<string, { serverId: string; diagnostics: Diagnostic[] }>();
    for (const file of files) {
      const target = opened.get(file);
      if (!target) continue;
      const diagnostics = this.diagnosticsFor(target);
      if (diagnostics !== undefined) result.set(file, { serverId: target.match.server.id, diagnostics });
    }
    return result;
  }

  async listFiles(dir: string, server: LspServerConfig, root: string, signal?: AbortSignal) {
    const files: string[] = [];
    const unreadable: string[] = [];
    const queue = [dir];
    let truncated = false;
    scan: while (queue.length > 0) {
      signal?.throwIfAborted();
      const current = queue.shift()!;
      let entries: Awaited<ReturnType<typeof workspaceDirectory>>;
      try {
        entries = await workspaceDirectory(current, this.remoteHost, signal);
      } catch {
        signal?.throwIfAborted();
        unreadable.push(current);
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          if (!IGNORED_DIRS.has(entry.name)) queue.push(full);
        } else if (
          entry.isFile() &&
          server.include?.includes(path.extname(entry.name).toLowerCase()) &&
          !path.relative(root, full).startsWith("..")
        ) {
          if (files.length === MAX_DIR_FILES) {
            truncated = true;
            break scan;
          }
          files.push(full);
        }
      }
    }
    return { files: files.sort(), unreadable, truncated };
  }

  async shutdownAll(): Promise<void> {
    this.lifetime.abort();
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.allSettled([...this.starting.values(), ...clients.map((client) => client.shutdown())]);
  }
}

const LANGUAGE_IDS: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "typescriptreact",
  ".mts": "typescript",
  ".cts": "typescript",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascriptreact",
  ".py": "python",
  ".pyi": "python",
  ".go": "go",
  ".rs": "rust",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".hxx": "cpp",
  ".rb": "ruby",
  ".php": "php",
  ".java": "java",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".cs": "csharp",
  ".fs": "fsharp",
  ".fsx": "fsharp",
  ".swift": "swift",
  ".zig": "zig",
  ".lua": "lua",
  ".dart": "dart",
  ".hs": "haskell",
  ".ex": "elixir",
  ".exs": "elixir",
  ".erl": "erlang",
  ".hrl": "erlang",
  ".scala": "scala",
  ".sc": "scala",
  ".clj": "clojure",
  ".cljs": "clojure",
  ".ml": "ocaml",
  ".mli": "ocaml",
  ".sml": "sml",
  ".r": "r",
  ".jl": "julia",
  ".pl": "perl",
  ".pm": "perl",
  ".sh": "shellscript",
  ".bash": "shellscript",
  ".zsh": "shellscript",
  ".nix": "nix",
  ".html": "html",
  ".htm": "html",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".json": "json",
  ".jsonc": "jsonc",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".md": "markdown",
  ".sql": "sql",
  ".vue": "vue",
  ".svelte": "svelte",
  ".proto": "proto",
  ".sol": "solidity",
  ".cu": "cuda",
  ".cuh": "cuda",
  ".v": "verilog",
  ".sv": "systemverilog",
  ".tf": "terraform",
  ".cmake": "cmake",
  ".gd": "gdscript",
  ".ps1": "powershell",
};

export function languageIdFor(_server: LspServerConfig, file: string): string {
  const ext = path.extname(file).toLowerCase();
  return LANGUAGE_IDS[ext] ?? (ext.replace(".", "") || "plaintext");
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    }, { once: true });
  });
}

/** The absolute file of a `server id\u0000file` map key. */
function fileOf(key: string): string {
  return key.slice(key.indexOf("\u0000") + 1);
}

export interface DiagnosticsEntry {
  diagnostics: Diagnostic[];
  revision: number;
}

const SEVERITY_LABEL = ["?", "E", "W", "I", "H"];

export function formatDiagnostic(d: Diagnostic): string {
  const pos = `${d.range.start.line + 1}:${d.range.start.character + 1}`;
  const source = d.source ? ` [${d.source}]` : "";
  const message = typeof d.message === "string" ? d.message : String((d.message as { value?: string })?.value ?? "");
  return `${SEVERITY_LABEL[d.severity ?? 1]} ${pos}  ${message.split("\n")[0]}${source}`;
}

export function severityRank(name: string): number {
  switch (name) {
    case "error": return 1;
    case "warning": return 2;
    case "information": return 3;
    default: return 4;
  }
}
