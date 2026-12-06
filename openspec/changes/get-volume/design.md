# Design

Reuses `AlexaPort.mediaVolume`, which already parses the media endpoint and rejects stale or out-of-range values. `SpeechService.getVolume` resolves the device exactly like `setVolume` (serial first, then name) using the `volume` permission, so an Echo the owner allowed for volume is readable. Level is `round(level / 10)`. The reply carries `fetchedAt`; no device names or serials are logged.
