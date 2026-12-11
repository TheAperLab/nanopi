import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

// 脚本挂在 pull_request.target：按提交找同一次 PR 的 pull_request 构建，读它的
// pipelinesStatus 里 check 那条流水线的 status 判定成败，红时 @ 作者（带工作模式）。
// 用假 cnb 记录调用，断言判定来源与参数不偏。
// 特别守住：不能调 stop-build——它停的是整个构建号，会把失败的 check 一起取消，
// 把 error 改成 cancel，抹掉 CI 红信号。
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
const hit = responses[process.argv[3]] ?? { data: null };
process.stdout.write(JSON.stringify({ data: hit.data }));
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
				// 本流水线 stage 的状态故意与 check 相反：判定不能看它。
				CNB_PIPELINE_STATUS: "error",
				CNB_EVENT: "pull_request.target",
				CNB_PULL_REQUEST_IID: "42",
				CNB_PULL_REQUEST_PROPOSER: "CodeBuddy",
				CNB_PULL_REQUEST_SHA: "1111111111111111111111111111111111111111",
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
const buildWithReview = (checkStatus) => ({
	data: {
		pipelinesStatus: {
			"cnb-pr-1-001": {
				id: "cnb-pr-1-001",
				name: "default",
				status: "success",
				stages: [{ name: "install git hooks" }, { name: "review pr" }],
			},
			"cnb-pr-1-002": {
				id: "cnb-pr-1-002",
				name: "check",
				status: checkStatus,
				stages: [{ name: "build" }, { name: "check" }, { name: "test" }],
			},
		},
	},
});

test("a green check pipeline does nothing even when this stage reports error", async (t) => {
	const { run, calls } = await fixture(t, "green", {
		"get-build-logs": prBuilds,
		"get-build-status": buildWithReview("success"),
		"list-pull-comments": { data: [] },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /check pipeline is success/);
	assert.equal(calls().length, 2, "only build lookup and status read; no notification");
});

test("a failed check pipeline mentions the author with work mode and never stops the build", async (t) => {
	const { run, calls } = await fixture(t, "fail", {
		"get-build-logs": prBuilds,
		"get-build-status": buildWithReview("error"),
		"list-pull-comments": { data: [] },
		"post-pull-comment": { data: {} },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /mentioned @CodeBuddy/);

	// stop-build 停的是整个构建号；一旦调用就会把失败的 check 取消成 cancel。
	assert.equal(calls().some((call) => call[1] === "stop-build"), false);

	const comment = calls().find((call) => call[1] === "post-pull-comment");
	assert.ok(comment, "post-pull-comment must be called");
	assert.equal(comment[comment.indexOf("--number") + 1], "42");
	assert.ok(comment.includes("--work-mode"), "comment must enable work mode");
	const body = readFileSync(comment[comment.indexOf("--body-file") + 1], "utf8");
	assert.match(body, /@CodeBuddy/);
	assert.match(body, /ci-failure 1111111111111111111111111111111111111111/);
	assert.match(body, /https:\/\/cnb\.cool\/shinytale\/agent\/nanopi\/-\/build\/logs\/cnb-pr-1/);
});

test("the same commit is not notified twice", async (t) => {
	const { run, calls } = await fixture(t, "dedupe", {
		"get-build-logs": prBuilds,
		"get-build-status": buildWithReview("error"),
		"list-pull-comments": { data: [{ body: "<!-- ci-failure 1111111111111111111111111111111111111111 -->" }] },
	});
	const result = run();
	assert.equal(result.status, 0, result.stderr);
	assert.match(result.stdout, /already notified/);
	assert.equal(calls().some((call) => call[1] === "stop-build" || call[1] === "post-pull-comment"), false);
});

test("a non-target event does nothing", async (t) => {
	const { run, calls } = await fixture(t, "event", {});
	const result = run({ CNB_EVENT: "pull_request" });
	assert.equal(result.status, 0, result.stderr);
	assert.equal(calls().length, 0);
});
