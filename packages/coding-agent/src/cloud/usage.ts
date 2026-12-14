import { CloudError, type CloudSession, type GitHubCloud } from "./github.ts";

const credits = new Intl.NumberFormat(undefined, { maximumFractionDigits: 9 });

function unavailable(error: unknown): string {
	return error instanceof CloudError && error.status ? `Unavailable (HTTP ${error.status})` : "Unavailable";
}

export async function cloudUsageReport(
	github: GitHubCloud,
	session: CloudSession,
	signal: AbortSignal,
): Promise<string> {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
	const [account, current] = await Promise.allSettled([
		github.accountCredits(deadline),
		github.sessionCredits(session, deadline),
	]);
	let cycle = account.status === "rejected" ? unavailable(account.reason) : "Not reported by GitHub";
	if (account.status === "fulfilled" && account.value.used !== undefined) {
		const limit = account.value.limit;
		cycle = `${credits.format(account.value.used)}${limit === undefined ? "" : ` / ${credits.format(limit)}`} AI credits used`;
	}
	let conversation = current.status === "rejected" ? unavailable(current.reason) : "Not reported by GitHub";
	if (current.status === "fulfilled" && current.value.used !== undefined) {
		conversation = `${credits.format(current.value.used)} AI credits used${current.value.reportedTurns ? " (reported turns)" : ""}`;
	}
	return `Account this cycle\n${cycle}\n\nThis cloud session\n${conversation}`;
}
