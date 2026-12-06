# Milestone B live evidence: cloud mutation (2026-11-17)

Sanitized record of the owner-approved window for task 7.3. No device names,
account identifiers or tokens appear here. The target is the single
allow-listed light, set only in private configuration.

## Setup

- Service: Azure App Service B1 (West Europe) with Key Vault, own OAuth issuer, Entra sign-in.
- Client: `scripts/cloud-client.mjs` over the real authorization flow, scope `read mutate offline_access`.
- Session: the Alexa session seeded from the owner's PC into Key Vault; `/readyz` reported usable.
- Inventory read from the cloud returned 271 smart-home devices and exactly one match for the target.

## Findings

1. **Identifier.** `list_devices` exposes the endpoint identifier, but the write and state APIs accept only the legacy
   appliance identifier. The policy resolves it from the inventory (`controlId`) and uses it for the write and the
   verification read.
2. **Parameter shape.** The write takes `parameters` as a single object (`{"action":"turnOn"}`). An array wrapping it
   makes Amazon return HTTP 400, from the cloud and from the home PC alike. This was the Iteration 1 shape.
3. **Result.** With both fixes, `light_turn_on` returned `verified` (write accepted, then a state read matched `ON`).
   The owner confirmed the light changed.
4. **Throttling.** Amazon sometimes answers HTTP 429 with
   `{"message":"Too many requests. Try again in some time."}` on `/api/phoenix/state` writes.
   - The skill's Lambda log shows no invocation for those calls, so the action never ran.
   - It was seen from the cloud and, once, from the home PC; both share one Amazon session.
   - A local replay of the cloud's call sequence (inventory read, write, state read, write 65 s later) did not
     reproduce it, and a later cloud pair of writes 6 s apart succeeded. The rule behind it is not known and no
     Amazon documentation for it was found.
   - Handling: a 429 is retried with backoff (2 s, 6 s, 15 s). If it persists the outcome is `not_dispatched`.
     Before this change it was reported as `unknown`.
5. **Outcome sequence observed from the cloud.**

   | Call | Outcome |
   |---|---|
   | `light_turn_on`, first working attempt | `verified` |
   | `light_turn_off` 60 s later | `unknown` (429, before retry handling existed) |
   | `light_turn_on` 30 min later | `unknown` (429) |
   | `light_turn_on` after an app restart | `verified` |
   | `light_turn_off` immediately after | `unknown` (429) |
   | `light_turn_on`, then `light_turn_off` 6 s later, with retry handling | both written with SUCCESS; the on call returned `verified` |

   Each call was recorded in the journal before dispatch and ended with its outcome. The journal file was not
   exported for this note.

## SQLite durability on App Service (task 7.2, part)

`scripts/sqlite-spike.mjs` ran on the App Service `/home` share (Linux, Node 24 LTS, via the Kudu command API): three
rounds of a writer killed mid-run, each reopened with `integrity=ok` and every acknowledged row present. Result: PASS.
The spike files were removed afterwards.

## Clean-room documentation check (task 6.4)

`docs/cloud-deployment.md` was followed literally in a throwaway resource group with placeholder Entra values and a
dummy session; the group was deleted afterwards.

- Bicep deployment succeeded and created the vault, plan and site.
- Doc gap found and fixed: storing the Entra secret failed with `Forbidden` until the deploying account was granted
  *Key Vault Secrets Officer*; the document now gives the command.
- Staging, `npm ci --omit=dev` and zip deploy worked. The CLI printed a startup warning although the site came up;
  the document now says to judge by `/healthz`. `/healthz` returned 200 and `/readyz` 503, as expected before a session.
- Reauthentication step: a (dummy) `alexa-session` secret plus restart left `/healthz` 200 and `/readyz` 503, so the
  service fails closed on an unusable session.
- Restart and redeploy (rollback) worked, and `journal.sqlite` and `oidc.sqlite` on `/home/data` kept their original
  timestamps across both.
- Not exercised in the clean room: Entra sign-in and a real Amazon session. Both were exercised on the real deployment.
- Key Vault purge protection means the deleted vault stays soft-deleted for the retention period; its name is unique
  to that resource group, so nothing collides.

## Client compatibility (task 7.4)

### ChatGPT (2026-11-17)

- Registered through dynamic client registration (`/reg`), as client name `ChatGPT`, redirect URI
  `https://chatgpt.com/connector_platform_oauth_redirect`, public client (`token_endpoint_auth_method: none`),
  grants `authorization_code` and `refresh_token`. No client-ID metadata document (CIMD) was used; the issuer does not
  offer one.
- Sign-in through Entra and the consent step completed. The access token was audience-bound to the `/mcp` resource,
  scope `read mutate`, lifetime 3600 s; the refresh token lasted 30 days.
- The tools were listed and device inventory was read.
- A light command for a device that is not on the allow-list was refused by the policy (`target_not_allowed`) and
  nothing was sent to Amazon. This confirms the allow-list protects against a client holding the `mutate` scope.
- No client-side error was reported. The service does not log individual requests, so these notes come from the
  client store and the owner's report.

### Claude

Not yet recorded.

## Not shown

- Session refresh from the cloud address. The 6-hour refresh timer restarts on every deploy and has not yet run
  in a deployment that stayed up long enough. Task 7.2 stays open for this.
- A live 429 retry. The retry path is covered by a unit test only.
- Whether `unknown` outcomes from slow state reads occur in normal use; one local state read stalled for more than six
  minutes.

## Read-only check from the cloud instance, 2026-12-06

Owner-approved, read scope, via the OAuth cloud client. Sanitized; no names, IDs or content recorded.

- `get_status`: session `usable`, no pending approvals.
- `list_devices`: returned ok with a populated device list including a cover device.
- `list_lists`: returned three lists, each with an ID and name.
- `list_reminders`: returned reminders with id, type, label, status and schedule objects; the recurrence and version fields were null in the observed items.
- Not covered: `get_list_items`, refresh from the cloud address, and any write.

## Speak check, 2026-12-06

Owner-approved, one synthetic phrase, one Echo Show (device name not recorded here). Native confirmation flow: first call returned `confirmation_required`; a call made inside the 3 s minimum delay was rejected as `confirmation_too_soon`; a confirmed repeat after the delay returned `accepted`. The owner heard the phrase. Covers `speak` mode `speak` only; announce, urgent and volume remain unverified.

## Announce check, 2026-12-06 (not completed)

Owner-approved, one synthetic phrase on one Echo Show. After the speak check, the first announce attempt returned `not_dispatched` after approval; cause not established (cloud app logging off, no Application Insights). Later attempts were rejected locally as `rate_limited` (shared limit of 2 speech requests per 10 minutes) before any Alexa request, including one about 13 minutes after the first attempt. Announce remains unverified; echo-announce-and-speak 4.3 stays open.

## Announce check, 2026-12-06 (completed)

After the speech 429 cooldown default was reduced to 1 minute (`SPEAK_429_COOLDOWN_MINUTES=1` on the cloud instance), one owner-confirmed announce of a synthetic phrase to one Echo Show returned `accepted` and the owner confirmed it played. The earlier `not_dispatched` was not diagnosed (no logs); it is consistent with an upstream 429 and the local cooldown, but that is unconfirmed.
Owner detail: the announcement chime played, followed by the spoken phrase.

## Urgent speak check, 2026-12-06

Owner-approved, synthetic phrase, one Echo Show, reason `time_critical`. The call returned `accepted` without a confirmation prompt (urgent bypass). The owner heard the phrase at a raised volume (urgent boost). The owner observed the volume return to its earlier level afterwards (restore observed by ear, not measured).

## Set volume check, 2026-12-06

Owner-approved, one Echo Show. Each call returned `confirmation_required` first, then `accepted` after the confirmed repeat. Set 3 to 5 (`level` 50): owner observed the change. Restored 5 to 3 (`level` 30): owner observed the change. The owner's starting level was reported by the owner, since no MCP tool reads Echo volume.

## Events wake check with ChatGPT, 2026-12-06

Owner-approved pilot subscription for `approval.requested` and `action.completed`. One held volume change on one Echo Show was triggered at 19:28:26 (Israel time) and left unconfirmed; it expired unapproved and the volume was not changed. ChatGPT woke on its own at 19:28:31.864, about 6 s after the trigger; webhook delivery took about 111 ms from event timestamp to receipt. The event identified the held change but ChatGPT offered no in-chat Approve control and pointed the owner to the owner approvals panel. Not verified: approval completion after a wake, `action.completed` delivery, and the Claude approval path.

## Shutter check, 2026-12-07 (Office south shutter)

Owner-approved and watched, path clear, starting position closed. Open: `accepted` with no approval prompt (the shutter category is currently allow, not approve), and the owner observed it open fully. First close attempt after the open: `not_dispatched`, no Alexa request made, cause not established; the shutter stayed open. After a one-minute wait and an owner-approved manual retry with a new operation key: `accepted` and the owner observed it close. Final position matches the start. This does not yet cover the per-action approval path for shutters (mutation-approval-policy 6.2); the same pattern of a first write failing `not_dispatched` shortly after a previous write was seen earlier with announce.

## Shutter approval check, 2026-12-07 (Office west shutter)

Owner-approved and watched, path clear. With the device in the allow group, an open returned `accepted` with no prompt and the shutter opened. After the owner set the device to approve in the catalog page, a close returned `confirmation_required` (nothing moved); after the owner confirmed and the 3 s minimum delay passed, the repeat with the approval ID returned `accepted` and the owner observed the shutter closing. Final position matches the start (closed), confirmed closed by the owner. The per-action approval path is therefore verified for close; open under approval was not exercised because the first open ran under allow. An earlier edit attempt through the MCP catalog tool was refused with `owner_management_required`, as designed. Owner note: the catalog table autosaves with no save button, and the Note for the agent input is too narrow to use.

## Shutter approved open and close cycle, 2026-12-07 (Office west shutter)

Owner-approved and watched, path clear, starting position closed, device set to approve. Open: `confirmation_required`, then `accepted` after the owner confirmed; the owner observed it fully open. Close: `confirmation_required`, then `accepted` after the owner confirmed; the owner confirmed it closed. Final position matches the start. Verified through the cloud client with native-style confirmation, not through ChatGPT or Claude.
