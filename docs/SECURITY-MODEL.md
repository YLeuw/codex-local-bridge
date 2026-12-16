# Security model

## Scope and trust

Single Windows user, trusted local filesystem, trusted VS Code/Codex installation, and a private tailnet. This is not a multi-user service or an Internet-facing deployment. Shared-account access permits reading; an approved browser key is additionally required for controls. Approved keys share the local account's Bridge permissions, without a per-chat access-control boundary or verified natural-person identity.

The Bridge is an agent-control surface. Prompt injection in repository content or model output is not solved by stripping input characters. Codex sandbox and approval policy remain the execution boundary. Browser display uses DOM text nodes, and the server applies a restrictive Content Security Policy.

### What a device revocation changes

An approved browser signature identifies a key. A device label, browser fingerprint or shared login cannot establish who used it. The editor connection identifies the process that owns a callback. The Codex account, workspace and model provider are separate from that process. Matching display names, plan types or provider names cannot establish that the account stayed the same.

For a signed answer, the server checks browser approval again just before writing a native response or handing a saved reply to the queue. If access was revoked during the check, the question remains available to another approved browser. Once handed off, a reply follows the same delivery rules as other accepted work.

Revoking a browser key prevents new signed controls from that key. Work accepted earlier can still run, including scheduled or queued messages. Review pending work separately, cancel unwanted entries and check native history before retrying an uncertain send. Use Stop on an active turn if needed. Revocation cannot undo earlier filesystem changes or external actions.

Before switching Codex accounts or workspaces, reconcile outstanding requests and pending work in the original account. The current editor routing checks alone cannot guarantee account continuity across a sign-in change.

## Controls

| Boundary | Control | Limits |
| --- | --- | --- |
| Network | Loopback by default; private Tailscale Serve HTTPS; configured Host and exact Origin checks | Correct tailnet policy and trusted proxy configuration remain operator responsibilities. |
| Authentication | Random local access code; timing-safe comparison; signed HttpOnly, SameSite=Strict cookie; Secure on HTTPS; login attempt limit | Shared-account reading is distinct from control approval. Cookies last up to a year with renewal; logout clears the current browser cookie, while access-token rotation revokes all cookies. |
| Control attribution | Owner-approved P-256 browser credentials; single-use expiring server nonces; action/body/binary, session, origin and installation binding; retained client proofs and encrypted signed audit | Names and fingerprints never grant authority. The server cannot attest client key storage, hardware, human presence or intent. Revocation does not cancel accepted work or shared-account reading. See [Browser attribution](DEVICE-ATTRIBUTION.md). |
| WebSocket | Encrypted protocol required by default; authenticated upgrade and per-message session checks; payload and connection caps; pending-request bound; burst budget; handshake timeout; output backpressure | Legacy protocol opt-in exists only for transport consumers; the shipped server does not enable it. Per-connection limits are not a distributed denial-of-service defense. |
| Extra encryption | Ephemeral P-256 ECDH, HKDF-SHA-256, directional AES-256-GCM keys and sequence checks | The custom record construction has not received independent cryptographic review. Peer authenticity relies on WSS and the pairing session. |
| Input | Object shape, byte size, nesting/node limits, dangerous-key rejection, restricted API paths, route-specific IDs/enums/booleans and workspace allowlist | Preserve user prose literally; do not strip commands or HTML-like text from prompts. No arbitrary browser JSON-RPC endpoint. |
| Uploads | 16 MiB limit, JPEG/PNG/WebP signature checks, random server filenames, attachment ID allowlist, no client-chosen paths | Signatures do not prove an image is well-formed or benign; uploads are not transcoded, scanned for malware, or automatically expired. Local disk quota remains an operational limit. |
| Browser | CSP, no framing, nosniff, no-referrer, permissions policy and HSTS on HTTPS | No chat API caching; versioned static asset caching. Browser and OS compromise are outside scope. |
| Agent permissions | New web chats use workspace-write and approvals on request; native permission/Plan/image fields pass through intact. Additional permission grants copy the reviewed native request with turn scope; browser-supplied grants are refused. Command choices are limited to decisions offered by Codex. | Bridge does not add a sandbox to an existing full-access session. Approval cards can grant real execution rights. |
| Local owner relay | Separate random backend token; loopback-only bearer-authenticated channel; browser Origin rejected | Local processes running as the same user are trusted. A compromised local account can read tokens and chats. |
| Delivery | Durable request IDs and fingerprints; uncertain actions are not automatically resent | Protects against duplicate delivery; does not make unrelated native commands transactional. |
| Pending callbacks | Relay snapshot held only in memory, bounded to 512 requests / 16 MiB; exact native identities preserved across reconnect. Complete snapshots reconcile offline answers; overflow marks recovery incomplete. | Losing the relay process can lose its in-memory snapshot. Existing relays load updates on their next normal connector start. |
| Storage | Server-side AES-256-GCM records inside binary protobuf; current-user DPAPI-wrapped key; encrypted Bridge schedules, receipts, uploads, private diagnostics and backup contents | Same-user processes and authenticated clients can still obtain readable data. Native application stores and required bootstrap/token metadata keep upstream formats. See [Protected storage](PROTECTED-STORAGE.md). |

## Framework mapping

Review criteria come from [OWASP ASVS 5.0](https://asvs.owasp.org/), the [WebSocket Security Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html), [Input Validation](https://cheatsheetseries.owasp.org/cheatsheets/Input_Validation_Cheat_Sheet.html), and [File Upload](https://cheatsheetseries.owasp.org/cheatsheets/File_Upload_Cheat_Sheet.html). These inform the controls above; this project does **not** claim ASVS certification, a completed penetration test, or exhaustive coverage of the standard.

Selected requirements from the **5.0.0** release are mapped below. These are review pointers with explicit boundaries, not a passing ASVS assessment.

| Requirement | Implementation / repeatable evidence | Boundary |
| --- | --- | --- |
| [2.1.1–2.1.3: documented input and contextual limits](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x11-V2-Validation-and-Business-Logic.md) | [Configuration](CONFIGURATION.md), queue revisions/ownership in [Architecture](ARCHITECTURE.md), and bounds above | Internal API only; no stable public SDK schema is promised. |
| [2.2.1–2.2.3: trusted validation and related values](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x11-V2-Validation-and-Business-Logic.md) | [Input security](../src/input-security.mjs), [service](../src/service.mjs), [input tests](../test/input-security.test.mjs), [queue priority tests](../test/queue-priority.test.mjs) | Browser validation is convenience; server/native checks remain authoritative. |
| [2.3.4: concurrent business operations](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x11-V2-Validation-and-Business-Logic.md) | Journal fingerprints, serialized queue operations and native send locks; [receipt](../test/bridge.test.mjs), [native queue](../test/native-queue-host.test.mjs) and [restore](../test/storage-restore.test.mjs) tests | Local agent delivery is not a distributed transaction. Uncertain actions require reconciliation. |
| [4.4.1: encrypted WebSocket transport](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x13-V4-API-and-Web-Service.md) | Private Tailscale HTTPS/WSS; [connection helper](../Connect-Phone.ps1) | Local loopback transports use WS. This is explicitly not a claim that every internal connection satisfies the all-WSS requirement. |
| [4.4.2: handshake origin checking](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x13-V4-API-and-Web-Service.md) | [Live socket](../src/live-socket.mjs) and [upgrade-boundary tests](../test/streaming.test.mjs) | Requires the documented trusted private proxy configuration. |
| [4.4.3–4.4.4: session continuity](https://github.com/OWASP/ASVS/blob/v5.0.0/5.0/en/0x13-V4-API-and-Web-Service.md) | Browser socket reuses authenticated cookie validation; local companions separately prove their backend token | No additional browser socket token is invented; all paired browsers retain broad single-user privileges. |

## Native companion

The editor-host channel is loopback-only and rejects browser Origins. It authenticates a fresh upgrade nonce with an HMAC, then uses role-bound proof of the backend token and directional AES-GCM keys. Phone access still requires private HTTPS/WSS; this internal channel does not provide TLS.

Only named operations are exposed: snapshots, queue mutations, ownership/view attachment, stored-message dispatch, bounded admission, and capability-negotiated live draft snapshot/compare-and-set. There is no arbitrary native-method proxy or public inspector endpoint. Editing, observation, dispatch and admission have separate capability checks; incompatible helpers cannot claim write support.

The companion binds to one matching native owner and profile. Ambiguous hosts, retired bindings, changed official extension identities and unsupported formats disable affected operations. Reconnects revalidate the existing binding without replaying mutations.

Queue edits check the revision inside the native manager's serialized operation. They preserve attachment and permission metadata and use native send locks and execution deferrals. Caption edits must update the native input as well as its displayed label; unknown or transformed prompt formats are refused.

Stored-message dispatch uses the original native preparation path. Its request identifies the message, queue revision and, for Steer, exact active turn. It cannot supply replacement permissions or executable source.

New-input admission accepts a thread ID, original request ID, bounded text and up to four upload UUIDs. The server resolves and decrypts images, validates their actual type/size, and grants a compatible companion one read per attachment under that pending admission. Bytes cross the existing authenticated encrypted channel. The companion checks native execution readiness before persistence and captures current native Plan choice and thread permission defaults. Older companions refuse protected image admission before mutation so the server can use its existing safe backend fallback. Unknown acknowledgements cannot authorize another send.

Candidate native draft writes require a matching live chat, webview epoch and document revision on the authenticated companion channel. The renderer uses a native editor transaction and returns an acknowledgment; uncertain results are not retried automatically. Persisted SQLite observations remain read-only and cannot authorize a native replacement. This does not isolate native content from the trusted Windows user or prove preservation of context outside the supported live document; see [draft limits](COMPATIBILITY.md#draft-synchronization).

## Recovery and upstream dependencies

Confirmed Stop/resume intent is restored before automatic queue advancement. Interrupted or unreadable state remains paused. In-flight work that outlives a transport timeout remains serialized; a timeout does not authorize replay.

The launcher discovers the official extension and matching native binary from VS Code metadata. Queue mirroring uses a private native format; draft mirroring reads the editor database in read-only mode. Unsupported changes can require maintenance.

Native source groups remain separate for legacy backend/composer entries. New compatible phone input can join the native queue; this does not migrate old entries between groups.

## Schedule integrity and audit limits

Scheduled jobs use SHA-256 content hashes and an Ed25519-signed revision chain in `runtime/schedules.json`. Each revision binds the previous revision, ordered job identities, before/after hashes, server timestamp and mutation context. Authenticated create/update/cancel requests retain their durable request ID; automatic transitions are identified as scheduler actions. Jobs and revisions are committed together with an atomic replacement. Startup verifies the signatures and current jobs. Unexpected on-disk changes block further scheduled mutations and delivery rather than being silently re-signed.

Use the authenticated scheduling interface to change jobs; direct JSON edits are unsupported. **Schedules → Export audit** exports signed hashes and metadata without prompts, credentials or the private key. The offline verifier accepts a separately trusted public key and an optional earlier export as a checkpoint. Keeping checkpoints outside this PC allows detection of rollback to an older valid history; a signed chain alone cannot detect removal of a valid tail together with a matching old snapshot.

This establishes Bridge-origin evidence, not individual-user non-repudiation. Browsers share authority, client surface labels are descriptive rather than authenticated personal identities, timestamps use the PC clock, and a process controlling the Windows account may access the signing key or replace the installation. Protect the private key and keep trusted public-key/checkpoint copies separately. Request receipts retain their replay-protection fingerprints. Approved browser action proofs are independently verified in the separate device audit; this does not retroactively attribute older schedule revisions or turn labels into verified people.

The first upgrade imports the unsigned schedule store as a clearly labelled `legacy-baseline` and retains a private unsigned backup. It cannot retroactively authenticate earlier edits. Missing/damaged signed state or signing keys never trigger automatic regeneration. These controls implement tamper evidence within the documented local-user trust boundary; they are not an external audit or a blanket compliance claim. See [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet/) and [NIST's digital-signature standard](https://csrc.nist.gov/pubs/fips/186-5/final) for the distinction between tamper detection and attribution.

## Source and release privacy

Distribute only the source allowlist. Scan source and Git history, and review the exact revision and artifacts before publishing changes. Runtime files, credentials, conversation data, machine-specific configurations and upstream binaries are excluded.

The only allowed screenshot is the reviewed synthetic preview, protected by an exact digest in the release checker. Instructions for replacing it are in [Contributing](../CONTRIBUTING.md#updating-the-preview).

[Architecture](ARCHITECTURE.md) links these boundaries to implementation and regression tests. [SECURITY.md](../SECURITY.md) explains private reporting and access revocation.
