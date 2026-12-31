import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@nanopi/pi-ai";
import { extraBridge } from "@nanopi/pi-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RemoteHost, RemoteProjectScopeError } from "../src/cloud/remote-host/host.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { fileVersion } from "../src/core/tools/file-hash.ts";
import { wrapToolDefinition } from "../src/core/tools/tool-definition-wrapper.ts";
import { isWriteToolResult } from "../src/modules-api.ts";
import { createHarness } from "./suite/harness.ts";

// The SSH fixture runs command channels locally and supplies a master handshake log.
const sshFixture = `#!/bin/sh
case "$1" in
	-V) printf '%s\n' OpenSSH_9.9 >&2; exit 0;;
	-S) exit 0;;
esac
log=
master=no
for argument do
	case "$previous" in -E) log=$argument;; esac
	case "$argument" in -fNTM) master=yes;; esac
	previous=$argument
done
if [ "$master" = yes ]; then
	printf '%s\n' "debug1: Authenticating to fixture:22 as 'developer'" 'debug1: Server host key: ssh-ed25519 SHA256:fixture' > "$log"
	exit 0
fi
if [ -n "$FIXTURE_LOGIN_DIR" ]; then cd "$FIXTURE_LOGIN_DIR" || exit 1; fi
exec /bin/sh -c "$argument"
`;

const scpFixture = `#!/bin/sh
while [ "$1" != -- ]; do shift; done
shift
exec cp -- "$1" "\${2#*:}"
`;

const hasPython = process.platform === "linux" && spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(process.platform !== "linux")("RemoteHost command channels", () => {
	let directory: string;
	let workspace: string;
	let host: RemoteHost | undefined;

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), "nanopi-ssh-test-"));
		workspace = join(directory, "project");
		await mkdir(workspace);
		await writeFile(join(directory, "ssh"), sshFixture, { mode: 0o700 });
		await writeFile(join(directory, "scp"), scpFixture, { mode: 0o700 });
		vi.stubEnv("PATH", `${directory}${delimiter}${process.env.PATH}`);
		host = await RemoteHost.connect({ host: "fixture", cwd: workspace }, AbortSignal.timeout(5_000));
	});

	afterEach(async () => {
		host?.close();
		host = undefined;
		vi.unstubAllEnvs();
		if (directory) await rm(directory, { recursive: true, force: true });
	});

	it.skipIf(!hasPython)("starts a shebang-less MCP worker with its environment, arguments and input", async () => {
		// #89
		await writeFile(
			join(directory, "fixture-worker"),
			'IFS= read -r line\nprintf "%s|%s|%s\\n" "$KEEP" "$1" "$line"\n',
			{
				mode: 0o700,
			},
		);
		const later = join(directory, "later");
		await mkdir(later);
		await writeFile(join(later, "fixture-worker"), "#!/bin/sh\nprintf 'later\\n'\n", { mode: 0o700 });
		const child = host!.spawn("fixture-worker", ["argument"], {
			env: { KEEP: "fixture", PATH: [directory, later, process.env.PATH].join(delimiter) },
			stopOnInputClose: true,
		});
		const stdout: Buffer[] = [];
		const stderr: Buffer[] = [];
		child.stdout.on("data", (data: Buffer) => stdout.push(data));
		child.stderr.on("data", (data: Buffer) => stderr.push(data));
		try {
			const exited = once(child, "close", { signal: AbortSignal.timeout(5_000) });
			child.stdin.write("protocol input\n");
			const [code] = await exited;
			expect(code, Buffer.concat(stderr).toString()).toBe(0);
			expect(Buffer.concat(stdout).toString()).toBe("fixture|argument|protocol input\n");
		} finally {
			await host!.stopProcess(child);
		}
	});

	it("resolves relative workspaces from the login directory even with CDPATH", async () => {
		const other = join(directory, "other");
		await mkdir(join(other, "project"), { recursive: true });
		vi.stubEnv("FIXTURE_LOGIN_DIR", directory);
		vi.stubEnv("CDPATH", other);
		const relative = await RemoteHost.connect({ host: "fixture", cwd: "project" }, AbortSignal.timeout(5000));
		try {
			expect(relative.cwd).toBe(host!.cwd);
			expect(relative.workspaceId).toBe(host!.workspaceId);
		} finally {
			relative.close();
		}
	});

	it("reads scoped files and rejects paths and symlinks outside the project", async () => {
		// #89
		const bytes = Buffer.from([0xff, 0xfe, 0, 0x0a]);
		const inProject = join(workspace, "local.bin");
		const outside = join(directory, "external.bin");
		const link = join(workspace, "linked.bin");
		await writeFile(inProject, bytes);
		await writeFile(outside, bytes);
		await symlink(outside, link);
		expect(await host!.download(inProject, undefined, [workspace])).toEqual(bytes);
		await expect(host!.download(outside, undefined, [workspace])).rejects.toBeInstanceOf(RemoteProjectScopeError);
		await expect(host!.download(link, undefined, [workspace])).rejects.toBeInstanceOf(RemoteProjectScopeError);
	});

	it("preserves trailing newlines in scoped filenames and roots", async () => {
		// #89
		const root = join(workspace, "project\n");
		const name = join(root, "file.txt");
		await mkdir(root);
		await writeFile(name, "sibling contents");
		await writeFile(`${name}\n`, "requested contents");
		expect((await host!.download(`${name}\n`, undefined, [root])).toString()).toBe("requested contents");
	});

	it("rejects an array passed as SSH upload options", async () => {
		// PR #90
		const target = join(workspace, "example.txt");
		const oldOptions = [workspace] as unknown as Parameters<RemoteHost["upload"]>[4];
		await expect(host!.upload(target, "example\n", undefined, undefined, oldOptions)).rejects.toThrow(
			"SSH upload expects an options object",
		);
		await expect(readFile(target)).rejects.toMatchObject({ code: "ENOENT" });
	});

	it.skipIf(!hasPython)("preserves extended attributes when replacing a remote file", async () => {
		const target = join(workspace, "file.txt");
		await writeFile(target, "original\n");
		execFileSync("python3", ["-c", "import os,sys; os.setxattr(sys.argv[1], 'user.nanopi-test', b'keep')", target]);
		await host!.upload(target, "updated\n");
		expect(await readFile(target, "utf8")).toBe("updated\n");
		expect(
			execFileSync(
				"python3",
				["-c", "import os,sys; sys.stdout.buffer.write(os.getxattr(sys.argv[1], 'user.nanopi-test'))", target],
				{ encoding: "utf8" },
			),
		).toBe("keep");
	});

	it("keeps the remote file when extended attributes cannot be preserved", async () => {
		const target = join(workspace, "file.txt");
		await writeFile(target, "original\n");
		await writeFile(join(directory, "python3"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
		await expect(host!.upload(target, "updated\n")).rejects.toThrow(
			"Could not preserve the remote file extended attributes.",
		);
		expect(await readFile(target, "utf8")).toBe("original\n");
	});

	it("diffs each SSH write against the file it replaced and the content it published", async () => {
		// PR #90
		const path = join(workspace, "file.txt");
		await writeFile(path, "original\n");
		const write = wrapToolDefinition(host!.createTools({}, ["write"]).write!);
		const firstContent = "first write\n";
		const second = { path, content: "second request\n" };
		extraBridge.stageFileApproval(second, {
			path,
			version: fileVersion(Buffer.from(firstContent)),
			content: "approved content\n",
		});
		const [firstResult, secondResult] = await Promise.all([
			write.execute("first", { path, content: firstContent }),
			write.execute("second", second),
		]);

		expect(firstResult.details).toEqual({ diff: "-1 original\n+1 first write" });
		expect(secondResult.details).toEqual({ diff: "-1 first write\n+1 approved content" });
		expect(await readFile(path, "utf8")).toBe("approved content\n");
	});

	it("shows SSH creations and omits the diff when the replaced file exceeds the snapshot limit", async () => {
		// PR #90
		const write = wrapToolDefinition(host!.createTools({}, ["write"]).write!);
		const path = join(workspace, "file.txt");
		const created = await write.execute("create", { path, content: "new\n" });
		expect(created.details).toEqual({ diff: "+1 new" });

		await writeFile(path, Buffer.alloc(4 * 1024 * 1024 + 1, "x"));
		const replaced = await write.execute("replace", { path, content: "replacement\n" });
		expect(replaced.details).toBeUndefined();
		expect(await readFile(path, "utf8")).toBe("replacement\n");
	});

	it.each([
		{ limit: "edit distance", content: "new line\n".repeat(1001) },
		{ limit: "input size", content: "x".repeat(256 * 1024 + 1) },
	])("reports a successful write without a diff over the $limit budget", async ({ content }) => {
		// PR #90
		const path = join(workspace, "file.txt");
		const write = wrapToolDefinition(host!.createTools({}, ["write"]).write!);
		const result = await write.execute("create", { path, content });
		expect(result.content).toEqual([{ type: "text", text: `Successfully wrote to ${path}` }]);
		expect(result.details).toBeUndefined();
		expect(await readFile(path, "utf8")).toBe(content);
	});

	it("exposes the SSH write diff to live handlers without persisting it", async () => {
		// PR #90
		const path = join(workspace, "file.txt");
		await writeFile(path, "old remote body\n");
		const sessionManager = SessionManager.create(workspace, join(directory, "sessions"));
		let diff: string | undefined;
		const harness = await createHarness({
			remoteHost: host,
			sessionManager,
			initialActiveToolNames: ["write"],
			modules: [
				(pi) => {
					pi.on("tool_result", (event) => {
						if (isWriteToolResult(event)) diff = event.details?.diff;
					});
				},
			],
		});
		try {
			harness.setResponses([
				fauxAssistantMessage([fauxToolCall("write", { path, content: "updated\n" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("Update the file");
			expect(diff).toBe("-1 old remote body\n+1 updated");
			const history = await readFile(sessionManager.getSessionFile()!, "utf8");
			expect(history).toContain("Successfully wrote to");
			expect(history).not.toContain("old remote body");
		} finally {
			harness.cleanup();
		}
	});
});
