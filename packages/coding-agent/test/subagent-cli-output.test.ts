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
	test("a clean exit carries the answer and no error", async () => {
		const outcome = await collectCliOutput(child(`console.log(${JSON.stringify(RESULT_LINE)})`), "claude", 10_000);
		expect(outcome.text).toBe("hi");
		expect(outcome.sessionId).toBe("s-1");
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
});
