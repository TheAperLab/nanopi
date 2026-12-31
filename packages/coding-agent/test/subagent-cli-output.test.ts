import { spawn } from "node:child_process";
import { describe, expect, test } from "vitest";
import { collectCliOutput } from "../src/modules/pi-subagent-mini/src/cli-adapter.ts";

/**
 * Regression: `finish(signal, code)` was registered straight on `close`, which
 * passes `(code, signal)`. Every external-CLI job then read the signal as its
 * exit code, reported `exit null`, and was settled as failed even when the CLI
 * had answered; a signal-terminated process never reached the `killed` branch.
 */

const RESULT_LINE = JSON.stringify({
	type: "result",
	subtype: "success",
	is_error: false,
	result: "hi",
	session_id: "s-1",
});

function child(script: string) {
	return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
}

describe("collectCliOutput close arguments", () => {
	test("decodes a UTF-8 character across stdout chunks", async () => {
		const proc = child(
			"process.stdout.write(Buffer.from('你好').subarray(0, 1)); setTimeout(() => process.stdout.write(Buffer.from('你好').subarray(1)), 30)",
		);
		expect((await collectCliOutput(proc, "devin", 10_000)).text).toBe("你好");
	});

	test("a clean exit carries the answer and no error", async () => {
		const outcome = await collectCliOutput(child(`console.log(${JSON.stringify(RESULT_LINE)})`), "claude", 10_000);
		expect(outcome.text).toBe("hi");
		expect(outcome.error).toBeUndefined();
		expect(outcome.killed).toBeUndefined();
	});

	test("a signal-terminated process is reported as killed", async () => {
		const outcome = await collectCliOutput(child("process.kill(process.pid, 'SIGKILL')"), "claude", 10_000);
		expect(outcome.killed).toBe(true);
		expect(outcome.error).toContain("terminated by");
	});

	test("a raw-text CLI keeps the answer without terminal control sequences", async () => {
		const outcome = await collectCliOutput(
			child(`process.stdout.write(String.fromCharCode(27) + "[?2004lOK\\n")`),
			"devin",
			10_000,
		);
		expect(outcome.text).toBe("OK");
	});

	test("a non-zero exit reports the exit code", async () => {
		const outcome = await collectCliOutput(child("process.exit(3)"), "claude", 10_000);
		expect(outcome.error).toContain("exit 3");
	});

	test("opencode reads the final text event and its usage", async () => {
		const lines = [
			JSON.stringify({ type: "step_start", timestamp: 1, sessionID: "ses-1" }),
			JSON.stringify({
				type: "text",
				timestamp: 2,
				sessionID: "ses-1",
				part: { type: "text", text: "done", tokens: { input: 12, output: 5 } },
			}),
		];
		const script = `console.log(${JSON.stringify(lines.join("\n"))})`;
		const outcome = await collectCliOutput(child(script), "opencode", 10_000);
		expect(outcome.text).toBe("done");
		expect(outcome.error).toBeUndefined();
		expect(outcome.usage).toEqual({ input: 12, output: 5 });
	});

	test("opencode reports an error event even on a clean exit", async () => {
		const line = JSON.stringify({
			type: "error",
			timestamp: 1,
			sessionID: "ses-1",
			error: { name: "UnknownError", data: { message: "server exploded" } },
		});
		const outcome = await collectCliOutput(child(`console.log(${JSON.stringify(line)})`), "opencode", 10_000);
		expect(outcome.error).toContain("server exploded");
	});

	test("atomcode keeps the answer without terminal control sequences", async () => {
		const outcome = await collectCliOutput(
			child(`process.stdout.write(String.fromCharCode(27) + "[?2004lOK\\n")`),
			"atomcode",
			10_000,
		);
		expect(outcome.text).toBe("OK");
	});
});
