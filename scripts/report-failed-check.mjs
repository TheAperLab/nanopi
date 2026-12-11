#!/usr/bin/env node

// 把一次失败的 CNB 构建报成一条带 `@CodeBuddy` 的 Issue（#319）。
//
// Usage: node scripts/report-failed-check.mjs
//
// 问题：CNB 上唯一的状态检查是 `merge-result`（`pull_request.target`），它挂在 PR 的
// 合并预演结果上，说的不是源分支自己的毛病。结论写不到源分支上，就只能等下一个
// 动这条分支的 NPC 会话顺手重跑，于是 PR 合并之后那个红还挂在 PR 上。
//
// 做法：把「哪条分支、哪个提交、哪次构建」写进一条带 `@CodeBuddy` 的普通 Issue。
// 投递点只可能是 Issue：CNB 的 NPC 只由 Issue/PR 的评论触发，而这个仓库的 NPC
// 依赖（pnpm install + git hooks）承载不了 PR 的源分支。理由见
// .agents/notes/implemented/process/2026-10-27-failed-checks-report-into-issues.md。
//
// 调用点在 .cnb.yml 每条 pipeline 的 endStages：它跑完 stages 就会跑，且自己的结论
// 不影响构建状态。所以「要不要报」得自己判（读构建状态），「报过没有」也得自己判
// （Issue 里按提交打标记）。判定失败一律以成功退出：钩子不该改掉别人的结论。

import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TITLE_PREFIX = "CI 红：";
// 评论里贴的日志窗口：失败信息通常就在末尾，但从大片安装日志里挑那几行很费劲。
// 够看出结论，又不至于让评论长到没人读。
const LOG_TAIL_LINES = 30;

function run(command, args) {
	return execFileSync(command, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

// cnb 的摘要输出是 YAML，字段随命令变；--verbose 给原始响应，这里要的是 `.data`。
function api(module, tool, args) {
	return JSON.parse(run("cnb", [module, tool, ...args, "--verbose"])).data ?? {};
}

function writeBody(body) {
	const file = join(mkdtempSync(join(tmpdir(), "failed-check-")), "body.md");
	writeFileSync(file, body);
	return file;
}

const repo = process.env.CNB_REPO_NAMESPACE ?? process.env.CNB_REPO_SLUG ?? "";

// 读构建日志用的都是「构建号」（cnb-68q-1k7c6nhcs），而 endStages 里能拿到的是
// 「流水线号」（cnb-68q-1k7c6nhcs-001）：CNB_BUILD_ID 在这里没有值，CNB_PIPELINE_ID
// 多一个 -001 后缀。`cnb build get-build-logs --sn` 与 `cnb pulls get-ci-logs --sn` 都
// 只认构建号，传流水线号返回空列表（#735）。
//
// 序号是纯数字，构建号的末段是字母数字混合，所以「末段全数字」正好判出这条后缀。
function buildSequenceNumber() {
	const pipelineId = process.env.CNB_PIPELINE_ID ?? "";
	return process.env.CNB_BUILD_ID || pipelineId.replace(/-\d+$/, "");
}

const sn = buildSequenceNumber();

// 「这次该不该报」只认 CNB_PIPELINE_STATUS。endStages 跑的时候这条构建自己还没结束，
// `cnb build get-build-logs` 读到的整体状态仍是 pending——按「不是 success 就报」去判，
// 每一条绿构建都会被报成失败（#737：#736 与 #735 的两次构建都是 success，钩子各开了
// 一条 Issue）。平台文档里 CNB_PIPELINE_STATUS 正是为 endStages 准备的，值为
// success / error / cancel。
//
// 变量缺席（在流水线外手工跑）才退回 API，而且只认终态 error：pending 不是结论，
// 拿它当失败就是 #737。
function buildStatus() {
	const fromPlatform = process.env.CNB_PIPELINE_STATUS ?? "";
	if (fromPlatform) return fromPlatform;
	console.log("CNB_PIPELINE_STATUS is not set; falling back to the build history");
	if (!sn) return "";
	try {
		const rows = api("build", "get-build-logs", ["--repo", repo, "--sn", sn]).data ?? [];
		const row = rows[0] ?? {};
		return row.status ?? row.pipelines?.[0]?.status ?? "";
	} catch (error) {
		console.log(`cannot read build ${sn} (${error.message.split("\n")[0]}); nothing to report`);
		return "";
	}
}

// 只认「这次失败属于哪条分支」的明确信号：push 的目标分支、pull_request.target
// 的源分支。绝不回退到 CNB_BRANCH——那是构建 checkout 的目标分支（通常 main），
// 不是出错的源分支。PR 源分支事件（pull_request / pull_request.comment@npc）里
// CNB_BRANCH 就是 main，回退到它会把 PR 的红写成「CI 红：main」（#1071）。
// PR 的红由 pull_request.target 上的 ci-failure-notify @ 作者开工作模式兜底（#1065），
// 这里不再为它重复开 Issue。
function sourceBranch() {
	const fromEvent = { push: process.env.CNB_TARGET_REF, "pull_request.target": process.env.CNB_PULL_REQUEST_BRANCH };
	return (fromEvent[process.env.CNB_EVENT] ?? "").replace(/^refs\/heads\//, "");
}

function logTail() {
	try {
		return run("cnb", ["pulls", "get-ci-logs", "--sn", sn])
			.split("\n")
			.map((line) => line.replace(/\u001b\[[0-9;]*m/g, "").trimEnd())
			.filter((line) => line.trim())
			.slice(-LOG_TAIL_LINES)
			.join("\n");
	} catch {
		return "";
	}
}

const status = buildStatus();
if (!status) {
	console.log(`build ${sn} has no readable status; nothing to report`);
	process.exit(0);
}
if (status === "success") {
	console.log(`build ${sn} succeeded; nothing to report`);
	process.exit(0);
}
// cancel 与 pending 都不是「红了」：取消的构建没人要修，还没结束的构建还没有结论。
if (status !== "error") {
	console.log(`build ${sn} is ${status}; not a failure, nothing to report`);
	process.exit(0);
}

const branch = sourceBranch();
if (!branch) {
	console.log("this event carries no source branch; nothing to report");
	process.exit(0);
}

const sha = process.env.CNB_COMMIT ?? "";
const marker = `<!-- failed-check ${sha || sn} -->`;
const builder = `[\`${sn}\`](https://cnb.cool/${repo}/-/build/logs/${sn})`;
const title = process.env.CNB_COMMIT_MESSAGE_TITLE ?? "";

const issueBody = [
	`@CodeBuddy \`${branch}\` 的 CNB 构建失败了，来修一下。`,
	"",
	`- 分支：\`${branch}\``,
	`- 提交：\`${sha}\`${title ? `（${title}）` : ""}`,
	`- 构建：${builder}（\`${process.env.CNB_EVENT ?? ""}\`）`,
	"",
	"修完推到这条分支上，CNB 会重跑。这个是自动开的 Issue，修好后手动关掉即可。",
	"",
	marker,
].join("\n");

const found = api("issues", "list-issues", ["--repo", repo, "--state", "open", "--page-size", "100", "--keyword", branch]);
const existing = found.find((issue) => issue.title === `${TITLE_PREFIX}${branch}`);

if (!existing) {
	const created = api("issues", "create-issue", [
		"--repo",
		repo,
		"--title",
		`${TITLE_PREFIX}${branch}`,
		"--body-file",
		writeBody(issueBody),
	]);
	console.log(`opened issue #${created.number} for ${branch}`);
	process.exit(0);
}

const comments = api("issues", "list-issue-comments", ["--repo", repo, "--number", String(existing.number), "--page-size", "100"]);
if (comments.some((comment) => (comment.body ?? "").includes(marker))) {
	console.log(`issue #${existing.number} already reports ${sha || sn}; nothing to do`);
	process.exit(0);
}

const log = logTail();
const commentBody = [`又失败了一次：${builder}。`, "", ...(log ? ["日志末尾：", "", "```", log, "```"] : []), marker].join("\n");
api("issues", "post-issue-comment", ["--repo", repo, "--number", String(existing.number), "--body-file", writeBody(commentBody)]);
console.log(`appended another failure to issue #${existing.number}`);
