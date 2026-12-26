import { stripVTControlCharacters } from "node:util";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "@nanopi/pi-tui";
import { expect, it, vi } from "vitest";
import { initTheme, theme } from "../src/modes/interactive/theme/theme.ts";
import { TodoListComponent } from "../src/modules/todo-lite/src/component.ts";

it("uses the configured cancel key for both the Todos view and its hint", () => {
	initTheme();
	const original = getKeybindings();
	const bindings = new KeybindingsManager(TUI_KEYBINDINGS);
	const close = vi.fn();
	const todos = new TodoListComponent([], theme, close);
	setKeybindings(bindings);
	try {
		expect(stripVTControlCharacters(todos.render(80).join("\n"))).toContain("Press escape/ctrl+c to close");
		bindings.setUserBindings({ "tui.select.cancel": "q" });
		expect(stripVTControlCharacters(todos.render(80).join("\n"))).toContain("Press q to close");
		todos.handleInput("\x1b");
		todos.handleInput("\x03");
		expect(close).not.toHaveBeenCalled();
		todos.handleInput("q");
		expect(close).toHaveBeenCalledOnce();
	} finally {
		setKeybindings(original);
	}
});
