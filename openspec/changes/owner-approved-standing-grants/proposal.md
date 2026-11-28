# Proposal

## Why

The owner needs narrowly scoped, revocable standing authorization for a selected authenticated assistant connection to create reminders, start timers and add list items without repeated bridge approval. The preceding reminder discussion also requires native repeating schedules and readable repeat rules with a trustworthy next scheduled time.

## What Changes

- Add an owner-admin general standing grant for reminder and timer creation on selected Echoes, with Ask every time, Selected Echoes, or All eligible Echoes choices. Add per-Echo task overrides for Ask every time, Allow under the standing grant, or Deny, plus a master Disabled setting that blocks all MCP notification actions for that Echo. Without an active general grant, defaults remain Ask every time; with a matching grant, an unset task override inherits it. Task Allow never creates or widens a general grant.
- Keep list-item grants independent and account-level, with Ask every time, Selected lists, or All eligible lists. Bind grants and overrides to the authenticated owner and exact server-resolved OAuth client connection. Echo and list scopes contain frozen stable-ID snapshots; newly discovered targets are never automatically included.
- Keep controls in the owner administration experience. Show the actual connection, complete scope, master and task settings, recurrence permission and active grants; allow immediate revocation. No MCP tool can create or widen grants.
- Preserve ordinary per-action approval when a direct request has no matching grant. Do not forge approval records, change the global personal-action policy to allow, or bypass client/provider confirmation.
- Extend existing reminder tools with native daily, weekday and selected-weekday schedules. Bind the complete schedule to per-action approval and require an independent explicit recurrence permission for standing authorization.
- Extend reminder reads with the repeat rule, timezone and one reliable next scheduled instant, or explicit unknown. No server-generated series of one-time reminders and no invented future occurrences.
- For optional proactive reminder copies, delegate the home-presence decision to the selected authenticated MCP client, as subsequently requested by the owner. This replaces the earlier requirement for fresh bridge-verified presence; the bridge must not claim that it verified the owner is home. Keep the 09:00-inclusive to midnight-exclusive scheduled-time restriction in `Asia/Jerusalem`. The client also declares direct versus proactive intent; the bridge cannot independently prove that declaration.
- Skip proactive copies without prompting when no grant matches or the proactive time restriction fails. The ordinary reminder remains the client's responsibility and is not changed by the bridge.
- Enforce master Disabled first, then current grant scope and per-task policy, immediately before dispatch, including queued/pending work and proven pre-dispatch attempts. Preserve validation, rate limits, durable deduplication, protected transport and accepted-versus-verified outcomes.
- Add offline tests first, then implementation and automated verification. Prepare a separate actual-client pilot but stop before push, deployment, grant activation or live Alexa calls.

## Capabilities

### New Capabilities

- `personal-standing-grants`: Authenticated-owner administration and narrowly scoped, revocable standing authorization on the existing personal tools, including optional proactive-copy behavior.
- `alexa-reminder-recurrence`: Typed native reminder repeat schedules and evidence-based repeat/next-time read results.

### Modified Capabilities

None in main specs. The active `personal-data-crud` change owns list and notification management and currently requires per-action approval for every write. This change explicitly adds only the three-tool standing-authorization exception to that rule; all other management and approval requirements remain unchanged. At spec synchronization, reconcile that exception with the active management specifications rather than publishing contradictory universal-approval requirements.

## Impact

Primary integration points are `src\personal-service.ts`, `src\http-server.ts`, `src\admin-api.ts`, `src\admin-page.ts`, `src\service.ts`, `src\issuer.ts`, `src\sqlite-journal.ts`, `src\personal-time.ts` and `src\personal-alexa-write.ts`, with existing personal, admin, OAuth and adapter tests. Add a protected journal-backed grant store, not per-device list flags or a separate Alexa command path. No new external presence dependency is proposed.

This is a Milestone C extension, not full personal-data CRUD or the complete MVP. It traces to ARCH-02-06, MCP-02-03/06, CAP-03-04, SEC-02-07, REL-01-08, OSS-05-07 and acceptance criteria 1, 7, 8, 10, 11 and 13. Existing probe-specific outcome and live-test governance remain unchanged.

Non-goals include edit/delete/cancel/stop authorization, urgent speech/volume changes, new timer transport, unrestricted text commands, autonomous reminder recreation, Home Assistant or distributed infrastructure, new grants during migration, and any claim of live recurrence/client compatibility without evidence. Private pilot targets are selected later in the owner UI, not stored in public artifacts.
