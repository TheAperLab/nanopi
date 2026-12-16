import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PermissionCard } from "../src/components/permission-card";
import type { ChangePreview } from "../src/lib/api";
import type { PendingPermission } from "../src/lib/use-chat";

// Issue #1124: an `edit`/`write` approval shows the change the daemon would
// make, so the user approves a diff instead of a replacement argument.

function pending(change?: ChangePreview): PendingPermission {
	return {
		sessionId: "s1",
		requestId: 1,
		toolName: "edit",
		reason: "edit note.txt",
		arguments: { path: "note.txt", edits: [{ oldText: "beta", newText: "gamma" }] },
		change,
		explainable: true,
	};
}

const change: ChangePreview = {
	path: "note.txt",
	patch: "--- note.txt\n+++ note.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+gamma\n",
	additions: 1,
	deletions: 1,
	created: false,
	truncated: false,
};

describe("PermissionCard", () => {
	it("renders the diff and labels the approve button as approving the change", () => {
		const html = renderToStaticMarkup(createElement(PermissionCard, { pending: pending(change), onAnswer: () => {} }));
		expect(html).toContain("note.txt");
		expect(html).toContain("-beta");
		expect(html).toContain("+gamma");
		expect(html).toContain("+1");
		expect(html).toContain("-1");
		// The raw arguments do not stand in for the change when the diff is there.
		expect(html).not.toContain("oldText");
	});

	it("does not claim the file changed before the approval", () => {
		const html = renderToStaticMarkup(createElement(PermissionCard, { pending: pending(change), onAnswer: () => {} }));
		expect(html).toContain("文件还没有改动");
	});

	it("names the approve button in the hint rather than a button the card does not have", () => {
		const html = renderToStaticMarkup(createElement(PermissionCard, { pending: pending(change), onAnswer: () => {} }));
		// The card with a diff has "批准更改", not "只允许这一次".
		expect(html).toContain("批准更改");
		expect(html).not.toContain("只允许这一次");

		const explaining = renderToStaticMarkup(
			createElement(PermissionCard, { pending: { ...pending(change), explaining: true }, onAnswer: () => {} }),
		);
		expect(explaining).toContain("批准更改");
		expect(explaining).not.toContain("只允许这一次");
	});

	it("colors content lines whose text looks like a file header", () => {
		// `++i;` renders as `+++i;` and `-- note` as `--- note`; only the patch's
		// first two lines are headers, so these are still a change.
		const patch = "--- note.txt\n+++ note.txt\n@@ -1,1 +1,1 @@\n--- note\n+++i;\n";
		const html = renderToStaticMarkup(
			createElement(PermissionCard, { pending: pending({ ...change, patch }), onAnswer: () => {} }),
		);
		expect(html).toContain('text-success">+++i;');
		expect(html).toContain('text-destructive">--- note');
	});

	it("marks a created file and a cut patch", () => {
		const html = renderToStaticMarkup(
			createElement(PermissionCard, {
				pending: pending({ ...change, created: true, truncated: true }),
				onAnswer: () => {},
			}),
		);
		expect(html).toContain("新文件");
		expect(html).toContain("只显示了前面一部分");
	});

	// Issue #1125: hosted in an editor's webview, the card offers to open the
	// pending change in that editor's diff view. A browser tab has no parent
	// window to answer, so the button is not there and the card is unchanged.
	it("offers the editor diff view only when the page is inside a frame", () => {
		const browser = renderToStaticMarkup(createElement(PermissionCard, { pending: pending(change), onAnswer: () => {} }));
		expect(browser).not.toContain("在编辑器中查看");

		const parent = { postMessage: () => {} };
		const globals = globalThis as { window?: unknown };
		const previous = globals.window;
		globals.window = { parent };
		try {
			const embedded = renderToStaticMarkup(
				createElement(PermissionCard, { pending: pending(change), onAnswer: () => {} }),
			);
			expect(embedded).toContain("在编辑器中查看");
		} finally {
			globals.window = previous;
		}
	});

	it("falls back to the arguments for a call with no change preview", () => {
		const html = renderToStaticMarkup(
			createElement(PermissionCard, { pending: { ...pending(undefined), toolName: "bash" }, onAnswer: () => {} }),
		);
		expect(html).toContain("oldText");
		expect(html).toContain("需要确认");
	});
});
