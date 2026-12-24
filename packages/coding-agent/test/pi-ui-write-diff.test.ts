import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installToolRenderers, installWriteDiffHooks } from "../src/modules/pi-ui/src/tools.ts";

interface FakePi {
	handlers: Record<string, (event: never, ctx?: unknown) => unknown>;
	toolRenderers: unknown[];
}

function fakePi(): FakePi {
	const handlers: FakePi["handlers"] = {};
	const toolRenderers: unknown[] = [];
	return {
		handlers,
		toolRenderers,
		// The module API surface installWriteDiffHooks/installToolRenderers touch.
		...({
			on: (event: string, handler: (event: never, ctx?: unknown) => unknown) => {
				handlers[event] = handler;
				return () => {};
			},
			registerToolRenderer: (resolver: unknown) => {
				toolRenderers.push(resolver);
			},
		} as object),
	};
}

let tempDir: string;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "nanopi-pi-ui-write-diff-"));
});

afterEach(() => {
	rmSync(tempDir, { recursive: true, force: true });
});

describe("pi-ui built-in tool overrides", () => {
	// Regression: pi-ui used to re-register read/bash/ls by name, shadowing the
	// session's definitions and dropping toolOutput limits and shellPath.
	it("draws the built-ins through registerToolRenderer and registers no tools", () => {
		const pi = fakePi();
		installToolRenderers(pi as never);
		expect(pi.toolRenderers).toHaveLength(1);
		const resolver = pi.toolRenderers[0] as (name: string, next: () => unknown) => unknown;
		expect(resolver("bash", () => undefined)).toBeDefined();
		expect(resolver("read", () => undefined)).toBeDefined();
		expect(resolver("ls", () => undefined)).toBeDefined();
		// grep/find keep the row renderer in installExternalToolRenderers instead.
		expect(resolver("grep", () => undefined)).toBeUndefined();
	});

	it("adds the write diff on tool_result from the content captured on tool_call", async () => {
		const pi = fakePi();
		installWriteDiffHooks(pi as never);
		const file = join(tempDir, "file.txt");
		writeFileSync(file, "alpha\nbeta\n");

		await pi.handlers.tool_call!(
			{
				type: "tool_call",
				toolName: "write",
				toolCallId: "call-1",
				input: { path: file, content: "alpha\ngamma\n" },
			} as never,
			{ cwd: tempDir },
		);
		// The file is overwritten before the result arrives, so the diff must
		// come from what tool_call captured.
		writeFileSync(file, "alpha\ngamma\n");

		const result = await pi.handlers.tool_result!({
			type: "tool_result",
			toolName: "write",
			toolCallId: "call-1",
			input: { path: file, content: "alpha\ngamma\n" },
			content: [{ type: "text", text: `Successfully wrote to ${file}` }],
			details: undefined,
			isError: false,
		} as never);
		expect((result as { details?: { diff?: string } }).details?.diff).toContain("-2 beta");
		expect((result as { details?: { diff?: string } }).details?.diff).toContain("+2 gamma");
	});

	it("leaves a failed write alone and forgets its captured content", async () => {
		const pi = fakePi();
		installWriteDiffHooks(pi as never);
		const file = join(tempDir, "file.txt");
		writeFileSync(file, "alpha\n");
		await pi.handlers.tool_call!(
			{
				type: "tool_call",
				toolName: "write",
				toolCallId: "call-2",
				input: { path: file, content: "beta\n" },
			} as never,
			{ cwd: tempDir },
		);
		expect(
			await pi.handlers.tool_result!({
				type: "tool_result",
				toolName: "write",
				toolCallId: "call-2",
				input: { path: file, content: "beta\n" },
				content: [{ type: "text", text: "boom" }],
				details: undefined,
				isError: true,
			} as never),
		).toBeUndefined();
		expect(
			await pi.handlers.tool_result!({
				type: "tool_result",
				toolName: "write",
				toolCallId: "call-2",
				input: { path: file, content: "beta\n" },
				content: [{ type: "text", text: "ok" }],
				details: undefined,
				isError: false,
			} as never),
		).toBeUndefined();
	});

	it.each([true, false])("uses only the SSH snapshot for the write diff (available=%s)", async (available) => {
		// #89
		const pi = fakePi();
		installWriteDiffHooks(pi as never);
		writeFileSync(join(tempDir, "file.txt"), "local\n");
		const download = vi.fn(async () => {
			if (!available) throw new Error("SSH read failed");
			return Buffer.from("remote\n");
		});
		const call = { toolName: "write", toolCallId: "ssh-write", input: { path: "file.txt", content: "new\n" } };
		await pi.handlers.tool_call!({ ...call, type: "tool_call" } as never, {
			cwd: tempDir,
			remoteHost: { download },
		});
		expect(download).toHaveBeenCalledExactlyOnceWith("file.txt", expect.any(AbortSignal));
		const result = (await pi.handlers.tool_result!({ ...call, type: "tool_result", isError: false } as never)) as
			| { details: { diff: string } }
			| undefined;
		if (available) {
			expect(result?.details.diff).toContain("-1 remote");
			expect(result?.details.diff).toContain("+1 new");
		} else {
			expect(result).toBeUndefined();
		}
	});
});
