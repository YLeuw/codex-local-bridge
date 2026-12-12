# Versioned Windows setup

Packaged [releases](https://github.com/YLeuw/codex-local-bridge/releases) distribute an **unsigned installer**. Read the selected version's release notes and [verify its assets](RELEASE.md#verify-a-download) before installing. Clean-machine and physical-phone acceptance remain unverified. The legacy PowerShell installer still copies files in place; it does not migrate itself into the new layout. Existing legacy destinations are refused by graphical setup rather than adopted or overwritten.

## Payload and persistent data

The new layout uses an explicit destination:

```text
Bridge.exe               stable verified launcher for the selected graphical payload
installation.json        active/previous identities and activation transaction
maintenance.lock         excludes concurrent payload maintenance
versions/<identity>/     complete application, runtime and companion templates
versions/.stage-*/       incomplete candidate; never active
data/                    protected user state and lifecycle metadata
```

[Payload verification](../src/installation-payload.mjs) checks a pinned manifest SHA256, exact inventory, every size/digest, duplicate names, Windows path ambiguities, links, private configuration filenames and schema epoch 1. Copying and a second verification finish before staging becomes selectable. Existing versions are not merged. Checksums provide integrity, not a publisher signature.

The host supplies an absolute internal `CODEX_BRIDGE_DATA_DIR` to each owned child. Existing source and legacy layouts retain `runtime/`. Credentials, keys, receipts, pending schedules and protected uploads remain in data during code changes. Non-prompt lifecycle and resource ownership records stay readable by the host; arbitrary loose diagnostic artifacts remain encrypted by existing storage migration. A code rollback never restores older user state, delivery identities, credentials or revocation policy. Other schema epochs require a separate migration and compatibility policy.

## Owned activation and removal

The [Windows guardian](../src/installation-guardian.mjs) has a single authenticated named pipe for each installation. Control requires a private host token. The host checks executable image and creation time, then authenticates the web or guardian role and recorded PID/payload. A listening port or reused PID alone is insufficient. Windows process queries use limited-information Win32 APIs; no WMI service or feature enablement is required. Uncertain identities are retained.

Before recording an activation transaction or stopping the web role, the host verifies that the target payload's own receipt reader can read current delivery history. It then acquires a reversible writer barrier and repeats that check after admitted work settles. Only a successful stable check permits maintenance, selection and startup. The barrier pauses queue advancement, scheduled delivery, protected prompt mutations, backup and upload cleanup while native observations remain connected. Stop remains authoritative when the barrier is released.

The [receipt probe](../src/receipt-compatibility.mjs) verifies the target runtime, reader modules and declared dependency bytes before launching a bounded child with paths only. It loads the existing storage key with creation disabled and returns a small verdict, without exposing receipts or performing startup, migration or compaction. Corrupt, unsupported or legacy receipt envelopes requiring rewriting are refused unchanged. If `composer-intents.cbe` exists, the verified target must also provide its reader and accept that protected file before an empty-receipt shortcut is allowed. This requirement remains after acknowledgement empties the store. An empty-receipt verdict does not establish a fresh installation or compatibility of every other stored format; the manifest's data-schema boundary remains separate.

These gates belong to the controller executing the update. They do not retrofit an already-running old controller or cached installer. Close old management windows and reopen the current verified release before changing versions; do not invoke an older controller to bypass a refusal.

The [local writer barrier](../src/writer-barrier.mjs) is distinct from terminal shutdown. Its opaque identity is bound by the authenticated guardian to the recorded web process and payload. Older loaded code without that capability is retained; files updated on disk do not grant it. A stopped installation can be verified offline. Native editors and Codex engines are never terminated, resumed or replayed by this host.

Candidate readiness must identify the intended installation and payload and must not be in restore review. Before fallback or interrupted recovery stops a candidate, the previous reader is checked against the latest receipts, including any written by the candidate. An incompatible previous build leaves the current selection, protected bytes and reconciliation transaction intact. No rollback restores stale data or deletes delivery knowledge. Recovery clears a stale maintenance lock only after its original owner is proven absent and its contents remain unchanged.

Stop persists before shutdown and disables recovery. Updating a stopped installation stages code and requires a deliberate Start. The sign-in launcher also respects this intent. Sign-in registration uses an installation-specific HKCU value and shortcut. Removal checks their exact ownership, restores an editor override only while its current value is still owned, and removes only an unchanged owned Tailscale route. There is no global process-name termination or global Tailscale reset.

Uninstall offers data retention by default. File cleanup waits for the setup/controller parents to exit, checks durable Stop, checks version runtime binaries for use, and deletes only digest-matching owned files. A busy or changed runtime retains its version files. Extra/changed files and uncertain ownership are retained. Data deletion is an explicit choice and is refused while protected cleanup prerequisites are uncertain. Native sessions may therefore require closing normally before removal can finish; setup does not close them.

## Graphical setup and settings

The native .NET WinForms wizard has seven steps: Welcome, Prepare, Editor, Workspace, Private connection, Pair browser and Ready. It discovers stable Microsoft VS Code and official Codex extension metadata, matches the architecture-specific CLI and probes its version. Multiple choices remain explicit; missing or unsupported combinations show their limits. Discovery is not upstream compatibility certification. The workspace uses the native folder picker.

Tailscale guidance distinguishes missing installation, sign-in, offline status, DNS/origin problems, route conflicts and public Funnel. Setup can request a private HTTPS Serve route on an unused selected port and verifies the result. It never accepts account, device or HTTPS approval prompts for the user. An existing route is not claimed as owned merely because it matches. QR/manual pairing links carry a secret; contact is followed by explicit comparison and approval of the exact observed browser key on the PC. Browser-key approval is not proof of physical-device identity.

Local management offers Start, Stop, recovery, discovered executable repair, phone disable/re-pair, settings, health and removal. The stable entrypoint verifies and delegates to the selected payload GUI, so the GUI and bundled runtime advance together when reopened. Settings include the scheduling IANA time zone, an explicit never/AC-only/AC-and-battery awake policy, and sign-in startup. Windows critical-battery actions remain in control. Changing the default scheduling zone does not rewrite saved schedules. Health separates web, backend, native capabilities, Tailscale, installation, configuration, protected storage, observation and phone state; unknown state remains unavailable. Safe diagnostic copies allow only fixed states/codes, version syntax and aggregate storage counts, excluding tokens, URLs, paths, prompts, device identifiers and arbitrary error text. The doctor CLI is read-only and needs the selected absolute installation path.

Phone disable and re-pair use the same persistent policy as browser requests and live streams. Health uses bounded aggregate storage inspection and read-only account status; exports discard account details. Existing editor sessions retain their loaded companion version. Updated controls become available when VS Code next loads the updated extension. Missing evidence is reported as unavailable rather than inferred from an open port.

## Build and verification

The [builder](../scripts/build-windows-payload.mjs) requires clean committed source, Windows x64, supported Node 22.13+ or 24 with the official runtime license, Python and the existing .NET Framework compiler **on the release runner**. The self-extracting GUI embeds bundled Node, locked production dependencies, compiled lifecycle tools and path-free companion templates. Target users need no Git, npm, Python or compiler. VS Code, its official Codex extension, Tailscale and .NET Framework 4.8 remain separately required. No editor/Codex binary, account configuration or private snapshot is bundled. Executables are explicitly unsigned; no publisher certificate is supplied.

[Release CI](../.github/workflows/release.yml) checks imports/integrity with developer tools absent from PATH, exercises lifecycle in isolated synthetic directories with a fake backend and no real prompts, and compiles a separate `BRIDGE_TEST` WinForms renderer. The latter uses an internal fixture controller and `DrawToBitmap`; production GUI binaries reject fixture flags. Render checks cover the wizard and local Settings/Health/Remove views without opening a native account, live install or external UI automation helper. They do not operate the folder dialog interactively or grant app access.

Private dirty-source validation artifacts are named and marked **validation only, not for distribution**. They may use a locally available unsupported runtime and an explicit missing-license placeholder; normal release builds refuse those conditions. No clean-machine, interactive Windows, reboot, unfamiliar-user, signing or physical-phone acceptance follows from these checks. Release notes retain these limits within the [public compatibility contract](COMPATIBILITY.md#10-compatibility-contract); broader installation or independent-acceptance claims require the corresponding evidence.
