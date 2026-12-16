import type { ModuleApi, ModuleCommandContext, ModuleCommandsSurface, ModuleActionsSurface, ModuleSessionSurface } from "@nanopi/pi-coding-agent";
import { handleSimplifyCommand, COMMAND_NAME } from "./simplify-command.js";

export default function (pi: ModuleCommandsSurface & ModuleActionsSurface & ModuleSessionSurface): void {
  pi.registerCommand(COMMAND_NAME, {
    description:
      "Apply readability cleanups to recently changed lines (edits files)",
    handler: (args: string, ctx: ModuleCommandContext) =>
      handleSimplifyCommand(args, ctx, pi),
  });
}
