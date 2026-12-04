# Spec Delta

## Purpose

Let an authenticated owner authorize a selected MCP connection once for narrow personal-data creation scopes, with immediate revocation, explicit client trust and truthful dispatch outcomes.

## ADDED Requirements

### Requirement: Owner-only grant administration
Only the authenticated owner in the admin UI SHALL create, replace or revoke standing grants. Grant changes SHALL require explicit submission with the exact connection and scope visible. MCP clients SHALL NOT grant themselves permissions, including through catalog edits.

#### Scenario: Owner approves a displayed scope
- **WHEN** the authenticated owner submits a valid grant after reviewing its connection and exact scope
- **THEN** the grant is persisted and displayed as active without dispatching an Alexa write

#### Scenario: Client attempts self-authorization
- **WHEN** an MCP client calls grant administration or includes grant fields in a catalog update
- **THEN** the change is refused and no privilege or Alexa state changes

#### Scenario: Unauthenticated or cross-origin submission
- **WHEN** a grant mutation lacks owner-admin authentication or the required matching origin
- **THEN** no grant is changed

### Requirement: Layered Echo grant and task policy
The owner UI SHALL configure one general reminder-and-timer grant per authenticated connection, with Ask every time, Selected Echoes or All eligible Echoes choices. Each Echo SHALL have task-specific Ask, Allow-under-grant or Deny overrides. Overrides SHALL NOT create or widen grants; Allow is effective only inside the active grant's frozen scope. Without a matching grant, missing settings require per-action approval; with one, an unset override inherits it.

#### Scenario: Defaults and migration
- **WHEN** settings are missing or an installation is upgraded without owner grant submissions
- **THEN** every task remains Ask every time and no general grant or task Allow is activated

#### Scenario: Task Allow without an active grant
- **WHEN** the owner sets a task override to Allow but the Echo is not in an active general grant scope
- **THEN** the override does not authorize dispatch and the existing per-action approval path applies

#### Scenario: Task override within a general grant
- **WHEN** an Echo is covered by an active general grant and its task override is Ask or Deny
- **THEN** Ask requires per-action approval and Deny blocks the operation; an unset override inherits the general grant

#### Scenario: Task Allow within a general grant
- **WHEN** an Echo is covered by an active general grant and its task override is Allow
- **THEN** that task may use the general grant, subject to all existing eligibility, validation and rate-limit checks

### Requirement: Master notification disable
An owner-controlled master Disabled setting SHALL deny every MCP notification action for the Echo, regardless of task override, general grant, or per-action approval. Re-enabling the Echo SHALL NOT create a grant or change its task overrides.

#### Scenario: Disabled Echo has a standing grant
- **WHEN** a notification action targets an Echo with master Disabled enabled
- **THEN** it is denied before dispatch even if a standing grant or valid per-action approval exists

#### Scenario: Re-enable an Echo
- **WHEN** the owner clears master Disabled
- **THEN** existing grant scope and task overrides apply as previously configured, with no new permission created

### Requirement: Independent list-item grants
List-item authorization SHALL remain account-level and independent from Echo settings, with Ask every time, Selected lists or All eligible lists choices. Missing settings and migrations SHALL mean Ask every time.

#### Scenario: Configure only list additions
- **WHEN** the owner grants item addition to one list and leaves Echo grants unchanged
- **THEN** only item additions to that list are eligible for standing authorization

### Requirement: Frozen exact target scope
Selected and All eligible scopes SHALL contain exact eligible stable-ID snapshots reviewed at approval time, not names or dynamic wildcards. Changed inventory SHALL require a new reviewed scope to widen permission. Incomplete or ambiguous inventory SHALL NOT become an All eligible grant.

#### Scenario: All eligible then a new target appears
- **WHEN** a new Echo or list appears after the owner approves All eligible
- **THEN** the new target is excluded until the owner explicitly includes it

#### Scenario: Rename or duplicate label
- **WHEN** two targets share a label or a granted target is renamed
- **THEN** identity remains bound to the selected stable ID and never transfers by name

#### Scenario: Inventory changes during approval
- **WHEN** inventory differs from the scope displayed before the owner submits
- **THEN** the server does not silently substitute or add targets and requires review of any widened scope

### Requirement: Authenticated connection binding
Grants SHALL bind the owner and server-authenticated OAuth client identity. Display names and caller-supplied connection or owner fields SHALL NOT establish identity. The owner UI SHALL disclose when that identity cannot distinguish assistants or conversations sharing one connection.

#### Scenario: Wrong connection or owner
- **WHEN** a call uses a different authenticated owner or client from the grant
- **THEN** the grant cannot authorize the call even if its claimed assistant name matches

#### Scenario: Connector re-registration
- **WHEN** a connector obtains a new OAuth client identity
- **THEN** it does not inherit the previous connection's grant

### Requirement: Narrow creation permission
Standing grants SHALL cover only `create_reminder`, `create_timer` and `add_list_item`. They SHALL NOT override existing scopes, capabilities, target allowlists, write opt-ins, argument validation or rate limits. Repeating reminders SHALL require an independent explicit recurrence permission within the general Echo grant.

#### Scenario: Three allowed operations
- **WHEN** a valid grant matches an eligible reminder, timer or list-item creation with valid arguments
- **THEN** that existing tool can dispatch once without a bridge per-action approval prompt

#### Scenario: Denied device or list
- **WHEN** a target is outside the grant or no longer eligible under existing policy
- **THEN** standing authorization is denied before dispatch

#### Scenario: Unsupported permission expansion
- **WHEN** a grant holder requests edit, delete, cancel, stop, urgent speech or volume control
- **THEN** the grant supplies no authorization and those operations retain their existing behavior

#### Scenario: Repetition without explicit permission
- **WHEN** the general Echo grant covers the target but does not explicitly permit recurrence
- **THEN** it cannot authorize repeating creation

### Requirement: Direct-request approval fallback
A direct request without a valid matching grant SHALL retain the existing native MCP, explicitly enabled signed-chat or optional owner-web approval flow. A pending decline or invalid supplied approval SHALL NOT be converted into consent merely because a standing grant exists.

#### Scenario: Direct request without a grant
- **WHEN** an authorized direct request has no matching grant
- **THEN** the current per-action approval is requested and nothing is sent before valid approval

#### Scenario: Owner declined the exact pending request
- **WHEN** a declined pending request is resubmitted after a grant is enabled
- **THEN** it remains declined rather than dispatching under the new grant

### Requirement: Client-delegated presence
Home-presence decisions for proactive reminders SHALL be the selected MCP client's responsibility. The bridge SHALL NOT require a home flag, treat client presence metadata as independently verified evidence, or claim it verified presence. Grant activation SHALL display this trust boundary; authentication and the owner grant remain mandatory.

#### Scenario: Client chooses to make a proactive copy
- **WHEN** the selected authenticated client submits an otherwise eligible proactive reminder under an owner grant
- **THEN** presence is reported as client-delegated, not bridge-verified

#### Scenario: Missing or stale presence metadata
- **WHEN** the request supplies no presence metadata or supplies stale, unknown or claimed-home metadata
- **THEN** it is not used as bridge-verified evidence or as a substitute for a grant

### Requirement: Proactive intent and time restriction
The existing reminder tool SHALL accept optional direct or proactive-copy intent, defaulting to direct for compatibility. For client-declared proactive copies, the bridge SHALL permit only reminder times from 09:00 inclusive to before 00:00 in Asia/Jerusalem. The bridge SHALL disclose that intent, like presence, is client-declared.

#### Scenario: Lower and upper time boundaries
- **WHEN** a proactive reminder is scheduled for 08:59:59, 09:00:00, 23:59:59 or 00:00:00 in Asia/Jerusalem
- **THEN** only 09:00:00 and 23:59:59 pass the proactive time restriction

#### Scenario: UTC and daylight-saving changes
- **WHEN** the supplied instant crosses a UTC date or daylight-saving boundary
- **THEN** the restriction is evaluated using the scheduled Asia/Jerusalem local time, not the host timezone or current dispatch time

#### Scenario: Direct request outside the proactive window
- **WHEN** a client declares a direct reminder outside the proactive window
- **THEN** normal direct authorization applies and the bridge does not claim to have independently verified the declaration

### Requirement: Proactive copy skip
A proactive copy without a valid grant or satisfying schedule SHALL be reported as skipped without creating an approval request or sending an Alexa write. The bridge SHALL NOT create, edit or cancel the client's normal reminder. A client that decides not to copy SHALL make no Alexa request.

#### Scenario: No grant or revoked grant
- **WHEN** a proactive copy has no valid current general Echo grant, including missing recurrence permission
- **THEN** it returns a skip reason with no approval prompt, notification event or dispatch

#### Scenario: Outside the permitted time window
- **WHEN** a proactive copy fails the scheduled-time restriction
- **THEN** only the optional Alexa copy is skipped and no change to an external reminder is claimed

### Requirement: Immediate revocation and dispatch checks
Current grant state and target eligibility SHALL be enforced at the dispatch boundary, including queued work, pending work and proven pre-dispatch attempts. Revocation SHALL prevent every not-yet-dispatched grant-backed write after it completes. It SHALL NOT pretend to cancel a write already sent to Alexa.

#### Scenario: Revoke while target lookup awaits
- **WHEN** the owner revokes a grant while a matching operation is preparing or queued
- **THEN** the operation cannot dispatch using the revoked grant

#### Scenario: Revoke before a pre-dispatch retry
- **WHEN** a proven unsent attempt is retried after its grant is revoked
- **THEN** the latest grant is checked and no grant-backed write is sent

#### Scenario: Revocation after dispatch
- **WHEN** a grant is revoked after a write has already been sent
- **THEN** no cancellation is implied and its original outcome remains observable

### Requirement: Durable deduplication and audit
Grant-backed writes SHALL preserve operation-key deduplication and durable pre-dispatch recording, with requesting connection, operation, target reference, grant ID/revision and outcome auditable. Uncertain writes SHALL NOT be resent. Private data SHALL remain protected and excluded from default logs.

#### Scenario: Duplicate concurrent requests
- **WHEN** matching calls race with the same operation key
- **THEN** at most one Alexa dispatch occurs and later calls return the recorded outcome

#### Scenario: Different arguments or connection reuse a key
- **WHEN** a call reuses an existing key with different arguments or another authenticated connection
- **THEN** it does not dispatch or reveal another connection's private result

#### Scenario: Unknown outcome and restart
- **WHEN** dispatch may have occurred but the response or final journal update is lost
- **THEN** the operation remains unknown and is not resent after retry or restart

#### Scenario: Grant or audit persistence unavailable
- **WHEN** grant validation or required pre-dispatch audit persistence fails
- **THEN** no grant-backed write is dispatched

### Requirement: Honest acceptance and upstream confirmation
Bridge standing authorization SHALL NOT bypass confirmation independently required by an MCP client or provider. Callback success SHALL mean accepted, not verified Alexa state. Independent matching readback SHALL be required for verification.

#### Scenario: Provider requires confirmation
- **WHEN** a client or provider still asks for confirmation despite a valid bridge grant
- **THEN** the bridge does not simulate that confirmation or promise fully hands-off operation

#### Scenario: Accepted without readback
- **WHEN** Alexa acknowledges a grant-backed write without independent matching evidence
- **THEN** the result is accepted with its operation reference, not verified
