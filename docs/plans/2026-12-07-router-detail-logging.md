# Router Detailed Logging Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make each Router request, supplied instructions, context, tool exchange and committed decision inspectable in local logs so prompt deployment and conversation behavior can be distinguished.

**Architecture:** Extend the existing RouterTrace lifecycle with a bounded, streaming `router-detail.jsonl` event log. Keep the summary log intact; capture the exact application inputs before transport calls and the validated decision after commit. Filter credentials, omit reasoning items, restrict file access, rotate logs and purge records with their Bot.

**Tech Stack:** TypeScript, Bun tests, Node filesystem and SHA-256.

---

### Task 1: Detailed trace events and storage

**Files:** Modify `src/cli/bot-runtime/router-trace.ts`; add `test/bot-router-detail.test.ts`.

1. Write failing tests for request/tool/decision/outcome correlation, prompt hashes, nested credential filtering, public output selection, truncation, rotation, purge and failed writes.
2. Run `bun test test/bot-router-detail.test.ts` and confirm the missing behavior fails.
3. Extend RouterTrace with an optional root directory, immediate event writes, `request`, `accepted` and `decision` methods, and automatic lifecycle events from existing methods.
4. Run the new tests together with `test/bot-router-trace.test.ts`.

### Task 2: Real Router integration

**Files:** Modify `src/cli/bot-runtime/service.ts`; add `test/bot-router-detail-integration.test.ts`.

1. Write failing service tests using the existing fake RuntimeClient pattern, capturing actual startThread/startTurn inputs.
2. Pass the local log directory to RouterTrace. Record requests immediately before initial and nudge turns, accepted transport IDs after startTurn, and the bound decision after commit.
3. Verify instructions, context, replies, session reuse and nudge inputs are represented accurately, and normal routing still delivers replies.
4. Run focused Router tests and `bun run typecheck`.

### Task 3: Documentation and local activation

**Files:** Add `docs/router-diagnostics.md`; build artifacts under `dist/deploy/20261207-router-detail/`.

1. Document event fields, file paths, filtering, limits and the distinction between recorded application input and private model reasoning.
2. Review the changes and verify no reply policy or Bot data changed.
3. Compile a staged Linux binary, verify its new logging code, back up and atomically replace the local executable, and restart when no Worker is active.
4. Verify service health, active version and executable hash. Use isolated test logs to validate behavior; production logs begin with subsequent real traffic.

No commits or remote publishing are part of this task. The user authorized implementation in this session, so execute directly.
