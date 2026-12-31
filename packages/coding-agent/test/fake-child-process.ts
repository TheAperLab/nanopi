import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { type Mock, vi } from "vitest";

export class FakeChildProcess extends EventEmitter {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly kill: Mock = vi.fn();
	exitCode: number | null = null;
	signalCode: NodeJS.Signals | null = null;
}
