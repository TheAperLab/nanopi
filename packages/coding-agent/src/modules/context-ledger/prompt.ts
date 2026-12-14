/** Parsing and display helpers for the /ledger command. */

import type { LedgerItem, LedgerKind } from "./ledger.ts";
import { LEDGER_KINDS } from "./ledger.ts";

/** Parse `/ledger add <kind> <text>`, or return undefined for anything else. */
export function isLedgerAddCommand(command: string): { kind: LedgerKind; text: string } | undefined {
	const match = /^add\s+(\S+)\s+([\s\S]+)$/.exec(command);
	if (!match) return undefined;
	const kind = match[1].toLowerCase();
	if (!LEDGER_KINDS.some((candidate) => candidate === kind)) return undefined;
	const text = match[2].trim();
	return text ? { kind: kind as LedgerKind, text } : undefined;
}

/** One line per ledger entry, oldest first, for /ledger list. */
export function formatLedgerItems(items: readonly LedgerItem[]): string[] {
	if (items.length === 0) return ["(empty)"];
	return items.map((item, index) => `${index + 1}. [${item.kind}] ${item.text}`);
}
