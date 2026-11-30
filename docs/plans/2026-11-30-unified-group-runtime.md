# Unified group runtime Implementation Plan

> Implementation uses test-driven-development and verification-before-completion; independent subsystems use dispatching-parallel-agents. Existing dirty work is baseline, not disposable. No deployment/restart or global installation.

**Goal:** Implement the approved unified Bot conversations/group/knowledge/permission design and report all 55 checks honestly.

**Architecture:** Extend existing BotRuntimeStore/Service, ChatHub and encrypted GroupRegistry. Stable conversations, source policies and versions feed bounded audience views; one-shot relevance precedes normal Router. Existing task IDs, three slots and inbox/outbox remain authoritative. Remote collaboration uses provider-side concrete capabilities, not arbitrary shell-as-readonly.

**Tech Stack:** Bun/TypeScript/SQLite CE+relay; React/Vitest APP. All temp/cache/build files stay under project.

## 1. Preserve baseline and read contracts
- Record CE dirty diff/hashes in `.task-unified/`; APP has stale git-worktree metadata: use file snapshots, do not repair external git paths.
- Read `deliverables/数字人群聊与跨会话统一最小方案.txt`, original test plan and reviews; newest same-Bot unified knowledge and one-shot gate override R2 hard isolation.
- Run focused existing tests first where touching behavior. Build each subsystem locally.

## 2. Common conversation/policy model (root)
- New `src/cli/bot-runtime/conversations.ts` and tests: stable identity, role snapshot, disjoint membership windows, activity/Top3 pagination, audience/provenance/version checks, completeness.
- Extend `types.ts`, `store.ts` with persisted conversation records and scoped history, additive fields. Legacy DM stays readable/private. Write failing SQLite persistence/ACL/source-invalidity tests, run red, implement and rerun.
- Common trusted conversation snapshot: `{ id, kind:'dm'|'group', ownerPhoneId, epoch, revision, roles:[{botId,memberId,machineId,name,role,description}], joinedSeq, leftSeq?, active }`; exact shared transport mapping reviewed before activation.

## 3. Remote provider (independent domain)
- Extend `remote-grants.ts`, add bounded provider file-operation API, tests. Concrete grant binds requester/helper/beneficiary/task/directory/read-write-execute/expires/revision and revocation. No plaintext credentials in model/UI.
- Existing grant terminal path must refuse restricted/expired grants; realpath/symlink escape checks and per-operation validity. Restricted arbitrary shell is unsupported unless sandbox can prove restriction; fail closed.
- Export integration helpers to root; root alone edits `main.ts`/`chat.ts`/runtime service.

## 4. Relay (independent domain)
- `shared/group.ts`, `relay/groups.ts`, relevant tests: stable Bot identities/roles, authoritative membership version and read windows, capability negotiation, immutable scope/targets, reject revoked/stale epochs. Keep encrypted payload semantics; no LLM/cleartext role parsing in relay.
- Distinguish human fanout, normal Bot message cache, structured peer request/result with verified source. No directory authorization from group identity.

## 5. APP (independent domain)
- Existing group provider/contracts, BotMemberSheet/GroupChatPanel/BotWorkCard: role editing, scope-bound views/controls, remote collaboration approval card showing who helps whom/task/directory/operations/expiry/revocation. Tests first with mocked provider contract, not fake implemented buttons.
- Publish chosen RPC/control shapes to root immediately. No APK delivery; local web build first, release APK only if available toolchain and no outside writes.
- Review/update all eight digital-person pages after root shares actual implemented behavior; distinguish limitations and untested phone checks.

## 6. Core receive/gate/Router (root)
- `chat.ts`: validate human/owner/group snapshot, persist each Bot receive before shifting chat queue; ingest all visible history including unrelated messages. Replies honor reply.groupId, not hardcoded DM.
- `service.ts`, `router.ts`: one ephemeral restricted no-tool gate turn/message; malformed/timeout uncertain, direct @ conservative pass. Normal Router batches only one conversation, audience-only context and tools. Same Bot own history/tasks/memory/experience unify with read vs disclose policy. Preserve original slots and unknown cleanup.
- Add real service integration tests proving group and DM tasks share slots and cross-conversation query/append/stop preserve original task/version/destination. Freeze private additions: never feed them into group generation; explicit approved sharing or private result.

## 7. Collaboration and invalidation (root)
- Durable root/request/result/limits/cancel, peer source not relabeled human; provider approval before remote directory. Waiting dependency exits/releases, resumes same task with result. Source changes invalidate derived/context/outbox before new use.
- Source labels come from host observed reads; model cannot declassify. Search/attachments/title/error all obey same policy.

## 8. Verification and integration
- Focused red/green suites by domain; integrate actual contracts, then CE full tests/typecheck/build and APP tests/typecheck/build. Cache/temp/env paths explicitly project-local.
- Request independent spec then code-quality review; repair important findings and rerun affected checks. No commits overwriting baseline, no service mutation.
- Enumerate C01..C27, X01..X04, review1..12, H01..H12 with implementation path, executed test evidence, phone/multi-account dependencies. A static map is not a pass.

## 9. Deliver
- `deliverables/数字人群聊实施与验证报告.txt`: plain language usable changes vs source-only/not deployed, exact commands/results, remaining limitations, reproducible phone/multi-machine steps, actual build paths and all 55 statuses.
- Export actual TXT and work_finish with current revision; never claim real-model/phone/55 complete absent evidence.
