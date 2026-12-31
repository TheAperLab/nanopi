import { realpath, stat } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

const pathQueues = new Map<string, Promise<void>>();
const identityQueues = new Map<string, Promise<void>>();
let registrationQueue = Promise.resolve();

export interface FileMutationIdentity {
	dev: bigint;
	ino: bigint;
}

function isMissingPathError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error.code === "ENOENT" || error.code === "ENOTDIR")
	);
}

async function getMutationQueueKey(filePath: string): Promise<string> {
	const resolvedPath = resolve(filePath);
	// A new file has no inode yet. Resolve directory aliases before reserving its name.
	let ancestor = resolvedPath;
	for (;;) {
		try {
			const canonical = await realpath(ancestor);
			return resolve(canonical, relative(ancestor, resolvedPath));
		} catch (error) {
			const parent = dirname(ancestor);
			if (!isMissingPathError(error) || parent === ancestor) throw error;
			ancestor = parent;
		}
	}
}

async function getMutationIdentity(filePath: string): Promise<FileMutationIdentity | undefined> {
	try {
		const info = await stat(filePath, { bigint: true });
		if (info.isFile() && info.ino !== 0n) return { dev: info.dev, ino: info.ino };
	} catch (error) {
		if (!isMissingPathError(error)) throw error;
	}
	return undefined;
}

function reserveMutation(queues: Map<string, Promise<void>>, key: string) {
	const ready = queues.get(key) ?? Promise.resolve();
	const slot = Promise.withResolvers<void>();
	const tail = ready.then(() => slot.promise);
	queues.set(key, tail);
	return {
		ready,
		release() {
			slot.resolve();
			if (queues.get(key) === tail) queues.delete(key);
		},
	};
}

/**
 * The path reservation covers creation and replacement. The file identity
 * reservation also serializes writes through distinct hard-link names.
 */
export async function withFileMutationQueue<T>(
	target: string | { workspace: string; path: string },
	fn: (identity: FileMutationIdentity | undefined) => Promise<T>,
): Promise<T> {
	const registration = registrationQueue.then(async () =>
		reserveMutation(
			pathQueues,
			typeof target === "string" ? await getMutationQueueKey(target) : `${target.workspace}\0${target.path}`,
		),
	);
	registrationQueue = registration.then(
		() => undefined,
		() => undefined,
	);

	const pathSlot = await registration;
	await pathSlot.ready;
	try {
		if (typeof target !== "string") return await fn(undefined);
		for (;;) {
			const identity = await getMutationIdentity(target);
			if (!identity) return await fn(undefined);
			const fileSlot = reserveMutation(identityQueues, `${identity.dev}:${identity.ino}`);
			await fileSlot.ready;
			try {
				const current = await getMutationIdentity(target);
				if (current?.dev === identity.dev && current.ino === identity.ino) return await fn(identity);
			} finally {
				fileSlot.release();
			}
		}
	} finally {
		pathSlot.release();
	}
}
