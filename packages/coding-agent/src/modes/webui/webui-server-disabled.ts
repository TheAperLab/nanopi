// Stand-in for the webui server when the webui component is disabled. The
// subcommand gate in main.ts reports the component before any helper is used.
export const DEFAULT_WEBUI_PORT = 5335;

export interface WebuiModeOptions {}
export interface WebuiSubagentJob {}
export interface WebuiSessionStats {}
export interface PlanItem {}

export function bearerTokenMatches(_expected: string, _authorization: string | undefined): boolean {
	return false;
}

export function parseTokenTtl(_value: string | undefined): number | undefined {
	return undefined;
}

export function parseWebuiPort(_value: string | undefined): number | undefined {
	return undefined;
}

export function tokenWithinTtl(_now: number, _issuedAt: number, _ttlMs: number | undefined): boolean {
	return false;
}

export function scheduleTokenExpiryLog(_expiresAt: number, _log: () => void): void {}

export async function listOAuthProviderInfos(..._args: unknown[]): Promise<never[]> {
	return [];
}

export function describeProviderError(raw: string | undefined): { message: string; code?: number } {
	return { message: raw ?? "" };
}

export function planSnapshotOf(_toolName: string, _details: unknown): { plan?: PlanItem[] } {
	return {};
}

export function startTerminal(_cwd: string): never {
	throw new Error('the webui is not included in this build (buildconfig.json component "webui" is disabled)');
}

export function planFromSessionEntries(_entries: unknown[]): PlanItem[] | undefined {
	return undefined;
}

export function readSessionMessages(_content: string, _context?: unknown): never {
	throw new Error('the webui is not included in this build (buildconfig.json component "webui" is disabled)');
}

export function sessionBranchEntries(_entries: unknown[]): never {
	throw new Error('the webui is not included in this build (buildconfig.json component "webui" is disabled)');
}

export function sessionStatsFromEntries(..._args: unknown[]): undefined {
	return undefined;
}

export function contextUsageOf(_session: unknown): unknown {
	return undefined;
}

export function reasoningEffortOf(..._args: unknown[]): unknown {
	return null;
}

export async function runWebuiMode(..._args: unknown[]): Promise<void> {
	throw new Error('the webui is not included in this build (buildconfig.json component "webui" is disabled)');
}
