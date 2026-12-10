import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpClient } from "../client.ts";

const temps: string[] = [];

function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "mcp-stdio-"));
	temps.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
	return false;
}

function readPid(path: string): number | undefined {
	try {
		return Number(readFileSync(path, "utf8").trim());
	} catch {
		return undefined;
	}
}

function killIfAlive(pid: number | undefined): void {
	if (pid === undefined) return;
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
}

describe.skipIf(process.platform === "win32")("StdioTransport process group cleanup", () => {
	it("kills a wrapper's helper when the server exits on its own", async () => {
		const dir = tempDir();
		const pidFile = join(dir, "helper.pid");
		const script = join(dir, "exiting-wrapper.mjs");
		writeFileSync(
			script,
			[
				'import { spawn } from "node:child_process";',
				'import { writeFileSync } from "node:fs";',
				'const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
				`writeFileSync(${JSON.stringify(pidFile)}, String(helper.pid));`,
				"helper.unref();",
				"setTimeout(() => process.exit(0), 50);",
			].join("\n"),
		);
		const client = new McpClient("exiting-wrapper", {
			transport: "stdio",
			command: process.execPath,
			args: [script],
		});
		await client.connect().catch(() => {});
		let helperPid: number | undefined;
		try {
			expect(await waitFor(() => readPid(pidFile) !== undefined)).toBe(true);
			helperPid = readPid(pidFile);
			expect(await waitFor(() => !isAlive(helperPid as number))).toBe(true);
		} finally {
			client.close();
			killIfAlive(helperPid);
		}
	});
});
