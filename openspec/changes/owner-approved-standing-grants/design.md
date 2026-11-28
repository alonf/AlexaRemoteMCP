# Design

## Context

See `proposal.md` for motivation and the two capability deltas for observable contracts. This design is necessary because authorization, transport, persistence, owner administration and reminder scheduling change together.

Observed integration points:

- `PersonalService.execute` performs operation-key replay, preparation, canonical owner-review processing, approval, journal opening and `personalWrite`. It has no standing-authorization branch. Its replay lookup is principal-scoped; another client must not receive a connection-bound grant's result merely by supplying the same key.
- `CatalogStore` accepts only version-1 device entries and rejects unknown fields. `CatalogService.update` already forbids MCP changes to owner-only device permission fields. List grants cannot be modeled as Echo flags.
- `/admin/catalog` is a static shell. Admin APIs use the issuer's admin-client authentication; personal-review POST additionally requires exact origin and JSON content type. New grant mutations must use those strict protections.
- `createIssuer.authenticate` resolves `principal` and `clientId` from an audience-checked opaque access token. `OidcStore` persists provider state, but there is no owner-facing authorized-connection inventory. Client display names are registration metadata, not identity.
- `SqliteJournal` uses a single synchronous SQLite writer, full synchronization and a principal-scoped unique operation key. Existing personal summaries are encrypted and arguments/targets keyed.
- One-time reminder creation uses the protected reminder PUT transport. The pinned library's `createNotificationObject` contains legacy `isRecurring` and `rRuleData` fields, plus a separate new-style trigger recurrence path. Its legacy builder derives initial dates from host-local time before parsing; copying it verbatim would risk a mismatched recurrence start/timezone. These fields are source evidence, not live confirmation.
- No presence implementation was found in the inspected application source. The owner subsequently chose client-delegated presence instead of a trusted bridge presence source. No presence integration is required by this design.

## Goals / Non-Goals

**Goals:** one typed authorization path with two real authority sources (per-action approval or owner standing grant), a durable revocation boundary, backward-compatible one-time inputs, and evidence-qualified native recurrence.

**Non-Goals:** manufacturing signed approval, storing grants in the device-only catalog format, providing per-agent isolation when OAuth only distinguishes a connection, adding arbitrary presence flags, holding a database transaction over network I/O, or expanding unsupported CRUD.

## Decisions

### 1. Use a journal-backed standing-grant store

Add a dedicated store owned by `SqliteJournal`, following the existing owner-review store pattern. The reminder/timer policy is identified by owner, authenticated client, exact Echo-ID snapshot, revision, active/revoked state, owner decision time and optional explicit reminder-recurrence permission. Store master Disabled as an owner-global per-Echo policy so it denies notification actions from every connection. Store per-task Ask/Allow/Deny overrides per Echo and authenticated connection. Keep list-item grants as a separate account-level policy with an exact list-ID snapshot. Task Allow is only an override within an active general Echo grant; it never creates or widens that grant.

Use one current revision per owner/client/policy. Ask every time revokes the relevant standing grant; selected/all choices replace it after explicit review. All eligible is a UI selection mode with a frozen target set, never a wildcard predicate. Task overrides are evaluated only after the master-disable check and do not alter the frozen target set.

Use the stable personal-data key to derive typed target and identity references; encrypt any private retained scope/connection review material. Do not persist reminder text or list-item content in grant records. Bound retained drafts and review material as with existing personal reviews. Record grant lifecycle events and preserve revocation history separately from active-policy lookup.

Existing catalog allowlists and device capabilities remain eligibility controls, not grants. Master Disabled is a separate owner-controlled policy and must not be inferred from or silently overridden by the catalog's general `disabled` field.

Alternative rejected: catalog JSON top-level extensions would couple account-level list permission to a device format, bypass the journal's dispatch atomicity and risk privilege widening through existing catalog APIs.

### 2. Review a server-resolved owner/connection/target snapshot

Add owner-only routes beneath the existing admin API for eligible connections/scopes, grant preview, activation, policy updates, active-grant listing and revocation. Require owner-admin authentication, matching origin, JSON content type, bounded strict schemas and explicit confirmation for mutation. Activation, policy updates and revocation perform no Alexa write.

Expose only connections authenticated for the owner. Add a minimal protected connection registry populated from successful authenticated MCP access, with server-resolved client ID and bounded display metadata; do not expose the OIDC store dump or token payloads. Confirm registration still exists when making a draft/activation. Do not accept arbitrary client labels as identities.

A preview freezes the exact stable Echo or list target set, policy type, connection, recurrence permission and delegated-presence disclosure into a short-lived server-owned draft (five-minute expiry). Activation submits the draft reference, not a replacement target set. Revalidate selected targets against current allowlists/capabilities and refuse incompatible or incomplete inventory. Inventory changes cannot add targets behind the owner's back. Require a new preview to widen scope.

The existing catalog page gains general reminder/timer grant controls, per-Echo master Disabled and task overrides, plus a separate account-level list section. Show exact targets and active policies, with Ask every time as the initial selection. Owner labels are descriptive only; the UI states that every assistant/conversation sharing the selected OAuth identity shares the grant. Re-registration under a new client ID requires a new grant.

Alternative rejected: identify the assistant from a tool argument, name, session header or arbitrary registered display name.

### 3. Keep authority sources explicit in the existing service

Extend `PersonalOptions` with a standing-authority dependency; do not change `ACTION_POLICY` to allow personal writes. Preserve the existing protected timer template and all mutation validation/limits.

The service prepares the exact typed operation and target as now. At authorization, apply policy in this order: master Disabled denies; target eligibility and existing capabilities/allowlists remain mandatory; list calls use their independent list grant; Echo calls require membership in the active general reminder/timer grant, then the task override decides whether to inherit that grant, require per-action approval or deny. A task Allow without an active matching general grant is not authority. Check canonical pending decisions before selecting authority: an existing decline is not bypassed; supplied native/chat approval must still be validated and cannot be replaced by a grant after invalidation.

Direct requests without a grant continue through existing approval. Proactive copies without a grant return an explicit skip without creating owner reviews, approval nonces or approval events. Grant lookup failure fails closed rather than being mistaken for no policy.

Add an optional `intent: direct | proactive-copy` field only to `create_reminder`, default direct. Include intent, complete recurrence and schedule in the keyed command/approval digest; grants are not reusable signed approval tokens. A grant-backed audit identifies its authority as standing-grant rather than inventing a granted approval nonce.

### 4. Serialize final authorization, durable reservation and dispatch start

After asynchronous inventory reads and any bounded queue wait, revalidate the latest master-disable state, general grant, task override, list grant, local catalog policy and selected target metadata. At the final dispatch boundary:

1. In one synchronous SQLite transaction, check latest grant revision/status/scope, canonical pending decisions, connection binding and operation-key state; create the operation and required grant-use audit reservation.
2. Commit before network submission.
3. Invoke the protected adapter dispatch without yielding to the event loop between the final commit and dispatch invocation. Do not enqueue afterward; if a queue is used, enter this boundary only after dequeuing.
4. Await the result and persist the outcome; a post-dispatch persistence failure becomes unknown.

Owner revocation shares the same single-writer serialization. Once revocation completes, any operation that has not crossed this dispatch boundary must fail its grant check. Do not hold SQLite locks while waiting for Alexa or claim to retract a request already submitted. Local atomicity cannot lock Amazon's remote device state; revalidation uses the latest available bounded inventory evidence.

If an internal adapter delay can occur before actual submission, put the final authorization guard at that delay's end, not merely at tool entry. Keep the no-retry/no-auth-replay write flags; a safe proven-unsent future retry must re-enter the full boundary.

Alternative rejected: cache grant approval during preparation, inspect it once at tool entry, or consume an approval nonce to simulate a grant.

### 5. Preserve deduplication, uncertain outcomes and private audit

Retain existing operation-key behavior and historical records. Check the stored client binding before returning a personal operation replay; a different connection gets no private replay result. A changed request, including intent or recurrence, conflicts. Concurrent calls must reserve one durable operation; an incomplete record is unknown, never permission to resend.

Store grant ID/revision, requesting connection reference, operation kind, keyed target reference, decision/skip reason and eventual outcome. Do not log labels, item text, raw serials, customer IDs, tokens or signed state. Audit lifecycle and denied/skipped calls without retaining their private payload. Required pre-dispatch audit persistence failure prevents dispatch.

An accepted callback is not verified state. Revocation affects future authority but does not erase prior outcomes or audit. Returning an already-dispatched outcome after revocation is observation, not new execution authorization. Post-dispatch unknown and previously recorded not-dispatched outcomes preserve existing conservative replay behavior.

### 6. Delegate context honestly while enforcing declared proactive timing

No `home: true` input or presence adapter is added. Submission by the selected client is its decision to make the Alexa copy; the owner explicitly trusts that client for presence. Missing/stale/client-supplied presence metadata cannot establish bridge verification or create authorization. Reports identify the basis as client-delegated.

The client also labels the request intent. This is routing information, not independently verified proof of a human request. The owner UI and tool description disclose that a client can declare direct intent, so the bridge cannot guarantee presence or independently classify all proactive activity. This is a deliberate lower-assurance context boundary, not a grant bypass: every dispatched write still requires the owner-configured grant or real per-action approval.

For proactive copies, validate the scheduled instant in `Asia/Jerusalem` using explicit `hourCycle: h23`; allow hours 09 through 23. Use reminder time, not current dispatch time. Invalid schedules/timezones skip without prompting. For proactive recurrence, require the recurrence timezone to be `Asia/Jerusalem` and every supported rule to use the same permitted local wall time. This avoids promising that another timezone's repeated occurrences remain within the window across DST.

The bridge cannot preserve or inspect an external normal reminder: it simply never changes it. Client guidance says to create/retain that normal reminder independently and treat the Alexa copy as optional.

Alternative rejected: treating a model home flag as trusted sensor evidence. The originally requested unavailable/stale-presence skip is intentionally replaced by delegated responsibility, not falsely claimed as implemented.

### 7. Normalize a bounded recurrence contract

Add optional `repeat` to `create_reminder`: a typed pattern (`daily`, `weekdays`, `weekly`) and a bounded weekday set for `weekly` only, with fixed interval one. The existing `when` and `timeZone` establish starting date and local wall time. Weekdays means Monday through Friday; weekly requires a nonempty duplicate-free set of ISO weekday identifiers. Reject invalid patterns, unexpected fields and a starting date outside the rule rather than silently moving it.

Canonicalize the rule for stable authorization/deduplication without repairing invalid input. Preserve `reminderInstant`'s explicit-offset and matching-timezone validation. Approvals bind the normalized rule, start, time, timezone, label and target; standing grants additionally need recurrence permission.

Map the supported rule into a narrow native recurrence payload in `personal-alexa-write.ts`. For the inspected legacy schema, the candidate fields are `isRecurring`, `rRuleData.frequency`, `byWeekDays`, `intervals`, `notificationTimes`, `recurStartDate` and `recurStartTime`, alongside the existing explicit date/time/timezone. Contract-check the exact pinned-library vocabulary and safe transport behavior before enabling that mapping. Do not inherit its host-local defaults or select a fallback route after an uncertain write.

If the mapping lacks adequate source/contract evidence, expose recurring creation as unavailable while preserving reads and one-time writes; record the limitation, not completed recurrence support. Live verification remains a later independent gate even when mocks pass.

Alternative rejected: raw caller RRULE strings, fixed UTC repeat intervals, or a scheduler creating successive one-time reminders.

### 8. Report the rule and source next time conservatively

Extend managed reminder normalization and the legacy reminder read only additively, retaining read scopes, exact-target filtering, bounds and redaction. Use explicit recurrence states: none, recognized normalized rule, or unknown. Next occurrence contains one validated source instant with timezone/freshness, or explicit unknown.

Map only source fields with demonstrated next-occurrence semantics. `originalDate`/`originalTime`, creation time or an old `alarmTime` alone do not prove the next recurring occurrence. Do not compute future dates from a recognized rule. Contradictory timing, unknown recurrence shapes or stale evidence remain unknown. Fixtures include a recognized rule without reliable next time.

For the pinned `alexa-remote2` 8.1.1 source inspected during implementation, no reminder read field with demonstrated next-occurrence semantics was found. Until later source or owner-approved live evidence establishes one, recurring reminder reads expose a recognized rule only when its native fields validate and always report the next occurrence as unknown; `alarmTime` is not a substitute.

## Risks / Trade-offs

- [Client context can be wrong or malicious] -> Owner explicitly authorizes this trust; disclose no bridge presence or intent verification, preserve exact connection/target scope and immediate revocation.
- [One OAuth identity may cover several assistants] -> Display the boundary and require explicit owner selection; no promise of per-conversation isolation.
- [Revocation cannot recall a submitted request] -> Serialize before dispatch and report already-submitted outcomes honestly.
- [Crash between durable reservation and execution] -> Preserve conservative unknown state; no exactly-once or automatic replay claim.
- [Private endpoints may reject recurrence fields or alter timezone behavior] -> Contract fixtures first, unavailable on unsafe mapping, experimental claims until separate live evidence.
- [Bounded inventories may not enumerate all eligible lists] -> Disable All eligible when completeness is unproven; selected targets remain exact.
- [Key loss or journal rollback could undermine grant integrity] -> Fail closed on integrity failure, preserve the stable key and restore revocations with the journal.
- [Upstream/client confirmations remain] -> Describe bridge approval removal separately from actual hands-off client operation.

## Migration Plan

Implementation adds empty grant/audit/connection tables; it never imports catalog allowlists or old approvals as grants. Catalog version and deployed personal approval settings remain unchanged. Existing operation history, owner-review flow and stable key are retained.

Finish offline tests and report the local build before requesting any publish/deployment authorization. Spec synchronization must explicitly reconcile the narrow grant exception with `personal-data-crud` authorization text; do not mark that change's outstanding CRUD or live tasks complete.

Later deployment, activation and actual-client writes each require separately recorded owner authorization. The pilot selects its connection and private target snapshots through the admin UI and runs one reminder, one timer and one list-item addition with approved parameters/time window. Recurring live validation requires an expressly approved recurring reminder in that pilot or a separate later test; otherwise recurring support remains unverified.

Rollback uses Ask every time/revocation before switching to a release without standing-grant support. Never drop audit/revocation tables or rewind a journal/key to revive grants. An old application that ignores grants must still require per-action approval; re-upgrade must not revive revoked grants.
