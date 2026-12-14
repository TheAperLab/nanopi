function varint(value: number): Buffer {
	const bytes: number[] = [];
	while (value >= 128) {
		bytes.push((value % 128) | 128);
		value = Math.floor(value / 128);
	}
	bytes.push(value);
	return Buffer.from(bytes);
}

export function uintField(tag: number, value: number): Buffer {
	return Buffer.concat([varint(tag * 8), varint(value)]);
}

export function bytesField(tag: number, value: string | Buffer): Buffer {
	const bytes = typeof value === "string" ? Buffer.from(value) : value;
	return Buffer.concat([varint(tag * 8 + 2), varint(bytes.length), bytes]);
}

export function messageField(tag: number, fields: readonly Buffer[]): Buffer {
	return bytesField(tag, Buffer.concat(fields));
}

export function doubleField(tag: number, value: number): Buffer {
	const bytes = Buffer.alloc(8);
	bytes.writeDoubleLE(value);
	return Buffer.concat([varint(tag * 8 + 1), bytes]);
}

/** Fixed-width scalars carry their wire type so callers can decode them. */
export type Fixed32Value = { fixed32: number };
export type Fixed64Value = { fixed64: bigint };
export type ProtoValue = bigint | Buffer | Fixed32Value | Fixed64Value;

export function decodeProto(bytes: Buffer, label = "protobuf"): Map<number, ProtoValue[]> {
	const fields = new Map<number, ProtoValue[]>();
	let offset = 0;
	const readVarint = (): bigint => {
		let value = 0n;
		for (let shift = 0n; shift <= 63n; shift += 7n) {
			const byte = bytes[offset++];
			if (byte === undefined || (shift === 63n && byte > 1)) break;
			value |= BigInt(byte & 127) << shift;
			if (byte < 128) return value;
		}
		throw new Error(`Invalid ${label} varint`);
	};
	for (let count = 0; offset < bytes.length; count++) {
		if (count >= 65_536) throw new Error(`Too many ${label} fields`);
		const key = readVarint();
		const tag = Number(key >> 3n);
		if (tag < 1 || tag >= 2 ** 29) throw new Error(`Invalid ${label} field`);
		const wire = Number(key & 7n);
		let value: ProtoValue;
		if (wire === 0) value = readVarint();
		else if (wire === 2) {
			const length = Number(readVarint());
			if (length > bytes.length - offset) throw new Error(`Truncated ${label} field`);
			value = bytes.subarray(offset, offset + length);
			offset += length;
		} else if (wire === 5) {
			if (offset + 4 > bytes.length) throw new Error(`Truncated ${label} field`);
			value = { fixed32: bytes.readFloatLE(offset) };
			offset += 4;
		} else if (wire === 1) {
			if (offset + 8 > bytes.length) throw new Error(`Truncated ${label} field`);
			value = { fixed64: bytes.readBigInt64LE(offset) };
			offset += 8;
		} else throw new Error(`Unsupported ${label} field type`);
		const previous = fields.get(tag);
		if (previous) previous.push(value);
		else fields.set(tag, [value]);
	}
	return fields;
}
