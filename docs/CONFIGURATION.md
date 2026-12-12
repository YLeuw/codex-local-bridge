# Configuration

The application reads `runtime/config.json` relative to the project or managed installation, not an `.env` file. [Setup](../scripts/setup.mjs) creates the initial file and separate random tokens. The runtime directory is ignored by Git and protected by a Windows ACL. Do not copy its contents into an issue, pull request, or fixture.

## Initial configuration

Inspect the options with `node scripts/setup.mjs --help` (or `-h`) from the source checkout. Help is available on all development platforms and does not create configuration, change permissions, or start a backend.

Follow [Getting started](GETTING-STARTED.md) first. Setup requires a real Codex executable and an existing workspace. The following illustrates the generated structure; it is not a ready-to-run account configuration:

```json
{
  "codexPath": "C:\\path\\to\\codex.exe",
  "workspaces": ["C:\\path\\to\\workspace"],
  "backendHost": "127.0.0.1",
  "backendPort": 4862,
  "webHost": "127.0.0.1",
  "webPort": 4863,
  "allowLan": false,
  "allowedHosts": []
}
```

Existing valid configuration and token files are retained by setup. Missing or damaged credentials in an established installation stop setup; they are not silently rotated. Updating source code therefore does not reset local feature choices. The [runtime validator](../src/config.mjs) is authoritative for accepted field shapes; unknown fields are preserved for compatibility rather than silently removed.

## Connection settings

| Field | Initial or fallback value | Meaning |
| --- | --- | --- |
| `codexPath` | Required; setup resolves `--codex` | Absolute path to the configured existing Codex executable. The managed installer points it to its local matching engine copy. |
| `timeZone` | Phone's local zone suggested when unset | Optional default scheduling zone, such as `Europe/Amsterdam`. The schedule dialog can override it for each message. Existing messages retain their saved zone; invalid or ambiguous local times are rejected. |
| `workspaces` | Required; setup resolves `--workspace`, or defaults to the source directory's parent | Nonempty array of absolute workspace paths. New chat creation is restricted to this configured list. Supplying an explicit workspace is recommended. |
| `backendHost` | `127.0.0.1` | Local app-server address. Only `127.0.0.1` and `::1` are accepted. |
| `backendPort` | `4862` | Integer port from 1024 through 65535 for the shared backend. |
| `webHost` | `127.0.0.1` | HTTP/WebSocket listen address. Non-loopback binding requires explicit Boolean `allowLan: true`; it is outside the documented private-Serve setup. |
| `webPort` | `4863` | Integer port from 1024 through 65535 for the web service. Keep the installation's chosen port free. |
| `allowLan` | `false` | Explicit opt-in for non-loopback HTTP binding. It does not configure TLS or relax the browser WebSocket's private-origin checks. Leave false for Tailscale Serve. |
| `allowedHosts` | `[]` | Additional hostnames, without scheme, path, or port. Built-in local hosts are accepted by the server. `Connect-Phone.ps1` adds the assigned private DNS name. |
| `publicOrigin` | Absent until phone setup | Exact HTTPS origin used by the private browser connection. No credentials, path, trailing slash, query, or fragment. `Connect-Phone.ps1` writes the assigned origin and matching allowed hostname. |
| `supervisorPort` | `4864` when the supervisor runs | Loopback singleton port for background recovery. The managed installer explicitly writes 4864. |
| `automaticBackups` | `true` | At startup and after durable changes, create a signed backup when the last automatic snapshot is at least 24 hours old. Retain three verified automatic generations; manual/partial/damaged snapshots stay untouched. Requires a web-service restart after changes. |
| `timeZone` | System zone in graphical setup; legacy default Europe/Amsterdam | IANA scheduling default; saved schedules keep their own zone. |
| `keepAwake` | `never` | Versioned guardian policy: `never`, `ac` or `always`; no display-awake or critical-battery override. |
| `startAtSignIn` | `false` in graphical setup | Explicit per-install Windows sign-in choice, respecting durable Stop. |
| `restoreReviewRequired` | `false` | A restored installation sets this guard to block data access and automatic execution until delivery reconciliation. Removing the marker alone does not clear it. |
| `model` | Normally omitted | Last fallback when switching Plan mode if the thread/saved state provides no model. Ordinary native sessions retain their own model. Avoid overriding it to paper over unsupported native behavior. |

The shipped Windows launchers and Tailscale helper target IPv4 loopback. Acceptance of `::1` by the JavaScript configuration validator is not a claim that every installation script has been verified with IPv6-only configuration.

The private HTTPS port is a `Connect-Phone.ps1 -HttpsPort` argument, defaulting to 8443. It is not the web service's `webPort` and is not a separate JSON setting.

## Native queue options

Use JSON Booleans (`true`/`false`), not quoted strings. Enabling an option is insufficient by itself: a compatible native host, unambiguous ownership, and the relevant advertised capability must also be present.

| Field | Behavior when omitted | Effect |
| --- | --- | --- |
| `nativeQueueControls` | Enabled when a matching companion is ready | Set false to disable supported native caption edits, removal, and within-source reordering. Legacy or incompatible hosts stay read-only. |
| `nativeServerQueue` | Disabled | Experimental representation of existing app-server submissions in the native coordinator. Does not copy them into local composer storage or enable cross-group interleaving. |
| `nativeQueuedDispatch` | Disabled | Experimental Send now/Steer for stored native composer entries. The original editor prepares the stored message; unknown delivery is never retried automatically. |
| `nativeQueueAdmission` | Disabled | Experimental admission of new phone Queue input through the native coordinator. Requires readiness-checked admission capability; a known refusal can fall back, an unknown acknowledgement cannot. |

See [Compatibility](COMPATIBILITY.md) for native queue behavior and unsupported rich-context combinations. Do not enable all options merely to make every button appear.

## Applying a change

Edit the configuration for the installation that actually runs. A source checkout may redirect to its managed copy through `runtime/installed-location.json`; changing an unused source file will not update that instance.

The running web service refreshes `publicOrigin` and `allowedHosts` when the configuration file changes. Other application options are loaded at startup; schedule a safe web-service restart after reviewing active work. Changes to ports also require coordinating the launcher, private Serve route, and supervisor. Companion code changes take effect when VS Code next loads the updated extension; a web-service reconnect alone does not activate them.

Keep the original private configuration available for recovery, validate JSON before replacement, and never publish a backup. A malformed configuration produces an actionable configuration error without printing its JSON contents. See [Operations](OPERATIONS.md) for controlled update and diagnosis steps.

## Local supervisor memory policy

Memory admission normally reserves 1 GiB plus 128 MiB per worker. A local operator can start the web process with `CODEX_BRIDGE_SUPERVISOR_ALLOW_LOW_MEMORY=1` to permit an explicitly requested team below that threshold. The status still reports actual free memory and insufficient capacity. Browser requests cannot enable this override; authentication, explicit activation, the three-worker cap and one-open-team-per-parent limit still apply; different parents may have concurrent teams. The setting lasts for that process and its inheriting children; remove it from the launch environment to restore admission on restart. Low memory can increase paging and slow the PC.

## Credentials and environment

- `runtime/access-token` grants browser access. Pairing links contain it in their URL fragment.
- `runtime/backend-token` authenticates local backend/companion connections. It is separate from the browser access code.
- `CODEX_HOME`, when set for a process, affects where saved Codex state is read. It does not relocate Bridge's own `runtime/` directory.
- `CODEX_BRIDGE_NATIVE_CLI` is supplied by the native launcher to identify the matching executable. It is an internal integration input, not a credential or ordinary user setting.

Use the [security policy](../SECURITY.md) for token exposure and rotation. The [security model](SECURITY-MODEL.md) explains why pairing grants broad control and why configuration does not create per-chat user isolation.

`configVersion: 1` is the compatible managed-upgrade schema; absence is legacy schema 0. Migration only adds the version, retaining unknown settings. Unsupported versions are refused. Use [executable repair](OPERATIONS.md#executable-repair) for a moved CLI. The internal `CODEX_BRIDGE_DATA_DIR` absolute path selects persistent data for the versioned Windows host; it is not an ordinary setup setting. See [installation lifecycle](INSTALLATION-LIFECYCLE.md).
