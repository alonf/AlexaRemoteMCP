# Spec Delta

## Purpose

Enable authorized users to manage Alexa timers and reminders with clear scheduling, cancellation, privacy and outcome semantics.

## ADDED Requirements

### Requirement: Timer and reminder CRUD
The server SHALL provide typed create, read, update and delete operations for Alexa timers and reminders. Operations without a safe supported Alexa route SHALL report their limitation without dispatching.

#### Scenario: Supported reminder creation
- **WHEN** an authorized owner-approved reminder is accepted by Alexa
- **THEN** the server reports acceptance or verification according to the available evidence

#### Scenario: Unavailable timer update
- **WHEN** the requested timer update has no established safe Alexa route
- **THEN** the server reports it as unsupported or unavailable rather than creating a reminder

### Requirement: Bounded notification-management reads
The server SHALL provide opt-in, authorized, bounded enumeration and exact-resource reads for existing timers and reminders on eligible Echo targets. It SHALL resolve device identity internally, filter the exact target and notification type, preserve existing read-tool compatibility, and return only necessary stable identity, status, validated timing or reminder content, available concurrency metadata and freshness information.

#### Scenario: Timers on the selected Echo
- **WHEN** an authorized caller requests timers for an eligible Echo reference
- **THEN** the server returns only matching timer records with available validated duration, remaining time and trigger-time fields, without exposing raw serial/customer IDs, reminders, alarms or unrelated Echo notifications

#### Scenario: Exact reminder lookup
- **WHEN** an authorized caller selects a reminder by its exact reference and eligible target
- **THEN** the server resolves that resource without substituting a similarly named notification, or returns an explicit unavailable result

#### Scenario: Missing or bounded source evidence
- **WHEN** notification data is malformed, stale, unavailable or outside the returned bound
- **THEN** the server reports the limitation and does not equate absence with successful deletion or failed creation

### Requirement: Constrained named timers
Timer creation SHALL support a name only when it passes bounded, explicit validation and an evidence-backed fixed command template for the supported locale. Approval SHALL bind the normalized name, duration, template version, locale and selected device metadata. The interface SHALL NOT expose arbitrary commands or silently reinterpret invalid names.

#### Scenario: Supported named creation
- **WHEN** a valid name and bounded duration use a supported template and receive exact matching approval
- **THEN** the server submits only that constrained timer-create command once, discloses possible spoken confirmation and reports acceptance or independent verification according to the available evidence

#### Scenario: Unsafe or ambiguous name
- **WHEN** a name contains control characters, markup, command separators, instruction-like content or unsupported ambiguous grammar
- **THEN** the server rejects it before approval or dispatch rather than removing punctuation and assuming the resulting command is safe

#### Scenario: Unsupported locale or template
- **WHEN** a requested named-timer variant lacks an established supported locale or template
- **THEN** the server reports the limitation without silently falling back to an English command or claiming named-timer compatibility from the unnamed-timer test

### Requirement: Stop and cancellation semantics
The server SHALL distinguish stopping an actively sounding notification, cancelling a scheduled occurrence, pausing a timer and deleting a resource, and SHALL report which requested action is unsupported rather than substituting another.

#### Scenario: Stop is not established
- **WHEN** a caller requests stopping a sounding timer and that operation is not established
- **THEN** the server does not delete or pause the timer as a substitute

### Requirement: Unambiguous scheduling
Reminder writes SHALL require an unambiguous time and applicable timezone, and timer writes SHALL use explicit durations. Creation SHALL identify an eligible target device without exposing unrelated private device identifiers.

#### Scenario: Ambiguous local time
- **WHEN** a reminder is requested at an ambiguous or nonexistent daylight-saving local time without sufficient disambiguation
- **THEN** the server rejects it before dispatch

### Requirement: Notification authorization and privacy
Timer and reminder writes SHALL be opt-in, require mutate scope and signed exact-operation approval, and fail closed on unavailable authorization, approval or durable recording. Native MCP approval SHALL be preferred; chat fallback SHALL require explicit default-off personal opt-in. Destructive actions SHALL require explicit configuration. Approval SHALL expire, be single-use and bind caller/client, operation/key, target, keyed arguments, current state and flow version.

#### Scenario: Approval does not match
- **WHEN** approval is absent, declined, expired, reused or bound to a different device, time, label or operation
- **THEN** the server does not dispatch the write

#### Scenario: Native MCP approval
- **WHEN** an authorized client supports the validated native MCP approval flow
- **THEN** the server requests approval for the exact timer or reminder action through that flow and dispatches only after a matching valid response, without requiring an additional owner-page decision

#### Scenario: Explicit signed chat fallback
- **WHEN** a client cannot use native approval and the owner enabled the separate personal chat-confirmation policy
- **THEN** the server returns its exact question and signed approval ID, requires the client's subsequent answer with matching bindings, expiry, minimum response delay and single use, and documents that the server cannot independently prove a human answered

#### Scenario: Optional owner web approval
- **WHEN** the separately authenticated owner-page alternative is used
- **THEN** the signed-in owner can review and decide the exact request, and the original client can check and retry it without the decision itself dispatching a write or creating a second dispatch through another approval channel

#### Scenario: Doorbell is not consent
- **WHEN** an approval event is delivered, a client only claims native capability, or a client supplies an unbound confirmation without a valid signed approval under an enabled policy
- **THEN** the server does not authorize or dispatch the notification write

#### Scenario: Old or cross-client approval
- **WHEN** an approval belongs to a different client, changed operation key, changed device/resource state or superseded approval-flow version
- **THEN** the server rejects it without dispatch, preserving existing recorded outcomes and preventing an old web decision from silently granting new MCP authorization

### Requirement: Notification-data privacy
Personal notification content and identifiers SHALL be restricted to authorized responses and approval interactions, and excluded from default logs, events, URLs and diagnostic evidence. Any retained owner-review content SHALL be encrypted with bounded retention.

#### Scenario: Optional pending owner review
- **WHEN** notification data is retained for the optional owner-page review
- **THEN** only minimum necessary review material is encrypted with bounded retention, and personal content, identifiers and approval credentials are excluded from events and URLs

### Requirement: Honest notification outcomes
Timer and reminder writes SHALL have durable, principal-scoped operation records and idempotency protection. Writes that may have reached Alexa SHALL NOT be retried automatically, and verification SHALL require independent matching evidence.

#### Scenario: Dispatch outcome uncertain
- **WHEN** Alexa's response is lost after a reminder was dispatched
- **THEN** the result is unknown and the server does not automatically create another reminder

#### Scenario: Readback does not establish identity
- **WHEN** a matching notification cannot be distinguished from an existing one
- **THEN** the server does not claim that creation was verified
