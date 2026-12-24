/**
 * Stand-in for `cloud-command.ts` in a build whose flavor drops the `cloud`
 * component (buildconfig.json).
 *
 * `nanopi cloud` is the only importer, and the cloud chat pulls in the GitHub
 * relay, the OpenAI cloud gRPC client, and the GitHub credential readers the
 * inline completion source shared, so a flavor without them swaps this file in
 * at resolve time (scripts/build-components.mjs).
 *
 * `main.ts` checks the component before dispatching the subcommand, so the
 * throw below is the safety net for a caller that reaches the command anyway.
 */

import type { RemoteHost } from "../cloud/remote-host/host.ts";

const MESSAGE = 'The cloud chat is not included in this build (buildconfig.json component "cloud" is disabled)';

export async function runCloudCommand(
	_args: string[],
	_offline: boolean,
	_signal?: AbortSignal,
	_runLocal?: (host: RemoteHost, resume: string | undefined) => Promise<void>,
): Promise<void> {
	throw new Error(MESSAGE);
}
