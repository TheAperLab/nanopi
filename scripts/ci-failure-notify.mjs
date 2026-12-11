#!/usr/bin/env node

// PR 的 check 流水线失败后，@ 作者（工作模式）并终止本轮自动 review。
//
// Usage: node scripts/ci-failure-notify.mjs
//
// 为什么挂在 pull_request.target 的一条普通 stage：
//   - check 跑在 pull_request（不可信事件），拿不到停构建所需的 repo-cnb-trigger:rw，
//     CNB_TOKEN_SCOPE 声明改不动已下发的临时令牌；pull_request.target 是可信事件，
//     有该权限。
//   - target 与 pull_request 由同一次 PR 操作触发，CNB_PULL_REQUEST_SHA 相同，
//     据此能从构建历史里精确找到同一次操作的 pull_request 构建，不会误伤新提交。
//
// 失败判定：target 侧 stage 启动秒级就到，而 check 与 review 并行、同属一个
// pull_request 构建，此时 check 还在装依赖（pending/start）。脚本必须轮询到 check
// 进入终态再判定，不能把 pending/start 当成「无事可做」提前退出，否则失败通知与
// 停 review 永远不会触发。终态是 success / error / cancel，其余状态继续等。
// 轮询有总时长上限，超时就放弃，避免依赖异常时 stage 永久挂住。
// 所有判定失败都以 0 退出，不让通知脚本改掉构建状态。

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 默认 5s / 30min；测试里用同名环境变量提速。
const POLL_INTERVAL_MS = Number(process.env.CI_NOTIFY_POLL_INTERVAL_MS ?? 5_000);
const POLL_TIMEOUT_MS = Number(process.env.CI_NOTIFY_POLL_TIMEOUT_MS ?? 30 * 60_000);
const CHECK_TERMINAL_STATUSES = new Set(["success", "error", "cancel"]);

function run(command, args) {
	return execFileSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function api(module, tool, args) {
	return JSON.parse(run("cnb", [module, tool, ...args, "--verbose"])).data ?? {};
}

function writeBody(body) {
	const file = join(mkdtempSync(join(tmpdir(), "ci-failure-")), "body.md");
	writeFileSync(file, body);
	return file;
}

function sleep(ms) {
	// Atomics.wait 能在主线程同步阻塞，不需要额外的 sleep 依赖或 top-level await。
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const event = process.env.CNB_EVENT ?? "";
const iid = process.env.CNB_PULL_REQUEST_IID ?? "";
const sha = process.env.CNB_PULL_REQUEST_SHA ?? "";
const repo = process.env.CNB_REPO_SLUG ?? "";
const author = process.env.CNB_PULL_REQUEST_PROPOSER ?? "";
if (event !== "pull_request.target" || !iid || !sha || !repo || !author) {
	console.log(`not a target pipeline of a PR (event=${event}, iid=${iid}, sha=${sha}); nothing to do`);
	process.exit(0);
}

const marker = `<!-- ci-failure ${sha} -->`;

// 同一次 PR 操作的 pull_request 构建：按事件 + SHA 找，PR 号再从 eventUrl 确认。
let prBuild = null;
try {
	const page = api("build", "get-build-logs", [
		"--repo",
		repo,
		"--event",
		"pull_request",
		"--sha",
		sha,
		"--page-size",
		"100",
	]);
	const rows = page?.data ?? page ?? [];
	prBuild = rows.find((row) => String(row.eventUrl ?? "").endsWith(`/-/pulls/${iid}`)) ?? null;
} catch (error) {
	console.log(`cannot read PR builds (${error.message.split("\n")[0]})`);
}

// 同一提交的通知只发一次；commit 变了新的，会再发一次。
try {
	const comments = api("pulls", "list-pull-comments", ["--repo", repo, "--number", iid, "--page-size", "100"]);
	if ((comments ?? []).some((comment) => (comment.body ?? "").includes(marker))) {
		console.log(`PR ${iid} already notified for ${sha}; nothing to do`);
		process.exit(0);
	}
} catch (error) {
	console.log(`cannot read PR comments (${error.message.split("\n")[0]}); skipping dedupe`);
}

if (!prBuild?.sn) {
	console.log(`PR ${iid} pull_request build not found; nothing to do`);
	process.exit(0);
}

// target 与 pull_request 几乎同时触发：本 stage 跑到这里时 check 很可能还在
// pending/start。轮询同一次构建的详情，等到名为 check 的 pipeline 进入终态再判定。
// 复用最后一次详情做停 review，不额外请求。
const deadline = Date.now() + POLL_TIMEOUT_MS;
let detail = null;
let pipelines = [];
let check = null;
while (true) {
	try {
		detail = api("build", "get-build-status", ["--repo", repo, "--sn", prBuild.sn]);
	} catch (error) {
		console.log(`cannot read PR build status (${error.message.split("\n")[0]})`);
		process.exit(0);
	}
	pipelines = Object.values(detail?.pipelinesStatus ?? {});
	check = pipelines.find((pipeline) => pipeline?.name === "check");
	if (check && CHECK_TERMINAL_STATUSES.has(check.status)) break;
	if (!check) {
		console.log(`PR ${iid} check pipeline missing in build; nothing to do`);
		process.exit(0);
	}
	if (Date.now() >= deadline) {
		console.log(`PR ${iid} check pipeline still ${check.status} after timeout; nothing to do`);
		process.exit(0);
	}
	console.log(`PR ${iid} check pipeline is ${check.status}; waiting for terminal status`);
	sleep(POLL_INTERVAL_MS);
}

if (check.status !== "error") {
	console.log(`PR ${iid} check pipeline is ${check.status}; nothing to do`);
	process.exit(0);
}

// 停掉同一次操作里跑自动审查的那条 pipeline。构建整体状态此时未必是终态，
// 按 stage 名（review pr）认，而不是按 pipeline 状态。
let stopped = 0;
try {
	for (const pipeline of pipelines) {
		const stages = pipeline?.stages ?? [];
		if (!stages.some((stage) => stage?.name === "review pr") || !pipeline.id) continue;
		api("build", "stop-build", ["--repo", repo, "--sn", prBuild.sn]);
		stopped += 1;
	}
} catch (error) {
	console.log(`cannot stop review pipeline (${error.message.split("\n")[0]})`);
}

// @ 作者并开工作模式：作者是 NPC 时，这是它拿到 repo-code:rw 推代码的前提；
// 作者是人时这个标志无副作用。
const body = [
	`@${author} PR 的构建/检查/测试失败了，来修一下（已终止本轮 review）。`,
	"",
	`- 提交：\`${sha}\``,
	`- 构建链接：${prBuild?.buildLogUrl ?? "同一次 PR 操作的 pull_request 构建"}`,
	"",
	marker,
].join("\n");

try {
	api("pulls", "post-pull-comment", ["--repo", repo, "--number", iid, "--work-mode", "--body-file", writeBody(body)]);
	console.log(`mentioned @${author} with work mode on PR ${iid}`);
} catch (error) {
	console.log(`cannot mention PR author (${error.message.split("\n")[0]})`);
}

console.log(`stopped ${stopped} review pipeline(s)`);
