import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// 脚本挂在 pull_request.target 的普通 stage：只在目标 check pipeline 红时按提交找
// 同一次 PR 构建、轮询到 check 终态、停 review、@ 作者（带工作模式）。用假 cnb 记录调用，
// 断言判定与参数不偏。
const script = fileURLToPath(new URL("./ci-failure-notify.mjs", import.meta.url));

function fakeCnb(root, responses) {
	const file = join(root, "fake-cnb.mjs");
	const calls = join(root, "calls.json");
	writeFileSync(
		file,
		`import { readFileSync, writeFileSync } from "node:fs";
const calls = ${JSON.stringify(calls)};
let log = [];
try { log = JSON.parse(readFileSync(calls, "utf8")); } catch {}
log.push(process.argv.slice(2));
writeFileSync(calls, JSON.stringify(log));
const responses = ${JSON.stringify(responses)};
const countsFile = ${JSON.stringify(join(root, "counts.json"))};
const tool = process.argv[3];
let counts = {};
try { counts = JSON.parse(readFileSync(countsFile, "utf8")); } catch {}
const value = responses[tool];
const hit = Array.isArray(value) ? (value[Math.min(counts[tool] ?? 0, value.length - 1)]) : value;
counts[tool] = (counts[tool] ?? 0) + 1;
writeFileSync(countsFile, JSON.stringify(counts));
process.stdout.write(JSON.stringify({ data: hit?.data ?? null }));
`,
	);
	chmodSync(file, 0o755);
	return { file, calls };
}

async function fixture(t, name, responses) {
	const root = await mkdtemp(join(tmpdir(), `nanopi-ci-notify-${name}-`));
	t.after(() => rm(root, { force: true, recursive: true }));

	const { calls } = fakeCnb(root, responses);
	const bin = join(root, "bin");
	spawnSync("mkdir", ["-p", bin]);
	writeFileSync(join(bin, "cnb"), `#!/bin/sh\nexec ${process.execPath} ${join(root, "fake-cnb.mjs")} "$@"\n`);
	chmodSync(join(bin, "cnb"), 0o755);

	const run = (env) =>
		spawnSync(process.execPath, [script], {
			cwd: root,
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${bin}:${process.env.PATH}`,
				CNB_REPO_SLUG: "shinytale/nanopi",
				CNB_EVENT: "pull_request.target",
				CNB_PULL_REQUEST_IID: "42",
				CNB_PULL_REQUEST_PROPOSER: "CodeBuddy",
				CNB_PULL_REQUEST_SHA: "1111111111111111111111111111111111111111",
				// 测试不用真的等 5 分钟。
				CI_NOTIFY_POLL_INTERVAL_MS: "1",
				CI_NOTIFY_POLL_TIMEOUT_MS: "2000",
				...env,
			},
		});

	const calls_ = () => {
		try {
			return JSON.parse(readFileSync(calls, "utf8"));
		} catch {
			return [];
		}
	};

	return { root, run, calls: calls_ };
}

const prBuilds = {
	data: {
		data: [
			{
				sn: "cnb-pr-1",
				eventUrl: "https://cnb.cool/shinytale/agent/nanopi/-/pulls/42",
				buildLogUrl: "https://cnb.cool/shinytale/agent/nanopi/-/build/logs/cnb-pr-1",
			},
			{
				sn: "cnb-other-1",
				eventUrl: "https://cnb.cool/shinytale/agent/nanopi/-/pulls/99",
			},
		],
	},
};
function buildDetail(checkStatus) {
	return {
		data: {
			pipelinesStatus: {
				"cnb-pr-1-001": {
					id: "cnb-pr-1-001",
					name: "pipeline-1",
					stages: [{ name: "install git hooks" }, { name: "review pr" }],
				},
				"cnb-pr-1-002": {
					id: "cnb-pr-1-002",
					name: "check",
					status: checkStatus,
					stages: [{ name: "route checks by changed files" }],
				},
			},
		},
	};
}

test("a green check pipeline does nothing", async (t) => {
	const { run, calls } = await fixture(t, "green", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [] },
		"get-build-status": buildDetail("success"),
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check pipeline is success; nothing to do/);
	assert.equal(
		calls().some((call) => call[1] === "stop-build" || call[1] === "post-pull-comment"),
		false,
	);
});

test("a still-running check pipeline times out without notifying", async (t) => {
	const { run, calls } = await fixture(t, "pending", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [] },
		"get-build-status": buildDetail("start"),
		CI_NOTIFY_POLL_TIMEOUT_MS: "20",
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check pipeline is start; waiting for terminal status/);
	assert.match(result.stdout, /still start after timeout; nothing to do/);
	assert.equal(
		calls().some((call) => call[1] === "stop-build" || call[1] === "post-pull-comment"),
		false,
	);
});

test("a failed build stops the review pipeline and mentions the author with work mode", async (t) => {
	const { run, calls } = await fixture(t, "fail", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [] },
		"get-build-status": buildDetail("error"),
		"stop-build": { data: {} },
		"post-pull-comment": { data: {} },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /mentioned @CodeBuddy/);

	const stop = calls().find((call) => call[1] === "stop-build");
	assert.ok(stop, "stop-build must be called");
	assert.equal(stop[stop.indexOf("--sn") + 1], "cnb-pr-1");

	const comment = calls().find((call) => call[1] === "post-pull-comment");
	assert.ok(comment, "post-pull-comment must be called");
	assert.equal(comment[comment.indexOf("--number") + 1], "42");
	assert.ok(comment.includes("--work-mode"), "comment must enable work mode");
	const body = readFileSync(comment[comment.indexOf("--body-file") + 1], "utf8");
	assert.match(body, /@CodeBuddy/);
	assert.match(body, /ci-failure 1111111111111111111111111111111111111111/);
});

test("check status is polled until terminal before notifying", async (t) => {
	const { run, calls } = await fixture(t, "poll", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [] },
		// 先 pending、再 start、最后 error：旧实现第一次就退出，新实现必须轮询。
		"get-build-status": [buildDetail("pending"), buildDetail("start"), buildDetail("error")],
		"stop-build": { data: {} },
		"post-pull-comment": { data: {} },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check pipeline is pending; waiting for terminal status/);
	assert.match(result.stdout, /check pipeline is start; waiting for terminal status/);
	assert.match(result.stdout, /mentioned @CodeBuddy/);

	const statuses = calls().filter((call) => call[1] === "get-build-status");
	assert.equal(statuses.length, 3, "must poll until check reaches a terminal status");
	assert.ok(
		calls().some((call) => call[1] === "stop-build"),
		"must stop review after check fails",
	);
});

test("a cancelled check pipeline does nothing", async (t) => {
	const { run, calls } = await fixture(t, "cancel", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [] },
		"get-build-status": buildDetail("cancel"),
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check pipeline is cancel; nothing to do/);
	assert.equal(
		calls().some((call) => call[1] === "stop-build" || call[1] === "post-pull-comment"),
		false,
	);
});

test("the same commit is not notified twice", async (t) => {
	const { run, calls } = await fixture(t, "dedupe", {
		"get-build-logs": prBuilds,
		"list-pull-comments": { data: [{ body: "<!-- ci-failure 1111111111111111111111111111111111111111 -->" }] },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /already notified/);
	assert.equal(
		calls().some((call) => call[1] === "stop-build" || call[1] === "post-pull-comment"),
		false,
	);
});

test("a non-target event does nothing", async (t) => {
	const { run, calls } = await fixture(t, "event", {});
	const result = run({ CNB_EVENT: "pull_request" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(calls().length, 0);
});
