/** Built-in `/usage` command: subscription quota report from read-only endpoints. */

import type { ModuleApi } from "../../core/modules/types.ts";
import { formatUsageReport, runUsageChecks } from "./usage-checks.ts";
import { showUsageDialog } from "./usage-dialog.ts";

export function registerUsage(pi: ModuleApi): void {
	pi.registerCommand("usage", {
		description: "Show subscription quota and reset times for configured providers",
		handler: async (_args, ctx) => {
			const load = async (signal?: AbortSignal) =>
				formatUsageReport(
					await runUsageChecks({ modelRegistry: ctx.modelRegistry, signal, agentDir: ctx.getAgentDir() }),
				);
			if (ctx.mode === "tui" && ctx.hasUI) {
				await showUsageDialog(ctx, load);
				return;
			}
			ctx.ui.notify(await load(ctx.signal), "info");
		},
	});
}
