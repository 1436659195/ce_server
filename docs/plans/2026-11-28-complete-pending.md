# Complete pending digital-human features Implementation Plan

> Execute in this session with test-driven development and independent spec/quality review. Preserve the pre-existing retirement implementation and unrelated workspace changes.

**Goal:** Finish autonomous contact, semantic memory review, the reviewed legacy-memory corrections, reliable local CE supervision, conversation evaluation and release of CE/relay/Android changes.

**Architecture:** One durable proactive state machine shares the existing SQLite connection, Router queue and outbox; user automation remains independent. Memory review shares the existing source/version-validated memory writer. Reuse deployment and APK tooling; systemd supervises the existing daemon with its current identity and explicit Jupyter parameters.

**Tech Stack:** Bun/TypeScript, SQLite, Zod, React/Vitest, systemd, existing Codex/Claude adapters, Android Gradle.

---

## Contract and implementation boundaries

- Autonomous contact is a distinct internal source: idle planning, due-time review, disabled/waiting states, contact hours, frequency/cost limits and source/conversation revision checks. It must never manufacture user messages, register user automation, change memories or start project work.
- Persist decisions across restarts. Explicit owner disable survives ordinary messages and configuration changes; explicit enable is required to clear it. Legacy bots start disabled until enabled with a valid IANA timezone.
- Eligible planning starts after ten minutes of actual visible silence and no input/work/reply backlog. A schedule records purpose and evidence, not a message guaranteed to send. Review uses current context; sends at most one bubble, then waits for a real owner response. Cancel stale unsent drafts; preserve unknown delivery without generating a new message ID.
- Memory review is bounded and shares one semantic memory worker with extraction; missing or revoked evidence cannot produce new facts, silently extend deadlines or promote preferences. Verified unchanged records clear their review flag; ambiguous cases remain flagged with bounded retry. Legacy correction is dry-run first, per-record source/version guarded, idempotent, backed up and logged.
- Public runtime view gains `capabilities.proactiveContact: 1` and `proactive: {enabled, timezone, revision, decision, nextAt?, topic?}`. Update patch carries `proactive: {enabled,timezone,expectedRevision,requestId}` independent of runtime revision.

## Task 1 — Durable proactive contact and integration

Files: new `src/cli/bot-runtime/proactive.ts`, `test/bot-proactive.test.ts`; modify store/types/router/service and retirement tests.

1. Add failing tests for idle gating, single claims, due review, owner disable/enable, user-message invalidation, waiting after send, retries/limits, restart, and purge barriers.
2. Run `bun test test/bot-proactive.test.ts`, confirm missing behavior fails.
3. Implement the state machine using existing JSON-row storage and transactions, one owner for decisions and leases; add Router source/decision integration and outbox validation.
4. Extend real runtime fixture tests for independent automation, solved-before-due silence, disabled ordinary chat, new message during inference/send and source revocation.
5. Run focused tests and typecheck, then independent specification and quality review.

## Task 2 — Memory review and guarded legacy corrections

Files: memory-library.ts, memory.ts, new review tests and `scripts/bot-memory-corrections.ts`; service integration coordinated by controller.

1. Add red tests for clearing reviewed flags, preserving ambiguous flags, source/version validation, and idempotent migrations.
2. Reuse semantic extraction/writer; add only the minimal review operation and bounded selection/retry state. Include original valid user evidence in review context and forbid unsupported rewrites/deletion.
3. Prepare a correction preview matching only the ten previously audited memories by bot, original evidence and current revision. Exit temporary task-local rules from active disclosure while preserving history; narrow the verified CE-only convention. Do not apply live changes until preview reviewed and backup saved.
4. Run focused memory and migration tests, specification and quality review, then controller connects the scheduler.

## Task 3 — Settings and frontend completion

Files: runtime contract/provider, BotRuntimeSheet and related tests.

1. Red tests for contact switch/timezone, unsupported-server compatibility, independent revision conflicts and disabled persistence.
2. Add concise user controls/status using existing sheet and RPC, with independent contact revision and meaningful errors.
3. Confirm retirement cancels contact state/cache. Run relevant Vitest tests and production build; browser lifecycle verification on isolated CE.

## Task 4 — Verification, supervision and releases

Files: existing release scripts, narrowly scoped systemd installer/helper if needed, verification docs.

1. Inspect actual relay deployment and APK distribution contracts without exposing credentials. Prepare staged artifacts and rollback before restarting any production process.
2. Complete blinded comparison of existing 24x3 natural-conversation pairs, record all criteria and limitations; fix observed material problems rather than asserting scores from tests.
3. Run complete affected backend/frontend checks, browser tests and compiled-binary integration; inspect patch for duplicated state, needless abstractions and unsafe shortcuts.
4. Apply the incremental isolated delta to original workspaces after confirming originals unchanged. Preserve old deployment and pairing, install systemd with current explicit Jupyter arguments, deploy CE and relay updates, build/publish APK through repository conventions.
5. Apply reviewed legacy-memory corrections with backup. Confirm sustained CE/relay health and unchanged identity, controlled restart recovery, current APK artifact/checksum and no leaked test processes/credentials.
6. Record exact versions, validation, deployment scope and remaining external constraints; do not claim handset installation or human ratings that were not observed.
