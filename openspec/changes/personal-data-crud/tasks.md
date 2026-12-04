# Tasks

Checked tasks record the delivered baseline, including the original mandatory owner-web approval flow. Section 6 tracks the separately approved device-style MCP revision; those historical checkboxes do not establish that the revised approval, names or management-read requirements are implemented. Full CRUD and live certification remain incomplete.

## 1. Capability evidence and safe transport

- [x] 1.1 Produce a sanitized operation matrix for list containers, list items, timers and reminders, including CRUD and stop/cancel/pause distinctions, pinned upstream signatures, evidence, limitations and live status; verify every requested operation has an entry.
- [x] 1.2 Investigate the missing Alexa consumer routes, notification versioning, exact payloads and response contracts using read-only source evidence; record findings and explicitly seek an owner scope decision if a required operation cannot be safely established.
- [x] 1.3 Add narrowly scoped proof-of-write protection for established personal write paths and endpoint-specific response handling; verify with offline contract and fault-injection tests covering nested retries, authentication failures, non-2xx, malformed and empty responses.
- [x] 1.4 Prevent personal request and response data from reaching normal or diagnostic logs, including upstream logging; verify redaction with synthetic sensitive payloads and document the limitation.

## 2. Shared authorization and durability - delivered owner-web baseline

- [x] 2.1 Add independently disabled-by-default personal-write configuration and typed service wiring; verify disabled registration, read-only compatibility and authorization scope failures.
- [x] 2.2 Integrate exact-operation owner-web approval including target, parameters and preconditions for every client; verify declined, missing, expired, changed, reused and cross-principal approvals do not dispatch.
- [x] 2.3 Implement principal-scoped idempotency, privacy-preserving keyed argument and target digests, durable pre-dispatch records and crash recovery; verify duplicate keys, conflicting arguments, persistence failures and no replay after uncertain dispatch or restart.
- [x] 2.4 Document configuration, consent flow, journal privacy and uncertain-outcome semantics; verify documentation matches the implemented controls.
- [x] 2.5 Add durable, short-lived, encrypted owner-review requests for every client, retaining exact-operation and principal/client binding, atomic single use, expiry, precondition rechecks and existing dispatch/idempotency guarantees.
- [x] 2.6 Add an independently authenticated owner review page and decision endpoint with safe rendering, origin/CSRF protections and a content-free best-effort approval event; allow the originating client to check and retry without a decision itself dispatching a write.
- [x] 2.7 Test the owner-web flow offline, including unauthorized access, forged MRTR, model confirmation and event bypass attempts, changed state, cross-principal/client and replay attempts, expiry, concurrent decisions, restart, encryption, retention, privacy and callback failure; preserve other capability families' approval behavior.
- [x] 2.8 Document owner-web setup, review and retry, privacy, event delivery limitations and unverified client compatibility; rerun affected tests, typecheck and lint.

## 3. Alexa list management

- [ ] 3.1 Implement typed list-container create, read, rename/update and delete via established safe routes; verify successful and unsupported paths with adapter and MCP contract tests, and record any unresolved routes without marking full CRUD complete.
- [x] 3.2 Implement list-item create, read, update, completion/reactivation and delete using bounded inputs and conditional versions; verify version conflicts, missing metadata and changed item content do not cause blind writes.
- [x] 3.3 Test list-specific outcome classification, ambiguous creation readback, scoped access and untrusted list text; document supported and unverified operations with sanitized examples.

## 4. Alexa timer and reminder management

- [ ] 4.1 Implement typed reminder create, read, update, cancel and delete via established safe routes, resolving device and notification metadata internally; verify payloads, target selection, invalid inputs and unknown outcomes offline.
- [ ] 4.2 Implement typed timer create, read, update, stop/cancel and delete via established safe routes; verify each supported path and explicit unsupported responses without substituting a reminder, delete or pause.
- [x] 4.3 Implement timezone-aware reminder scheduling and bounded timer durations; verify offsets, DST ambiguity and nonexistent local times, and document input semantics.
- [x] 4.4 Test notification-specific approval binding, stale state, repeat requests, reconciliation and privacy; document operation-level compatibility and verification limitations.

## 5. Integration and separately approved live verification

- [x] 5.1 Run the targeted offline tests, typecheck and lint, and fix regressions; verify existing personal reads and unrelated tools remain compatible.
- [x] 5.2 Prepare a sanitized live-test plan that specifies exact operations, devices, parameters, approval channel, cleanup and evidence, without sending Alexa requests; verify each live action requires separate owner approval and do not infer cancellation or cleanup permission from creation approval.
- [ ] 5.3 After the required owner approval, independently live-test each claimed supported list operation and record sanitized results; leave untested operations explicitly unverified.
- [ ] 5.4 After the required owner approval, independently live-test each claimed supported timer and reminder operation, including named variants and reminder scheduling, and record sanitized results; retain the completed unnamed one-hour evidence without treating it as proof of other operations, and leave untested operations explicitly unverified.

## 6. Device-style MCP approval and complete management revision

- [x] 6.1 Refresh the per-operation evidence ledger for timer/reminder/list/item CRUD, including named timers and each update/delete/cancel/stop distinction; investigate missing routes independently, record source/contract/live support states and escalate unsafe or unestablished routes without marking full CRUD complete.
- [x] 6.2 Add the separate default-off PERSONAL_CHAT_CONFIRMATION opt-in and explicit personal target/risk controls, retaining personal=approve, disabled-by-default writes and destructive permissions; verify that enabling personal fallback does not change home-device configuration, read authorization or unsupported capability policy.
- [x] 6.3 Integrate the shared native MCP approval contract and explicitly opt-in signed chat fallback into personal writes, preserving keyed personal digests and binding principal, client, operation key, exact operation/target/content, resource preconditions and approval-flow version; test missing, declined, premature, expired, forged, changed, reused and cross-principal/client requests without dispatch.
- [x] 6.4 Retain the independently authenticated owner page as an optional alternative, not a second mandatory approval for MCP-approved actions; version old pending approvals, preserve old recorded operation-key outcomes and the stable journal key, and test cross-channel decisions, atomic single use, concurrent requests, restart and uncertain outcomes without duplicate dispatch.
- [x] 6.5 Add bounded, typed enumeration and exact-resource management reads for timers, reminders, list containers and items, with eligible Echo/type filtering, minimum management fields, source freshness and established pagination or explicit bounds; test invalid references, malformed/unavailable sources, privacy and existing read-schema compatibility.
- [x] 6.6 Implement named timer creation through a constrained, evidence-backed fixed template and bounded name grammar, binding normalized name/duration/locale/template/device metadata to approval; test valid names, control/markup/separator/instruction-like or ambiguous input, unsupported locales, exact generated payloads, private diagnostics and no automatic write retry.
- [x] 6.7 Extend CRUD resource-resolution and precondition tests for newly exposed management references, stale or missing metadata, duplicate names/IDs, changed targets, concurrent modifications and bounded/stale absence; reject unsafe writes and require exact identity for verification rather than treating name similarity or missing subset entries as proof.
- [x] 6.8 Update configuration, consent, assurance, capability and migration documentation to match the implemented MCP/native/chat/web paths and supported CRUD; preserve journal privacy, no-retry behavior and rollback compatibility, then run affected offline contracts, regression tests, typecheck, lint and secret checks without live-account calls.
- [ ] 6.9 Validate negotiated native MCP approval and configured chat fallback with the supported SDK/protocol and at least two independent intended clients; test mismatched responses and disabled fallback offline, and perform any real-client authentication/read/write verification only after separately recorded owner authorization, publishing limitations rather than assuming a capability claim proves compatibility.

## 7. Experimental list-item pagination

- [x] 7.1 Add offline-first page transport tests for the source-observed token contract, private diagnostics, malformed responses, bounded input and legacy behavior; implement the narrow protected adapter only after the tests demonstrate the missing behavior.
- [x] 7.2 Add offline-first management-read and MCP tests for pagination, opaque principal/connection/list-bound expiring cursors, invalid or repeated tokens, duplicate IDs, bounded 10-page/1,000-item exact lookup, incomplete results, changing inventories and unchanged mutation/legacy bounds; implement the behavior and preserve existing authorization.
- [x] 7.3 Update the capability matrix and tool descriptions with pagination bounds, privacy and experimental/source-only status; run targeted tests, typecheck, lint and secret scan.
- [ ] 7.4 After separate owner authorization for exact account reads, verify paginated management reads and exact-item lookup against the intended account and client; record sanitized results without claiming a consistent snapshot or broad compatibility.
