import { pollOAuthDeviceCodeFlow } from "../auth/oauth/device-code.ts";

const CLIENT_ID = atob("SXYxLmI1MDdhMDhjODdlY2ZlOTg=");

async function requestDeviceFlow(path: string, fields: Record<string, string>, signal: AbortSignal) {
	const response = await fetch(`https://github.com/login/${path}`, {
		method: "POST",
		redirect: "error",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/x-www-form-urlencoded",
			"User-Agent": "GitHubCopilotChat/0.35.0",
		},
		body: new URLSearchParams({ client_id: CLIENT_ID, ...fields }),
		signal,
	});
	if (!response.ok) throw new Error(`GitHub device sign-in returned HTTP ${response.status}`);
	const data: unknown = await response.json();
	if (!data || typeof data !== "object") throw new Error("Invalid GitHub device sign-in response");
	return data as Record<string, unknown>;
}

/** Obtain a GitHub.com user token for a hosted Copilot session. */
export async function loginGitHubDevice(signal: AbortSignal, onCode: (userCode: string) => void): Promise<string> {
	const device = await requestDeviceFlow("device/code", { scope: "read:user" }, signal);
	const { device_code: deviceCode, user_code: userCode, interval, expires_in: expiresIn } = device;
	if (
		typeof deviceCode !== "string" ||
		typeof userCode !== "string" ||
		!/^[A-Z0-9-]{4,20}$/u.test(userCode) ||
		typeof expiresIn !== "number" ||
		!Number.isFinite(expiresIn) ||
		expiresIn <= 0
	) {
		throw new Error("Invalid GitHub device code response");
	}
	onCode(userCode);

	return pollOAuthDeviceCodeFlow<string>({
		intervalSeconds: typeof interval === "number" ? interval : undefined,
		expiresInSeconds: expiresIn,
		waitBeforeFirstPoll: true,
		signal,
		poll: async () => {
			const result = await requestDeviceFlow(
				"oauth/access_token",
				{ device_code: deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" },
				signal,
			);
			if (typeof result.access_token === "string") return { status: "complete", value: result.access_token };
			if (result.error === "authorization_pending") return { status: "pending" };
			if (result.error === "slow_down") {
				return {
					status: "slow_down",
					intervalSeconds: typeof result.interval === "number" ? result.interval : undefined,
				};
			}
			return { status: "failed", message: "GitHub device sign-in failed" };
		},
	});
}
