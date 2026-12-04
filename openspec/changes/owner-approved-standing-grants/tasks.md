# Tasks

In each implementation group, write and run the behavioral tests first and retain the expected failing evidence before implementing the behavior. Automated tests use synthetic fixtures and the existing no-network guard.

**Authorization boundary:** stop after group 6 and report the local result. Do not push, deploy, activate production grants, initialize a live Amazon session or dispatch live Alexa calls. Group 7 requires a separate new owner request and recorded pilot authorization; this change request is not that authorization.

## 1. Durable grant policy and migration

- [x] 1.1 Revise offline store tests for the general reminder/timer Echo grant, list grants, default Ask, owner-global master Disabled precedence, per-task Ask/Allow/Deny, frozen selected/all snapshots, wrong owner/client, recurrence permission, revocation and migration; verify each new policy case fails before the store changes.
- [x] 1.2 Rework the protected journal-backed policy store to represent general Echo grants, master Disabled and per-task overrides while retaining separate account-level list grants, lifecycle audit, the existing catalog format and stable key; verify task Allow cannot create or widen a grant and migration activates nothing.
- [x] 1.3 Re-run and adapt persistence/integrity/rollback tests for failed activation, policy updates and revocation, encrypted private scope material and revoked grants remaining revoked after restart; verify logs/store inspection contain no personal payload or usable credential.
- [x] 1.4 Update existing configuration/deployment and personal capability documentation to describe layered Echo policy, list-grant independence, defaults, durable-store/key requirements and rollback-to-Ask; verify descriptions match tested migration and recovery behavior.

## 2. Owner administration and exact scope review

- [x] 2.1 Extend admin/OAuth tests for owner-only grant routes, forbidden MCP self-grants/catalog fields, strict origin/content-type/body validation, wrong principal and connection-name spoofing; verify expected failures before adding routes.
- [x] 2.2 Adapt the server-authenticated owner APIs to preview, activate and revoke general Echo grants, master-disable/task-override policy and independent list grants; verify 2.1 still passes without exposing tokens, OIDC payload dumps or claimed identities.
- [x] 2.3 Add and satisfy draft/policy tests for five-minute expiry, replay, tampering, current eligibility, exact stable-ID snapshots, master Disabled, task overrides, rename/duplicate labels and incomplete All eligible inventories; verify policy changes cannot widen a displayed scope or send an Alexa write.
- [x] 2.4 Extend admin-page tests first, then add general reminder/timer grant controls, per-Echo master Disabled and task overrides, separate account-level list controls, explicit recurrence permission, active-policy display and revocation; verify defaults, precedence, exact scope review and client-delegated presence/shared-connection disclosure.
- [x] 2.5 Update existing owner administration documentation with the layered policy, review/activation/revocation flow and connection isolation limits; verify instructions reflect tested UI/API behavior and contain only synthetic examples.

## 3. Existing MCP dispatch and revocation boundary

- [x] 3.1 Extend personal-service and MCP tests across general Echo grants, master Disabled and task Ask/Allow/Deny precedence, including allowed reminder/timer/list-item operations, denied/out-of-scope targets, task Allow without a grant, disabled Echo despite approval, wrong owner/client, newly discovered targets, missing mutate scope, invalid arguments and rate limits; verify cases fail before policy authorization is wired.
- [x] 3.2 Implement the policy precedence in the existing personal service/HTTP composition without changing global approval policy or protected timer transport; verify 3.1 passes, direct requests retain approval fallback, and disallowed edit/delete/cancel/stop/urgent/volume operations gain no permission.
- [x] 3.3 Add race/fault tests first, then implement synchronous current-policy validation plus durable operation/audit reservation at the actual dispatch boundary; verify revocation or master-disable changes during preparation/queue waits and before proven-unsent attempts prevent dispatch, while changes after submission do not imply cancellation.
- [x] 3.4 Add and satisfy concurrent operation-key, changed-argument, cross-client replay, lost-response, failed-audit, failed-final-record and restart tests; verify at most one dispatch, private replay isolation, unknown-without-resend and preserved historical outcomes.
- [x] 3.5 Add and satisfy native/chat/web fallback regression tests, including direct requests without grants, invalid supplied approval, pending decline, grant activation while a request is pending, master Disabled and revocation before dispatch; verify no approval nonce is forged, Disabled cannot be approved around and an existing decline cannot be bypassed.
- [x] 3.6 Update tool descriptions and existing capability docs to distinguish general Echo authority, task overrides, master Disabled, list grants, ordinary approval, accepted/verified/unknown outcomes and upstream confirmation limits; verify schemas and description tests cover only the three eligible tools.

## 4. Native recurring reminder creation and reads

- [x] 4.1 Add recurrence schema/time/adapter contract tests for daily, Monday-Friday and selected-weekday schedules, one-time compatibility, full schedule binding, invalid rules, duplicate/empty weekday sets, mismatched start date, timezone/DST validation and host-timezone independence; verify expected failures before implementation.
- [x] 4.2 Implement bounded optional repeat input and canonical scheduling through the existing reminder tool, service and protected native adapter; verify 4.1 against the exact pinned-library recurrence vocabulary without host-local defaults, arbitrary RRULE, alternate command routes or one-time recreation.
- [x] 4.3 Add and satisfy reminder-read fixtures for recognized rules with explicitly unknown next time, one-time versus unknown recurrence, stale/conflicting fields, unknown native shapes and `alarmTime` not being promoted to the next occurrence; verify repeat rule/timezone output preserves read authorization, source bounds and legacy compatibility. Add a known next-time case only after a source field with demonstrated next-occurrence semantics is established.
- [x] 4.4 Add and satisfy tests confirming valid repeating requests are rejected before approval or grant use and the protected adapter never dispatches/retries them while the native route lacks a safe contract; preserve existing one-time schedule approval-binding coverage. Keep changed-repeat approval binding and grant-backed recurring dispatch tests as prerequisites for any later enabling of recurrence.
- [x] 4.5 Record source/contract evidence and experimental or unavailable recurrence state in the existing personal capability matrix; verify the record distinguishes mock acceptance from Alexa adopting a timezone/repeat rule, and does not mark missing live evidence as verified.

## 5. Client-delegated optional proactive copies

- [x] 5.1 Add tests for optional direct/proactive-copy intent, default direct compatibility and missing/stale/unknown/claimed-home metadata; verify no metadata grants permission or is labeled bridge-verified, and a client-chosen eligible copy needs no home flag.
- [x] 5.2 Implement client-delegated context reporting and the declared-proactive Asia/Jerusalem schedule restriction; verify 08:59:59 and 00:00:00 skip, 09:00:00 and 23:59:59 pass, and UTC/date/DST cases use scheduled local time rather than host or dispatch time.
- [x] 5.3 Add and satisfy skip tests for no/revoked general Echo grant, master Disabled, unavailable target, missing recurrence permission, invalid schedule and proactive repeats outside the supported local-time/timezone contract; verify zero owner-review rows, approval events/prompts or Alexa writes and no external normal-reminder mutation.
- [x] 5.4 Update existing client guidance and owner grant disclosures to state that presence and direct/proactive classification are client-delegated, normal reminders remain external, and bridge grants do not suppress mandatory client/provider confirmation; verify documentation removes the superseded trusted-presence/freshness guarantee.

## 6. Offline integration and local handoff

- [x] 6.1 Exercise policy administration and each existing personal tool through the real MCP SDK against the local mock server, including master Disabled, task overrides, revoked grants and direct approval fallback; verify authenticated transport uses server identity and no live Alexa network path is reachable.
- [x] 6.2 Run `npm test`, `npm run typecheck`, `npm run lint` and `npm run scan:secrets`, plus strict OpenSpec validation; verify all applicable checks pass and record only sanitized results for changed behavior.
- [x] 6.3 Verify all new tests are offline, all defaults remain Ask, master Disabled cannot be bypassed, the personal action policy and urgent/volume controls are unchanged, and supported/experimental/unverified documentation matches evidence; deliver the local implementation result and explicitly stop before publishing, deployment, activation or live calls.

## 7. Separately authorized actual-client pilot

- [x] 7.1 Only after a separate owner request, obtain recorded approval for any publish/deployment step, the exact authenticated connection, private scope snapshots, parameters, timing and live pilot calls; verify the approval is distinct from this implementation request and includes required live preflight/read access.
- [x] 7.2 After separately authorized rollout, have the owner activate only the reviewed pilot scopes through the authenticated admin UI; verify the displayed exact Echo/list IDs, connection binding and recurrence permission match the recorded approval, with no automatic activation.
- [x] 7.3 Through the intended actual MCP client, send exactly one approved reminder, one timer and one list-item addition; verify each operation's audit/grant use and bounded independent readback, recording accepted separately from verified and stopping on unknown without resend or cleanup writes.
- [ ] 7.4 Verify native repeat rule and reliable next scheduled time only if the pilot reminder was expressly approved as recurring; otherwise obtain separate later approval and leave recurrence live compatibility unverified. Verify no repeated one-time fallback or invented next time is reported.
- [ ] 7.5 Record actual client/provider confirmation behavior and owner revocation results, using a denied post-revocation request or mocks rather than an unapproved fourth Alexa write; verify sanitized evidence documents residual limitations before any support claim.

On 2026-11-29, after separate approvals for read-only preflight, exact scope activation and the three live actions, the owner reported that the intended client accepted each action, that bounded readback independently matched each, and that audit confirmed grant use for all three. The owner reported no client/provider confirmation. These results were not independently inspected by the CLI. The owner chose to retain the two pilot grants; revocation has not been tested. Recurring creation remains unavailable and was not tested. No cleanup or additional live write was authorized.

## Workflow follow-up

- Reconcile the narrow standing-authorization exception with the active `personal-data-crud` management specs during an explicitly requested spec synchronization; preserve its unrelated unfinished CRUD and client/live tasks.
- Archive only after the project's review and evidence gates are satisfied; planning artifacts or passing mocks alone do not complete the live pilot.
