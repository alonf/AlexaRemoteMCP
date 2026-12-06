# Cloud deployment (Milestone B)

The service runs as a single Azure App Service (Linux, B1, one instance) with a Key Vault. The
web app uses a system-assigned managed identity; no secret appears in the repository, the Bicep
file or the deployment parameters.

## What is deployed

| Resource | Purpose |
| --- | --- |
| App Service plan (B1, 1 instance) | Hosts the service. One instance only: the journal and the session writer are single-process by design. |
| Web app | Runs `node dist/src/server.js`; HTTPS only, TLS 1.2+, FTP disabled, health check `/healthz`. |
| Key Vault (RBAC, soft delete, purge protection) | Holds the Alexa session (`alexa-session`), the issuer signing and cookie keys (`issuer-keys`) and the Entra client secret (`entra-client-secret`). |
| Role assignment | Web app identity gets *Key Vault Secrets Officer* on the vault only. |

## Settings

Set by `infra/main.bicep`: `KEY_VAULT_URI`, `PUBLIC_BASE_URL`, `JOURNAL_PATH`, `ENTRA_TENANT_ID`,
`ENTRA_CLIENT_ID`, `APPROVED_REDIRECT_URIS`, and `ENTRA_CLIENT_SECRET` as a Key Vault reference.

Set after deployment and never committed (they are household-specific):

- `OWNER_ACCOUNT_ID`: the owner's Entra object ID. Only this account can authorize a client.
- `MUTATION_ALLOWED_TARGETS`: comma-separated device IDs the mutation tools may touch. Empty
  means the mutation tools are not registered at all (unless `ACTION_POLICY` enables them, in
  which case `*` or an empty list means every device the policy permits). The list only narrows
  what `ACTION_POLICY` allows.
- `ACTION_POLICY`: one setting that picks `allow`, `approve` or `deny` per category. Either a
  preset or `category=mode` pairs, for example `light=allow,cover=approve,heater=approve`.
  - Categories: `query`, `light`, `cover` (shutters, blinds), `heater` (heaters, fans), `ac`
    (air conditioners and thermostats; they heat and cool), `outlet` (plugs), `access` (locks,
    doors, garage), `other`, and `personal` (lists, timers and reminders). Unlisted categories
    are `deny`; `personal=allow` is invalid.
  - Presets: `read-only`, `lights-only` (the default when unset), `lights-allow-rest-approve`.
  - `approve` asks the owner through an MCP Multi Round-Trip Request (protocol 2026-07-28) when
    supported. Fallbacks differ by tool as described below. The signing key is the Key Vault
    secret `approval-key`, created by the app.
  - Chat confirmation: a client that cannot elicit (ChatGPT today) does not get refused. The
    server replies `confirmation_required` with a question and an `approvalId`, and sends
    nothing. The assistant asks the user and, only on a yes (typed or spoken), repeats the call
    with `approvalId` and `confirmed=true`. The id is signed, single-use, bound to the device
    and action, and expires in 2 minutes; a confirmation under 3 seconds after the ask is
    refused. The server cannot verify that a human answered, so set `CHAT_CONFIRMATION=off` to
    restore the refusal. Catalog edits and personal writes never use it.
  - `query=approve` is invalid. Security panels, alarms, smoke/CO detectors, cameras and valves
    are never actionable. An invalid value stops startup.
  - Warning: setting `access` to `allow` lets an agent unlock doors without asking; prefer
    `approve`.

The service refuses to start if a required setting is missing and names only the setting.

Standing-grant persistence, owner UI/API and MCP dispatch enforcement are deployed and
covered by local offline tests; no grant was activated during deployment, and no grant-backed
live Alexa writes have been tested. Its empty migration leaves
reminder, timer and list-item grants at Ask every time. Grants use the existing durable journal
and stable personal-data key, with encrypted scope material and revisioned revocation history.
Never turn old allowlists or approvals into grants during migration. Before a later rollback,
revoke active grants or select Ask every time, and preserve the journal/key together; restoring
an older policy snapshot must not revive revoked grants. Deployment did not change settings or
activate production grants.
The intended policy is one general reminder/timer grant per authenticated connection, covering
only its reviewed selected Echo IDs or frozen All-eligible snapshot. Per-Echo task overrides are
Ask every time, Allow under that active grant, or Deny; an unset task inherits a matching active
grant, and Allow cannot create or widen one.
Master Disabled is owner-global per Echo and blocks every MCP notification action for that Echo,
regardless of connection, task override or per-action approval. List-item grants remain
independent and account-level, with exact reviewed list IDs. All settings default to Ask, new
targets are excluded, and no grant is activated by migration.
The owner page reviews the exact connection and stable-ID scope before authorizing a
five-minute draft and supports immediate revocation. It exposes the owner-global Disabled setting,
connection-specific reminder/timer overrides, explicit recurrence permission and the separate
account-level list grant. The client-context notice explains that presence and direct/proactive
intent are decided by the MCP client, not verified by the bridge, and contexts sharing an OAuth
identity share its connection-bound grants; client names are not identity. Proactive copies are
optional, limited to 09:00 inclusive through before midnight in Asia/Jerusalem, and skipped without
approval when the grant, schedule or target is ineligible. The client remains responsible for its
normal reminder; the bridge never creates, edits or cancels that external reminder. Repeating
reminder writes remain unavailable until the protected route is verified. A matching grant can
remove this bridge's per-action approval only for the three creation tools and its exact scope.
Client/provider confirmation may still be required, and accepted is not verified Alexa state.

- `EVENT_CALLBACK_HOSTS` (default `connectors.api.openai.com`; empty disables events): hosts the
  server will send MCP Events webhooks to. A client with the read scope can `events/subscribe`
  to `approval.requested` and `session.attention`. Each subscription is verified with a signed
  challenge, lasts at most 24 hours, and is stored in `EVENTS_STORE_PATH` (default
  `/home/data/events.sqlite`) with its signing key sealed under a key derived from the Key Vault
  approval secret. Deliveries are signed (Standard Webhooks) and content-free doorbells: only a
  short summary such as `turn on "Boiler"`, never approval ids, tokens or Alexa text. Callbacks
  go only to allowed HTTPS hosts resolving to public addresses, with no redirects. Logs hold the
  event, a hash of the client, the host and the status.
- `SPEAK_POLICY` (`off` default, `approve` or `allow`) and `SPEAK_TARGETS` (comma-separated Echo
  names or serials, `*` for all): enable `list_speakers`, `get_volume` (read-only volume of one
  allowed Echo, Alexa level 0-10) and `speak`, which say a plain text of
  at most 250 characters on allowed Echo devices (`speak` on one, `announce` on several). With
  `approve` the owner approves the exact text and device first. Ordinary speech retains its
  five-per-ten-minute limit; the shared speech limit below can be lower.
  Unknown and disallowed devices get the same refusal. The journal and logs hold only a digest,
  the target count and the outcome, never the text or device names. `accepted` means Alexa took
  the request, not that it was heard.
- Scheduled announcements use separate, default-off permissions. In `/admin/catalog`, select the
  authenticated MCP connection under **Owner-approved standing grants**, review **Allow scheduled
  announcements without another prompt**, and authorize selected speakers or groups, including
  the named Everywhere group if desired. All assistants sharing that connection share
  the grant. Return the policy to Ask or revoke it to stop using it. Existing speaker permissions,
  Master Disabled, availability, and speech throttles still apply.
  Alternatively, review an exact pending message, destination and time in **Scheduled announcement
  approvals**; approve or cancel it there without a further chat interaction. `schedule_announcement`
  requires a unique operation key and an ISO timestamp with an explicit UTC offset.
  `get_scheduled_announcement_status` distinguishes Alexa acceptance from confirmed playback
  (which is unavailable). Message text and destinations are encrypted in the persistent
  journal; scheduled history is retained for 30 days. After restart, missed schedules are not played late; while
  running, dispatch must begin within 60 seconds of the scheduled time. Cancellation remains available
  until dispatch begins; a successful cancellation prevents the Alexa call. Coincident schedules are
  processed independently. An interrupted dispatch is unknown and never automatically retried.
  Everywhere is a named group, not a synonym for all individual
  Echoes, and group membership changes invalidate the scheduled group.
- `SPEAK_URGENT_REASONS` (comma-separated tokens, empty default, for example
  `emergency,security,safety,health,family,time_critical`) and `SPEAK_URGENT_LIMIT` (default 2 per
  10 minutes): a `speak` call with one of these `reason` values skips approval. The reason is
  claimed by the agent and cannot be verified, so everything else still applies (allowed devices,
  plain text, offline refusal) and a call over the urgent limit is refused, not downgraded. Each
  one publishes a `speech.urgent` event (reason only) and is journaled as `speech-urgent:<reason>`.
- `SPEAK_SHARED_LIMIT` (default 2; 1-100) caps ordinary and urgent speech together per ten minutes,
  independently of their existing limits. Attempts and the upstream-429 cooldown persist in the
  journal. `SPEAK_429_COOLDOWN_MINUTES` (default 1; 1-10080) is used when an upstream 429 has no
  usable `Retry-After`; a supplied delay is honored instead. The service refuses before a boost
  while throttled and does not automatically retry speech. These settings are local policy, not
  known Amazon quotas; other clients and separate local-proof journals are not counted.
- `set_volume` prefers `levelAlexa` (an integer from 0 to 10, e.g. `7` for "Alexa, volume 7").
  Existing clients can still send `level` (0-100); send exactly one of the two fields. Replies
  report the capped level on both scales. `SPEAK_VOLUME_MAX` stays on the 0-100 scale (default 70).
  Approval and speaker permissions are unchanged.
- Per-Echo settings: on the admin catalog page (`/admin/catalog`), the "Echo speakers" table sets
  announce, urgent bypass, volume, an Alexa-scale (0-10) ceiling, urgent boost opt-in and target.
  Boost is off by default; its target defaults to 7 and accepts whole numbers from 0 to 10.
  Saved catalog JSON ceilings (`volumeMax`) and targets (`urgentVolume`) use 0-100. Once any
  Echo has settings there, they replace `SPEAK_TARGETS` (urgent off means a message asks for
  approval instead of skipping it). Only the signed-in owner can edit them.
- `LISTS_REMINDERS_READ=on` (default off): enables read-only `list_lists`, `get_list_items` and
  `list_reminders` (read scope), with their existing schemas unchanged. The management
  revision adds `list_timers`, `get_timer`, `list_device_reminders`, `get_reminder`,
  `list_managed_lists`, `get_list`, `get_managed_list_items` and `get_list_item`; these require
  permitted reads and an authenticated principal, not write opt-in or mutate scope. Outputs
  include validated optional versions/status/timing, freshness and explicit lookup bounds.
  Experimental list-item pagination is deployed but not live-verified: the owner reported
  `INVALID_ARGUMENT` from both management list-item tools in ChatGPT, while the legacy read
  succeeded. Its cursor, bounds and limitations are documented in the personal-data capability matrix.
- `LISTS_REMINDERS_WRITE=on` (default off) additionally requires `personal=approve` in
  `ACTION_POLICY` and the mutate scope. The revision uses the home-device-style signed
  native MCP approval contract when negotiated. `PERSONAL_CHAT_CONFIRMATION=on` independently
  opts into lower-assurance signed chat fallback (default off); it does not alter home-device
  `CHAT_CONFIRMATION`. Bare confirmation or a capability claim never authorizes a write.
  `PERSONAL_DESTRUCTIVE_WRITES=on` is separately required for list/item deletion (default off),
  and does not enable unsupported operations.
  The owner page is an optional alternative, explicitly selected with `approvalChannel="web"`:
  sign in at `/admin/catalog`, refresh approvals and review the exact request. The originating
  client checks `get_personal_approval_status` and retries the same request/key after approval.
  A page decision alone never sends Alexa a request; native approval needs no second web
  decision. All channels share an atomic dispatch gate and two-minute expiry, with exact
  principal/client/target/content/precondition binding. Old pending web approvals cannot
  transfer into the new flow; previously dispatched keys still replay their recorded outcomes.
  The catalog's **Timers / reminders** checkbox controls each Echo independently of speech.
  Until explicitly changed there, `PERSONAL_NOTIFICATION_TARGETS` supplies the existing Echo
  name or serial allowlist; an empty allowlist permits no unconfigured Echo.
  The separately protected Key Vault `personal-data-key` must remain stable with the journal.
  Web review text is encrypted and removed after decision or expiry; native-only requests
  retain no plaintext review summary. Content-free state is retained
  until periodic cleanup at least 24 hours after expiry. `approval.requested` is an optional,
  content-free best-effort doorbell, not approval. See `docs/personal-data-capability-matrix.md`
  for name grammar, bounds, supported/unsupported operations and uncertain-outcome rules.
  This MCP/management/named-timer revision is deployed; two-real-client and named
  timer live verification remain pending. Personal chat fallback is enabled on the existing
  owner deployment; destructive writes remain off. Only the earlier unnamed one-hour owner-web test
  has account-specific timer-creation evidence. Deployment and settings changes require
  separate authorization.
  - `get_status` (read scope) returns session health and your pending approvals. The doorbell also
    publishes `action.completed` (summary and status only) when a mutation finishes.
## Deploy

1. Register an Entra app (web platform, redirect URI `<base URL>/signin/callback`) and note the
   tenant ID, client ID and a client secret.
2. Create the resource group and deploy:

   ```powershell
   az group create -n rg-alexa-mcp -l westeurope
   az deployment group create -g rg-alexa-mcp -f infra/main.bicep -p namePrefix=alexamcp `
     entraTenantId=<tenant> entraClientId=<client> approvedRedirectUris=<comma-separated URIs>
   ```

3. Store the Entra client secret in the vault as `entra-client-secret`. Your account needs
   *Key Vault Secrets Officer* on the vault, which the deployment does not grant to you:

   ```powershell
   az role assignment create --assignee-object-id (az ad signed-in-user show --query id -o tsv) `
     --assignee-principal-type User --role "Key Vault Secrets Officer" `
     --scope (az keyvault show -n <vault> --query id -o tsv)
   ```

   Role assignments take about a minute to propagate; a `Forbidden` error right after the grant is normal.
4. Set `OWNER_ACCOUNT_ID` and, when ready for the mutation window, `MUTATION_ALLOWED_TARGETS`:

   ```powershell
   az webapp config appsettings set -g rg-alexa-mcp -n <site> --settings OWNER_ACCOUNT_ID=<oid>
   ```

5. Publish the build. Stage `dist`, `package.json`, `package-lock.json` and `patches`, run
   `npm ci --omit=dev` in the staging folder (this applies the required upstream auth-guard patch;
   without `patches` the service fails closed and `/readyz` stays 503), zip it and deploy with
   `az webapp deploy --type zip --async true`. The first start takes several minutes, and the CLI may
   still print a startup warning or exit non-zero; judge the result by the endpoints, not the CLI.
   Check `GET /healthz` returns 200 and `GET /readyz` returns 200 once the session is seeded (503
   before that is expected).
   Set `ALEXA_DIAG=1` temporarily to log a redacted backend failure message.

## Device catalog page and backups

`https://<site>/admin/catalog` is the owner's catalog page. The page itself is a static shell; its
API (`/admin/api/*`) accepts only a token with the `admin` scope, which is granted only to the
page's own OAuth client (redirect URI `<PUBLIC_BASE_URL>/admin/catalog`) after owner sign-in, and is
never advertised to MCP clients. Changes save immediately to `CATALOG_PATH`
(default `/home/data/device-catalog.json`). The page can also import a whole catalog file.
Catalog changes require the revision returned by `/admin/api/devices` in `If-Match`; stale
edits or imports are refused and the page must be refreshed before trying again. Device edits
send only changed fields, and backups are checked against the same revision before commit.

Each entry has a category, an optional group, and an optional `operations` map that overrides
the mode per operation (`power_on`, `power_off`, `brightness`, `open`, `close`, `stop`, `step`, `temperature`, `thermostat_mode`, `volume`, `mute`, each `allow`,
`approve` or `deny`), so turning a light off can be allowed while turning it on needs approval.
For shutters, `stop` sends a step in the direction of travel (the caller states it) rather than
the skill's `Position.Stop`, which steps down and would reverse a rising shutter; `step` is a
short step up or down.
Overrides never loosen blocked, disabled, unsupported or read-only devices.

### TV, AV activity and hub controls

TV, `ACTIVITY_TRIGGER` (Harmony-style activities such as "Watch TV") and `HUB` devices are
writable through `set_device_state`: `on`/`off` (for an activity this starts or ends it),
`set_volume` (0–100, only with `Alexa.Speaker`), `volume_up`/`volume_down` by 1–10 steps (with
`Alexa.StepSpeaker`; steps cannot be verified because that interface reports no state) and
`mute`/`unmute`. They fall in the `other` category unless the catalog assigns one. Cameras stay blocked.

### Thermostat controls in the local build

`thermostat_set_temperature` accepts an explicit `CELSIUS` or `FAHRENHEIT` scale and either a
single `temperature` or both `lower` (heat) and `upper` (cool) setpoints. Partial dual-setpoint
updates are refused. `thermostat_set_mode` accepts HEAT, COOL, AUTO, OFF or ECO only when the
device advertises that mode. Both tools require mutate scope and owner approval on every call,
including when AC policy or an operation override says `allow`. AC category policy or an
explicit operation override must enable the action; an unrelated low-risk group does not enable it.
`deny`, disabled devices and the target allow-list still apply. Power changes on recognized AC
and thermostat devices also require approval, even when their policy says `allow`.

Temperature changes require the device's advertised setpoint properties and a recent readable
thermostat state. They use the device's heating/cooling limits when supplied; otherwise the
fallback for each missing range is 10–30 °C (50–86 °F). Malformed or stale limits are refused.
The current state and policy are rechecked before dispatch and retry; changing mode is a separate
approved action. Only recognized thermostat/air-conditioner devices with the required Alexa
ThermostatController metadata are supported. An accepted response does not prove a change unless
a subsequent state read verifies it.

The Phoenix command shapes follow existing community clients ([single](https://github.com/bbindreiter/node-red-contrib-alexa-remote2-applestrudel/blob/da44b66faca901c2f28da0380a2d1447b82ebcb3/nodes/alexa-remote-smarthome.js),
[dual and modes](https://github.com/chrischall/alexa-mcp/blob/54844eede839cfd44ddd6c7a1afe5eabdcafbb65/docs/ALEXA-API.md)).
They have not been tested on this account or deployed; device/skill compatibility is unverified.

Before an edit changes the file, the previous state is uploaded to the private blob container
`CATALOG_BACKUP_CONTAINER` (default `catalog-backups`) in the account at `CATALOG_BACKUP_URL`,
using the app's managed identity (role "Storage Blob Data Contributor"; shared keys are disabled).
A burst of edits shares one snapshot taken within the previous 5 minutes. If the upload fails the
edit is refused. Without `CATALOG_BACKUP_URL` only the local `.bak` copy exists. The catalog and the
category policy are read at startup, so restart after the first import to enable catalog-based
policy and the MCP catalog tools.

## Seed or re-seed the Alexa session (reauthentication)

`/readyz` returns 503 until the session is usable. When it reports not ready, or after Amazon
requires a new login, run the login helper locally (it signs in interactively and saves to the
protected local store), then write the resulting session JSON to the vault secret `alexa-session`
and restart the web app. Never paste the session into chat, logs or the repository.

## Restart

```powershell
az webapp restart -g rg-alexa-mcp -n <site>
```

On start, an operation with no outcome is marked `unknown` and is not replayed. Eligible urgent
volume recovery may read Alexa state and conditionally restore a volume; potentially dispatched
or uncertain writes are not blindly replayed.

## Urgent volume recovery

This feature is experimental. On 19 November 2026, the owner reported that short and longer
announcements worked in local coordinator tests on one Echo; the runner reported speech accepted,
boost from 1 to 7 observed, and restoration to 1 observed. The owner heard the longer message in
full at volume 7, followed by restoration a few seconds later. In a separate conflict test, the
owner heard the longer message at volume 7 and changed the volume using a button; the runner
reported a conflict, and the owner confirmed that the changed level was retained instead of
restoring to 1. The exact manually selected level was not measured. Other devices remain
unverified. It is not an emergency notification guarantee.
In earlier conflict-test attempts, the runner classified the announcement response as rate-limited
and reported the boost and subsequent restore observed, but no announcement or manual conflict
was tested. The earlier diagnostic did not reliably distinguish an HTTP 429 from matching text
in an error body. The actual upstream status, reason and duration remain unverified.

On 19 November 2026, the updated single-instance application was deployed to the existing App
Service after owner approval of deployment and automatic startup and recurring Alexa reads.
Health and readiness returned 200; deployed release file hashes matched the staged build, and the
existing persistent journal contained the new recovery tables with no active recoveries. No
post-deployment announcement or volume-write test was performed.

On 20 November 2026, an owner-approved production restart test on one Echo reported an accepted
announcement, an observed boost from 1 to 7, a restart while recovery remained pending, and
an observed restoration to 1 after the restart. In a separate attempt, the announcement was
heard and the boost write was accepted, but its readback was not confirmed. The speaker reached
volume 7; the owner manually lowered it to 1. At that point the recovery remained active with
unresolved speech. The temporary urgent-boost opt-in was turned off. A production
`set_volume` supersession test was not completed.

On 20 November 2026, the recovery-tracking fix and owner-acknowledgement mechanism were deployed
to the existing App Service. Health and readiness returned 200, and the deployed recovery and
admin file hashes matched the staged package. After owner confirmation that the announcement had
finished and the speaker volume was checked, the owner-authenticated acknowledgement closed the
unresolved record without an Alexa command or a claim that restoration was observed. The temporary
urgent-boost opt-in remained off.

In a subsequent owner-approved test, the owner heard the announcement; the service reported it
accepted, a boost from 3 to 7 observed, and restoration to 3 observed. The planned explicit
volume-3 command was not sent because the original volume was already 3; this did not test
supersession.

To opt in, set `SPEAK_POLICY` to `approve` or `allow`, configure `SPEAK_URGENT_REASONS`, and sign
in at `/admin/catalog`. For each intended Echo, enable announce, urgent bypass, volume and urgent
boost, and set its target if the default 7 is unsuitable. The effective target is capped by both
the speaker ceiling and `SPEAK_VOLUME_MAX`. An already-louder speaker is not lowered. Ordinary
speech does not trigger a boost. The server uses separate volume and speech calls, and an
unsupported or unreadable volume normally falls back to speech without a boost. If an existing
recovery cannot be checked or an overlapping speech reservation cannot be saved, the entire
announcement is not dispatched. A failed new snapshot also prevents that speaker's boost.

The restore estimate is 10 seconds plus one second per eight cleaned text characters, rounded up.
It is extended from a late successful speech callback, but is **not** a playback-completion signal.
Alexa accepting a command does not prove that the boost took effect, that speech was heard, or
that restoration succeeded. A readback is an observed reported level, not proof of playback or
of who changed the volume. Actual playback can outlast the estimate.

The owner-only catalog page shows separate boost and restore states. Match a recovery reference to
the reference beside a speaker; if the speaker is absent from inventory, the reference cannot be
matched there. `accepted` means a write was accepted without confirmed readback; `observed` means
the expected level was read back. `pending`, `overdue`, `conflict`, `failed`, `unknown` and
unresolved speech require attention. Refresh the page to update it. Status contains no speech text
or raw speaker names or serials. The owner can check the actual speaker and adjust it manually
using its physical controls or the Alexa app; do not assume an uncertain write was cancelled.

An eligible `boost_write_accepted` record can be explicitly acknowledged from the owner page
after the owner checks the speaker and confirms the announcement has finished. Eligibility requires
at least five minutes since the last recovery update and each linked speech operation's completion,
an expired deadline if present, and no in-flight, unfinished, unknown or missing linked speech
operation. The action closes only that exact record; it sends no Alexa command, does not prove a
volume or playback, and does not undo a delayed upstream action. Its `owner_acknowledged` status
and speech evidence remain in the journal. If the record is not eligible, it remains active; do not
edit the journal to bypass these safeguards.

Recovery requires the service, its persistent journal, current permissions and Amazon to be
available. It waits until the saved deadline, reads the current level and restores only when it
matches the boost and no known newer request superseded it. A manual change away and back to the
boost is indistinguishable from no change and may be overwritten. Disabled permissions or a
reduced ceiling can defer recovery; safe reads retry at most five times, after which work remains
visible and a restart may resume eligible reconciliation. A potentially dispatched boost or
restore is never blindly repeated. An unresolved speech dispatch, uncertain write, conflict or
outage can leave the speaker elevated and require manual attention.

For the local `urgent-proof.sqlite` journal only, `urgent-proof-recovery-template <target>
<recovery-id> <check-id>` creates separate approval templates for session initialization,
inventory, a volume read, and recording a conflict. With those owner-recorded approvals,
`urgent-proof-recovery` with the same arguments performs no volume writes. It marks an overdue
`boost_accepted` record as a conflict only when speech is settled and the approved fresh read
differs from the recorded boost. An unavailable or matching read, expired approval, ambiguous
target, or unresolved speech leaves the record unchanged. Use a new UUID for each check; do not
run another proof or recovery process concurrently. This check is not a production recovery tool.

Recovery records are in `JOURNAL_PATH` (default `/home/data/journal.sqlite`): protect and back up
the journal together with the catalog. Completed restored, superseded and never-dispatched
records expire after 30 days, checked at startup and daily; conflict, owner-acknowledged and
unresolved records are not automatically deleted. Back up SQLite consistently with the service stopped and retain any
associated rollback journal. Do not copy the journal into chat or public artifacts.

## Rollback

Before rollback, inspect and resolve or explicitly account for pending, overdue, conflicted or
unknown volume changes; an older build cannot be assumed to reconcile them. Preserve protected
backups of the journal and catalog and do not delete recovery records during rollback. After
stopping the service, redeploy the previous build zip and verify readiness. The journal and token
store are on the persistent `/home` share and survive redeploys. Rotating `issuer-keys` (delete the
secret and restart) invalidates every issued token and forces clients to reauthorize.

## Known limits

- Key Vault has no conditional write. The session store re-reads the latest version before
  saving and rejects a stale writer, which narrows but cannot fully close a race; hence one
  instance.
- Whether SQLite is durable on the App Service `/home` share is verified by task 7.2
  (`scripts/sqlite-spike.mjs`), and whether Amazon accepts the session from an Azure address is
  also verified there.
