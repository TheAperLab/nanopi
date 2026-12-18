import { describe, expect, it } from "vitest";
import { parseBuildComponents } from "@/lib/build-components";

describe("webui build components", () => {
	it("treats an absent map as enabled for source and dev builds", () => {
		expect(parseBuildComponents(undefined)).toBeUndefined();
		expect(parseBuildComponents("")).toBeUndefined();
	});

	it("reads the component switches injected by the flavor build", () => {
		expect(parseBuildComponents('{"plugin":false}')).toEqual({ plugin: false });
		expect(parseBuildComponents("not json")).toBeUndefined();
	});
});
