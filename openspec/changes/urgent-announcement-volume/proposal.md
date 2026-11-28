# Proposal

## Why

Urgent speech can be inaudible when an Echo is quiet. A local short-message test showed that separate boost, announcement and restore commands can work on one device, but this is not evidence that a timed restore is safe for every message or device.

## What Changes

- Allow the owner to opt each Echo into automatic urgent volume adjustment and configure a target on Alexa's 0-10 scale, defaulting to 7 when enabled; retain existing volume ceilings and permissions.
- For eligible urgent speech, independently read and temporarily raise only quieter speakers, announce without a separate volume approval, then restore their individual original levels using a conservative text-length-based delay.
- Preserve durable recovery state, resolve overlapping and newer volume changes conservatively, and report uncertain outcomes without repeating uncertain writes. If a new volume snapshot cannot be read or saved, still attempt the authorized announcement at the existing level, unless existing recovery state cannot be determined or an overlapping announcement cannot be durably reserved; in those cases refuse the whole announcement.
- Preserve the existing `set_volume` 0-100 interface and add the already-developed 0-10 interface without breaking existing clients. Keep the local test probes separate from production capability claims.
- Document that timing is an estimate, that restore depends on service and Amazon availability, and that equal readback cannot detect a manual change away and back. The owner selected best-effort restore when the level still matches the boost.

This is one incremental single-instance capability, not the complete MVP. It does not claim audible delivery, introduce emergency-response guarantees, establish universal device support, change ordinary speech approval, or add distributed high availability.

## Capabilities

### New Capabilities

- `urgent-speech-volume`: Owner-authorized temporary per-speaker volume adjustment, conflict-aware restoration and recovery for urgent speech.

### Modified Capabilities

None. Related `urgent-announce`, `speaker-controls` and `set-volume` specifications are currently active change artifacts rather than existing main specifications; their guardrails remain applicable.

## Impact

- Speech service, Alexa adapter and ports, per-speaker catalog and owner admin page, SQLite journal/recovery and service lifecycle, and existing volume MCP schema.
- Automated adapter, catalog, HTTP, recovery and speech tests; deployment and compatibility documentation.
- Requirement references: ARCH-04 through ARCH-06, MCP-02 and MCP-05, TEMP-02 through TEMP-06, SEC-04 through SEC-07, REL-01 through REL-06, DEP-03 and DEP-07; acceptance criteria 4, 7, 8, 10 and 11. The away-and-back ambiguity remains explicitly acknowledged under TEMP-05.
- No new live Amazon actions or deployment are authorized by this proposal; separately recorded owner approvals and a deployment gate apply.
