import { gunzipSync } from "node:zlib";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { decodeProto as decodeProtobuf, type ProtoValue } from "../utils/protobuf.ts";

export {
	bytesField,
	doubleField,
	type Fixed32Value,
	type Fixed64Value,
	messageField,
	type ProtoValue,
	uintField,
} from "../utils/protobuf.ts";

const HEADER_BYTES = 5;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_BYTES = 64 * 1024 * 1024;

export function encodeConnectRequest(payload: Buffer): Buffer<ArrayBuffer> {
	if (payload.length > MAX_FRAME_BYTES) throw new Error("Devin Connect request is too large");
	// The request is a single uncompressed Connect envelope.
	const header = Buffer.alloc(HEADER_BYTES);
	header.writeUInt32BE(payload.length, 1);
	return Buffer.concat([header, payload]);
}

/** Validate the single envelope a hook may substitute for the generated request. */
export function assertConnectRequestFrame(frame: Buffer): void {
	if (frame.length < HEADER_BYTES) throw new Error("Invalid Devin Connect request frame");
	if (frame[0] !== 0) throw new Error("Invalid Devin Connect request frame");
	const length = frame.readUInt32BE(1);
	if (length > MAX_FRAME_BYTES) throw new Error("Devin Connect request is too large");
	if (length !== frame.length - HEADER_BYTES) throw new Error("Invalid Devin Connect request frame");
}

export function decodeProto(bytes: Buffer): Map<number, ProtoValue[]> {
	return decodeProtobuf(bytes, "Devin Connect protobuf");
}

/** Connect envelopes can straddle any HTTP chunk boundary. Check lengths before allocating. */
export async function* readConnectFrames(
	body: ReadableStream<Uint8Array>,
	signal?: AbortSignal,
): AsyncGenerator<{
	payload: Buffer;
	end: boolean;
}> {
	const reader = body.getReader();
	const header = Buffer.alloc(HEADER_BYTES);
	let headerOffset = 0;
	let frame: Buffer | undefined;
	let frameOffset = 0;
	let total = 0;
	try {
		for (;;) {
			const { value, done } = signal ? await raceWithAbortSignal(reader.read(), signal) : await reader.read();
			if (done) break;
			let offset = 0;
			while (offset < value.length) {
				if (!frame) {
					const count = Math.min(HEADER_BYTES - headerOffset, value.length - offset);
					header.set(value.subarray(offset, offset + count), headerOffset);
					offset += count;
					headerOffset += count;
					if (headerOffset < HEADER_BYTES) break;
					const length = header.readUInt32BE(1);
					if (length > MAX_FRAME_BYTES || header[0] > 3) throw new Error("Invalid Devin Connect frame header");
					frame = Buffer.alloc(length);
					frameOffset = 0;
				}
				const count = Math.min(frame.length - frameOffset, value.length - offset);
				frame.set(value.subarray(offset, offset + count), frameOffset);
				offset += count;
				frameOffset += count;
				if (frameOffset < frame.length) break;
				const payload = header[0] & 1 ? gunzipSync(frame, { maxOutputLength: MAX_FRAME_BYTES }) : frame;
				const end = (header[0] & 2) !== 0;
				total += payload.length + HEADER_BYTES;
				if (total > MAX_STREAM_BYTES) throw new Error("Devin Connect stream exceeded the size limit");
				yield { payload, end };
				if (end) return;
				frame = undefined;
				headerOffset = 0;
			}
		}
		throw new Error("Devin Connect stream was interrupted before its end frame");
	} finally {
		// Start the cancel, but don't let a body that never settles hold the end frame hostage.
		void reader.cancel().catch(() => undefined);
		reader.releaseLock();
	}
}
