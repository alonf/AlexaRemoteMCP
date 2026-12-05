# Consolidated live-check plan (proposed, not approved)

Nothing here has run. Each step needs separate owner approval at the time it runs. Use synthetic phrases only. Record sanitized results (status, timestamp, step, whether the owner observed the effect) in `docs\live-evidence-milestone-b.md`. Do not record device names, IDs, tokens or raw responses.

| # | Step | Tool / action | Change task | Owner observes | Cleanup |
|---|---|---|---|---|---|
| 1 | Read inventory and status | `list_devices`, `get_status` | milestone-b 7.2 | Output plausible | None |
| 2 | Speak one short phrase on one named Echo | `speak` | echo-announce-and-speak 4.3 | Phrase heard | None |
| 3 | Announce the same phrase on that Echo | `speak` (announce mode) | echo-announce-and-speak 4.3 | Chime and phrase heard | None |
| 4 | Urgent announce with reason on one Echo | `speak` (urgent) | urgent-announce 3.3 | Phrase heard; approval bypass logged | None |
| 5 | Set volume on one Echo | `set_volume` | set-volume 2.2 | Volume changed | Restore original volume |
| 6 | Read lists and reminders shapes | `list_lists`, `get_list_items`, `list_reminders` | lists-reminders-read 2.2 | Shapes match fixtures | None |
| 7 | Events doorbell | ChatGPT subscribes; hold an approval | mcp-events-notifications 4.2 | Client wakes; log timings | Deny or expire the approval |
| 8 | Approval via ChatGPT and Claude | `approve` call on each | mutation-approval-policy 6.1 | MRTR retry supported or not | None |
| 9 | Shutter open and close | One approved call each way | mutation-approval-policy 6.2 | Shutter moves | Return to original position |
| 10 | Catalog review and heater, AC, shutter calls | `get_device_catalog`, `update_device_catalog` | device-catalog 5.1, 5.2 | Edit visible from a client | Revert the edit |
| 11 | Cloud session survival | Seed session to Key Vault; read inventory from cloud; run `scripts/sqlite-spike.mjs` on `/home` | milestone-b 7.2 | Refresh works | None |
| 12 | ChatGPT and Claude authorization flow | Connect both; note DCR versus CIMD | milestone-b 7.4 | Both connect | Revoke test grants |

Out of scope (no established route, stay unsupported): list rename, timer and reminder update, cancel and stop.

Order: 1, 6, 2, 3, 4, 5, then 8, 9, 10, 7, 11, 12.
