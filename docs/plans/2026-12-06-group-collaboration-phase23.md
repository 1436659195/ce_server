# Group collaboration phases 2 and 3 implementation plan

> Execute in this session using writing-plans, subagent-driven-development, test-driven-development, and verification-before-completion. User authorized implementation on 2026-12-06; no further design approval is needed.

**Goal:** Deliver the encrypted group blackboard, feasibility gate, deterministic task ownership, and the complete execution/recovery/experience loop described in the December 2 group collaboration design.

**Architecture:** Group collaboration belongs to the digital-person application, with its own durable SQLite projection and command/outbox ledger. IM carries an opaque encrypted application payload and retains ownership of identities, membership, encryption, message durability and attachment access. Each card has one explicitly pinned coordinator; all other clients submit authenticated commands, so concurrency never relies on independent machines making competing CAS decisions.

**Tech stack:** TypeScript, Bun SQLite/tests, existing CE Runtime and signed encrypted IM, React v3.

## Working boundaries

- Backend worktree: `.task-group-phase23/backend`; frontend snapshot: `.task-group-phase23/frontend`; preserve both original working directories and their existing changes until verification and conflict-checked integration.
- Baseline SHA manifests are outside both snapshots. No production databases, credentials, conversations, daemon restart or deployment are required for development.
- Use source-level CodeGraph in the indexed original backend for exploration; snapshots are not independently indexed.
- Ordinary peer requests remain restricted helpers. Owner-confirmed blackboard work uses ordinary Runtime tasks with checked source-message evidence, original permissions, and goal/claim fencing.

## Task 1: Shared contracts and opaque encrypted application messages

Files: `src/shared/group-collaboration.ts`, `src/shared/messaging.ts`, `src/shared/group.ts`, `src/cli/messaging/engine.ts`, `src/cli/messaging/store.ts`; matching frontend group and messaging contracts/engine.

1. Add meaningful failing round-trip tests for signed and legacy application payloads, offline retry, authenticated author identity, and hidden events not affecting chat unread/preview.
2. Implement bounded opaque `application: { namespace, version, payload }` inside encrypted message plaintext; retain signed envelope compatibility.
3. Ensure persistence/replay preserves the payload, and IM never imports group collaboration business logic.
4. Run targeted transport tests and type checks.

## Task 2: Durable blackboard and authoritative commands

Files: new `bot-runtime/group-collaboration-{store,service}.ts`; `test/group-collaboration-{store,service}.test.ts`.

1. Add failing behavior tests for four board sections, trusted coordinator, per-item revisions, idempotent commands/receipts, stale revision rejection, restart recovery, and durable outbox.
2. Implement cards with owner goal/acceptance, facts with source/time, dependency tasks/claims/lease/artifacts, and blockers/approvals.
3. Require authenticated current membership and owner commands for goal/confirmation/control; member proposals must match their actual member and bot identity. Pin coordinator using an authenticated owner creation intent; reject forged snapshots.
4. Support multiple isolated cards, explicit archive and capacity feedback.
5. Verify persistence and cross-host command ordering with independent databases.

## Task 3: Assessment, ownership and feasibility gate

Files: shared contracts/domain service; Runtime adapter and model prompts.

1. Add failing tests for can-do/probe/veto/out-of-scope assessments, machine/permission requirements, verified experience ranking, load tie-breaks and independent reviewer.
2. Collect silent assessments with bounded model calls and actual host capability cards. Model text cannot invent machine access, authorization or verified experience.
3. Produce feasible/partial/needs-spike/infeasible; only owner-confirmed all/partial/probe branches execute. Probe is read-only. Missing assessments/permissions remain explicit blockers.
4. Limit discussion to two rounds and force summary on no factual/state progress. Never equate relevance with execution authority.

## Task 4: Runtime execution and safe recovery

Files: `bot-runtime/service.ts`, `types.ts`, `store.ts`, new `group-collaboration-runtime.ts`, `messaging-bridge.ts`, `main.ts`.

1. Add failing tests for confirmed unique task creation from real owner source, existing permission preservation, dependencies, outputs/attachments and old-result rejection.
2. Attach `groupWork` identity to ordinary tasks and validate goalEpoch/claimEpoch/lease at start, pump and tool authorization. All results return to the same card/item.
3. Persist local execution commands and retry after restart. Reuse Runtime queues and three worker slots.
4. On lease expiry fence old claims. Read-only work may be reassigned after fencing; side-effect work requires proof of old execution exit with no unknown operations. Otherwise expose a blocker rather than retrying blindly.
5. Goal changes increment goalEpoch, cancel/fence old executions and isolate late results. Pure additions append to the existing task. Dependencies and multiple cards remain independent.

## Task 5: Experience and capability-card loop

Files: Runtime adapter/service and existing experience library integration.

1. Add failing tests for exactly-once completion integration and approved public experience tags.
2. Reuse existing lesson draft/acceptance behavior; do not create a second experience library or expose private lesson text.
3. Publish host-derived capability/load/reach metadata and only group-disclosable verified experience tags. Refresh after accepted completion and changes.

## Task 6: Frontend blackboard and controls

Files: new frontend `core/group-collaboration/*`, `components/GroupBlackboardPanel.tsx`, `ChatRoomView.tsx`, `api/realClient.ts`, domain types and styles/tests.

1. Add failing projector tests for authenticated coordinator, stale/foreign snapshots, command acknowledgments, reconnect/cache replay and hidden application events.
2. Render the compact expandable board, four sections, multi-card switching, provenance, assignee/dependency/lease/output state, capabilities and blockers.
3. Provide create, confirm all/partial/probe, append, steer, cancel and archive controls; require actual authority receipts before claiming business success. Surface pending/error states.
4. Reuse existing inline approval actions where applicable. Explicitly surface unavailable/mixed-version capabilities.
5. Verify component behavior, typecheck/build and a browser interaction scenario with a deterministic local fixture.

## Task 7: Acceptance and integration

1. Run spec review against every Phase 2/3 item; fix every material gap, then run independent quality/security review.
2. Test independent-host encrypted transport and Runtime integration: concurrent commands, duplicate replay/restart, wrong owner/coordinator, membership changes, four feasibility outcomes, bounded discussion, dependency execution, lease barriers, goal changes, multi-card isolation, completion/experience.
3. Run full backend/frontend regressions, typecheck and production build; record actual results and any physical-device/real-model limits honestly.
4. Conflict-check baseline manifests and copy only task changes back into original directories. Repeat required checks against final source, document usage and delivery status. Building release artifacts is permitted; do not imply services were restarted or a phone was upgraded.

## Acceptance rule

Neither successful unit tests nor a rendered mock is sufficient to call both phases complete: the real messaging bridge, real Runtime task path, authoritative state, frontend actions and recovery barriers must all be connected and verified. Physical phone and live paid-model checks must be recorded separately from deterministic integration tests.
