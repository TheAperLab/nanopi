import { getKeybindings, setKittyProtocolActive } from "@nanopi/pi-tui";
import { describe, expect, test } from "vitest";
import { routeKey } from "../src/modules/ask-lite/state/key-router.ts";
import type { QuestionnaireRuntime, QuestionnaireState } from "../src/modules/ask-lite/state/state.ts";
import type { QuestionData } from "../src/modules/ask-lite/tool/types.ts";
import type { WrappingSelectItem } from "../src/modules/ask-lite/view/components/wrapping-select.ts";

/** PageUp/PageDown as the terminal sends them (xterm CSI 5~/6~). */
const PAGE_UP = "\u001b[5~";
const PAGE_DOWN = "\u001b[6~";
const UP = "\u001b[A";
const DOWN = "\u001b[B";

const items: WrappingSelectItem[] = Array.from({ length: 12 }, (_, index) => ({
	kind: "option",
	label: `option-${index}`,
}));

const question: QuestionData = {
	question: "pick one",
	header: "pick",
	options: items.map((item) => ({ label: item.label, description: "" })),
};

function state(optionIndex: number): QuestionnaireState {
	return {
		currentTab: 0,
		optionIndex,
		inputMode: false,
		notesVisible: false,
		chatFocused: false,
		answers: new Map(),
		multiSelectChecked: new Set(),
		notesByTab: new Map(),
		focusedOptionHasPreview: false,
		submitChoiceIndex: 0,
		notesDraft: "",
		collapsed: false,
	};
}

function runtime(visibleRows: number): QuestionnaireRuntime {
	return {
		keybindings: getKeybindings(),
		inputBuffer: "",
		questions: [question],
		isMulti: false,
		currentItem: items[0],
		items,
		visibleRows,
	};
}

describe("ask-lite option list paging", () => {
	test("PgUp/PgDn move by the visible window and wrap like the arrows do", () => {
		const rows = 5;
		expect(routeKey(PAGE_DOWN, state(0), runtime(rows))).toEqual({ kind: "nav", nextIndex: 5 });
		expect(routeKey(PAGE_DOWN, state(10), runtime(rows))).toEqual({ kind: "nav", nextIndex: 3 });
		expect(routeKey(PAGE_UP, state(0), runtime(rows))).toEqual({ kind: "nav", nextIndex: 7 });
	});

	test("Paging uses the mounted list height, not a fixed step", () => {
		// A short list (4 visible) pages by 4; the old router had no paging at all and the
		// arrows moved one row.
		expect(routeKey(PAGE_DOWN, state(0), runtime(4))).toEqual({ kind: "nav", nextIndex: 4 });
		expect(routeKey(UP, state(3), runtime(4))).toEqual({ kind: "nav", nextIndex: 2 });
		expect(routeKey(DOWN, state(3), runtime(4))).toEqual({ kind: "nav", nextIndex: 4 });
	});

	test("Paging out of the chat row lands in the option list", () => {
		const chat = { ...state(0), chatFocused: true };
		expect(routeKey(PAGE_DOWN, chat, runtime(5))).toEqual({ kind: "focus_options", optionIndex: 0 });
		expect(routeKey(PAGE_UP, chat, runtime(5))).toEqual({ kind: "focus_options", optionIndex: 11 });
	});
});

// Upstream rpiv-ask #287: CSI-u / Kitty keyboard protocol encodes plain keys
// as CSI sequences ("n" -> ESC[110u, Space -> ESC[32u). The router used to compare
// `data` literally, so Space and "n" stopped working under CSI-u terminals.
describe("ask-lite CSI-u key matching", () => {
	const CSI_U_N = "\u001b[110u";
	const CSI_U_SHIFT_N = "\u001b[110;2u";
	const CSI_U_SPACE = "\u001b[32u";

	function previewState(): QuestionnaireState {
		return { ...state(0), focusedOptionHasPreview: true };
	}

	function multiRuntime(): QuestionnaireRuntime {
		return {
			...runtime(5),
			currentItem: { kind: "option", label: "option-0" } as WrappingSelectItem,
			questions: [{ ...question, multiSelect: true }],
		};
	}

	test("Space toggles a multi-select option via CSI-u encoding", () => {
		setKittyProtocolActive(true);
		try {
			expect(routeKey(CSI_U_SPACE, state(0), multiRuntime())).toEqual({ kind: "toggle", index: 0 });
		} finally {
			setKittyProtocolActive(false);
		}
	});

	test("n enters notes on a previewable option via CSI-u encoding", () => {
		setKittyProtocolActive(true);
		try {
			expect(routeKey(CSI_U_N, previewState(), runtime(5))).toEqual({ kind: "notes_enter" });
		} finally {
			setKittyProtocolActive(false);
		}
	});

	test("plain Space and n still activate after the switch to matchesKey", () => {
		expect(routeKey(" ", state(0), multiRuntime())).toEqual({ kind: "toggle", index: 0 });
		expect(routeKey("n", previewState(), runtime(5))).toEqual({ kind: "notes_enter" });
	});

	test("shift+n is not treated as the notes key", () => {
		setKittyProtocolActive(true);
		try {
			expect(routeKey(CSI_U_SHIFT_N, previewState(), runtime(5))).not.toEqual({ kind: "notes_enter" });
		} finally {
			setKittyProtocolActive(false);
		}
	});
});
