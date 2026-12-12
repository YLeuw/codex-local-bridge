# Changelog

## Unreleased

- Retire a delivered phone draft only while its protected revision still matches. Preserve newer text/photos, recover lost acknowledgement replies with the original ID, and keep confirmation available until cleanup is verified.

- Recover unconfirmed phone messages after a page reload, retaining the original Queue/Steer target and photos. Save preparation before sending and require an explicit retry or delivery confirmation.
- Include protected pending messages in backup, restore, image retention and reader compatibility checks. Refuse replacement-key creation when an existing intent artifact has been damaged.
- Keep newly opened review findings and controls available when a delayed close event belongs to the preceding dialog.

- Verify target receipt compatibility before activation, rollback and recovery, including a stable check under reversible writer suspension. Preserve the running candidate and current data when older code cannot read its receipts; retire only the exact requested web payload.
- Preserve background-service enablement and user Stop through writer suspension. Retired schedule timers and deferred supervisor status cannot write through the hold.

- Reject malformed chat links and image identifiers before navigation or private media URL construction.

- Preserve unresolved composer messages independently across chats, including original mode, Steer target and photos. Late replies cannot clear newer drafts, and confirming an old Queue receipt no longer invents a pending queue row.

- Keep unresolved queue actions available for explicit retry with their original request and target, including after navigating away or the queue row disappearing. A late edit result cannot replace another chat's edit dialog.
- Distinguish queue refusals verified before dispatch from unknown delivery after a mutation was invoked. New queue refusal receipts require a compatible reader; see [Operations](OPERATIONS.md#local-data-and-retention) before rollback.
- Block further delivery after an ambiguous receipt write, and preserve unresolved Stop intent during queue recovery.

## 1.0.2

- Restore Review for genuinely paused native chats when their turn summary omits findings. Use the native review to verify the current turn, and retain known paused status while its connection is unavailable. Keep terminal new-chat warnings hidden.

## 1.0.1

- Hide terminal precaution warnings that require a new chat. Keep Review status and explicit Continue/Send to Chat for recoverable same-chat reviews.

## 1.0.0

First 1.x compatibility contract for the Windows application. The installer remains unsigned; clean-machine, reboot, unfamiliar-user and physical Safari acceptance remain unverified. Legacy source-managed installations require the documented separate upgrade route.

- Add revision-checked native text-draft synchronization with controls companion 1.6.0. Preserve newer editor input, images and pending context; retain protected phone drafts when native writes cannot be verified.
- Recover confirmed, unchanged plain drafts after an editor reload without replaying writes. Connect independent draft controls while native queue discovery is pending, and retry transient queue readiness through native events.
- Restore protected phone-photo previews after reopening a conversation.
- Mark saved native drafts stale when a database, competing profile or watcher cannot be checked; wait for complete reconciliation before importing again.
- Preserve guarded uninstall behavior for deeply nested Windows installation and private-data paths.
- Show supervisor progress as read-only, start chat sections collapsed and retain their state through live updates. Keep phone Send/Stop controls aligned and child-agent cards readable.
- Preserve maintenance recovery intent and supervise worker events through a bounded, serialized encrypted stream.
- Rename the application to Codex Phone Control. Existing installation and pairing identifiers remain compatible.
- Accept Windows CRLF changelog headings when building source releases, and require an exact version heading.
- Define the 1.0 compatibility contract and controls 1.6.0 candidate live-draft behavior. Native text replacement uses acknowledged live revisions; phone photos remain encrypted Bridge drafts. Already-open view adoption and full native-context acceptance are not implied.

## 0.5.0-alpha.1

Experimental Windows application. Executables are unsigned; clean-machine, reboot and physical-phone acceptance remain unverified. Existing source-managed installations are not automatically migrated by graphical setup.

- Bundle Node, web assets, launchers and generic companions in a graphical installer. Setup discovers VS Code/Codex, selects a workspace and guides private Tailscale/browser-key pairing.
- Add local Start, Stop, settings, phone revocation, health, repair and uninstall. Verified versioned updates and rollback preserve persistent work and native sessions.
- Add explicit supervision with real worker chats, native-style Plan/Implement transitions, saved child-output streaming, complete prompt-boundary history and stable running-chat positions.
- Save protected browser drafts, import supported native text drafts once and preserve newer edits. Native composer write-back remains unavailable without a revision-safe upstream interface.
- Preserve per-message scheduling zones, bound disposable logs/static-cache generations, and include prepared encrypted requests in guarded backups.

- Refuse damaged/missing established credentials before startup/setup, retain supported legacy encodings, preserve active upgrade settings and provide focused executable-path repair.
- Refuse unreviewed native fallback input shapes without submitting them.
- Add manifest-verified versioned payloads, authenticated owned web lifecycle, native WinForms setup with discovery/folder selection/Tailscale pairing, and local settings/health/removal. Release CI builds an unsigned installer candidate with a bundled runtime; public distribution and human Windows/phone acceptance remain separate.

## 0.5.0-dev.1

Development build; no published installer is implied.

- Add explicit Bridge supervision using real chats, with one main chat, at most three subchats, memory checks, encrypted task state and queued follow-ups. Normal Codex agents remain a separate feature.
- Preserve supervisor identities through restart and leave uncertain creation or delivery for reconciliation instead of automatically repeating work. Local PC controls use the existing signed-action route.
- Choose Plan mode from the composer menu; its chip is shown while enabled. Completed plans offer an explicit Implement action, which checks that the plan is still current and starts a normal turn. Switching mode retains the current model and reasoning effort.
- Add persistent local phone-access disable and explicit re-pairing. Disabled browsers lose their streams; re-pairing replaces only the browser credential and requires an owned web restart, preserving native work and backend credentials.

## 0.4.0-alpha.2

First downloadable 0.4 source prerelease. The earlier alpha.1 source tag was not published as a release.

- Require an approved browser key for Bridge controls, independently of the shared account's read access. New keys need approval from an existing approved browser or the local PC operator.
- Bind signed requests to single-use server nonces, exact action/body/attachment hashes, origin and authenticated session. Keep Queue's original request identity across WebSocket/HTTP fallback.
- Preserve client signatures alongside a server-signed encrypted audit with public verification and bounded capacity. Labels and optional fingerprint claims remain untrusted; this is browser-key attribution, not proof of a person or unique physical device.
- Retain browser identity across ordinary cookie renewal and reconnects. Clearing browser storage requires new pairing. Existing native editor sessions and their ownership remain separate.
- Include device evidence in guarded backups and use signed local maintenance requests. See [Browser attribution](DEVICE-ATTRIBUTION.md) before upgrading: older unsigned browser clients must refresh and pair before using controls.
- Drain complete browser mutations, including their signed outcomes, before backup or compaction. New controls and enrollment changes wait until maintenance finishes.
- Keep the Devices list consistent when live updates overlap approval or refresh, preserving unfinished labels and rejecting older snapshots.
- Verify Usage Reset scheduling at both whole-minute and nonzero-second boundaries, accounting for the browser's canonical date-input format.

## 0.3.0-alpha.1

- Encrypt Bridge-owned schedules, receipts, uploads, private diagnostics and backup contents with AES-256-GCM in binary protobuf records. Keys are wrapped for the Windows user through DPAPI; decryption stays in the server.
- Migrate existing signed state without changing schedule identities, delivery outcomes or audit history. Plaintext downgrades and missing or altered keys fail closed. Earlier Bridge versions cannot read the new storage format.
- Add password-protected key recovery for another Windows profile while retaining guarded backup restoration.
- Carry server-decrypted photos through the existing encrypted editor connection with per-admission attachment grants. Older companions use the safe backend fallback before native mutation; existing editor sessions do not require a restart.
- Native Codex and VS Code stores retain upstream formats. Encryption does not isolate data from other processes running as the same Windows user or an authenticated browser. See [Protected storage](PROTECTED-STORAGE.md) before upgrading or moving an installation.

## 0.2.0-alpha.2

- Normalize source ZIP timestamps to UTC so archives match across local and CI timezones. A regression builds the same committed tree under UTC and a non-UTC POSIX timezone.
- The first prerelease contains identical source files but its ZIP metadata depended on the build timezone. This correction uses a new immutable version; no configuration, storage or companion migration is required.

## 0.2.0-alpha.1

Experimental source prerelease. This is not a one-click Windows installer. Follow the [setup guide](GETTING-STARTED.md); preserve your private runtime when upgrading.

### Added

- Exact-version Codex protocol checks on Windows and Linux, with downloadable CI reports. Native editor observations are documented separately from protocol compatibility.
- Daily event-driven signed backups of Bridge state, retaining three verified automatic generations. Manual backups, incomplete snapshots, uploaded images and delivery identities are preserved. Set `automaticBackups: false` to opt out.
- Reproducible source archives, checksums and a release manifest linking application, companion and upstream versions to the source commit. The release workflow checks the extracted distribution before publishing.
- Checked queue, approval and queue-control contracts, plus enforced formatting of the critical lifecycle and storage modules.

### Changed

- Queue and approval lifecycles own their state outside the main service. Inspector discovery is isolated inside the optional native adapter.
- All waiting prompts use the same controls. Caption edits preserve photos and reject changed attachments. An unrelated fallback backlog no longer disables other native entries.
- Home highlights unanswered requests with reversible dismissal. Scheduled Queue work catches up after Windows sign-in and Bridge startup, opening VS Code when needed.
- Scheduling offers Now, Usage Reset and custom dates, with signed edits and a one-month limit for new or edited schedules.

### Safety and upgrade notes

- Receipt compaction retains every latest delivery identity and outcome. Signed, verified backups restore only to a new guarded destination and require delivery reconciliation before activation.
- Backups contain credentials and signing keys and are not encrypted at rest. Keep the runtime and backups private; see [Operations](OPERATIONS.md#supported-state-maintenance).
- Codex private native interfaces can still change. Source companion versions are independently packaged; active editors retain their loaded companion version. Read [Compatibility](COMPATIBILITY.md) before upgrading.
- There is no clean-machine installer acceptance, exhaustive upstream matrix, long-duration guarantee or Windows code-signing claim for this prerelease.

See [Releases](RELEASE.md) for versioning and verification, and [Operations](OPERATIONS.md#upgrading-an-installation) for upgrade precautions.
