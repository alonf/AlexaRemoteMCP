# Spec Delta

## Purpose

Enable authorized users to manage Alexa list containers and items while protecting private content and preventing duplicate or conflicting writes.

## ADDED Requirements

### Requirement: List and item management
The server SHALL provide typed operations to create, read, rename or update, and delete Alexa list containers and their items, including marking items complete or active. An operation without a safe supported Alexa route SHALL report its limitation without dispatching.

#### Scenario: Supported item creation
- **WHEN** an authorized owner-approved item creation is accepted by Alexa
- **THEN** the server reports acceptance or verified creation according to the available evidence

#### Scenario: Unsupported container operation
- **WHEN** the requested container operation has no established safe Alexa route
- **THEN** the server reports it as unsupported or unavailable and does not fabricate success

### Requirement: Item concurrency
The server SHALL prevent known stale list-item updates and deletes from silently overwriting newer changes, using the current upstream version or equivalent precondition when available.

#### Scenario: Version changed
- **WHEN** an item changed after the caller selected it and the precondition no longer matches
- **THEN** the write is rejected as a conflict and is not automatically repeated

### Requirement: Bounded list-management reads
The server SHALL provide opt-in, authorized, bounded enumeration and exact-resource reads for lists and items, preserving existing read-tool names and payload compatibility. Management responses SHALL include only necessary identity, content, status, available concurrency metadata and freshness information, not raw upstream objects or unrelated household identifiers.

#### Scenario: Selected item lookup
- **WHEN** an authorized caller requests one item by its exact list and item references
- **THEN** the server resolves that resource within documented bounds and returns current minimal management data, or an explicit unavailable result without substituting a similarly named item

#### Scenario: Bounded enumeration
- **WHEN** the upstream response is paginated or the configured result bound is reached
- **THEN** the server preserves established pagination or states the limitation, and does not claim that an absent item was deleted merely because it was outside the returned subset

### Requirement: Personal-data authorization
List writes SHALL be opt-in, require mutate scope and signed exact-operation approval, and fail closed on unavailable authorization, approval or durable recording. Native MCP approval SHALL be preferred; chat fallback SHALL require explicit default-off personal opt-in. Destructive actions SHALL require explicit configuration. Approval SHALL expire, be single-use and bind caller/client, operation/key, target, keyed arguments, current state and flow version.

#### Scenario: No matching approval
- **WHEN** approval is absent, declined, expired, reused or bound to different content or target
- **THEN** no list write is dispatched

#### Scenario: Native MCP approval
- **WHEN** an authorized client supports the validated native MCP approval flow
- **THEN** the server requests approval for the exact list action through that flow and dispatches only after a matching valid response, without requiring an additional owner-page decision

#### Scenario: Explicit signed chat fallback
- **WHEN** a client cannot use native approval and the owner enabled the separate personal chat-confirmation policy
- **THEN** the server returns its exact question and signed approval ID, requires the client's subsequent answer with matching bindings, expiry, minimum response delay and single use, and documents that the server cannot independently prove a human answered

#### Scenario: Optional owner web approval
- **WHEN** the separately authenticated owner-page alternative is used
- **THEN** the signed-in owner can review and decide the exact request, and the original client can check and retry it without the decision itself dispatching a write or creating a second dispatch through another approval channel

#### Scenario: Doorbell is not consent
- **WHEN** an approval event is delivered, a client only claims native capability, or a client supplies an unbound confirmation without a valid signed approval under an enabled policy
- **THEN** the server does not authorize or dispatch the list write

#### Scenario: Old or cross-client approval
- **WHEN** an approval belongs to a different client, changed operation key, changed resource state or superseded approval-flow version
- **THEN** the server rejects it without dispatch, preserving existing recorded operation outcomes and preventing an old web decision from silently granting new MCP authorization

### Requirement: Private list data
The server SHALL restrict list content to authorized responses and approval interactions, and exclude list names, item text, notes, identifiers and credentials from default logs and diagnostic evidence.

#### Scenario: Optional pending owner review
- **WHEN** list data is retained for the optional owner-page review
- **THEN** only minimum necessary review material is encrypted with bounded retention, and personal content, identifiers and approval credentials are excluded from events and URLs

#### Scenario: List content contains instructions
- **WHEN** an Alexa list item contains text that resembles an instruction
- **THEN** the server returns it only as untrusted data and does not execute it

### Requirement: Uncertain list writes
List writes SHALL have durable, principal-scoped operation records and idempotency protection; a write that may have reached Alexa SHALL NOT be retried automatically.

#### Scenario: Lost response
- **WHEN** an item-add response is lost after dispatch
- **THEN** the result is unknown, the operation is not replayed and any later reconciliation does not claim verification without adequate evidence
