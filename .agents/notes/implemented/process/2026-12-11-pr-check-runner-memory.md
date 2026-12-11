# Agent Note: PR check pipeline needs 4c8g, not the NPC 2c4g profile

Status: implemented

## Problem

PR #1069 added a CNB `pull_request` `check` pipeline that runs the same
`pnpm run build && pnpm run check && node ./test.mjs` sequence as GitHub Actions.
The pipeline copied the repository's usual 2c4g runner profile. Build `cnb-d7p-1k9hr7cfq`
finished `build` successfully and died in `pnpm run check` with exit code 137
(SIGKILL / OOM) while entering `typecheck` (`ensure:model-catalogs`). Issue #1074
was opened for that failure.

The local `pnpm run check` on this tree peaks at about 3.8 GiB RSS for `tsc --noEmit`.
A 4 GiB container has no real headroom, so a small spike or extra load on the shared
node turns the check into a non-deterministic red build.

## Decision

`.cnb.yml`'s PR `check` pipeline declares `runner.cpus: 4` (4c8g), with
`tags: cnb:arch:amd64` kept explicit. The comment next to the job records the
OOM evidence and the memory formula so the number is not "tuned" back to 2
without understanding what it pays for.

The 2c4g profile in
[CNB NPC git hooks and runner profile](2026-10-13-cnb-npc-git-hooks-and-runner-profile.md)
still applies to NPC event jobs, which are billed as cloud development and do
not run the full monorepo type check. This pipeline is cloud build, billed
separately, and the extra memory buys a reliable required check.

## Alternatives considered

- **Keep 2c4g and split `pnpm run check` into several stages.** Separate stages
  would release each child process before the next starts, but the peak is the
  `tsc --noEmit` process itself. Splitting the shell command does not lower that
  peak; it only makes the logs easier to read.
- **Drop or weaken `typecheck` in CNB.** That would stop the OOM by removing the
  check that needs the memory, and would make CNB green where GitHub Actions is
  red. The pipeline exists to catch merge-time regressions before merge, so
  weakening it defeats the purpose.
- **Use the platform default 8c16g.** It would work, but costs four times the
  core-hours for this job. 4c8g has enough headroom without paying for 16 GiB.

## Consequences

- The PR check pipeline has roughly 8 GiB of memory; the observed ~3.8 GiB peak
  leaves room for generator or type-checker spikes.
- Each run costs at most 4 core-hours instead of 2. This is a cloud-build job,
  not an NPC event, so it draws from the separate 160 core-hour monthly quota.
- Runner labels must be `cpus 4 / memory 8` in build details. If they show
  `8 / 16`, the job-level override fell back to the platform default.
