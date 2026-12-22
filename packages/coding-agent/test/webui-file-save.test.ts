import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileVersion, saveVersionedFile, saveVersionedFileInPlace } from "../src/core/tools/file-hash.ts";

vi.mock("node:fs/promises", { spy: true });

const dirs: string[] = [];
const original = Buffer.from("original\n");
const edited = Buffer.from("edited\n");
const canTestLinuxAcl =
	process.platform === "linux" &&
	["getfacl", "setfacl"].every((utility) => spawnSync(utility, ["--version"]).status === 0);

async function fixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "nanopi-webui-save-"));
	dirs.push(directory);
	const filename = join(directory, "example.txt");
	await fs.writeFile(filename, original, { mode: 0o640 });
	return { directory, filename, version: fileVersion(original)! };
}

afterEach(async () => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("versioned Web UI saves", () => {
	// PR #82: partially written staging data must never replace the original.
	it.each(process.platform === "linux" ? ["linux", "darwin"] : [process.platform])(
		"keeps the original and removes the temporary file after a short write (%s)",
		async (platform) => {
			const { directory, filename, version } = await fixture();
			if (platform !== process.platform)
				vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
			vi.mocked(fs.writeFile).mockImplementationOnce(async (path) => {
				const output = await fs.open(path as string, "w");
				try {
					await output.write("partial");
				} finally {
					await output.close();
				}
				throw new Error("disk full");
			});
			await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toThrow("disk full");
			expect(await fs.readFile(filename)).toEqual(original);
			expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		},
	);

	it.skipIf(process.platform === "win32")("replaces the symlink target and retains its permissions", async () => {
		const { directory, filename, version } = await fixture();
		const alias = join(directory, "alias.txt");
		await fs.chmod(filename, 0o640);
		await fs.symlink("example.txt", alias);
		await saveVersionedFile(alias, edited, version, 1024);
		expect(await fs.readlink(alias)).toBe("example.txt");
		expect(await fs.readFile(filename)).toEqual(edited);
		expect((await fs.stat(filename)).mode & 0o777).toBe(0o640);
	});

	it.skipIf(!canTestLinuxAcl)("preserves a named ACL entry when replacing a file", async () => {
		const { filename, version } = await fixture();
		const namedUser = process.getuid?.() === 12345 ? 12346 : 12345;
		execFileSync("setfacl", ["-m", `u:${namedUser}:r--`, filename]);
		const acl = () => execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" });
		const originalAcl = acl();
		expect(originalAcl).toContain(`user:${namedUser}:r--`);
		await saveVersionedFile(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(acl()).toBe(originalAcl);
	});

	it.skipIf(process.platform === "win32")(
		"preserves the original if its permission metadata cannot be copied",
		async () => {
			const { directory, filename, version } = await fixture();
			vi.stubEnv("PATH", directory);
			await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toThrow(
				/preserve the original file permissions/,
			);
			expect(await fs.readFile(filename)).toEqual(original);
			expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		},
	);

	it("preserves both names of a hard-linked file", async () => {
		const { directory, filename, version } = await fixture();
		const alias = join(directory, "alias.txt");
		await fs.link(filename, alias);
		await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toThrow(/multiple hard links/);
		await expect(saveVersionedFileInPlace(filename, edited, version, 1024)).rejects.toThrow(/multiple hard links/);
		expect(await fs.readFile(filename)).toEqual(original);
		expect(await fs.readFile(alias)).toEqual(original);
	});

	it("does not open a stale in-place save for truncation", async () => {
		const { filename, version } = await fixture();
		await fs.writeFile(filename, "newer content");
		await expect(saveVersionedFileInPlace(filename, edited, version, 1024)).rejects.toThrow(/changed on disk/);
		expect(await fs.readFile(filename, "utf8")).toBe("newer content");
	});

	it.skipIf(!canTestLinuxAcl)("preserves the file identity and ACL on an in-place save", async () => {
		const { filename, version } = await fixture();
		const namedUser = process.getuid?.() === 12345 ? 12346 : 12345;
		execFileSync("setfacl", ["-m", `u:${namedUser}:r--`, filename]);
		const before = await fs.stat(filename);
		const originalAcl = execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" });
		await saveVersionedFileInPlace(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(await fs.stat(filename)).toMatchObject({ dev: before.dev, ino: before.ino });
		expect(execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" })).toBe(originalAcl);
	});
});
