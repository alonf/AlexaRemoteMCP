# Tasks

## 1. Owner settings and volume compatibility

- [x] 1.1 Add default-off per-speaker urgent boost opt-in and 0-10 target with default 7; retain stored 0-100 ceilings and the protected owner catalog edit/backup path. Verify catalog and admin tests cover migration, validation, access control and round-trips.
- [x] 1.2 Preserve `set_volume`'s legacy `level`, finish and verify the alternative `levelAlexa` input and dual-scale result, and document both interfaces; run HTTP tests for conversion, clamping, invalid values and both/neither inputs.

## 2. Read and durable recovery primitives

- [x] 2.1 Add a narrow media-volume read to the production adapter, port and fake; validate returned levels and unknown freshness without assuming unsupported devices return zero. Run adapter and port contract tests.
- [x] 2.2 Persist private per-speaker recovery snapshots, phases, deadlines and supersession before writes; test persistence failures, duplicate targets, restart and absence of text, names, serials and credentials in recovery records.
- [x] 2.3 Implement lifecycle-managed, per-speaker serialized recovery with fresh reads, deadline extension, conflict detection, owner-policy checks and bounded read retries. Test concurrent speech, explicit newer requests, restart, unavailable devices and per-target independence, including safe handling of prepared work when a multi-target announcement is refused.
- [x] 2.4 Persist the potential restore dispatch before sending it and never automatically replay an ambiguous restore or boost; test crash boundaries, delayed callbacks, persistence errors and unknown write outcomes.

## 3. Urgent speech integration

- [x] 3.1 Integrate opt-in, permissions, effective ceilings and current-volume checks into the existing authorized urgent path, using separate boost and speech calls. Test disabled flags, unlisted reasons, validation, rate limiting, no-op for already-loud speakers, mixed targets and fallback speech when reads or snapshots fail.
- [x] 3.2 Implement the text-length-based delay and durable overlapping-request deadline before dispatch, and reconcile without storing message text. Refuse the whole announcement when existing recovery state cannot be determined or an overlapping reservation cannot be saved, while retaining fallback for a new snapshot failure with no existing boost. Test minimum and maximum lengths, monotonic timing, late speech callbacks, failed speech, overlap, multi-target persistence failures and shutdown/restart.
- [x] 3.3 Expose owner-only sanitized pending, conflict, failed and unknown outcomes separately from speech status; test authorization, privacy, accepted-versus-observed semantics and no claim of audible playback.
- [x] 3.4 Document setup, opt-in and 0-10 targets, estimates, manual away-and-back ambiguity, overdue recovery, outage/rollback procedures, and the difference between acceptance and playback; verify documentation matches actual settings and status behavior.

## 4. Integration and deployment gates

- [x] 4.1 Run the relevant offline regression suite, build, lint, type checking and secret scan; resolve failures or document an explicit blocker, and verify existing speech, catalog, approval and standalone volume behavior.
- [x] 4.2 With separately recorded owner approval for each exact live action, validate short and longer urgent messages, restoration and a safe restart/conflict case on an owner-selected speaker; record only sanitized evidence and explicitly mark untested combinations unverified.
- [x] 4.3 Only after implementation and validation pass, deploy the single-instance service and verify readiness, persistent recovery storage and version; obtain separate owner-recorded approval before any post-deployment Alexa call.
