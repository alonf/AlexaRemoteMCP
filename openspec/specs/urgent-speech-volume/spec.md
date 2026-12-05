# urgent-speech-volume Specification

## Purpose

Enable authorized urgent speech to temporarily raise eligible Echo volumes and restore prior levels with transparent, recoverable best-effort behavior.

## Requirements

### Requirement: Owner-controlled urgent boost
The owner SHALL be able to opt each Echo into urgent volume adjustment separately from its existing permissions. The default SHALL be off. The owner SHALL be able to set its urgent target on Alexa's 0-10 scale, defaulting to 7 when enabled; the target and opt-in SHALL be editable only through the authenticated owner catalog.

#### Scenario: Existing configuration
- **WHEN** an existing speaker has urgent and volume permission but no urgent boost opt-in
- **THEN** urgent speech does not change its volume

#### Scenario: Disabled volume permission
- **WHEN** a speaker opted in but its volume permission is disabled
- **THEN** no urgent boost is dispatched to it

### Requirement: Urgent authorization remains bounded
Automatic boost SHALL be available only for an authorized urgent speech request and opted-in targets with announce, urgent and volume permission. It SHALL not request a separate volume approval for that request and SHALL preserve all speech validation, target, rate-limit and notification rules.

#### Scenario: Ordinary speech
- **WHEN** a speech request has no owner-listed urgent reason
- **THEN** it follows existing speech policy and does not automatically change volume

#### Scenario: Urgent request rejected
- **WHEN** a request fails speech authorization, validation or the urgent rate limit
- **THEN** neither the announcement nor its volume adjustment is dispatched

### Requirement: Cap and preserve louder speakers
Each temporary target SHALL be the least of the configured urgent target, the per-speaker ceiling and the global ceiling. The server SHALL only boost a speaker whose reliably read current volume is below that effective target.

#### Scenario: Already loud
- **WHEN** a speaker is at or above its effective target
- **THEN** its volume is not changed for that announcement

#### Scenario: Lower ceiling
- **WHEN** a configured ceiling is below the urgent target
- **THEN** the boost does not exceed that ceiling

### Requirement: Fail safely without blocking urgent speech
The server SHALL read each eligible speaker's current volume and durably record its original and intended levels before attempting a boost. If the read is unavailable or invalid, or a new snapshot cannot be persisted, it MUST NOT boost that speaker and SHALL still attempt otherwise authorized urgent speech, unless existing recovery state cannot be determined or an overlapping announcement cannot be durably reserved.

#### Scenario: Unreadable volume
- **WHEN** a speaker returns no usable current volume
- **THEN** no boost is sent to it and speech is still attempted

#### Scenario: Snapshot failure
- **WHEN** the server cannot durably persist a speaker's original level
- **AND** it has established that no existing managed boost for that speaker requires a reservation
- **THEN** it sends no boost to that speaker and speech is still attempted, provided every overlapping reservation was saved

#### Scenario: Overlapping reservation failure
- **WHEN** a speaker has an existing managed boost and a reservation for the new announcement cannot be durably saved
- **THEN** the whole announcement is not dispatched, and previously prepared recovery work remains safely recoverable or explicitly unresolved

#### Scenario: Recovery state unavailable
- **WHEN** the server cannot determine whether a targeted speaker has an existing managed boost
- **THEN** the whole announcement is not dispatched rather than risking restoration during untracked speech

### Requirement: Separate commands and truthful outcomes
The server SHALL use separately dispatched volume and speech operations, read back a boost before treating it as observed, and distinguish accepted, observed, failed and unknown outcomes. An uncertain volume write MUST NOT be retried automatically and SHALL NOT be described as a confirmed level.

#### Scenario: Boost not confirmed
- **WHEN** the boost response or readback is missing or uncertain
- **THEN** the announcement is still attempted, the actual volume is reported as uncertain and the pending change remains eligible for safe reconciliation

#### Scenario: Speech accepted
- **WHEN** the speech request is accepted without independent playback evidence
- **THEN** the server does not claim that anyone heard it or that restoration succeeded

### Requirement: Estimated delayed restore
After speech dispatch the server SHALL wait a conservative delay based on text length before attempting restoration. The delay SHALL be described as an estimate rather than a playback-completion signal and SHALL cover messages up to the existing 250-character limit.

#### Scenario: Long announcement
- **WHEN** an otherwise comparable urgent message is longer
- **THEN** its scheduled restore is no earlier than the shorter message's restore

#### Scenario: Delayed startup
- **WHEN** the service restarts with a pending restoration
- **THEN** it does not restore before the persisted safe deadline and reports any overdue recovery

### Requirement: Conflict-aware restoration
The server SHALL restore each boosted speaker's own original volume only if a fresh read matches its boost and no known newer volume request or conflict supersedes it. It SHALL NOT claim equality proves the absence of an undetected manual change away and back.

#### Scenario: Changed during announcement
- **WHEN** the current volume differs from the boost at restore time
- **THEN** the server leaves it unchanged and records a conflict

#### Scenario: Known later request
- **WHEN** a newer explicit server-mediated volume request supersedes a pending restore
- **THEN** the old restore does not overwrite that request

#### Scenario: Equal readback without history
- **WHEN** the current volume equals the boost but no change history is available
- **THEN** best-effort restoration may proceed under the owner's opt-in and its attribution remains uncertain

### Requirement: Durable recovery and no blind replay
Pending per-speaker restoration state SHALL survive a service restart. Recovery SHALL reconcile each target independently, preserve the original deadline, and never blindly replay an announcement, boost, or possibly dispatched restore.

#### Scenario: Crash after boost
- **WHEN** the server restarts after a boost but before restoration
- **THEN** it reconciles the pending state and conditionally restores after the deadline

#### Scenario: Crash during restore dispatch
- **WHEN** the restore may have reached Alexa before a crash
- **THEN** recovery reports an uncertain result and does not resend that restore automatically

#### Scenario: Offline during recovery
- **WHEN** a speaker or Amazon is unavailable for reconciliation
- **THEN** the restore remains unresolved and is reported without inventing success

### Requirement: Per-speaker ordering and isolation
Conflicting boosts, explicit volume changes and restores SHALL be ordered per speaker. Overlapping urgent requests MUST NOT overwrite an earlier original snapshot or restore before the latest estimated deadline for those requests.

#### Scenario: Concurrent urgent calls
- **WHEN** two authorized urgent requests overlap on one speaker
- **THEN** the original snapshot is preserved and restoration waits until the latest estimated deadline

#### Scenario: Mixed targets
- **WHEN** some speakers cannot be boosted
- **THEN** eligible speakers are handled independently and the announcement is still attempted for the authorized target set

### Requirement: Privacy and status
Durable recovery and operation reporting SHALL not contain announcement text, raw speaker names or serials, or credentials. Outcomes SHALL distinguish speech from per-speaker boost and restoration state without disclosing private target identifiers in logs or general events.

#### Scenario: Recovery pending
- **WHEN** a boost or restoration is unresolved
- **THEN** an authorized owner can discover its sanitized status and no success is claimed

### Requirement: Backward-compatible volume scales
The existing `set_volume` 0-100 `level` input SHALL retain its meaning. A preferred `levelAlexa` input SHALL accept integers from 0 to 10, exactly one input SHALL be provided, and results SHALL report the capped level on both scales.

#### Scenario: Alexa scale conversion
- **WHEN** an authorized client supplies `levelAlexa` 7 with no lower ceiling
- **THEN** the server requests level 70 and reports both 70 and 7

#### Scenario: Ambiguous input
- **WHEN** a client supplies both scale fields or neither
- **THEN** the request is rejected without a volume write
