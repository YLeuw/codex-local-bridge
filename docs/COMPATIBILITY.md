# Supported behavior and limits

Codex Phone Control supports Windows 10/11 with standard Microsoft VS Code and the official Codex extension. The phone interface runs in a browser; it is separate from the ChatGPT mobile app.

## 1.0 compatibility contract

The 1.0 candidate covers documented setup, configuration, phone controls, protected Bridge storage and upgrades within this scope:

| Boundary | Supported scope and evidence |
| --- | --- |
| PC | One trusted Windows user; Windows 10/11 **x64**; .NET Framework 4.8; standard stable Microsoft VS Code with official Codex; private Tailscale HTTPS. Node 24 is bundled; other prerequisites are separate. Linux deployment is outside scope. |
| Phone | iPhone 13 Pro Safari. Desktop WebKit fixtures cover 390×844 CSS pixels, reduced keyboard viewport and landscape. Physical-phone acceptance is pending; Android Chrome deployment is outside scope. |
| Upstream | Protocol: Codex CLI **0.173.0-alpha.4.1** and **0.174.0-alpha.17**. Native: historical queue evidence uses VS Code **1.149.0** and official extension **26.1123.101703**. The candidate live-context observer targets **26.1201.41126**; its limits and evidence are separate below. Future upstream versions require re-verification. |
| Native features | Controls require the connected owner and negotiated capability. Native queue opt-ins remain experimental; [live drafts](#draft-synchronization) have candidate limits. Ambiguous state disables the affected control. |
| Upgrades | Documented source or packaged upgrades retain Bridge configuration, protected state, delivery identities and Stop intent. Release notes identify migrations and downgrade limits; code rollback preserves current user state. |

Within this scope, 1.x uses patch versions for compatible fixes, minor versions for compatible additions, and major versions for incompatible configuration or storage/upgrade contracts. Internal HTTP/WebSocket and private upstream interfaces are not a stable SDK. Unsupported capabilities can become unavailable; uncertain actions are not automatically repeated. See [version policy](RELEASE.md#version-policy).

Installers are unsigned. Fresh-PC, reboot, unfamiliar-user and physical-phone acceptance remain unverified. Release notes retain these limits; 1.0 supplies no signing, security-audit, long-duration or future-compatibility guarantee.

Queue inspector discovery is isolated in `editor-owner/native-discovery.cjs`; independent composer-provider discovery is in `editor-owner/native-view-discovery.cjs`. Both use same-process inspection without opening a listening debugger port. Private binding validation and execution stay inside the corresponding native adapters. Its capability-based interface separates readable state, queue editing, queued dispatch, admission and server-queue observation. This makes unsupported changes safer to contain, not stable across upstream releases. Core history/streaming and normal app-server operations do not depend on heap discovery. Use the existing per-capability opt-ins; no general permission to bypass a missing native interface is implied.

## Versioned evidence

The upstream job runs on proposed changes and on Tuesdays at 06:17 UTC once the workflow is on the default branch. The weekly run uses only two disposable runners, Windows and Linux, each limited to ten minutes. It probes one to four pinned targets from the manifest. Run `node scripts/check-upstream.mjs --targets` to see the list. Successful reports remain available for 14 days. The checks do not install updates on your PC.

The repository maintainer triages failed probes. Check the affected platform and method in Actions, reproduce with the same version, and withhold the affected compatibility claim until the failing case passes. An installation or integrity failure leaves the version unverified. A failed probe does not remotely change running installations.

| Failed capability | Practical consequence and fallback |
| --- | --- |
| Initialization, account or history read | Treat live status as unverified. Check the conversation in the original editor. |
| Queue mutation or queue change events | Check the native queue before retrying. An absent update cannot confirm that a prompt was unsent. |
| Start, Steer, Stop or turn events | Check which turn is active in the editor before issuing another command. |
| Approval or question methods | Answer in the original app when the Bridge cannot confirm the exact request. |
| Goal methods | Review and change the goal in the original app until the matching contract passes. |
| Native draft or editor controls | These need separate editor evidence. A passing CLI probe cannot establish native write access. |

The maintained targets are in [compatibility-targets.json](compatibility-targets.json). [CI](../.github/workflows/ci.yml) separately installs Codex CLI **0.173.0-alpha.4.1** and **0.174.0-alpha.17** with their pinned npm integrities, checks the same 15 request contracts plus approval/event methods against each exported experimental schema, and initializes an isolated read-only stdio connection for each version on Windows and Linux. It does not enqueue a prompt, invoke a model or use a signed-in account. Each platform run uploads a separate sanitized report for each version, containing its schema digest, exact CLI version and checked methods.

Native editor evidence is narrower: Bridge source `66db8e6` was observed on Windows 10 build 19045 x64, VS Code **1.149.0**, official Codex extension **26.1123.101703**, CLI **0.173.0-alpha.4.1**, owner companion **1.0.0** and controls companion **1.3.1**. Conversation/queue reads and an unchanged-caption edit round-tripped through the live native coordinator, preserving message identities. This is one local combination, not a clean-machine test or certification of every control. The source packages now carry owner **1.1.0** and controls **1.6.1**; isolated package tests verify their contents, not activation inside that editor. An earlier text-only renderer probe on extension **26.1123.101703** exercised multiline replacement, stale-revision refusal and intentional clearing. These historical observations are separate from the current candidate. With VS Code **1.149.0**, official extension **26.1201.41126**, its bundled CLI **0.174.0-alpha.17** and controls **1.6.0**, an isolated editor and source web service have also exercised WebKit draft write/reopen/clear, refusal of a newer native edit, pending and settled PNG attachment blocking, and encrypted phone-photo draft reopen/removal through the real HTTP routes. These checks cover that isolated combination; they do not establish deployment, physical Safari, clean-Windows or future-version acceptance.

To repeat the protocol check, install the exact declared CLI separately and run `npm run check:upstream -- --codex <absolute-executable-or-wrapper.js> --output <report.json>`. A new target requires a reviewed integrity value, passing contract/transport reports and separately recorded native evidence for any native-editor claim. Passing schema checks alone cannot validate inspector discovery or private GUI behavior. The [upstream app-server documentation](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) describes schema export; the checked contract is defined by the requests Bridge actually sends.

## Shared app-server checks

The Linux pull request job runs [two WebSocket clients](../scripts/check-shared-transport.mjs) against each pinned CLI in a disposable home. The clients share one authenticated loopback listener. A local Responses fixture supplies a proposed file edit and a reply. The check requires a concurrent history read and Steer, an explicit rejection of the edit, the same conversation after reconnecting and confirmation of an interrupt on the exact running turn. The weekly probes remain read-only.

This tests clients that started together on one server. It cannot establish that an existing VS Code session accepts another writer. Keep editor-owned chats on their original connection. A transport check does not enable queue editing, draft writes or native reviews.

The [queue fixture](../scripts/shared-queue-fixture.mjs) checks both directions of change notification, identity across pages, caption edits, PNG bytes, input metadata, reordering and deletion. It exercises 51 rows to cross a 50-row page boundary. That is a tested size, not a capacity limit. Ignoring an acknowledgment must lead to reconciliation by the original caller ID. Only a completed turn and a matching history entry count as execution. The second client also answers a Plan question, and the local provider must receive the answer.

## Using the phone alongside VS Code

When no chat is selected, the home screen shows pending questions and approvals from connected/loaded chats and previously observed saved questions. If exactly one chat has a new, undismissed request, it opens automatically. An incomplete check is shown rather than treated as an empty result. Returning to the chat list does not repeatedly reopen the same question.

Use × to collapse a request without answering or declining it. The small saved-for-later entry remains available on the home screen and in the chat. Reopen it with **Answer** or **Open question**. This preference is stored in that browser, with request identities only; another device can have a different dismissal state. Typed answers remain in the current card while it is collapsed or receives live updates; they are not saved to browser storage. Clearing browser data also clears dismissal preferences.

VS Code remains the primary editor. Opening a conversation on the phone reads its available state without acquiring an unloaded chat's writer lock.

When the native connection is available, the phone receives live events and can use the controls supported by that owner. When it is unavailable, saved progress can still be readable, but live controls may be disabled. Explicit phone input can use the separate fallback backend; viewing alone does not start it.

Active editor sessions keep their loaded companion version. Updated controls become available when VS Code next loads the updated extension, usually at a normal editor restart; reconnecting the website does not activate them.

## Messages and queues

| Action | Behavior |
| --- | --- |
| Send | Starts a response in an idle, controllable chat. |
| Queue | Accepts a follow-up for later delivery and keeps it visible while pending. |
| Steer | Targets the exact running response; a changed or missing turn is rejected. |
| Stop | Interrupts the response, pauses a running goal, and pauses automatic queue advancement. |
| Edit, delete, or move | Requires a compatible native companion for native entries. Stale queue revisions are rejected. |

All waiting messages use the same Waiting status and the same Send now/Steer, Edit, Delete and position controls, regardless of where they were added. Controls remain visible but disabled while their required connection is unavailable. Caption edits retain existing photos.

The backend queue and VS Code's composer queue are distinct sources. Priority follows the native coordinator's source groups; arbitrary movement between legacy groups is not supported. Compatible phone input can join the native queue when the experimental admission option is enabled.

### Experimental native options

These options are disabled by default and require matching companion capabilities:

- `nativeServerQueue`: show backend submissions in the native coordinator without copying them into composer storage.
- `nativeQueuedDispatch`: use Send now or Steer on stored native composer entries through the original editor's preparation path.
- `nativeQueueAdmission`: place new phone Queue input into the original native queue after checking that its execution client is ready.

Ordinary native caption edits, deletion, and within-source positions are enabled when the matching queue-control companion is ready. Set `nativeQueueControls: false` to disable those mutations. See [Configuration](CONFIGURATION.md#native-queue-options) for settings and restart requirements.

### Delivery failures and reconnects

Confirmed native queue failures retain their original message identity through fallback. Recovery re-arms existing accepted queues rather than adding the message again. Once handoff is confirmed and the failed copy still matches its original receipt fingerprint, Bridge removes that stale copy through the native coordinator using the current queue revision. Edited copies, uncertain sends and explicit Stop state are preserved. Automatic activation uses Queue start while idle, never Steer; a new explicit Queue can resume an earlier pause, but cannot override a later Stop.

A recorded native send failure can fall back for supported text/photo input while preserving its original request identity. Normal waiting messages stay native. The native consumer gets an idle grace period before Bridge attempts activation of other eligible queued work.

A disconnect or missing receipt does not prove a send failed. Uncertain actions are not automatically repeated. Check the conversation and delivery history before sending again.

Stop intent survives recovery; a later queue notification must not silently resume it. Explicit Queue or a new authoritative native turn can resume eligible observation. Unverifiable queue state stays paused.

Fallback uses an explicit supported-shape contract. Unknown row, context, photo or submission-option fields, nonempty rich context, remote execution, captured service tiers and incompatible collaboration settings are refused before submission. Supported text, original photo bytes/identities and client metadata remain exact. Explicit permission overrides require handling in VS Code. These fixture boundaries do not establish compatibility with future native formats.

## Drafts, questions, and approvals

Model and reasoning selectors read the selected thread owner’s current model catalogue, including supported effort levels. Changes use native `thread/settings/update` for subsequent turns and preserve collaboration mode, existing mode instructions, permissions and service tier. A revision check rejects selections opened before a newer editor setting. No running turn is interrupted, and stored queue entries are not rewritten. If an entry needs recovery under its captured mode, retain or restore those settings before retrying it.

The chat list and open-chat header use **Goal running**, **Running**, **Review**, **Question**, or **Stopped**. Reviews and questions take priority over work indicators. Connection freshness is separate: a reconnect retains the last observed activity, with stale observations identified in the row tooltip, rather than inventing a stop or replacing activity with “Unavailable.” Unopened or inactive chats default to Stopped until activity is observed. Visible rows are checked in bounded background batches and updated through the existing live connection.

### Draft synchronization

Opening a chat imports a supported VS Code text draft once into an empty composer. Later native updates do not overwrite phone edits. An existing Bridge draft takes precedence, including an intentionally cleared draft. Unsupported native context or attachments stay in VS Code. **Use text on phone** remains available for an explicit copy into an empty composer. Background saves when hiding the tab leave typing and focus available when you return. Edits made while a save is in progress stay pending and are saved when you leave the chat.

Leaving a chat saves its unsent text and uploaded-photo identities in Bridge's encrypted draft storage. Browser draft revisions reject stale saves. Intentional edits, including clearing an imported draft or sending it, are saved on departure; an empty field that is still loading never clears a native draft. Navigation within Bridge waits for the save attempt. Closing the browser before a save finishes can lose unsaved changes.

Controls **1.6.1** retains the candidate live renderer introduced in **1.6.0** for native text replacement. Its composer capability and authenticated channel are independent of native queue discovery: a missing or still-starting queue coordinator does not itself disable a valid draft connection. Unknown or competing composer owners still prevent writing. For an instrumented composer, Bridge compares the exact chat, webview epoch and live document revision, flushes pending native DOM edits, and dispatches a native ProseMirror transaction. The acknowledged result supplies the next revision. The revision also includes the observed native context. Changed documents or context, chat/epoch changes, active IME composition, rich documents, pending uploads, ambiguous owners and missing acknowledgments prevent a confirmed replacement. Native SQLite storage is only observed; Bridge never writes it.

The adapter hooks future webviews before the native app renders. Startup capture also listens for native view restoration; that path has passed an isolated warm-window reload, but VS Code does not guarantee activation order between extensions. The separate zero-reload bootstrap for already-open views has fixture coverage only. Installing candidate files or refreshing the phone does not establish that an existing view has the adapter. Keep active native sessions open and check the reported capability; unsupported existing views remain read-only.

Native text replacement is limited to a plain document with **proven empty native context and no pending uploads or context operations**. The candidate observer in [`native-composer-context.cjs`](../editor-owner/native-composer-context.cjs) targets extension **26.1201.41126**. It binds the exact thread’s composer scope to the committed React tree and corroborates native context atoms with the attachment projection for that live editor. Pending native operations, upload/paste/capture state, unknown context fields and malformed visibility flags prevent a plain-text write. The trusted official host derives the resource root and entry from its native HTML; a changed extension directory or hashed entry filename is not itself a compatibility failure. It imports only the exact matching root module URL already loaded by that webview; it does not load native chunks or invoke module factories. Missing, changed or ambiguous contracts disable the affected draft operation. This is a private, version-sensitive integration, not a future-version guarantee.

Native attachments, selected files and other external context remain in VS Code; the adapter does not replace their captions or copy that context to the phone. New phone photos remain in the encrypted Bridge draft and block the text-only native compare-and-set path. A photo draft can therefore be saved in Bridge without being copied into VS Code. Older or uninstrumented views can remain readable through the saved-state mirror, but do not gain write permission from that mirror.

If a live context inspection fails, a saved caption is not treated as proof that the current native input is plain; automatic caption-only import is blocked. Bridge saves its encrypted copy before attempting native replacement. A conflicting native edit is kept; an uncertain replacement is not automatically repeated, including after an adapter outage. Check the VS Code draft before retrying. Save failures, conflicts and uncertain writes produce notifications; an unavailable adapter is explained in draft help. Ambiguous profile drafts and retained documents block automatic text import. The saved-state reader accepts the known nested `draft`/`viewState` wrapper subset; attachments or unknown fields prevent text-only import.

Questions and approval cards preserve the native request's choices. The browser cannot grant broader custom permissions. Review unknown permission formats in Codex.

Native MCP tool-call approvals can be answered with **Allow once** or **Decline** when Codex supplies the recognized `mcp_tool_call` empty-object form. The card shows the server, tool and canonical arguments; optional display-only arguments are not authoritative. Allow once applies to that callback only: Bridge does not offer or echo session/permanent persistence metadata. Decline denies the tool request; it does not send the distinct native Cancel/abort action. Generic/nonempty forms, URL elicitations and unknown formats remain unsupported here and require their originating client.

This wire mapping follows the official Codex **0.173.0-alpha.4.1** [approval UI](https://github.com/openai/codex/blob/3bfb8fc4d7cc324c5b7cbe30557317ba59fdfbd9/codex-rs/tui/src/bottom_pane/mcp_server_elicitation.rs) and [tool-call handler](https://github.com/openai/codex/blob/3bfb8fc4d7cc324c5b7cbe30557317ba59fdfbd9/codex-rs/core/src/mcp_tool_call.rs): `action: accept/decline`, `content: null`, no response `_meta`. Sending is explicit and still waits for the original native owner's confirmation; uncertain delivery is not automatically repeated. Synthetic protocol/browser coverage is not a live installed-client acceptance claim.

A disconnected question card retains a typed phone answer and disables sending until the owner returns. Requests answered elsewhere are removed when the complete pending-request snapshot arrives.

## History and live updates

Healthy conversation updates use native events. Filesystem notifications cover persisted drafts, queues, and saved progress; connection heartbeats and recovery timers still run.

Older backends can omit tool records or lack the item-history endpoint. Bridge can use saved completed-turn records and full-turn pagination, preserving identities rather than merging messages by similar text. Unmatched or incomplete saved records do not replace native history.

Chat lists check existing owners passively through a bounded, request-driven cache rather than relying solely on the state database. Fresh native events can establish activity even when list and metadata replies report `notLoaded`. Owner changes and disconnects invalidate freshness; rows retain one of the five activity labels described above and identify stale observations separately in their tooltip. Saved rollout activity can supply the last observed state, but is not proof that a disconnected process is still running. Large lists can contain unchecked or stale rows while bounded reads catch up. There is no status polling interval. Progress refreshes keep running rows in their existing slots.

**Load earlier messages** continues to a user-prompt boundary, including Steer and delivered Queue prompts, and scrolls to the newly loaded segment. Unused rows from a native page remain available to the next click. Native child transcripts use the same boundary behavior.

### Native agents and Bridge supervisor

Native `collabAgentToolCall` records embed their receiver chats as tool-style output cards. Viewing a child uses passive metadata and history reads and never resumes it. Known native child output streams through the existing encrypted live socket when the native relay supplies notifications; reconnects reload available public history. Saved-only children also update while their parent is open: bounded parent-related subscriptions watch rollout filesystem notifications and send changed public records through that parent's existing encrypted socket. No child polling interval, attach or resume is used. Watchers are shared across viewers and released with the final parent subscription. The panel retains visible output while errors are labelled stale; file recreation, native events or reconnect can recover it. Missing child metadata or an unavailable directory watcher requires a later event or reconnect, rather than a retry loop. At most twelve related children per parent and fifty saved-child streams globally are watched; excess subscriptions are reported visibly. Bridge workers restored from encrypted supervisor state use the same passive path. Hidden reasoning and private server callbacks are excluded. Child deltas require a previously accepted public item identity for that child and matching item type/turn. Rejected identities cannot be revived by unlabelled deltas or completion events; unknown identities wait for a passive public snapshot. The same guard covers native embeds and Bridge supervisor projection. Unsupported agent record formats cannot establish a relationship and do not produce an embed.

Start a **Bridge supervisor** by explicitly asking Codex to use `bridge-supervisor` and supplying the tasks in your prompt. Codex uses the supervisor CLI/API; the browser has no team creation dialog. Different supervising chats can have concurrent teams. The server enforces one open team per parent chat, at most three workers per team and the available-memory check. A closed team can be reopened through the protected CLI/API using its exact original worker IDs; reopening changes membership without creating chats or sending work. Generic requests for agents do not activate Bridge supervision. A read-only **Team progress** section appears automatically when the conversation has an existing team. It shows worker status and visible output; the supervising chat assigns follow-ups, stops workers and closes the team. Chat sections start collapsed and live updates preserve the reader’s expansion choice. Uncertain actions require reconciliation; they are not retried automatically.

## Reporting an integration problem

Include Windows, VS Code, official Codex extension and Bridge companion versions, plus the source revision if available. Describe whether the issue affects reading, a particular control, or reconnection. Use synthetic examples and keep pairing links, runtime files, chats and device identifiers out of public reports.

See [Troubleshooting](OPERATIONS.md#troubleshooting), [Architecture](ARCHITECTURE.md), and the [security model](SECURITY-MODEL.md).

## Native precautionary review

Controls companion 1.5.4 adds a distinct native-review capability. It reads a complete current explanation from the original editor cache, requires explicit human acknowledgment, checks an unchanged review revision, and invokes the native manager continuation path. It does not derive findings from ordinary messages or accept browser-supplied native context. Incomplete history tails, missing findings or native continuation context, unknown backend capability versions, and competing owners keep continuation disabled. This adapter also depends on private native interfaces and must be reverified when they change; the phone controls never grant a general bypass.

## Queue delivery recovery

Native admission checks required history support before persisting a message. If that endpoint is unimplemented or initialization is still busy after a bounded pre-admission wait, Bridge accepts the original input through the existing server queue. It never uses this fallback after an uncertain native admission. One failed delivery does not disable unrelated edit, reorder or delete controls.

Fallback retains a captured service tier only when it matches the original owner's known thread settings. Standard `default` and an explicitly reported unset tier are equivalent; missing settings are not treated as proof. Context checks run before a delivery receipt is opened. Historical receipts containing the exact former local context-validation refusal may be reconciled under their original fingerprint and request identity after current preflight succeeds. The correction is appended to the encrypted journal and carried into later receipts; transport uncertainties remain blocked. Older builds cannot read the added `rejected` receipt disposition, so do not downgrade a reconciled installation.

## Existing installation identifiers

Codex Phone Control was previously named Codex Local Bridge. Existing installation folders, executable names, extension IDs, private links, repository URLs and protocol identifiers retain their original names for compatibility. Existing shortcuts with the old name continue to work. A display-name change does not require pairing again or moving saved data.
