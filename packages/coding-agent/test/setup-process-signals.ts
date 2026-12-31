import { afterEach } from "vitest";

export function guardProcessSignals(send: typeof process.kill, blocked: (error: Error) => void): typeof process.kill {
	return (pid, signal) => {
		// A negative child PID addresses its group. The kernel reserves -1, 0 and 1.
		if (!Number.isInteger(pid) || Math.abs(pid) <= 1 || Math.abs(pid) > 0x7fffffff) {
			const error = new Error(`Blocked process.kill(${pid}, ${signal ?? "SIGTERM"}) in a test`);
			blocked(error);
			throw error;
		}
		return send(pid, signal);
	};
}

let violation: Error | undefined;
process.kill = guardProcessSignals(process.kill.bind(process), (error) => {
	violation ??= error;
});

// Process cleanup often catches signal errors and tries a fallback.
afterEach(() => {
	const error = violation;
	violation = undefined;
	if (error) throw error;
});
