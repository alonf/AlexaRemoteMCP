# Design

## Context

See the proposal for motivation. `SpeechService.say` already resolves and authorizes targets, identifies owner-listed urgency, rate-limits and journals speech. `setVolume` applies speaker and global ceilings. The catalog has separate announce, urgent and volume flags. The SQLite journal uses full sync and currently marks incomplete operations unknown at startup; it does not persist scheduled volume restoration.

The local adapter exposes `getMedia` for a proof probe, but the production port has no current-volume read. One device returned a numeric root `volume`; a short live test worked with separate boost, announcement and restore commands. A single Alexa sequence and waits within that sequence did not work. No reliable playback-completion signal or volume change revision was established.

## Goals / Non-Goals

**Goals:** Protect individual snapshots, preserve normal speech behavior, keep the urgent path usable on unsupported devices, and recover safely after process restart.

**Non-Goals:** Guarantee audible playback, precisely detect completion or external changes, automatically repeat uncertain writes, or certify every Echo and marketplace.

## Decisions

1. **Explicit configuration.** Add a separately enabled per-speaker urgent boost and target. Owner edits use the existing protected catalog UI and backup path; newly discovered and existing speakers default to disabled. Show the target on a 0-10 scale with 7 as the enabled default; convert to the existing 0-100 internal scale without changing `volumeMax` storage. Require announce, urgent and volume permissions in addition to opt-in. The legacy `SPEAK_TARGETS` fallback alone does not grant boost permission. This avoids silently expanding existing permissions.

2. **Use separate operations with bounded preparation.** Extend the Alexa port with a narrow, validated media-volume read; unexpected, known-stale or invalid data is unavailable, not zero, and missing source freshness is reported as unknown. After normal urgent checks and journal creation, resolve each target's current value and effective target; snapshot before any boost; dispatch a separate volume write; and read back if possible before dispatching the existing speech call. Failure, timeout or unknown boost does not prevent authorized speech unless an overlapping reservation cannot be saved or existing recovery state cannot be determined. Limit preparation and concurrency so unavailable reads do not indefinitely delay the urgent message. A timeout does not cancel an in-flight write: treat its effect as unknown, retain recovery state and never retry it. Do not use the experimentally unsuccessful serial sequence.

3. **Make scheduled restore durable.** Store a protected per-target recovery record in SQLite with an opaque target digest, operation linkage, initial and boost levels, phase, deadline and known supersession state; no plaintext speech, raw name, serial or credentials. Resolve the digest through current authorized inventory when reconciling; an unmatched or ambiguous digest is unresolved, never guessed. Persist and commit the snapshot before dispatching any boost, and persist the announcement dispatch window and safe deadline before speech can leave the process. A failure to persist prevents the corresponding boost. Update the deadline durably when another overlapping managed speech extends it.

4. **Estimate instead of claim completion.** The owner chose an estimated delay. Use `10 seconds + ceil(cleanedText.length / 8) seconds` from speech dispatch as an initial conservative, monotonic rule for the existing 250-character maximum. It is not a guarantee: speech pacing, chimes, queuing and upstream delays vary. Schedule recovery without holding the request open; do not retain the text after dispatch. If the dispatch time cannot be bounded across a crash or a late unresolved call, defer automatic restoration and show an unresolved status instead of guessing that speech has finished. The calculation is testable but still requires long-message live validation.

5. **Serialize and respect newer intent.** Serialize volume reads, writes, supersession and restore decisions per speaker. Overlapping urgent calls share the earliest original snapshot and extend a durable deadline before their speech dispatch; never replace the original with an already boosted level. If any target's existing recovery state cannot be determined or its overlapping reservation cannot be saved, do not dispatch the announcement to any target. Coordinate multi-target preparation so any already-prepared boosts and reservations remain safely recoverable or explicitly unresolved; never assume a failed persistence write cancelled a dispatched volume change. A new snapshot failure with no existing boost still falls back to speech without a boost. A later explicit server-mediated volume request atomically invalidates the pending restoration before its dispatch, even if its own result is unknown. A known external level different from the boost is a conflict. For a pending restore, re-evaluate current permissions and ceilings; if no longer allowed, defer rather than override the owner or invent a restored state. On every restore, read current volume and require a match to the boost. The owner explicitly chose equality-based best effort despite its inability to detect an away-and-back manual change; document it, never call it verified attribution.

6. **Reconcile, not replay.** Restore only at or after the persisted deadline, after a fresh safe read and conflict check. Before sending a restore, durably mark the dispatch as potentially sent; if the process dies or the response becomes uncertain after that marker, expose unknown and do not automatically send it again, including after restart. A crash before this marker can be reconciled by reading current state; an unavailable device, disabled permission, persistence failure, ambiguous inventory match or unknown read remains unresolved with bounded read retry and owner-visible status. Readback after a successful callback can confirm reported state but cannot prove playback or external causality. Preserve per-target outcomes and distinguish them from the speech outcome.

7. **Lifecycle, privacy and operational reporting.** Initialize recovery even when speech is currently disabled so pending records remain visible; only issue a restoration if current owner policy permits it. Schedule outstanding records after startup, stop timers safely on shutdown and retain unresolved records on durable storage. Provide owner-only sanitized status and attention for overdue, conflict and unknown cases; general logs/events contain no text, raw target names, serials, account IDs or secrets. Continue using the existing credential store; recovery records never contain Amazon session data. Expire completed recovery records according to the documented retention policy without deleting unresolved work silently.

8. **Compatibility and validation.** Retain `level` 0-100 and the existing ceiling values. Support the already-developed `levelAlexa` input as an alternative, reject both or neither and report both result scales. Automated tests use fake Alexa and fault injection, never a live account. The local proof demonstrated one short message on one device; long text, restart, other devices and production are unverified. Any additional live test requires separately recorded owner approval for its exact actions and time window.

## Risks / Trade-offs

- **Estimated delay can be too short or too long** -> Communicate the limitation, use a conservative length-based estimate, validate longer messages and do not claim a completion guarantee.
- **External change away and back is invisible** -> Explicit per-speaker opt-in, fresh equality check and known-request supersession; acknowledge that automatic restore can still overwrite such an external choice.
- **Outage or uncertain dispatch leaves a speaker loud** -> Durable recovery and owner-visible attention; no unsafe retry or fabricated restoration. Recovery requires the service and Amazon to be reachable.
- **A late upstream write races recovery** -> Persist phase before dispatch and defer if in-flight completion cannot be bounded. A local timeout is not proof of cancellation.
- **Local disk or rollback loses recovery metadata** -> Block new boosts if durability is unavailable; back up protected storage and reconcile outstanding work before rollback or replacement.

## Migration Plan

1. Add backward-compatible catalog fields and a durable journal schema; existing entries remain opted out. Retain the old volume interface and verify the updated one.
2. Run targeted and broader appropriate offline tests, lint, build and secret scan. Do not claim production or broad device verification from the local spike.
3. Only after implementation and checks pass, deploy the single-instance service; verify readiness and persisted storage, and have the owner opt in chosen speakers. Owner-recorded approvals are required for any live test.
4. Before rollback, resolve or explicitly surface pending restores; an older binary cannot be assumed to reconcile the new records. Preserve the journal and catalog and do not delete recovery records during rollback.

## Open Questions

- Which additional device families, marketplaces and speech lengths pass owner-approved live testing? This affects compatibility claims, not the initial opt-in policy.
