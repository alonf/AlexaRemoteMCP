# Proposal

## Why

The owner needs complete Alexa timer, reminder and list management through MCP rather than a separate approval page for every write. The generated unnamed timer route now has one independently observed, owner-confirmed one-hour test, while other CRUD operations remain incomplete or unverified. The personal-data approval flow must align with the home-device workflow without dropping its privacy, exact-request authorization or no-retry guarantees.

## What Changes

- Provide typed create, read, update and delete operations for timers, reminders, list containers and list items, including stopping or cancelling active timers and reminders where Alexa supports the requested action.
- Provide bounded, authorized enumeration and exact-resource reads for existing timers, reminders, lists and items; preserve existing read-tool compatibility and permitted Echo targeting.
- Add experimental paginated list-item management reads and bounded exact-item lookup beyond the current first-100 limit, without changing legacy reads or mutation lookup bounds.
- Add bounded, validated named-timer support only through a constrained, evidence-backed command format; never expose arbitrary Alexa commands.
- Investigate and validate missing or ambiguous Alexa consumer API operations; report unsupported or unverified operations honestly rather than simulating success or silently substituting another resource type.
- Require explicit opt-in, mutate authorization, exact-operation owner approval, durable operation recording and no unsafe automatic retries for writes.
- Use native MCP approval when supported and the device-style signed chat-confirmation fallback only when the owner explicitly opts personal writes into that lower-assurance policy. A bare model-supplied confirmation flag, claimed capability or approval event is not consent.
- Bind approvals to the authenticated principal and client, exact operation, target, parameters, resource preconditions and operation key, with expiry and atomic single use. Preserve keyed personal-data digests and encrypted review material where retained. A separately authenticated owner-page route may remain an optional alternative, not a mandatory step for MCP-approved writes; old approvals must not silently authorize a new flow.
- Preserve existing opt-in read behavior and privacy boundaries; expose only information needed to manage resources.
- Add offline contract, safety and recovery tests, separate owner-approved live verification, and documentation of per-operation support evidence.

## Capabilities

### New Capabilities

- `alexa-lists-management`: Manage Alexa lists and their items with privacy, authorization and concurrency safeguards.
- `alexa-timers-reminders-management`: Manage Alexa timers and reminders with explicit time, target, cancellation and support semantics.

### Modified Capabilities

None. Existing probe-specific outcome and live-test requirements remain in force; this change adds product-level management behavior and aligns personal-write approval with the existing device-style interaction without changing home-device policy.

## Impact

The affected areas include MCP tool registration, configuration, Alexa adapter and pinned-library safety patch, approval and operation journals, personal-data sanitization, tests and deployment documentation. This is a Milestone C capability-family change, not the complete MVP or proof of Alexa/Alexa+ compatibility. It excludes skill activation, a new Alexa skill, cameras and deployment. Existing requirements apply, particularly ARCH-02–06, MCP-02–03, CAP-01–04, SEC-04–07, REL-01–06 and acceptance criteria 7, 8, 10 and 13.
