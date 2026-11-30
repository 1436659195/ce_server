# Configurable Proactive Contact Hours Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Remove the fixed 09:00–22:00 restriction for current device testing and let the owner configure an optional contact window beside the APP timezone.

**Architecture:** Reuse the existing proactive contact settings, revision checks, persistent SQLite JSON, Router and outbox. `hours?: {start: 'HH:mm', end: 'HH:mm'}` is optional in stored contact/view; a patch accepts `null` to select all day. New and existing contacts without hours stay unrestricted. Explicit windows follow the selected IANA timezone, support midnight crossings, include the start and exclude the end. Keep the existing idle wakeup and delivery verification. Advertise `capabilities.proactiveContactHours: 1` without changing the existing capability version.

**Tech Stack:** TypeScript, Bun/SQLite/Zod, React, Vitest, Capacitor Android, agent-browser.

---

### Task 1: Runtime and protocol

Files: `src/cli/bot-runtime/proactive.ts`, `types.ts`, `service.ts`, `router.ts`; tests `test/bot-proactive.test.ts`, `test/bot-proactive-runtime.test.ts`.

1. Write and run failing regressions for optional hours, invalid values, round trip, timezone and midnight boundaries, and stale delivery after a window closes.
2. Add the optional schema; parse it before writing any configuration. Missing field preserves hours, `null` clears them. Preserve idempotency and ownership checks.
3. Gate claims, send commit and queued delivery only when hours are explicitly configured. Include hours in Router context and capability response.
4. Run proactive/runtime regressions and `bun run typecheck`.

### Task 2: APP settings and release

Files under `ce-platform-social`: contract types, `src/social/botRuntime.ts`, `src/social/messages/BotProactiveSettings.tsx`, existing runtime settings tests.

1. Add failing tests for all day, explicit windows, persistence/confirmation, invalid ranges and old-CE capability handling.
2. Add “可联系时段” next to timezone: all day or specified interval, native time inputs for start/end, selected timezone caption and clear cross-midnight wording.
3. Send `hours: null` when clearing; require explicit backend capability and matching confirmed settings before showing success.
4. Run affected Vitest and type/build checks; build signed APK with a new versionCode (previous release 140), preserve unrelated modifications.

### Task 3: Integrated verification and local deployment

1. Use agent-browser against the actual UI and an isolated real CE environment to save a window, refresh, clear it and verify persistence. Keep credentials private and clean test processes.
2. Verify backend regressions, build the exact reviewed source and test the compiled daemon lifecycle.
3. Back up the live binary and deployment metadata; verify no active work, atomically replace via existing `ce-daemon.service`, and verify pairing, relay and all existing Jupyter terminals survive.
4. Leave the owner's existing contact unrestricted; inspect the real Bot's autonomous model judgment after deployment. Report actual planning/sending evidence accurately. A physical phone display/read receipt requires the owner's real-device observation; do not fabricate it.
5. Do not reinstate a default window until real-device acceptance. The owner may explicitly choose a window from APP settings.
