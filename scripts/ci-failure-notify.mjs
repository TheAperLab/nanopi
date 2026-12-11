#!/usr/bin/env node

// PR 的 check 流水线失败后，@ 作者（工作模式）并终止本轮自动 review。
//
// Usage: node scripts/ci-failure-notify.mjs
//
// 为什么挂在 pull_request.target 而不是 pull_request：
//   - check 跑在 pull_request（不可信事件），拿不到停构建所需的 repo-cnb-trigger:rw，
//     CNB_TOKEN_SCOPE 声明改不动已下发的临时令牌；pull_request.target 是可信事件，
//     有该权限。
//   - target 与 pull_request 由同一次 PR 操作触发，CNB_PULL_REQUEST_SHA 相同，
//     据此能从构建历史里精确找到同一次操作的 pull_request 构建，不会误伤新提交。
//
// 判定「check 红了」不能看本流水线的 CNB_PIPELINE_STATUS：它反映 target 构建自身，
// 与 check 所属的另一条构建无关（check 跑在 pull_request 事件下）。这里读同一次操作
// 的 pull_request 构建的 pipelinesStatus，按 name === "check" 找那条流水线，用它的
// status 判定。脚本终态一律以 0 退出，失败判定不影响构建结论。

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
	const page = api("build", "get-build-logs", ["--repo", repo, "--event", "pull_request", "--sha", sha, "--page-size", "100"]);
	const rows = page?.data ?? page ?? [];
	prBuild = rows.find((row) => String(row.eventUrl ?? "").endsWith(`/-/pulls/${iid}`)) ?? null;
} catch (error) {
	console.log(`cannot read PR builds (${error.message.split("\n")[0]}); nothing to do`);
	process.exit(0);
}
if (!prBuild?.sn) {
	console.log(`no pull_request build for PR ${iid} at ${sha}; nothing to do`);
	process.exit(0);
}

// check 的成败只认那条流水线自己的 status；构建整体状态此时可能还是 pending，
// 而本流水线 stage 的 CNB_PIPELINE_STATUS 说的是 target 构建，都不是 check 的结论。
let pipelinesStatus = {};
try {
	const detail = api("build", "get-build-status", ["--repo", repo, "--sn", prBuild.sn]);
	pipelinesStatus = detail.pipelinesStatus ?? {};
} catch (error) {
	console.log(`cannot read build ${prBuild.sn} (${error.message.split("\n")[0]}); nothing to do`);
	process.exit(0);
}
const checkPipeline = Object.values(pipelinesStatus).find((pipeline) => pipeline?.name === "check");
if (checkPipeline?.status !== "error") {
	console.log(`check pipeline is ${checkPipeline?.status ?? "absent"}; nothing to do`);
	process.exit(0);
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

// 停掉同一次操作里跑自动审查的那条 pipeline。构建整体状态此时未必是终态，
// 按 stage 名（review pr）认，而不是按 pipeline 状态；stop-build 的 --sn 是构建号
// （prBuild.sn），不是带 -001 后缀的流水线号。
let stopped = 0;
for (const pipeline of Object.values(pipelinesStatus)) {
	const stages = pipeline?.stages ?? [];
	if (!stages.some((stage) => stage?.name === "review pr") || !pipeline.id) continue;
	try {
		api("build", "stop-build", ["--repo", repo, "--sn", prBuild.sn]);
		stopped += 1;
	} catch (error) {
		console.log(`cannot stop review pipeline (${error.message.split("\n")[0]})`);
	}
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
	api("pulls", "post-pull-comment", [
		"--repo",
		repo,
		"--number",
		iid,
		"--work-mode",
		"--body-file",
		writeBody(body),
	]);
	console.log(`mentioned @${author} with work mode on PR ${iid}`);
} catch (error) {
	console.log(`cannot mention PR author (${error.message.split("\n")[0]})`);
}

console.log(`stopped ${stopped} review pipeline(s)`);
