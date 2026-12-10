/**
 * Built-in slash commands registered through the extension API so they get the
 * same command context (UI, session, system prompt inspection) as extension
 * commands without a separate dispatch path.
 */

import type { ModuleApi } from "../../core/modules/types.ts";
import { registerContext } from "./context.ts";
import { registerInit } from "./init.ts";
import { registerReview } from "./review.ts";
import { registerRunRecord } from "./run-record.ts";
import { registerStatus } from "./status.ts";
import { registerUsage } from "./usage.ts";

export default function builtinCommandsExtension(pi: ModuleApi): void {
	registerReview(pi);
	registerInit(pi);
	registerContext(pi);
	registerStatus(pi);
	registerUsage(pi);
	registerRunRecord(pi);
}
