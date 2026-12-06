## ADDED Requirements

### Requirement: Read an Echo's volume
The server SHALL provide a read-only `get_volume` tool, available with the read scope, that returns the current volume of one allowed Echo as an Alexa level from 0 to 10 and the time it was fetched. It SHALL NOT require approval, write to Alexa, or create a journal record.

#### Scenario: Allowed online Echo
- **WHEN** a client with the read scope calls `get_volume` for an allowed, online Echo and Alexa reports a current volume
- **THEN** the reply has status `ok`, `levelAlexa` and `fetchedAt`

#### Scenario: Disallowed or unknown Echo
- **WHEN** the device is unknown, not allowed for volume, master-disabled or switched off for the client
- **THEN** the reply is rejected with `target_not_allowed`

#### Scenario: Offline Echo
- **WHEN** the Echo is offline
- **THEN** the reply is rejected with `device_offline`

#### Scenario: No usable value
- **WHEN** Alexa returns no volume, a stale one, or the read fails
- **THEN** the reply has status `unavailable`
