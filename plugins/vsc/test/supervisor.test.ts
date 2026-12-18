import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseWebuiUrl, spawnSpec, startWebui } from "../src/supervisor.ts";

// The child is a tiny executable standing in for `nanopi webui`, so the tests
// exercise the real spawn/parse/stop path without a built nanopi. Only POSIX
// shebangs are used; the extension itself is platform-neutral.

const BANNER = "nanopi webui listening on http://127.0.0.1:41001\nOpen: http://127.0.0.1:41001/?token=abcdef0123\n";

async function fakeNanopi(body: string): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "nanopi-vsc-fake-"));
	const file = join(directory, "nanopi");
	await writeFile(file, `#!${process.execPath}\n${body}`, "utf8");
	await chmod(file, 0o755);
	return file;
}

test("parses the launch URL from the webui banner", () => {
	assert.equal(parseWebuiUrl(BANNER), "http://127.0.0.1:41001/?token=abcdef0123");
	assert.equal(parseWebuiUrl("nanopi webui listening on http://127.0.0.1:1"), undefined);
	assert.equal(parseWebuiUrl(""), undefined);
});

test("waits for a split token at the end of the launch line", async () => {
	const script = await fakeNanopi(`
		process.stdout.write("Open: http://127.0.0.1:41001/?token=abc");
		setTimeout(() => process.stderr.write("starting\\n"), 20);
		setTimeout(() => process.stdout.write("def0123\\n"), 40);
		setInterval(() => {}, 1000);
	`);
	const server = await startWebui({ command: script, cwd: tmpdir() });
	try {
		assert.equal(server.url, "http://127.0.0.1:41001/?token=abcdef0123");
	} finally {
		await server.stop();
	}
});

test("starts the child on an OS-assigned port and stops it on request", async () => {
	const script = await fakeNanopi(`console.log(${JSON.stringify(BANNER)}); setInterval(() => {}, 1000);`);
	const server = await startWebui({ command: script, cwd: tmpdir() });
	try {
		assert.equal(server.url, "http://127.0.0.1:41001/?token=abcdef0123");
		assert.equal(typeof server.pid, "number");
	} finally {
		await server.stop();
	}
	assert.throws(() => process.kill(server.pid as number, 0));
});

test("reads the banner from stderr too, which is where nanopi writes it", async () => {
	// `nanopi webui` runs under takeOverStdout(), which rewrites stdout writes
	// onto stderr. The supervisor has to listen on both streams.
	const script = await fakeNanopi(`console.error(${JSON.stringify(BANNER)}); setInterval(() => {}, 1000);`);
	const server = await startWebui({ command: script, cwd: tmpdir() });
	try {
		assert.equal(server.url, "http://127.0.0.1:41001/?token=abcdef0123");
	} finally {
		await server.stop();
	}
});

test("reports a failed start with the child's own output", async () => {
	const script = await fakeNanopi(`console.error("webui is not in this build"); process.exit(1);`);
	await assert.rejects(
		() => startWebui({ command: script, cwd: tmpdir() }),
		/exited with code 1 before printing its URL[\s\S]*webui is not in this build/,
	);
});

test("waits for the child's stderr to be drained before reporting the failure", async () => {
	// The child exits before its diagnostic is written: the message comes from a
	// grandchild that inherited stderr 100ms later. `exit` fires as soon as the
	// child is gone and would report an empty detail; `close` waits for the pipe.
	const script = await fakeNanopi(
		`import { spawn } from "node:child_process";
		spawn(process.execPath, ["-e", ${JSON.stringify(`setTimeout(() => process.stderr.write("webui is not in this build\\n", () => process.exit(0)), 100);`)}], { stdio: ["ignore", "ignore", "inherit"] });
		process.exit(1);`,
	);
	await assert.rejects(
		() => startWebui({ command: script, cwd: tmpdir() }),
		/exited with code 1 before printing its URL[\s\S]*webui is not in this build/,
	);
});

test("times out instead of hanging when the banner never arrives", async () => {
	const script = await fakeNanopi(`setInterval(() => {}, 1000);`);
	await assert.rejects(
		() => startWebui({ command: script, cwd: tmpdir(), readyTimeoutMs: 200 }),
		/did not print its URL within 200ms/,
	);
});

test("reports a missing executable", async () => {
	await assert.rejects(
		() => startWebui({ command: "/nonexistent/nanopi", cwd: tmpdir(), readyTimeoutMs: 500 }),
		/Cannot start `\/nonexistent\/nanopi`/,
	);
});

test("passes the OS-assigned port flag and the workspace cwd to the child", async () => {
	// `nanopi webui -p 0` is the contract the supervisor depends on: the banner
	// reports the real port the OS picked.
	const directory = await mkdtemp(join(tmpdir(), "nanopi-vsc-cwd-"));
	const report = join(directory, "report.json");
	const script = await fakeNanopi(
		`import { writeFileSync } from "node:fs";` +
			`writeFileSync(process.env.REPORT, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }));` +
			`console.log(${JSON.stringify(BANNER)}); setInterval(() => {}, 1000);`,
	);
	const server = await startWebui({ command: script, cwd: directory, env: { REPORT: report } });
	try {
		assert.equal(server.url, "http://127.0.0.1:41001/?token=abcdef0123");
	} finally {
		await server.stop();
	}
	const seen = JSON.parse(await readFile(report, "utf8")) as { argv: string[]; cwd: string };
	assert.deepEqual(seen.argv, ["webui", "-p", "0"]);
	assert.equal(seen.cwd, directory);
});

test("passes command arguments before the webui subcommand", async () => {
	// The bundled plugin-SKU nanopi.js is launched as `node <bundle> webui -p 0`.
	const script = await fakeNanopi(`console.log(${JSON.stringify(BANNER)}); setInterval(() => {}, 1000);`);
	const server = await startWebui({ command: process.execPath, commandArgs: [script], cwd: tmpdir() });
	try {
		assert.equal(server.url, "http://127.0.0.1:41001/?token=abcdef0123");
	} finally {
		await server.stop();
	}
});

test("quotes an executable with spaces on Windows, where spawn goes through a shell", () => {
	const shim = "C:\\Users\\First Last\\AppData\\Roaming\\npm\\nanopi.cmd";
	assert.deepEqual(spawnSpec(shim, ["webui", "-p", "0"], "win32"), {
		file: `"${shim}" webui -p 0`,
		args: [],
		shell: true,
	});
	assert.deepEqual(spawnSpec("nanopi", ["webui", "-p", "0"], "win32"), {
		file: "nanopi webui -p 0",
		args: [],
		shell: true,
	});
	assert.deepEqual(spawnSpec(shim, ["webui", "-p", "0"], "darwin"), {
		file: shim,
		args: ["webui", "-p", "0"],
		shell: false,
	});
});
