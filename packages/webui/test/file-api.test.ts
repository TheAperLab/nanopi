import { afterEach, expect, it, vi } from "vitest";
import { readFile, writeFile } from "@/lib/api";

afterEach(() => vi.unstubAllGlobals());

it("sends the read version on save and returns the replacement version", async () => {
	const path = "/workspace/test.txt";
	const saved = { path, size: 4, version: "second", truncated: false };
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(Response.json({ path, content: "old", size: 3, version: "first" }))
		.mockResolvedValueOnce(Response.json(saved));
	vi.stubGlobal("fetch", fetch);

	const file = await readFile(path);
	expect(file.version).toBe("first");
	await expect(writeFile(file.path, "next", file.version ?? "")).resolves.toEqual(saved);
	expect(fetch).toHaveBeenLastCalledWith(
		"/fs/write",
		expect.objectContaining({ body: JSON.stringify({ path, content: "next", expected_version: "first" }) }),
	);
});

it("surfaces a version conflict without retrying as an unversioned write", async () => {
	const fetch = vi.fn().mockResolvedValue(Response.json({ error: "The file changed on disk." }, { status: 409 }));
	vi.stubGlobal("fetch", fetch);

	await expect(writeFile("/workspace/test.txt", "draft", "stale")).rejects.toMatchObject({ status: 409 });
	expect(fetch).toHaveBeenCalledOnce();
});

it.each([
	{ status: 403, code: "save_parent_directory_permission" },
	{ status: 409, code: "save_selinux_context" },
	{ status: 409, code: "save_hard_links" },
	{ status: 409, code: "save_python_unavailable" },
])("reports $code and sends the version again on explicit in-place save", async ({ status, code }) => {
	const path = "/workspace/test.txt";
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(
			Response.json({ error: "Atomic save refused", code }, { status }),
		)
		.mockResolvedValueOnce(Response.json({ error: "The file changed on disk." }, { status: 409 }));
	vi.stubGlobal("fetch", fetch);

	await expect(writeFile(path, "draft", "before")).rejects.toMatchObject({
		status,
		code,
	});
	expect(fetch).toHaveBeenCalledOnce();
	await expect(writeFile(path, "draft", "before", "in_place")).rejects.toMatchObject({ status: 409 });
	expect(fetch).toHaveBeenLastCalledWith(
		"/fs/write",
		expect.objectContaining({ body: JSON.stringify({ path, content: "draft", expected_version: "before", save_mode: "in_place" }) }),
	);
});
