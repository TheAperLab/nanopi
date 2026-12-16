import type { ProviderStreams } from "../types.ts";
import { lazyApi } from "./lazy.ts";

// Only Devin requests load the protobuf transport and Node stream/compression code.
export const devinConnectApi = (): ProviderStreams => lazyApi(() => import("./devin-connect.ts"));
