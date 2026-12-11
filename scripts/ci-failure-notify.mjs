#!/usr/bin/env node

// PR 的 check 流水线失败后，@ 作者（工作模式）来修。
//
// Usage: node scripts/ci-failure-notify.mjs
//
// 为什么挂在 pull_request.target 而不是 pull_request：
//   - pull_request.target 是可信事件，CNB_TOKEN 自带 repo-cnb-history:r /
//     repo-cnb-detail:r，能读构建历史与状态；CNB_TOKEN_SCOPE 声明改不动已下发的
//     临时令牌，所以不在这里申请 scope。
//   - target 与 pull_request 由同一次 PR 操作触发，CNB_PULL_REQUEST_SHA 相同，
//     据此能从构建历史里精确找到同一次操作的 pull_request 构建，不会误伤新提交。
//
// 判定「check 红了」不能看本流水线的 CNB_PIPELINE_STATUS：它反映 target 构建自身，
// 与 check 所属的另一条构建无关（check 跑在 pull_request 事件下）。这里读同一次操作
// 的 pull_request 构建的 pipelinesStatus，按 name === "check" 找那条流水线，用它的
// status 判定。脚本终态一律以 0 退出，失败判定不影响构建结论。
//
// 不在这里停 review：cnb build stop-build 只接受 --sn，停的是整个构建号。check 与
// review pr 并行跑在同一个构建号下，停构建会连刚判定失败的 check 一起取消，把 error
// 改成 cancel，抹掉 CI 红信号；平台也没有按 pipeline id 停的接口。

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

// @ 作者并开工作模式：作者是 NPC 时，这是它拿到 repo-code:rw 推代码的前提；
// 作者是人时这个标志无副作用。
const body = [
	`@${author} PR 的构建/检查/测试失败了，来修一下。`,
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

