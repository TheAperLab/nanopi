/** Streaming content fingerprint and safe replacement for the read tool's unchanged-file guard. */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, openSync, readSync, statSync } from "node:fs";
import { access, link, lstat, mkdtemp, open, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { FileApproval } from "@nanopi/pi-extra";
import { withoutSessionEnv } from "../../utils/child-process.ts";
import { getPowerShellConfig } from "../../utils/shell.ts";
import { decodeFileForEdit } from "./edit-diff.ts";
import { resolveToCwd } from "./path-utils.ts";

const execFileAsync = promisify(execFile);

export const MAX_PREVIEW_FILE_BYTES = 256 * 1024;

/** SHA-256 of a file's bytes without loading the whole file into memory. */
export async function hashFileSha256(absolutePath: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(absolutePath)) hash.update(chunk as Buffer);
	return hash.digest("hex");
}

/** Skip special files before opening, then bound the read on the opened descriptor. */
export function readFileForApproval(path: string, maxBytes = MAX_PREVIEW_FILE_BYTES): Buffer | undefined {
	let fd: number | undefined;
	try {
		if (!statSync(path).isFile()) throw new Error("The target is not a regular file");
		fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		return readBoundedFile(fd, maxBytes);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function readBoundedFile(fd: number, maxBytes: number): Buffer {
	const info = fstatSync(fd);
	if (!info.isFile() || info.size > maxBytes) throw new Error("Cannot preview this file");
	const buffer = Buffer.allocUnsafe(info.size + 1);
	let offset = 0;
	while (offset < buffer.length) {
		const count = readSync(fd, buffer, offset, buffer.length - offset, offset);
		if (count === 0) return buffer.subarray(0, offset);
		offset += count;
	}
	throw new Error("File grew while it was being read");
}

export function fileVersion(bytes: Buffer | undefined): string | null {
	return bytes === undefined ? null : createHash("sha256").update(bytes).digest("hex");
}

/** Bind a plain file approval to the version present when its prompt appears. */
export function captureFileApproval(toolName: string, args: unknown, cwd: string): FileApproval | undefined {
	if ((toolName !== "write" && toolName !== "edit") || !args || typeof args !== "object" || !("path" in args)) {
		return undefined;
	}
	if (typeof args.path !== "string" || !args.path) return undefined;
	try {
		const path = resolveToCwd(args.path, cwd);
		return { path, version: fileVersion(readFileForApproval(path)) };
	} catch {
		// As with a change preview, the tool handles unreadable and unsupported targets.
		return undefined;
	}
}

/** Called with the mutation queue held, immediately before using the approved arguments. */
export function verifyFileApproval(path: string, approval: FileApproval): void {
	try {
		if (path === approval.path && fileVersion(readFileForApproval(path)) === approval.version) return;
	} catch {
		// An unreadable or oversized target cannot be verified either.
	}
	throw new Error("The approved change was not applied: the file changed on disk since approval was requested.");
}

export class VersionedSaveConflict extends Error {}

export class VersionedSaveDirectoryPermission extends Error {}

const CHANGED = "The file changed on disk since it was opened.";

function verifyEditableVersion(bytes: Buffer | undefined, path: string, expected: string): void {
	if (!bytes || bytes.includes(0) || fileVersion(bytes) !== expected) throw new VersionedSaveConflict(CHANGED);
	try {
		decodeFileForEdit(bytes, path);
	} catch {
		throw new VersionedSaveConflict(CHANGED);
	}
}

async function fileSnapshot(path: string, expected: string, maxBytes: number) {
	try {
		const target = await realpath(path);
		const info = await stat(target);
		verifyEditableVersion(readFileForApproval(target, maxBytes), path, expected);
		return { target, info };
	} catch {
		throw new VersionedSaveConflict(CHANGED);
	}
}

/** An explicitly requested in-place save while holding the file mutation queue. */
export async function saveVersionedFileInPlace(
	path: string,
	bytes: Buffer,
	expected: string,
	maxBytes: number,
): Promise<void> {
	const target = await realpath(path).catch(() => undefined);
	if (!target || !(await stat(target).catch(() => undefined))?.isFile()) throw new VersionedSaveConflict(CHANGED);
	const handle = await open(target, constants.O_RDWR | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
	try {
		const info = await handle.stat();
		if (info.nlink !== 1)
			throw new VersionedSaveConflict("Safe save is unavailable for files with multiple hard links.");
		try {
			verifyEditableVersion(readBoundedFile(handle.fd, maxBytes), path, expected);
			const current = await stat(path);
			if (
				current.dev !== info.dev ||
				current.ino !== info.ino ||
				current.nlink !== 1 ||
				current.ctimeMs !== info.ctimeMs
			)
				throw new VersionedSaveConflict(CHANGED);
		} catch {
			throw new VersionedSaveConflict(CHANGED);
		}
		await handle.writeFile(bytes);
		await handle.truncate(bytes.length);
	} finally {
		await handle.close();
	}
}

function rethrowDirectoryPermission(error: unknown): never {
	if (error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")) {
		throw new VersionedSaveDirectoryPermission("Atomic save requires permission to modify the parent directory.", {
			cause: error,
		});
	}
	throw error;
}

/** Replace a complete file while the caller holds the file mutation queue. */
export async function saveVersionedFile(
	path: string,
	bytes: Buffer,
	expected: string,
	maxBytes: number,
): Promise<void> {
	const { target, info } = await fileSnapshot(path, expected, maxBytes);
	// Replacing an inode would update only one name of a hard-linked file.
	if (info.nlink !== 1)
		throw new VersionedSaveConflict("Safe save is unavailable for files with multiple hard links.");
	await access(target, constants.W_OK);
	const directory = await mkdtemp(join(dirname(target), ".nanopi-save-")).catch(rethrowDirectoryPermission);
	const replacement = join(directory, "content");
	const backup = join(directory, "original");
	let keepBackup = false;
	try {
		if (process.platform === "darwin" || process.platform === "freebsd") {
			// The native cp -p preserves ACLs. The source copy stays in the
			// private staging directory and is rewritten before publication.
			await copySavePermissions(["-p", target, replacement]);
			await writeFile(replacement, bytes);
		} else {
			await writeFile(replacement, bytes, { flag: "wx", mode: 0o600 });
			if (process.platform !== "win32") {
				// GNU cp's explicit mode preservation includes the access ACL.
				await copySavePermissions(["--attributes-only", "--preserve=mode,ownership", "--", target, replacement]);
			}
		}
		if (process.platform !== "win32") {
			const staged = await stat(replacement);
			if (staged.uid !== info.uid || staged.gid !== info.gid || staged.mode !== info.mode)
				throw new VersionedSaveConflict("Could not preserve the original file permissions.");
		}
		const current = await fileSnapshot(path, expected, maxBytes);
		if (
			current.target !== target ||
			current.info.dev !== info.dev ||
			current.info.ino !== info.ino ||
			current.info.nlink !== 1 ||
			current.info.mode !== info.mode ||
			current.info.uid !== info.uid ||
			current.info.gid !== info.gid ||
			current.info.ctimeMs !== info.ctimeMs
		)
			throw new VersionedSaveConflict(CHANGED);
		if (process.platform !== "win32") {
			await rename(replacement, target).catch(rethrowDirectoryPermission);
			return;
		}

		// Windows File.Replace preserves the destination's ACL and named streams.
		// Check the hash again in PowerShell to exclude the time spent starting it.
		const { shell, args } = getPowerShellConfig();
		try {
			await execFileAsync(
				shell,
				[
					...args,
					[
						"$ErrorActionPreference = 'Stop'",
						"if ((Get-FileHash -LiteralPath $env:NANOPI_SAVE_TARGET).Hash -ine $env:NANOPI_SAVE_VERSION) { exit 3 }",
						"[IO.File]::Replace($env:NANOPI_SAVE_REPLACEMENT, $env:NANOPI_SAVE_TARGET, $env:NANOPI_SAVE_BACKUP, $false)",
					].join("\n"),
				],
				{
					env: {
						...withoutSessionEnv(),
						NANOPI_SAVE_TARGET: target,
						NANOPI_SAVE_VERSION: expected,
						NANOPI_SAVE_REPLACEMENT: replacement,
						NANOPI_SAVE_BACKUP: backup,
					},
					windowsHide: true,
				},
			);
		} catch (error) {
			keepBackup = await lstat(backup).then(
				() => true,
				() => false,
			);
			if (keepBackup) {
				try {
					// Restore the original name only if nobody has created a replacement.
					await link(backup, target);
					keepBackup = false;
				} catch {
					throw new Error(`Could not replace the file. Its original bytes are available at ${backup}.`, {
						cause: error,
					});
				}
			}
			if (error instanceof Error && "code" in error && error.code === 3) throw new VersionedSaveConflict(CHANGED);
			throw error;
		}
	} finally {
		// A cleanup failure must not turn an already successful replace into a retry.
		await rm(keepBackup ? replacement : directory, { recursive: !keepBackup, force: true }).catch(() => {});
	}
}

async function copySavePermissions(args: string[]): Promise<void> {
	try {
		await execFileAsync("cp", args, { env: withoutSessionEnv() });
	} catch (error) {
		throw new VersionedSaveConflict("Could not preserve the original file permissions and ACL.", { cause: error });
	}
}
