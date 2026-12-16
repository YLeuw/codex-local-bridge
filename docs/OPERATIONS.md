# Operations and troubleshooting

Use this guide to diagnose a local installation, update it safely, manage its data, or remove phone access.

## When a receipt cannot be saved

If the PC reports `receipt_unavailable`, it could not prepare the initial receipt and did not send the action. Check local storage health before trying again.

If it reports `delivery_unknown`, the action may already have reached Codex. Check the original chat and its queue before submitting anything new. Keep the receipt files intact. After an ambiguous disk write, the Bridge blocks further writes until the stored records can be verified again. A failure preparing an encrypted record before a disk write does not invalidate unrelated receipts.

## Connection pressure during heavy output

An overloaded phone connection can close and reconnect to refresh its view. Closing that connection does not stop local Codex work. An uncertain control is not automatically repeated; reconcile its original receipt before deciding whether to send another action.

Encrypted channels admit at most 64 outstanding encryptions and 32 MiB of serialized plaintext, including the active encryption. A supported 16 MiB image still fits. These limits do not describe total process memory: serialization, ciphertext and socket buffers have separate lifetimes. The phone server also checks socket pressure immediately before writing encrypted output, allowing one large record before closing an overloaded connection.

## Planning and safety reviews

Choose **Plan mode** from the composer's **+** menu to research and prepare before implementation. The Plan chip turns the mode off. A completed current plan offers **Yes, implement this plan**; this starts a normal turn with “Please implement the plan.” You can instead describe changes in the composer. New-chat setup also offers Plan mode.

A native **Chat paused as a precaution** notice requires reviewing the flagged findings. It is a safety review, not Plan mode or an ordinary queue pause.

Bridge shows Review for a paused turn requiring a same-chat safety decision. Some native turn summaries omit the findings; Bridge reads them from the native review connection instead. A terminal **Chat ended as a precaution** warning that only offers starting a new chat is not shown as a review, does not open a dialog, and does not block the Bridge composer. Its native error remains unchanged; hiding the notice does not make an ended chat resumable.

Open the affected chat in Bridge. Its **Review findings** dialog opens once for the current review and reads the actual explanation from the connected native editor. Read the findings and check the acknowledgment. **Continue** confirms the review without adding a message. **Send to Chat** confirms it and includes the full findings as a user message in that same native continuation turn, asking Codex to verify them before other work. The findings come from the editor, never from browser text. Both actions close the dialog only after native confirmation. Use **×** or Escape to close it while keeping the chat paused. Nothing is acknowledged automatically. Your draft is retained.

Continuation uses the original editor's native turn entry point and server-issued review context. Bridge checks the chat, failed turn and findings revision again before submitting your explicit decision. Changed findings require a fresh review. The signed decision uses the existing encrypted connection and durable receipt journal; an uncertain result is not automatically repeated. No permissions are changed and the writer remains in VS Code.

A supported, unambiguous companion connection and complete native findings are required to enable Continue and Send to Chat. A known paused review remains Review when that connection is temporarily unavailable; unavailable actions do not mean the chat has stopped or ended. The dialog keeps the chat paused and offers reconnection or refresh until its current findings and actions can be verified. Refreshing state only reads it; it does not continue work.

## Identify the running installation

Initial source setup keeps configuration under the checkout's `runtime/`. The optional managed installer copies the app to `%LOCALAPPDATA%\CodexBridge` and records `runtime/installed-location.json` in the source checkout. Launch/phone scripts follow that record. Inspect the active installation before editing configuration or diagnosing an old source copy.

The managed copy includes runtime dependencies and documentation, not the Git history, test tree, or full development dependencies. Use a separate source Git checkout for developer commands, packaging checks, and source/test links in the documentation.

Do not paste complete runtime files into public reports. Paths, hostnames, thread identifiers, schedules, and connection links can be sensitive even when no obvious password appears.

## Check health without sending a prompt

For the default local web port, run:

```powershell
Invoke-RestMethod -Uri 'http://127.0.0.1:4863/healthz' -TimeoutSec 3
```

Use your configured port if it differs. A healthy response includes `ok: true`, `app: codex_local_bridge`, a static-asset `buildId`, and an installation identifier. This establishes that the web service responds; it does not prove that the Codex backend, native owner, or every queue capability is ready. Inspect the browser's connection state for those boundaries.

The background supervisor maintains a local health stream, attempts web recovery, and checks its private Serve route. Its singleton endpoint is local on the configured supervisor port (4864 by default). A separate PowerShell guardian runs `scripts/Start-Background.ps1`, restarts the supervisor after it exits, and requests that Windows stay awake, including on battery.

### Authenticated localhost lifecycle controls

From a local operator client, read the running server's authenticated `GET /api/local-install/health` or `GET /api/local-install/drain/status` and require `writerBarrierVersion: 1` before relying on reversible writer control. Compare `installationMode` (`standalone` or `managed`) and the advisory `rootFingerprint` with the intended running context. Before any process action, independently verify the owned PID, start time, executable and installation paths; metadata alone is not authentication. Null `installationId` and `payloadId` are expected in standalone mode.

Standalone source and legacy launches use their existing backend credential; managed launches use their separate host token. Browser access credentials do not authorize lifecycle control. Read the correct credential privately into the local client's memory and send it only in the bearer authorization header. Keep it out of browser tools, URLs/query strings, pasted shell commands/history, logs and reports.

Standalone local controls are unavailable (404) if the backend credential equals the browser credential. Managed local controls are unavailable if the host token equals either credential. This refusal does not change phone access or rotate credentials.

Connect directly to the configured web port using a literal local address (`127.0.0.1`, `[::1]` or `localhost`). The socket must be loopback, with no browser `Origin`, `Forwarded` or `X-Forwarded-*` headers. The phone URL, Tailscale Serve and other proxies are not the route for these controls.

Use `POST /api/local-install/drain/acquire` with a JSON `barrierId` containing an opaque UUID saved before the first request. Retain it across retries, uncertain replies and the matching `POST /api/local-install/drain/release`. Reconcile uncertainty through status rather than inventing a replacement ID, including when a release reply is lost.

A matching `held` result confirms that admitted Bridge-owned delivery writers drained and new delivery and prompt mutations are suspended. Native Codex work and observations can continue; held/drained does not mean native work stopped. Once acquisition has suspended writers, a drain failure or timeout does not release them automatically; release the original barrier explicitly. Release preserves prior pauses and deliberate Stop. See the [installation lifecycle](INSTALLATION-LIFECYCLE.md) for separate update and shutdown gates.

These controls require updated web-server code to be loaded on the next normal launch. Older installed or still-running versions may lack the endpoint or capability; copying source or updating only the supervisor does not retrofit a running web process. If capability or identity cannot be confirmed, defer barrier-dependent maintenance and retain the running instance. Do not force a fallback or substitute terminal shutdown for a missing barrier. These controls do not solve the first upgrade of a running installation that lacks them.

## Troubleshooting

| Symptom | Inspect and next step |
| --- | --- |
| Controls say to pair or approve this browser | Refresh to the current app, open Pair browser and approve its key from an approved browser or the local operator. Shared-account reading still works. See [Browser attribution](DEVICE-ATTRIBUTION.md). Do not use a fingerprint match to bypass pairing. |
| Setup reports an invalid or missing executable | Use [executable repair](#executable-repair) after checking the matching installed official extension. An upstream update may move its CLI. Initial setup preserves existing configuration. |
| Configuration cannot be read or parsed | Inspect the active `runtime/config.json` locally, check valid JSON and the [configuration reference](CONFIGURATION.md), and restore the intended fields without publishing the file. |
| Receipt storage is damaged or has an invalid record | Delivery is intentionally blocked rather than treating missing identities as unsent work. Preserve the file, reconcile pending actions against native history, and restore a consistent receipt/schedule snapshot. Do not remove the offending line or delete the journal just to retry. |
| Receipt storage could not be saved; further actions are blocked | Check disk space and storage access. An append may have written bytes before reporting failure, so this writer stays blocked even if the next write might succeed. Preserve receipts and reconcile the original actions against native history before deliberately reopening the reconciled installation. A saved complete receipt can establish success; a pending receipt or damaged chain still requires review. Do not repeatedly submit or delete receipts to clear the error. |
| Web service does not start | Inspect `runtime/bridge.err.log` for a source launch, or `runtime/web.log` and `runtime/supervisor.log` for a managed launch. Check the configured port before starting another instance. |
| A port belongs to another process | Identify that process before changing anything. Use a coordinated alternative configuration; do not kill an unrelated process or repeatedly start Bridge. |
| Web page loads but Codex stays reconnecting | Inspect `runtime/backend.log`, executable availability, and the existing Codex process. Recovery deliberately avoids replacing a live engine when identity/readiness is uncertain. |
| Phone cannot reach the private address | Confirm both devices' Tailscale connections and policy; inspect `tailscale status` and `tailscale serve status` locally. Keep the PC awake. Never enable Funnel as a workaround. |
| Phone setup reports an existing route conflict | Choose an unused `Connect-Phone.ps1 -HttpsPort` after inspecting the existing Serve routes. Do not replace another application's route. |
| Host/origin is rejected | Use the exact private URL produced by phone setup. Inspect `publicOrigin` and `allowedHosts` in the active configuration; avoid broad wildcard or security-bypass changes. |
| Native chat is visible but controls are unavailable | Check that the matching companions connected and the required capability is present. Older/incompatible or ambiguous hosts are deliberately read-only. See [Compatibility](COMPATIBILITY.md). |
| A send has an unknown outcome | Review the native conversation and delivery history before sending a new request. An automatic retry could duplicate work; a disconnected reply is not proof of failure. |
| A queue row says Check action | Use **Retry original action** to retain its original request and target. It can recover a completed receipt without submitting again; an uncertain receipt stays blocked for review. The control remains available if the row disappears. Keep this page open while reconciling: navigation retains the attempt, but manual reload/tab replacement loses its in-memory body. |
| An original message is unconfirmed | Open **Unconfirmed messages**, then use **Retry original message** to keep its original mode, response target and photos. Reopening the page restores messages whose preparation reached the PC. Recovery never sends automatically. A completed delivery offers **Confirm delivery**, which does not send another prompt. New text/photos stay separate; removing a draft photo does not cancel its use by an unresolved attempt. A genuinely unknown delivery still needs reconciliation against the native chat. |
| Saved message checks could not load | Use **Retry saved message check** under **Unconfirmed messages**. Sending waits until the check succeeds so a new request cannot accidentally replace an unresolved original. Stop remains available. |
| Delivery was confirmed but the saved draft changed | Newer text/photos are kept. If an identical saved copy has a newer revision, **Confirm delivery** checks that observed revision before clearing the delivered copy. This does not send the message again or write to the native composer. A lost confirmation reply keeps the original acknowledgement available for retry. |
| Queue remains paused after Stop | Stop pauses automatic follow-ups immediately, even while native reads wait. A saved pending or uncertain Stop also keeps that chat paused after recovery; later native progress alone does not clear it. Reconcile native state before explicitly queuing or resuming the intended work. |
| Stop has an unconfirmed reply | Use **Retry original Stop** to check its original request and response target. **Unconfirmed Stops** keeps those attempts available after reopening the page. A completed receipt confirms the original result without another native Stop, including while Codex is disconnected; pending or uncertain receipts do not execute again. To stop the response still shown, choose **More actions → Stop current response**, or **Pause current goal** for a goal without a running response. This is a separate action; the earlier Stop stays unconfirmed. Older receipts without target metadata require comparison with VS Code. |
| Draft differs from the current editor text | Import happens once when opening a chat. Later native typing does not overwrite phone edits. Without an acknowledged live adapter, the native mirror follows saved storage commits. See [draft sync](#draft-sync-and-recovery). |
| Draft saved in Bridge but not in VS Code | Check the live draft capability and whether the draft contains phone photos or unsupported native context. Existing native views may lack the candidate adapter. Keep the saved copy and follow [draft sync](#draft-sync-and-recovery). |
| Draft sync reports a conflict or unknown outcome | Preserve both drafts and compare the actual VS Code text. A stale revision must not replace a newer native edit; an uncertain write must not be repeated automatically. |
| Browser reports an unavailable app build | Refresh to load the currently available static assets. Capture the old/new build identifiers only if needed for a sanitized report. |
| A schedule time is rejected | Check the schedule's displayed time zone. Invalid or ambiguous local times at clock changes are rejected. The default zone is Europe/Amsterdam. |

## Scheduled work while the PC is off

The scheduler offers **Now**, **Usage Reset**, and a custom date and time. The reset shortcut uses the next reported usage-window reset; if multiple limits are exhausted, it waits until all exhausted limits reset. If usage is unavailable, choose a custom time. New and edited schedules are limited to one calendar month ahead in the displayed time zone. Existing saved schedules are retained.

Scheduled Queue messages remain stored if the laptop is off or disconnected. Once Windows is running, you are signed in, and Bridge's background recovery starts, overdue Queue messages catch up in due-time order. Bridge opens Microsoft VS Code and requests the scheduled conversation before submitting the message. An existing native owner is reused, and an editor-start failure leaves the message pending with a visible explanation.

The PC cannot execute work while powered off, and a graphical VS Code session requires a Windows sign-in. Keep the managed background/startup installation enabled for unattended catch-up. Codex sign-in, approval requests and workspace access can still require attention. Missed Steer messages retain their one-minute cutoff rather than targeting a different response later; use Queue for work that should run after the laptop returns.

Starting an editor is separate from sending a message. Requests with uncertain delivery are not automatically repeated after a restart. Canceling a schedule while the editor opens prevents its message from being sent.

The schedule dialog suggests your phone's time zone unless an installation default was chosen. Use **Time zone** to change it for that message. Editing an existing schedule keeps its saved zone, including when you travel. Dates are interpreted in the selected zone; a missing or repeated local time during a daylight-saving change requires choosing another time. **Usage Reset** stays tied to the actual reset instant when changing zones.

## Executable repair

After an official extension update moves its CLI, use the existing supported executable:

```powershell
node scripts/setup.mjs --repair-codex --codex "<absolute-path-to-codex.exe>"
```

Repair follows `runtime/installed-location.json`, validates the replacement as an existing absolute file and the resulting configuration, and atomically updates only `codexPath`. It preserves unknown settings and credential bytes. It does not compile, install, rotate tokens, probe upstream compatibility or restart sessions. An unverified active-location record, damaged credentials or invalid configuration stops repair. Other executable paths and already running engines keep their existing lifecycle.

## Credential repair

Startup validates both credentials before storage mutation, listening or backend startup. Setup and managed upgrade refuse an established installation with a missing or damaged token instead of silently generating a replacement. Restore the original matching pair from protected backup; do not rotate a backend credential while native connections depend on it. Error output names the credential/action without displaying its contents. Current 32-byte base64url and legacy hexadecimal or padded standard-base64 encodings are preserved without re-encoding. Follow [Security](../SECURITY.md) for deliberate access revocation or rotation.

## Draft sync and recovery

Opening a chat can copy supported native text once into an empty phone composer. Bridge's saved draft takes precedence, including an intentional clear. Native typing after that import does not continuously replace your phone text. Leaving the chat saves intentional changes in encrypted Bridge storage; an empty field that is still loading does not clear VS Code.

The controls 1.6.0 candidate can replace or intentionally clear a supported native text composer when its live chat, document and context revision still matches. Draft discovery and its authenticated connection are independent of queue-coordinator readiness. A queue capability failure is therefore different from an unavailable or ambiguous composer. Native SQLite data is never written by Bridge.

Text replacement requires a plain document with verified empty native context and no pending operation, upload, paste or capture. A settled native attachment also blocks this text-only path. Phone photos stay in the encrypted Bridge draft, reopen there, and block text-only native replacement; removing a photo updates the Bridge draft without flattening native attachments. When live context cannot be verified, a saved caption must not be imported as if it represented the complete native input.

Startup capture covers future views and participates in native sidebar/custom-editor restoration. An isolated warm reload has exercised it, but activation order between extensions is not guaranteed. The separate zero-reload bootstrap for existing views remains fixture-tested only. Do not reload an active editor to obtain this capability or assume installing files updates its loaded code. Keep the saved Bridge draft and check the [candidate limits](COMPATIBILITY.md#draft-synchronization); an unsupported existing view remains read-only.

Source contributors can repeat the account-free boundaries with:

```powershell
node --test test/native-composer-context.test.mjs test/native-view-discovery.test.mjs test/native-draft-independent.test.mjs test/native-draft-contract-review.test.mjs
node scripts/live-draft-browser-check.mjs --webkit
```

These commands use synthetic fixtures. They do not operate an installed editor or prove physical-phone, clean-machine or production deployment acceptance.

For a conflict, keep the newer native edit and the saved Bridge copy, then choose the intended text deliberately. For an unknown outcome, inspect VS Code before retrying: loss of an acknowledgment does not show whether replacement occurred. Draft help explains unavailable capabilities; save failures, conflicts and uncertain writes are reported separately.

## Upgrading an installation

Managed upgrade reads configuration and isolated-editor settings from the active managed target, even when the new source checkout has different defaults. Migration from an unversioned configuration to `configVersion: 1` only adds the version and preserves unknown settings. A custom supervisor port is retained. Missing/damaged active settings or unsupported versions are not replaced with source defaults. The legacy script still copies code in place; see the [versioned lifecycle boundary](INSTALLATION-LIFECYCLE.md) for the separate graphical versioned installation. Existing legacy installations are not adopted by that setup.

1. Record the source revision with `git rev-parse HEAD`, current companion versions, and the official extension version. Read changes and compatibility notes before updating.
2. Verify the candidate source in a separate clean checkout using [Contributing](../CONTRIBUTING.md). Do not build a public archive from a running installation.
3. Finish or safely pause work and reconcile uncertain deliveries. Disable automatic startup/recovery while performing intentional maintenance so it does not race a stopped web service.
4. Protect a private backup of the relevant configuration and durable state if needed. Understand the [restoration limits](#local-data-and-retention) before relying on it.
5. Run the existing managed installer from the prepared source only after reviewing its effects. It can stop the identified Bridge web process, copy durable state, update local source/configuration, and register startup recovery. It does not intentionally terminate the detached Codex engine or reload active editors.
6. Update the local companions through `scripts/Install-Editor-Connection.ps1` when their code changed. Active editors retain their loaded companion version until VS Code next loads the updated extension. Keep ongoing work running; reconnecting the website alone does not activate the new files.
7. Check local health, the private route, and the intended browser/native workflow. Confirm scheduled work and queues before re-enabling or resuming automatic activity.

There is no automated whole-installation rollback command or validated universal downgrade path. Keep a known source revision, but do not assume old code can safely consume newer runtime/native storage. Replacing source alone is not equivalent to restoring consistent operation.

## Verifying scheduled changes

Edit schedules through the Bridge interface or its authenticated schedule-update route. Each successful edit appends a signed revision; it does not overwrite the old audit entry. The existing journal still guards against duplicate delivery. Bulk rescheduling should call the same update route once per message with a fresh durable request ID, preserving the existing message ID and checking the resulting times.

In **Schedules**, choose **Export audit** and keep the JSON privately, outside this PC if rollback detection matters. Obtain and pin the export's Ed25519 public key through a trusted channel during initial setup; do not treat a key accompanying an untrusted export as automatically authentic. With a trusted public-key PEM file, verify an export from a source checkout:

```powershell
node scripts/verify-schedule-audit.mjs audit.json trusted-public-key.pem previous-audit.json
```

The earlier checkpoint is optional. Verification checks the Bridge signatures and history continuity, not which individual used a shared credential. Exports contain schedule identifiers, timestamps and hashes, so treat them as private metadata. The private key is never included. Current message contents are checked against the signed hashes by the server when it loads the schedule store.

Include `runtime/schedule-signing-key.pem`, signed schedules and delivery receipts in a consistent protected backup. Do not edit the schedule JSON, delete the key to reset an error, or downgrade the signed store to its unsigned backup. An integrity failure disables scheduled delivery; investigate and reconcile the key, current state, receipts and a separately retained checkpoint before restoring a consistent backup. A failure during initial migration can deliberately require this reconciliation rather than silently re-establishing trust. Existing unsigned history is imported only as a new baseline, not represented as previously signed evidence.

## Local data and retention

Disposable encrypted server diagnostics are limited to 8 MiB; phone-read diagnostics to 2 MiB. Appending a record triggers retention of the newest whole authenticated records, with no idle polling. This rule never applies to receipts or signed audit history. Damaged logs are left intact for investigation. The authenticated `/api/storage` read reports category sizes, warning budgets and whether its bounded metadata scan was incomplete; it never includes private paths or message contents. Budgets for durable state and media are warnings, not permission to delete work.

Static browser build caches are checked on application startup. The current build, two newest generations and builds requested in the last 30 days are retained. Only recognized generated files are removed; unknown entries, links and incomplete scans are preserved. Browser requests renew old-build leases without an interval timer. Images are retained unless they qualify for the narrow cancelled-upload cleanup below; age alone never authorizes image deletion.

| Location | Contents and implications |
| --- | --- |
| `runtime/config.json` | Private executable/workspace paths, allowed hosts, origin, and feature choices. |
| `runtime/access-token`, `runtime/backend-token` | Access credentials; back them up only in an appropriately protected location. |
| `runtime/receipts.jsonl` | Request identities, fingerprints, outcomes, and result/error metadata used for reconciliation. Deleting it discards delivery knowledge. |
| `runtime/schedules.json` | Schedule state, message text, and signed revision history. An old restored copy can contain work whose later outcome is missing. |
| `runtime/schedule-signing-key.pem`, `runtime/schedules.json.unsigned-backup` | Private signing authority and the original unsigned migration snapshot. Protect them as sensitive data; do not delete or publish them. |
| `runtime/uploads/` | Uploaded images. Pending/native work may still refer to these files. |
| `runtime/drafts/`, `runtime/supervisor-request-*.cbe` | Encrypted unsent drafts and original prepared worker requests. Consistent backups retain them, including their original delivery identities; restoration does not submit them. |
| `runtime/composer-intents.cbe` | Protected submitted phone messages awaiting confirmed acknowledgement, including original request IDs and photo references. The store permits at most 256 records and 8 MiB of decoded data. Pending or uncertain deliveries are retained; they are not discarded to free capacity. |
| `runtime/phone-read-events.jsonl` | Local read-event metadata including thread identities; not anonymous public telemetry. |
| `runtime/*.log` | Diagnostics. Review and sanitize before sharing any excerpt. |
| `runtime/web-builds/` | Static browser assets identified by content-derived build IDs. |
| `runtime/native-adapters/`, engine/editor copies, process records | Installation-specific integration and recovery state; not portable source artifacts. |
| Codex/VS Code's own storage | Native conversations, drafts, and queues outside Bridge's runtime; a Bridge backup is not a complete native-account backup. |

Receipt logs compact automatically after 4 MiB when enough superseded records exist. Compaction retains the latest record for every request identity, including uncertainty and Stop/resume outcomes. It does not expire unique identities or trim signed schedule history. If compaction fails, the original history remains available and `/api/status` reports the maintenance error. Historical uploads and images exposed to native work remain protected. Cancelled-upload cleanup follows the separate rules below. Automatic backup retention is described below.

Queue refusal receipts with `queue-validation-before-dispatch` require a reader that supports that rejection kind. Older builds refuse these records. Keep a compatible build when restoring or considering rollback; do not delete, downgrade or rewrite receipts to make an older build start. This is separate from the encryption format.

Versioned setup checks the selected build's actual reader before switching code and checks again after delivery writers settle. If rollback is refused, keep the current build and protected state for reconciliation. A loaded host without reversible writer controls is left running; stop the managed app through its normal Stop control before retrying an offline update. See [installation lifecycle](INSTALLATION-LIFECYCLE.md). This does not migrate a legacy installation layout.

A present composer-intent store requires a compatible reader even after its last record is acknowledged. Do not remove the file or restore stale receipts to permit an older build. Reopen management using the current verified release before changing versions: an older cached installer or already-open old controller cannot be assumed to enforce checks introduced later.

Use the supported backup route below for a consistent snapshot of Bridge-owned state, rather than copying files while its writers are active. Protect snapshots as sensitive data and test restoration in isolation before trusting them. Reconcile schedules and receipts together against actual native history; stale snapshots can omit knowledge of completed work. Do not start automatic delivery from an old backup without that review.

### Cancelled image uploads

Removing a newly uploaded attachment schedules cleanup after a 24-hour grace period. Only its original authenticated device can request cancellation. The server verifies ownership, elapsed time, protected image bytes and stored references; browser claims that an image is unused are insufficient. Leaving a chat waits for in-flight uploads before saving its draft.

Drafts, queues, schedules, prepared worker requests and image reads protect referenced images permanently from this cleanup. Historical uploads with unknown ownership are retained. Cleanup uses an expiry timer rather than interval scans and works independently of automatic backups. Damaged or uncertain state retains the files and backs off before retrying. It never removes delivery receipts or native conversation storage.

The encrypted `upload-lifecycle.cbe` ledger and `upload-guard-*.cbe` reference markers are durable state included in backups and updates. Restoring state or passing through an untracked older server version conservatively protects prior candidates. Do not remove these files to force cleanup. This policy deliberately favors keeping images over reclaiming space.


## Supported state maintenance

By default, startup and durable state changes trigger a backup when the latest verified automatic generation is at least 24 hours old. There is no periodic idle scan. Bridge retains three verified automatic generations and preserves manual backups, damaged or partial directories, source uploads and every delivery identity. A failed attempt is reported in `/api/status` and cannot retry more often than once per five minutes of subsequent activity. Set `automaticBackups: false` and restart the web service to disable it. These are local recovery copies, not protection against loss of the PC; keep a protected off-device copy and separately trusted public key/checkpoint when needed. Restored guarded installations never run automatic maintenance.

Use the authenticated maintenance route, which quiesces Bridge writers while native Codex work keeps running. From a source checkout, select the active managed runtime explicitly:

```powershell
node scripts/state-maintenance.mjs compact --runtime "$env:LOCALAPPDATA\CodexBridge\runtime"
node scripts/state-maintenance.mjs backup --runtime "$env:LOCALAPPDATA\CodexBridge\runtime"
```

The returned backup ID identifies `runtime/backups/<id>/`. A staged `.partial` directory is not a completed backup. Completed snapshots contain configuration, credentials, delivery receipts, signed schedules and their signing key, and uploads. They exclude process IDs, native Codex/VS Code databases and application binaries. This is a Bridge-state backup, not a whole-PC or native-conversation backup.

Backups are signed, with sensitive contents encrypted by the server. Keep the complete directory and its protected storage key privately. The default key wrapper is bound to the original Windows user; export a password-protected recovery key before relying on off-machine restoration. See [Protected storage](PROTECTED-STORAGE.md) for key recovery, migration and limits. Keep a trusted public-key copy and latest audit/checkpoint separately; a key taken only from an untrusted backup does not establish authenticity. Verify or restore with that separately trusted key:

```powershell
node scripts/state-maintenance.mjs verify --backup <backup-directory> --trusted-key <trusted-public-key.pem>
node scripts/state-maintenance.mjs restore --backup <backup-directory> --trusted-key <trusted-public-key.pem> --destination <new-empty-runtime-directory>
```

Restore refuses an existing destination, verifies the signed manifest and file hashes, and writes `restore-review.json` before any state files. It writes configuration last with `restoreReviewRequired: true`, so losing the marker alone cannot enable execution. Even a partially restored destination remains guarded or lacks a startable configuration. If started against guarded state, the current Bridge leaves backend recovery and agent controls disabled and does not expose restored API data or accept the old access code. Older application code is not a supported restore target.

Before activation, keep phone access disabled, reconcile native message outcomes and latest separately retained receipts/checkpoints, resolve uncertain deliveries without resending, check configuration/executable paths, and replace restored access credentials so old revoked browser sessions cannot regain access. Preserve backend credentials only where current native sessions still require them; rotation has its own connection lifecycle. Clear `restoreReviewRequired` and remove the marker only after this review, then deliberately start the reconciled installation. There is no automatic command that declares an arbitrary old backup safe to replay. The `backupId` and restored manifest identify the source of the guarded restoration.

To reject a signed backup that predates a known change, keep the full signed JSON exports from `/api/schedules/audit` and `/api/devices/audit` separately from the backup. Protect these files as private records. Add the same options to **both** verify and restore.

```powershell
node scripts/state-maintenance.mjs verify --backup <backup-directory> --trusted-key <trusted-public-key.pem> --schedule-checkpoint <schedule-audit.json> --device-checkpoint <device-audit.json>
```

Each supplied audit must verify under the signer at its position in the candidate history. A newer revocation, divergent history or missing device history stops restoration before creating the destination. For a checkpoint saved before a key change, supply the current trusted public key for the candidate and the original retained head for each archive. The verifier derives the historical signer from the authenticated candidate. Without an independent checkpoint the command cannot detect later changes to that history.

Keep the restore guard in place and reconcile browser revocations and delivery receipts before activation. At startup, the server compares the schedule and device handovers before registry recovery or enrollment. If they differ, preserve both histories and restore a matching pair from a verified backup.

### Archive signed schedule and device history incrementally

Use this offline procedure to retain a private record of historical approvals, revocations and schedule revisions. Start with a full audit JSON export and an independently trusted public key. Choose a new directory outside the runtime and backup folders on private encrypted storage. The files are readable JSON and can include device names and identifiers. Keep them out of source control and diagnostic uploads.

```powershell
node scripts/state-maintenance.mjs archive --trusted-key <public-key.pem> --schedule-checkpoint <first.json> --destination <archive>
node scripts/state-maintenance.mjs archive --trusted-key <public-key.pem> --schedule-checkpoint <later.json> --destination <archive> --schedule-head <previous-head>
node scripts/state-maintenance.mjs verify --backup <backup> --trusted-key <public-key.pem> --schedule-checkpoint <archive> --schedule-head <latest-head>
```

Save the returned `head` separately from the directory after each successful export. Each append verifies the existing history and adds only new signed records. An unchanged export returns zero appended records. For devices, use a separate directory and replace both schedule flags with `--device-checkpoint` and `--device-head`. Start after the first enrollment. Pass the same checkpoint and head pairs to `restore` with a fresh destination. Both histories can be checked together.

Use one writer at a time. If an append is interrupted, preserve the original files. Rebuild in a new directory from the last trusted full export, compare its head with the separately saved value, then append the newer export again. Never substitute a head recovered solely from suspect files. Verification replays the full history in memory and requires one signing key throughout. This procedure leaves live logs, receipt identities and capacity limits unchanged.

### Retention rules and signing-key changes

Keep the latest receipt for each request identity, including completed, pending and uncertain requests. A schedule can outlive a browser session. An offline client or restored backup can present an old request again. Neither elapsed time nor a successful audit export proves that retrying it is safe. Receipt compaction can remove superseded transitions while retaining the final decision. There is no expiry date for that decision.

**Before introducing automatic expiry**, require a durable minimum accepted request generation across every writer, offline client and supported restore path. Prove that a request older than the minimum fails before dispatch, including after a downgrade or restoration. Keep unresolved deliveries and referenced attachments until reconciled. Until all readers enforce this rule, preserve the identity index.

**Keep the original signing key and all audit segments.** There is no supported live rotation command. Replacing the key file alone breaks verification. The schedule and device readers understand a planned handover within the same installation. The original public key determines the installation ID throughout its lifetime.

The outgoing signer binds both public keys and both prior audit heads. The incoming signer signs the enclosing records. Backup verification requires matching handovers in both histories and replays earlier approvals and revocations under their original keys. Keep an independent current public key and the latest audit heads. A trusted key alone cannot detect an older signed snapshot from the same signing period.

The reader tests use synthetic histories. A retained full backup can predate the handover. Supply the current public key for the candidate and keep using `--checkpoint-backup` for the older snapshot. The verifier derives earlier signers from the authenticated candidate history and still checks receipt continuity. An earlier signer cannot authorize the candidate. A live rotation still needs a protected generation switch and recovery tests on either side of the switch. Treat a lost or compromised key as a separate recovery incident.

Live log rotation also needs an atomic switch between verified generations. Keep the old generation readable until recovery from interruption on both sides of that switch has been demonstrated. Exporting segments alone does not lift the live device audit limit.

### Prepare a new signing key offline

Use this only for a planned change with a trusted old key. Keep the original backup, its separately saved manifest SHA-256 and its public key. Use a fresh protected manual backup from this Windows account. The output needs room for a second copy. This command leaves the running installation unchanged.

```powershell
node scripts/state-maintenance.mjs rotate-backup --backup $source --trusted-key $oldKey --manifest-sha256 $retainedHash --destination $newFolder
node scripts/state-maintenance.mjs verify-rotation --backup $source --trusted-key $oldKey --manifest-sha256 $retainedHash --destination $newFolder
```

Choose a new private folder outside the source. The old signer records the source digest, new public key, backup ID and exact new manifest digest in `rotation.json`. The final rename publishes `snapshot`. Run the read-only `verify-rotation` command with the **original** public key and retained hash. It authenticates this record and checks the published files against the original backup. Save the returned manifest hash and new public key independently.

If interrupted before publication, leave `snapshot.partial` unused and retry with the original backup in another new folder. If `snapshot` exists but the first command never returned, run only the second command to recover the result. A failed check means the output should stay offline. Never combine files from two attempts. Two complete rotations of one source can both be valid. Keep the chosen result separately to identify it later.

Restore into a new directory using the current reader and the original checkpoint. The restore review guard remains active. During managed compatibility checks, the probe asks the target payload to verify rotated schedules and device records without opening a writer. Missing readers, inconsistent handovers or a missing signed history stop the check. Readers predating handover support need the original generation. Avoid activating two copies or rolling back over new deliveries or revocations.

### Check disk space before backup or restore

The Windows Health view estimates the next backup from the current source files, excluding existing backups and diagnostics. It warns when free space is below that size or below twice that size. The estimate excludes new encryption and filesystem overhead. A partial scan cannot establish that enough space is available. If space is low, free unrelated storage or move verified backup copies to private storage. Keep receipt history and referenced uploads intact.

Restore checks available space for the files copied unchanged. Use a new directory outside the backup and any checkpoint directory, including folders reached through junctions. If the disk fills during recovery, keep the incomplete destination disabled. Free space, verify the original backup and restore into a fresh directory.

### Check delivery history against a retained backup

Save a full signed backup separately after important deliveries or revocations. To check a candidate against that known history, pass `--checkpoint-backup` to both commands. Use the same trusted public key for both backups. Keep both directories unchanged during verification and restoration.

```powershell
node scripts/state-maintenance.mjs verify --backup <candidate> --trusted-key <trusted-public-key.pem> --checkpoint-backup <retained-backup>
node scripts/state-maintenance.mjs restore --backup <candidate> --trusted-key <trusted-public-key.pem> --checkpoint-backup <retained-backup> --destination <new-directory>
```

The candidate must retain the checkpoint's schedule and device history and the ordered delivery identities. Compaction can change file bytes. A pending request can acquire its matching outcome, and a confirmed refusal before dispatch can be retried with its original reconciliation record. Changed completed or uncertain outcomes require separate investigation. A conflict stops restoration before creating the destination.

The checkpoint only covers what it recorded. Keep the restore guard in place while checking later activity. This optional comparison runs during verify and restore. Ordinary startup cannot detect replacement with an older valid history on its own.

## Removing phone access or uninstalling

For the packaged application, open **Codex Phone Control** on the PC. **Disable phone access** revokes browser access while native work continues. **Pair again with new access** replaces the old browser link. **Stop Bridge and recovery** preserves Stop until a deliberate Start. Use the **Remove** screen to uninstall, retaining private data by default. See [the versioned lifecycle](INSTALLATION-LIFECYCLE.md) for update and removal limits.

When phone access is disabled, the browser shows **Phone access is turned off** and stops automatic reconnection. Use the PC app to pair again, then open the replacement phone link. Unsent text and photos remain in the old tab's memory; reloading or replacing that page can lose edits that have not reached encrypted draft storage.

The commands and process records below apply to legacy/source-managed installations. Do not apply their old process layout to a versioned installation.

To disable browser access from the local PC without stopping native work, use the active installation's bundled Node with `scripts/phone-access.mjs disable --runtime <absolute-active-runtime-directory>`. The protected policy is saved before connected browsers are closed. Bridge and its recovery process cannot silently re-enable it.

The explicit local `re-pair` action on the same script creates a new browser access code and requires restarting only the owned Bridge web process. Existing browser cookies and the old link then stop working; use Connect phone to obtain the replacement link. Backend credentials, native sessions, queue identities and stored prompts are preserved. Do not edit or delete the protected policy to bypass re-pairing. These are local operator commands for a source installation.

Disable the configured Serve route, using the port chosen during phone setup:

```powershell
tailscale serve --https=8443 off
```

A running supervisor can restore its configured private route, and the PowerShell guardian can restart the supervisor. Removing startup entries alone does not stop either running process. For lasting removal, handle all recovery layers after reviewing active work:

1. Disable or remove this installation's **Codex Bridge Background** scheduled task and its `Codex Bridge` sign-in entry under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`. Inspect their command paths first so another installation is not affected.
2. Read the active installation's `runtime/guardian.json` locally. Verify that the recorded PID still belongs to PowerShell running that installation's `scripts/Start-Background.ps1`, then stop that guardian. A saved PID alone is insufficient because Windows can reuse it.
3. Identify the supervisor and web processes using `runtime/supervisor.json` and `runtime/bridge.json`, verifying their executable and command paths against that installation's `src/supervisor.mjs` and `src/server.mjs`. Safely stop the supervisor before the web process. Do not terminate an unrelated Node process or the detached Codex engine.
4. Confirm the intended Serve route is disabled; repeat the route-specific command above if recovery restored it during shutdown. For lasting phone removal, clear the active configuration's `publicOrigin` before deliberately restarting any recovery. Review [Configuration](CONFIGURATION.md) for reload behavior and separate credential handling.
5. If uninstalling, remove the local companions and clear their `chatgpt.cliExecutable` override to restore the normal native launcher on the next editor connection. Keep or securely remove local data according to your needs; removing the source checkout alone does not remove a managed installation.

For an exposed access code or stolen device, follow [SECURITY.md](../SECURITY.md). Disabling a route, logging out one browser, and rotating an access token have different effects; do not treat them as equivalent revocation.
