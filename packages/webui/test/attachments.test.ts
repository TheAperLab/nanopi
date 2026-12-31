import { deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DraftAttachments, kindOf, promptWithAttachments, readAttachments } from "@/lib/attachments";

/** A File stand-in: the parser only reads `name`, `type`, `size`, and the bytes. */
function fakeFile(name: string, type: string, bytes: Uint8Array): File {
	return {
		name,
		type,
		size: bytes.length,
		arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	} as unknown as File;
}

const encoder = new TextEncoder();

/** Minimal zip writer: stored entries only, which is enough to exercise the directory parse. */
function zip(files: Record<string, string>): Uint8Array {
	const chunks: Uint8Array[] = [];
	const directory: Uint8Array[] = [];
	let offset = 0;
	for (const [name, body] of Object.entries(files)) {
		const nameBytes = encoder.encode(name);
		const data = encoder.encode(body);
		const local = new Uint8Array(30 + nameBytes.length + data.length);
		const view = new DataView(local.buffer);
		view.setUint32(0, 0x04034b50, true);
		view.setUint16(26, nameBytes.length, true);
		view.setUint32(18, data.length, true);
		local.set(nameBytes, 30);
		local.set(data, 30 + nameBytes.length);
		chunks.push(local);

		const entry = new Uint8Array(46 + nameBytes.length);
		const entryView = new DataView(entry.buffer);
		entryView.setUint32(0, 0x02014b50, true);
		entryView.setUint16(10, 0, true);
		entryView.setUint32(20, data.length, true);
		entryView.setUint16(28, nameBytes.length, true);
		entryView.setUint32(42, offset, true);
		entry.set(nameBytes, 46);
		directory.push(entry);

		offset += local.length;
	}
	const body = chunks.reduce((total, chunk) => total + chunk.length, 0);
	const central = directory.reduce((total, chunk) => total + chunk.length, 0);
	const eocd = new Uint8Array(22);
	const eocdView = new DataView(eocd.buffer);
	eocdView.setUint32(0, 0x06054b50, true);
	eocdView.setUint16(8, directory.length, true);
	eocdView.setUint16(10, directory.length, true);
	eocdView.setUint32(12, central, true);
	eocdView.setUint32(16, body, true);

	const out = new Uint8Array(body + central + eocd.length);
	let cursor = 0;
	for (const chunk of [...chunks, ...directory, eocd]) {
		out.set(chunk, cursor);
		cursor += chunk.length;
	}
	return out;
}

describe("attachment kinds", () => {
	it("goes by extension when the browser sends no useful type", () => {
		// A .csv from a file manager arrives as application/octet-stream; the name
		// is the only thing that still says what it is.
		expect(kindOf({ name: "rows.csv", type: "application/octet-stream" })).toBe("text");
		expect(kindOf({ name: "notes.md", type: "" })).toBe("text");
		expect(kindOf({ name: "report.pdf", type: "" })).toBe("pdf");
		expect(kindOf({ name: "spec.docx", type: "" })).toBe("docx");
		expect(kindOf({ name: "sheet.xlsx", type: "" })).toBe("xlsx");
		expect(kindOf({ name: "shot.png", type: "image/png" })).toBe("image");
		expect(kindOf({ name: "archive.zip", type: "application/zip" })).toBe("unsupported");
	});
});

describe("readAttachments", () => {
	it("keeps complete characters at the text limit", async () => {
		const prefix = "a".repeat(59_999);
		const file = fakeFile("a.txt", "text/plain", encoder.encode(prefix + "𠀀"));
		const draft = await readAttachments([file], 0);
		expect(draft.files[0]).toMatchObject({ text: prefix, truncated: true });
	});

	it("preserves manual DOCX line breaks", async () => {
		const docx = zip({
			"word/document.xml": '<w:p><w:r><w:t>12</w:t><w:br/><w:t>34</w:t><w:br w:type="page"/><w:t>56</w:t></w:r></w:p>',
		});
		const draft = await readAttachments([fakeFile("a.docx", "", docx)], 0);
		expect(draft.files[0]?.text).toBe("12\n34\n56");
	});

	it("extracts plain and deflated PDF streams in order", async () => {
		const plain = "BT (hello) Tj ET";
		const compressed = deflateSync("BT (world) Tj ET");
		const bytes = Buffer.concat([
			Buffer.from(`%PDF-1.4\n1 0 obj\n<< /Length ${plain.length} >>\nstream\n${plain}\nendstream\nendobj\n`),
			Buffer.from(`2 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`),
			compressed,
			Buffer.from("\nendstream\nendobj\n%%EOF"),
		]);
		const draft = await readAttachments([fakeFile("a.pdf", "application/pdf", bytes)], 0);
		expect(draft.files[0]?.text).toBe("hello\nworld");
	});

	it("extracts docx paragraphs", async () => {
		const docx = zip({
			"word/document.xml":
				'<w:document><w:body><w:p><w:r><w:t>Hello</w:t></w:r><w:r><w:t xml:space="preserve"> world</w:t></w:r></w:p><w:p><w:r><w:t>second</w:t></w:r></w:p></w:body></w:document>',
		});
		const draft = await readAttachments([fakeFile("a.docx", "", docx)], 0);
		expect(draft.problems).toEqual([]);
		expect(draft.files[0]).toMatchObject({ name: "a.docx", kind: "docx" });
		expect(draft.files[0]?.text).toBe("Hello world\n\nsecond");
	});

	it("extracts xlsx cells row by row", async () => {
		const xlsx = zip({
			"xl/sharedStrings.xml": "<sst><si><t>Name</t></si><si><t>Alice</t></si></sst>",
			"xl/worksheets/sheet1.xml":
				'<worksheet><sheetData><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c></row><row><c><v>42</v></c></row></sheetData></worksheet>',
		});
		const draft = await readAttachments([fakeFile("a.xlsx", "", xlsx)], 0);
		expect(draft.problems).toEqual([]);
		expect(draft.files[0]?.text).toBe("# sheet1.xml\nName\tAlice\n42");
	});

	it("keeps omitted columns and self-closing XLSX cells aligned", async () => {
		const xlsx = zip({
			"xl/sharedStrings.xml": "<sst><si><t>Alice</t></si></sst>",
			"xl/worksheets/sheet1.xml":
				'<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1"><v>17</v></c></row>' +
				'<row r="2"><c r="B2" t="inlineStr"><is><t>Bob</t></is></c><c r="C2"/><c r="D2"><v>23</v></c></row>' +
				'<row r="3"><c r="Z3"><v>26</v></c><c r="AA3"><v>27</v></c></row></sheetData></worksheet>',
		});
		const draft = await readAttachments([fakeFile("sparse.xlsx", "", xlsx)], 0);
		expect(draft.problems).toEqual([]);
		expect(draft.files[0]?.text).toBe(`# sheet1.xml\nAlice\t\t17\n\tBob\t\t23\n${"\t".repeat(25)}26\t27`);
	});

	it("clips extracted XLSX text when sparse rows cross the attachment budget", async () => {
		const rows = Array.from({ length: 5 }, (_, index) => {
			const n = index + 1;
			return `<row r="${n}"><c r="XFD${n}"><v>${n}</v></c></row>`;
		}).join("");
		const xlsx = zip({ "xl/worksheets/sheet1.xml": `<worksheet><sheetData>${rows}</sheetData></worksheet>` });
		const draft = await readAttachments([fakeFile("wide.xlsx", "", xlsx)], 0);
		expect(draft.files[0]?.truncated).toBe(true);
		expect(draft.files[0]?.text).toHaveLength(60_000);
	});

	it("skips widely formatted blank XLSX rows without expanding their columns", async () => {
		const rows = Array.from({ length: 12_000 }, (_, index) => {
			const n = index + 1;
			return `<row r="${n}"><c r="XFD${n}" s="1"/></row>`;
		}).join("");
		const xlsx = zip({
			"xl/worksheets/sheet1.xml":
				`<worksheet><sheetData>${rows}<row r="12001"><c r="A12001"><v>42</v></c></row></sheetData></worksheet>`,
		});
		const start = performance.now();
		const draft = await readAttachments([fakeFile("formatted.xlsx", "", xlsx)], 0);
		expect(draft.files[0]).toMatchObject({ text: "# sheet1.xml\n42", truncated: false });
		// The rows contain one cell each. Allocating all 16,383 missing cells
		// for every row would make a small sheet perform over 190 million inserts.
		expect(performance.now() - start).toBeLessThan(1_500);
	});

	it("reports a scan instead of sending an empty PDF", async () => {
		// A PDF with no text operators is a picture of a page. Sending it as an
		// empty attachment would look like the model ignored the file.
		const pdf = encoder.encode("%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer\n<<>>\n%%EOF\n");
		const draft = await readAttachments([fakeFile("scan.pdf", "application/pdf", pdf)], 0);
		expect(draft.files).toEqual([]);
		expect(draft.problems[0]).toContain("scan.pdf");
	});

	it("keeps images and text apart in one pick", async () => {
		const draft = await readAttachments(
			[
				fakeFile("notes.txt", "text/plain", encoder.encode("hello")),
				fakeFile("bad.zip", "application/zip", encoder.encode("PK")),
			],
			0,
		);
		expect(draft.files).toHaveLength(1);
		expect(draft.problems).toHaveLength(1);
		expect(draft.problems[0]).toContain("bad.zip");
	});
});

describe("promptWithAttachments", () => {
	it("quotes each file so the model can tell it from the request", () => {
		const prompt = promptWithAttachments("summarise this", [
			{ name: "a.md", kind: "text", text: "# title" },
		]);
		expect(prompt.startsWith("summarise this")).toBe(true);
		expect(prompt).toContain("````a.md");
		expect(prompt).toContain("# title");
	});

	it("leaves a message without attachments untouched", () => {
		expect(promptWithAttachments("hi", [])).toBe("hi");
	});
});

it("keeps pending attachment batches on the draft that started them", async () => {
	const source = new DraftAttachments();
	const destination = new DraftAttachments();
	const bytes = Promise.withResolvers<ArrayBuffer>();
	const slowFile = fakeFile("slow.txt", "text/plain", encoder.encode("source"));
	slowFile.arrayBuffer = () => bytes.promise;
	const first = source.append([slowFile]);
	const second = source.append([fakeFile("second.txt", "text/plain", encoder.encode("follow-up"))]);
	await destination.append([fakeFile("restored.txt", "text/plain", encoder.encode("destination"))]);
	expect(source.reading).toBe(true);
	expect(source.files).toEqual([]);

	bytes.resolve(encoder.encode("source").buffer);
	await Promise.all([first, second]);
	expect(source.reading).toBe(false);
	expect(source.files.map((file) => file.name)).toEqual(["slow.txt", "second.txt"]);
	expect(destination.files.map((file) => file.name)).toEqual(["restored.txt"]);
});

it("holds rejection messages on a draft until it is visible again", async () => {
	const draft = new DraftAttachments();
	const first = await draft.append([fakeFile("bad.zip", "application/zip", encoder.encode("PK"))]);
	const second = await draft.append([
		fakeFile("scan.pdf", "application/pdf", encoder.encode("%PDF-1.4\n1 0 obj\n<< >>\nendobj\ntrailer\n<<>>\n%%EOF\n")),
	]);
	draft.deferProblems(first);
	draft.deferProblems(second);
	expect(first).toHaveLength(1);
	expect(second).toHaveLength(1);
	expect(draft.takeProblems()).toEqual([...first, ...second]);
	expect(draft.takeProblems()).toEqual([]);
});
