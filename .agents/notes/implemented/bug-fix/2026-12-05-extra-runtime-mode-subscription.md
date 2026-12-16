# Agent Note: Scope extra's mode callbacks to a live session

Status: implemented

## Problem

`extra` subscribed to the process-wide mode engine in its factory. A factory can run during project-trust setup without getting a live module runtime. A later session changed `--yolo` or ran `/plan`, and the engine called the earlier factory's `getAllTools`, which throws before the host binds actions. An unloaded module could also leave its callback and WebUI bridge actions behind.

## Decision

`extra` subscribes on `session_start`, after the host binds its actions, and unsubscribes on `session_shutdown`, including unload. The process-wide mode state and permission policy are unchanged. The bridge returns a release function tied to the exact binding, so a late shutdown cannot clear another session's hooks. This follows the teardown ordering in [module hot reload](../architecture/2026-11-06-module-hot-reload.md) without changing the host API.

## Alternatives considered

- **Skip action calls if a factory has no session context.** This prevents the startup exception but retains dormant factories and their closures in the shared engine, and leaves the bridge holding stale actions.
- **Give every session its own mode engine.** This isolates subscribers, but breaks the process-wide WebUI mode selection described in [packages/extra](../architecture/2026-10-12-packages-extra-modes-permissions.md). The shared state is not the problem; its callbacks have the wrong lifetime.

## Consequences

A registration-only instance never receives mode notifications. A live session still receives them until shutdown. `packages/extra/test/webui-mode-wiring.test.ts` exercises an unbound peer during `--yolo` startup, `/plan` after a peer unloads, and reloading without duplicate callbacks.
