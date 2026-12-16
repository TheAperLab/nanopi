import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PlanCard } from "../src/components/plan-card";
import type { PlanItem } from "../src/lib/api";

const completed: PlanItem = { id: 1, text: "Read the plan", status: "completed" };
const lastStep = { id: 2, text: "Run the checks" };

function renderPlan(status: PlanItem["status"], streaming: boolean): string {
	return renderToStaticMarkup(createElement(PlanCard, { items: [completed, { ...lastStep, status }], streaming }));
}

describe("PlanCard", () => {
	it.each(["completed", "cancelled"] as const)("hides the card when the last step is %s", (status) => {
		expect(renderPlan(status, true)).toBe("");
		expect(renderPlan(status, false)).toBe("");
	});

	it.each(["pending", "in_progress"] as const)("keeps the card visible between turns with a %s step", (status) => {
		const html = renderPlan(status, false);
		expect(html).toContain(lastStep.text);
		expect(html).toContain("1/2");
	});
});
