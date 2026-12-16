import { describe, expect, it } from "vitest";
import { contextSegmentWidths, formatTokens } from "@/lib/utils";

// Issue #939: the context meter has to agree with its printed numbers. A
// zero-total meter (before the first reply) must draw nothing rather than
// dividing by zero.
describe("context meter", () => {
	it("sizes segments as a share of the whole bar", () => {
		const widths = contextSegmentWidths([{ tokens: 1 }, { tokens: 3 }]);
		expect(widths).toEqual([25, 75]);
	});

	it("draws nothing when no segment has tokens", () => {
		expect(contextSegmentWidths([{ tokens: 0 }, { tokens: 0 }])).toEqual([0, 0]);
	});

	it("uses the same token shorthand as the usage readout", () => {
		expect(formatTokens(167_000)).toBe("167k");
		expect(formatTokens(5_900_000)).toBe("5.9M");
	});
});
