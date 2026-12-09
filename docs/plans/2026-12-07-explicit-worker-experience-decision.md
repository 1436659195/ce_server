# Explicit Worker Experience Decision Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Prevent final Worker deliveries from silently skipping experience assessment while keeping the decision to produce a lesson with the digital person.

**Architecture:** Keep the existing `lesson` proposal and add `noLessonReason` as the alternative. Enforce exactly one at the final `work_finish` boundary, persist the reason with the internal result, and show it to Router. Reuse existing `revise` for omissions Router identifies; do not introduce another summarizer or automatic experience creation.

**Tech Stack:** TypeScript, Bun tests, Zod, SQLite JSON records.

---

### Task 1: Reproduce the missing assessment

**Files:** `test/bot-experience-flow.test.ts`, `test/bot-router-contract.test.ts`.

1. Add cases for omitted assessment, blank/oversized reason, conflicting reason and draft, and side-effect-free rejection.
2. Add a case proving the no-lesson reason survives persisted outbox records and Router projection without creating an experience.
3. Add a case where Router requests a lesson through `revise`, the original task resumes, and only the accepted final draft becomes experience.
4. Run `bun test test/bot-experience-flow.test.ts test/bot-router-contract.test.ts`; confirm new assertions fail because the behavior is missing.

### Task 2: Enforce and propagate the assessment

**Files:** `src/cli/bot-runtime/experience-tools.ts`, `service.ts`, `types.ts`, `store.ts`, `router.ts` in the same directory.

1. Expose `noLessonReason` as a trimmed nonempty string of at most 300 characters; final deliveries require exactly one of it and `lesson`.
2. Validate before usage bookkeeping, result publication, or completing the task. Keep historical stored results and direct store callers readable.
3. Propagate the reason through `finishTask`, outbox, and `routerContext.workerMessage`.
4. Exempt public-part stage deliveries from final assessment; reject an attempted stage-only lesson rather than silently dropping it.
5. Update Worker guidance to include reusable workflows and verified troubleshooting; update Router guidance to review the assessment and use existing bounded `revise` when it identifies a meaningful omission. No per-task forced lesson or new background model call.

### Task 3: Regression checks and documentation

**Files:** `test/bot-worker-lifecycle.test.ts`, `test/bot-worker-slots.test.ts`, `test/bot-automation-router.test.ts`, `test/bot-peer-service.test.ts`, `test/bot-group-runtime.test.ts`, `docs/experience-lifecycle.md`.

1. Adapt existing final-delivery fixtures explicitly to the new contract; preserve negative cases and public-stage coverage.
2. Update lifecycle documentation, including legacy results and assessment without automatic saving.
3. Run focused experience, Worker, Router, automation, group and peer tests, then `bun run typecheck`.
4. Request independent review of the task-specific changes against the saved working-tree baseline. Address material findings and rerun affected checks.

Production deployment/restart and retroactive generation for historical tasks are outside this change. Preserve all pre-existing workspace changes.
