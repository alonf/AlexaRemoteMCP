# Proposal

## Why

No MCP tool reads an Echo's volume, so an agent cannot confirm a `set_volume` result or choose a level.

## What Changes

- Add a read-only `get_volume` tool (read scope) returning one allowed Echo's volume as an Alexa level 0-10.
- Same device matching, allowlist, master-disable and per-client `off` rules as `set_volume`; offline and disallowed devices are refused. No approval, no journal row, no write.
- A stale or missing value is reported as `unavailable`, never guessed.

## Capabilities

### New Capabilities
- `get-volume`: read an allowed Echo's volume.

### Modified Capabilities

None.

## Impact

- `src\speech-service.ts`, `src\http-server.ts`, `test\speech.test.ts`.
