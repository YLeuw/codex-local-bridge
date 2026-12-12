# Per-chat permission settings

The authenticated local device client can read `GET /api/threads/<id>/permissions`
for the configured Codex owner's available profile IDs, descriptions, `allowed`
flags, current native settings and `expectedRevision`. This requires an already
loaded chat with current settings; it never resumes a chat or obtains a writer.

To select a profile, send `POST` to the same route with `requestId`, `profileId`
and the returned `expectedRevision`. Optional `approvalPolicy` accepts
`untrusted`, `on-request` or `never`. The existing device authentication, request
journal and action attribution apply. Only IDs currently allowed by Codex for
that chat's working directory are accepted. The owner and settings revision must
remain current throughout catalogue retrieval and before submission.

These settings affect subsequent turns. A `submitted` response acknowledges the
native update request; read the current native settings again to verify its
effective approval and sandbox policy. The backend does not optimistically
rewrite its settings cache, accept approvals, start turns, change models, edit
global configuration, or retry uncertain mutations. Missing or unsupported
catalogues fail closed. No phone permission picker is provided.

The protocol fields were checked against the public experimental JSON schema
exported by the configured Codex CLI 0.173.0-alpha.4.1 using
`app-server generate-json-schema --experimental`. Profile IDs and availability
are always obtained from the live owner; they are not hard-coded.
