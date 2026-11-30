# Worker three slots Implementation Plan

> Execute in this session under the existing authorized checkout; preserve all pre-existing edits. Use test-driven-development and verification-before-completion. No service restart or deployment.

**Goal:** Every Bot has exactly three task execution slots, with durable queued work and safe session reuse.

**Architecture:** Key activity and job ownership by task, count occupancy by Bot (including unresolved runs), and retain session/Case and cross-Bot directory exclusion. Slot release follows confirmed runtime and operation shutdown. Router remains independent; no child-agent orchestration or extra slots.

**Tech Stack:** TypeScript, Bun tests, SQLite runtime store, Codex app-server / Claude SDK.

## Tasks
1. Add failing scheduler tests in test/bot-worker-slots.test.ts: task ownership, strict cap, queue replacement, inherited session, close gate, unknown recovery, targeted stop/delivery. Run bun test with project-local TMPDIR.
2. Update src/cli/bot-runtime/service.ts: activity/job maps by task, Bot enumeration helpers, scheduler fairness and slot reservations, targeted operations, per-run remote channel ownership and fail-closed cleanup. Retain policy, directory and same-session guards.
3. Run new tests and existing Worker/Router/remote/purge/automation regressions; resolve behavior failures with focused cases. Typecheck/build using existing dependencies; all artifacts under .task-three-slots.
4. Review all eight ce-platform-social/docs/digital-person HTML pages, update affected scheduling and recovery descriptions, verify links/JSON/IDs. Record actual test counts and deployment limits.

## Confirmed updates (requirement revision 5)
Owner authorized same-Bot same-directory concurrency and lightweight dynamic edit registration. Do not require a file list at worker creation. Start/resume receives peer goals/progress; discover write needs, then call work_changes inspect/claim/release. Claim overlap is checked atomically and persisted on the Run; project-wide operations claim the root. Original native Shell remains a soft boundary, not a filesystem lock. Keep cross-Bot equal/ancestor directory exclusion, same-Session exclusion and unknown-execution protection.

## Execution notes
- Tests first exposed single-slot behavior, Session-start reservation races, unknown-query truncation, same-millisecond requeue ordering (including answers), unconfirmed shutdown and remote grant cleanup races.
- Independent review followed the requesting-code-review skill. Review corrections have dedicated regressions.
- The scheduler test exercises real same-directory eligibility (no mock of directory exclusion); model clients remain deterministic simulated clients.
- Actual deployment/restart is expressly excluded. Build output stays in .task-three-slots, never replaces the running binary.
