#!/usr/bin/env node

// check 流水线失败后，@ 作者（工作模式）来修。
//
// Usage: node scripts/ci-failure-notify.mjs
//
// 放在 $ 下 pull_request 事件 check 流水线的 endStages：endStages 在 stages 全部结束后
// 才跑，读 CNB_PIPELINE_STATUS 拿到的就是 check 自己的终态，不存在「读早了还是 pending」
// 的时序问题。判定与通知都在 check 这一条流水线上，不再由 pull_request.target 的并行
// stage 抢跑判定。
//
// pull_request 是不可信事件，CNB_TOKEN 没有 repo-cnb-history:r，所以脚本不读构建历史，
// 只用 CNB_PULL_REQUEST_* 环境变量拼链接。写 PR 评论的 repo-notes:rw 不可信事件本就有
// （见官方文档 build-in-env 权限表），CNB_TOKEN_SCOPE 改不动临时令牌，不在 job 里申请。
//
// 不停 review：cnb build stop-build 只接受 --sn，停的是整个构建号。check 与 review pr
// 并行跑在同一个构建号下，停构建会连刚失败的 check 一起取消，把 error 改成 cancel。
// 脚本终态一律以 0 退出；判定不改构建结论。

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
const status = process.env.CNB_PIPELINE_STATUS ?? "";
const iid = process.env.CNB_PULL_REQUEST_IID ?? "";
const sha = process.env.CNB_PULL_REQUEST_SHA ?? "";
const repo = process.env.CNB_REPO_SLUG ?? "";
const author = process.env.CNB_PULL_REQUEST_PROPOSER ?? "";
if (event !== "pull_request" || !iid || !sha || !repo || !author) {
	console.log(`not a pull_request pipeline (event=${event}, iid=${iid}, sha=${sha}); nothing to do`);
	process.exit(0);
}
// endStages 跑在 check 流水线 stages/failStages 之后，CNB_PIPELINE_STATUS 是这条
// 流水线自己的终态。只有 error 才算红；取消的构建没人要修，绿的构建不报。
if (status !== "error") {
	console.log(`check pipeline is ${status || "unset"}; nothing to do`);
	process.exit(0);
}

const marker = `<!-- ci-failure ${sha} -->`;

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
	`- 构建：${process.env.CNB_BUILD_WEB_URL ?? "本次 check 流水线"}`,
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
