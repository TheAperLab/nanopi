import * as childProcess from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fileVersion, saveVersionedFile, saveVersionedFileInPlace } from "../src/core/tools/file-hash.ts";
import { withFileMutationQueue } from "../src/core/tools/file-mutation-queue.ts";

vi.mock("node:fs/promises", { spy: true });

const exec = vi.hoisted(() =>
	vi.fn<
		(
			program: string,
			args: readonly string[],
			options: childProcess.ExecFileOptions,
		) => Promise<{
			stdout: string;
			stderr: string;
		}>
	>(),
);

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof childProcess>();
	const promisifyCustom = Symbol.for("nodejs.util.promisify.custom");
	exec.mockImplementation(Reflect.get(original.execFile, promisifyCustom));
	return { ...original, execFile: Object.assign(vi.fn(original.execFile), { [promisifyCustom]: exec }) };
});

const runExec = exec.getMockImplementation()!;
const dirs: string[] = [];
const original = Buffer.from("original\n");
const edited = Buffer.from("edited\n");
const canTestLinuxAcl =
	process.platform === "linux" &&
	["getfacl", "setfacl"].every((utility) => childProcess.spawnSync(utility, ["--version"]).status === 0);
const canTestLinuxXattrs =
	process.platform === "linux" && childProcess.spawnSync("python3", ["--version"]).status === 0;

async function fixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "nanopi-webui-save-"));
	dirs.push(directory);
	const filename = join(directory, "example.txt");
	await fs.writeFile(filename, original, { mode: 0o640 });
	return { directory, filename, version: fileVersion(original)! };
}

afterEach(async () => {
	vi.restoreAllMocks();
	exec.mockReset().mockImplementation(runExec);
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
		childProcess.execFileSync("setfacl", ["-m", `u:${namedUser}:r--`, filename]);
		const acl = () => childProcess.execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" });
		const originalAcl = acl();
		expect(originalAcl).toContain(`user:${namedUser}:r--`);
		await saveVersionedFile(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(acl()).toBe(originalAcl);
	});

	it.skipIf(!canTestLinuxXattrs)("preserves binary extended attributes when replacing a file", async () => {
		const { filename, version } = await fixture();
		const name = "user.Beagle.nanopi-test";
		const value = Buffer.from([0, 0xff, 0x0a]);
		childProcess.execFileSync("python3", [
			"-c",
			"import os,sys; os.setxattr(sys.argv[1], sys.argv[2], bytes.fromhex(sys.argv[3]))",
			filename,
			name,
			value.toString("hex"),
		]);
		await saveVersionedFile(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(
			childProcess.execFileSync("python3", [
				"-c",
				"import os,sys; sys.stdout.buffer.write(os.getxattr(sys.argv[1], sys.argv[2]))",
				filename,
				name,
			]),
		).toEqual(value);
	});

	it.skipIf(process.platform !== "linux")(
		"keeps the original if its extended attributes cannot be copied",
		async () => {
			const { directory, filename, version } = await fixture();
			await exec.withImplementation(
				async (program, args, options) => {
					if (program === "python3") throw new Error("copying the extended attribute is not permitted");
					return runExec(program, args, options);
				},
				async () => {
					await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toThrow(
						"could not preserve the original extended file attributes",
					);
				},
			);
			expect(await fs.readFile(filename)).toEqual(original);
			expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		},
	);

	it.skipIf(process.platform !== "linux")("offers explicit in-place save if Python 3 is missing", async () => {
		const { directory, filename, version } = await fixture();
		const before = await fs.stat(filename);
		exec.mockImplementation(async (program, args, options) => {
			if (program === "python3") throw Object.assign(new Error("missing Python"), { code: "ENOENT" });
			return runExec(program, args, options);
		});

		await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toMatchObject({
			code: "save_python_unavailable",
		});
		expect(await fs.readFile(filename)).toEqual(original);
		expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		await saveVersionedFileInPlace(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(await fs.stat(filename)).toMatchObject({ ino: before.ino });
	});

	it.skipIf(process.platform === "win32")(
		"preserves the original if its permission metadata cannot be copied",
		async () => {
			const { directory, filename, version } = await fixture();
			await exec.withImplementation(
				async (file, args, options) => {
					if (file === "stat") return { stdout: "system_u:object_r:user_tmp_t:s0\n", stderr: "" };
					if (file === "cp") throw new Error("cp unavailable");
					return runExec(file, args, options);
				},
				async () => {
					await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toThrow(
						/preserve the original file permissions/,
					);
				},
			);
			expect(await fs.readFile(filename)).toEqual(original);
			expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		},
	);

	it("refuses to split hard links and updates the original inode only on explicit in-place save", async () => {
		const { directory, filename, version } = await fixture();
		const alias = join(directory, "alias.txt");
		await fs.link(filename, alias);
		const before = await fs.stat(filename);
		await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toMatchObject({
			code: "save_hard_links",
		});
		expect(await fs.readFile(filename)).toEqual(original);
		expect(await fs.readFile(alias)).toEqual(original);
		await withFileMutationQueue(alias, (identity) =>
			saveVersionedFileInPlace(alias, edited, version, 1024, identity),
		);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(await fs.readFile(alias)).toEqual(edited);
		expect(await fs.stat(filename)).toMatchObject({ dev: before.dev, ino: before.ino, nlink: 2 });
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
		childProcess.execFileSync("setfacl", ["-m", `u:${namedUser}:r--`, filename]);
		const before = await fs.stat(filename);
		const originalAcl = childProcess.execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" });
		await saveVersionedFileInPlace(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
		expect(await fs.stat(filename)).toMatchObject({ dev: before.dev, ino: before.ino });
		expect(childProcess.execFileSync("getfacl", ["-cnp", filename], { encoding: "utf8" })).toBe(originalAcl);
	});
});

describe.skipIf(process.platform !== "linux")("SELinux labels on versioned saves", () => {
	const originalLabel = "system_u:object_r:project_t:s0";
	const defaultLabel = "system_u:object_r:user_tmp_t:s0";

	it("copies permissions without relabeling a staging file that already matches", async () => {
		const { filename, version } = await fixture();
		exec.mockImplementation(async (program, args, options) => {
			if (program === "stat") return { stdout: originalLabel, stderr: "" };
			if (program === "cp") expect(args).toContain("--preserve=mode,ownership");
			return runExec(program, args, options);
		});
		await saveVersionedFile(filename, edited, version, 1024);
		expect(await fs.readFile(filename)).toEqual(edited);
	});

	// PR #87: simulate real SELinux command outcomes without requiring a labelled CI filesystem.
	it.each(["preserved", "copy denied", "different label", "unknown label", "introduced label", "source relabeled"])(
		"checks the staged label before publishing (%s)",
		async (outcome) => {
			const { directory, filename, version } = await fixture();
			const run = exec.getMockImplementation()!;
			let contextCopied = false;
			await exec.withImplementation(
				async (program, args, options) => {
					if (program === "stat") {
						expect(args.slice(0, 2)).toEqual(["--format=%C", "--"]);
						expect(options.env?.LC_ALL).toBe("C");
						if (args[2] === filename) {
							if (outcome === "unknown label" || outcome === "introduced label") {
								throw Object.assign(new Error("stat failed"), {
									code: 1,
									stdout: "?\n",
									stderr:
										outcome === "unknown label" ? "stat: Permission denied" : "stat: No data available\n",
								});
							}
							return {
								stdout: contextCopied && outcome === "source relabeled" ? defaultLabel : originalLabel,
								stderr: "",
							};
						}
						const matchesOriginal = contextCopied && outcome !== "different label";
						return { stdout: matchesOriginal ? originalLabel : defaultLabel, stderr: "" };
					}
					if (program === "cp") {
						const preserve = outcome === "introduced label" ? "mode,ownership" : "mode,ownership,context";
						expect(args).toContain(`--preserve=${preserve}`);
						if (outcome === "copy denied") throw new Error("cannot set SELinux context");
						contextCopied = preserve.endsWith(",context");
						return run(
							program,
							args.map((arg) => arg.replace(/,context$/, "")),
							options,
						);
					}
					return run(program, args, options);
				},
				async () => {
					if (outcome === "preserved") await saveVersionedFile(filename, edited, version, 1024);
					else
						await expect(saveVersionedFile(filename, edited, version, 1024)).rejects.toMatchObject({
							code: "save_selinux_context",
						});
				},
			);
			expect(await fs.readFile(filename)).toEqual(outcome === "preserved" ? edited : original);
			expect(await fs.readdir(directory)).toEqual(["example.txt"]);
		},
	);
});
