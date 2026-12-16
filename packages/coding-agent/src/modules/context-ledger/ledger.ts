/**
 * The session ledger: durable constraints, preferences, and corrections.
 *
 * A compaction summary is a lossy rewrite. Instructions meant to hold for the whole session
 * ("use pnpm", "reply in Chinese", "no, the field is X") must not depend on surviving that
 * rewrite. The ledger keeps them as append-only custom entries, which the summarizer never
 * sees and recall numbering never counts, and projects them into a system section on every
 * request.
 *
 * Entries are never edited in place. A change of mind is a new `correction` entry: the newest
 * statement wins when two conflict, and the fold keeps every entry so the model can see how
 * the instruction evolved.
 */

import { countTextTokens } from "@nanopi/pi-ai/module-surface";
import type { CustomEntry, SessionEntry } from "../../core/session-store.ts";

export const LEDGER_CUSTOM_TYPE = "context-ledger";
export const LEDGER_SECTION_NAME = "context_ledger";

/** Keep the injected section small; a session with hundreds of notes must not crowd out work. */
export const MAX_LEDGER_INJECT_TOKENS = 2_000;

export const LEDGER_KINDS = ["constraint", "preference", "correction"] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];

export interface LedgerEntryData {
	kind: LedgerKind;
	text: string;
}

export interface LedgerItem {
	id: string;
	kind: LedgerKind;
	text: string;
}

/** Narrow a raw session entry to a well-formed ledger entry. Malformed JSON is ignored. */
export function isLedgerEntry(entry: SessionEntry): entry is CustomEntry<LedgerEntryData> {
	if (entry.type !== "custom" || entry.customType !== LEDGER_CUSTOM_TYPE) return false;
	const data = entry.data;
	if (!data || typeof data !== "object") return false;
	const kind = (data as { kind?: unknown }).kind;
	const text = (data as { text?: unknown }).text;
	return typeof text === "string" && LEDGER_KINDS.some((candidate) => candidate === kind);
}

/** Fold the branch's ledger entries in path order. Only well-formed entries contribute. */
export function readLedger(entries: readonly SessionEntry[]): LedgerItem[] {
	const items: LedgerItem[] = [];
	for (const entry of entries) {
		const data = isLedgerEntry(entry) ? entry.data : undefined;
		if (!data) continue;
		const text = data.text.trim();
		if (!text) continue;
		items.push({ id: entry.id, kind: data.kind, text });
	}
	return items;
}

const KIND_LABEL: Record<LedgerKind, string> = {
	constraint: "Constraint",
	preference: "Preference",
	correction: "Correction",
};

const LEDGER_HEADER =
	"Durable instructions for this session. They survive context compaction and apply to every future turn. " +
	"Follow them unless the user changes them; a later Correction overrides an earlier statement.";

function ledgerLine(item: LedgerEntryData): string {
	return `- [${KIND_LABEL[item.kind]}] ${item.text}`;
}

function fitsLedgerSection(body: string): boolean {
	return countTextTokens(`${LEDGER_HEADER}\n${body}`) <= MAX_LEDGER_INJECT_TOKENS;
}

export function fitsLedgerEntry(item: LedgerEntryData): boolean {
	return fitsLedgerSection(ledgerLine(item));
}

/**
 * Render durable instructions into a system section. If the ledger outgrows the token budget
 * the newest entries win: a recent correction is more load-bearing than an old preference,
 * and dropping the correction is the failure mode that matters. An oversized entry already
 * on disk can be skipped so smaller entries still reach the model.
 */
export function renderLedgerSection(items: readonly LedgerItem[]): string {
	if (items.length === 0) return `${LEDGER_HEADER}\n(none recorded yet)`;

	let selected = "";
	for (let i = items.length - 1; i >= 0; i--) {
		const line = ledgerLine(items[i]);
		const next = selected ? `${line}\n${selected}` : line;
		if (fitsLedgerSection(next)) {
			selected = next;
		} else if (selected && fitsLedgerSection(line)) {
			break;
		}
	}
	return `${LEDGER_HEADER}\n${selected || "(no entries fit within the ledger budget)"}`;
}
