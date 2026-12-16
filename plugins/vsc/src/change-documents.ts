import * as vscode from "vscode";
import { encodeChangeDocument, normalizeChangeDocumentBytes } from "./change-document-encoding.ts";

interface ChangeDocument {
	bytes: Uint8Array;
	readonly: boolean;
	mtime: number;
}

/** VS Code treats these like files for editing and saving, with all writes kept in memory. */
export class ChangeDocuments implements vscode.FileSystemProvider, vscode.Disposable {
	readonly #files = new Map<string, ChangeDocument>();
	readonly #changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile = this.#changes.event;

	add(uri: vscode.Uri, text: string, readonly: boolean): void {
		this.#files.set(uri.toString(), { bytes: encodeChangeDocument(text), readonly, mtime: Date.now() });
	}

	remove(uri: vscode.Uri): void {
		this.#files.delete(uri.toString());
	}

	#file(uri: vscode.Uri): ChangeDocument {
		const file = this.#files.get(uri.toString());
		if (!file) throw vscode.FileSystemError.FileNotFound(uri);
		return file;
	}

	stat(uri: vscode.Uri): vscode.FileStat {
		const { bytes, readonly, mtime } = this.#file(uri);
		return {
			type: vscode.FileType.File,
			permissions: readonly ? vscode.FilePermission.Readonly : undefined,
			ctime: 0,
			mtime,
			size: bytes.length,
		};
	}

	readFile(uri: vscode.Uri): Uint8Array {
		return this.#file(uri).bytes;
	}

	writeFile(uri: vscode.Uri, bytes: Uint8Array): void {
		const file = this.#file(uri);
		if (file.readonly) throw vscode.FileSystemError.NoPermissions(uri);
		const draft = normalizeChangeDocumentBytes(bytes);
		if (!draft) {
			throw vscode.FileSystemError.NoPermissions("NanoPi drafts must be saved as UTF-8.");
		}
		file.bytes = draft;
		file.mtime = Math.max(Date.now(), file.mtime + 1);
		this.#changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
	}

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => {});
	}

	readDirectory(): [string, vscode.FileType][] {
		return [];
	}

	createDirectory(uri: vscode.Uri): never {
		throw vscode.FileSystemError.NoPermissions(uri);
	}

	delete(uri: vscode.Uri): never {
		throw vscode.FileSystemError.NoPermissions(uri);
	}

	rename(uri: vscode.Uri): never {
		throw vscode.FileSystemError.NoPermissions(uri);
	}

	dispose(): void {
		this.#changes.dispose();
		this.#files.clear();
	}
}
