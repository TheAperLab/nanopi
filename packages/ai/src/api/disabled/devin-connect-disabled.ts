import type { ProviderStreams } from "../../types.ts";

function disabled(): never {
	throw new Error("devin-connect is not included in this build (buildconfig.json apiSets)");
}

export const devinConnectApi = (): ProviderStreams => ({ stream: disabled, streamSimple: disabled });
