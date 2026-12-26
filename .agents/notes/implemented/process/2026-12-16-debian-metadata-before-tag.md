# Agent Note: 发布前同步 Debian 元数据

Status: implemented

## Problem

打包脚本可以从发布 tag 生成 `.deb` 的版本，但源码归档取自 tag 中的文件。只在构建时生成 changelog 会让同一发布的源码归档里仍显示上一个 Debian 包版本。如果源码已包含 `20261226.0.0` 条目，构建时为相同版本再插入通用条目会把发布摘要移到第二条。

## Decision

[发布流程](../../../skills/release.md)要求在创建正式 tag 前更新仓库里的 `debian/changelog`，使用与 `scripts/build-deb.mjs` 一致的 tag 版本映射，并用 `dpkg-parsechangelog --show-field Version` 核对首条记录。构建版本与首条记录一致时，打包脚本原样保留 changelog。版本不同的构建在临时目录插入自己的条目。发布提交还核对 `debian/control` 的 `Standards-Version` 和适用的 Debian Policy 变更。

此决定更新了[原 Debian 打包流程](./2026-11-28-debian-all-package.md)对正式发布源码 changelog 的处理。

## Alternatives considered

- 只在构建的临时目录生成 changelog。这样正式版和 nightly 可以共用版本生成逻辑，但正式版的源码归档仍会带旧版本记录。
- 在 `debian/control` 中维护一份发布版本。这样可以直接对照 tag，但 Debian 构建工具从 `debian/changelog` 读取包版本，再维护一份会增加同步成本。
- 按工作流区分正式发布和 nightly。分支清晰，但本地构建也可以传入正式版本。比较副本的首条版本能覆盖同一个打包入口。

## Consequences

- 正式版源码归档随 tag 保留本次包版本和 Debian 变更记录。发布准备多一次元数据核对。
- 正式包与源码归档使用同一份发布摘要。Nightly 保留临时生成的条目，源码 changelog 保持原样。
- `node --test scripts/build-deb.test.mjs` 验证同版本保留原文以及 nightly 版本插入新条目。
