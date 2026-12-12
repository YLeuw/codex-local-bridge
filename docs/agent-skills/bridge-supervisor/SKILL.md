---
name: bridge-supervisor
description: Coordinate real Codex worker chats through Codex Phone Control when the user explicitly requests Bridge supervisor mode. Generic requests for agents use normal Codex agents instead.
---

# Bridge supervisor

Keep the current Codex conversation as the supervisor. Delegate through Bridge to real chats, wait for their results, and do integration and repository actions in the main chat within the user's authorization. This workflow does not use native Codex subagents.

Use it only after an explicit request for **Bridge supervisor** or this skill. “Use three agents” alone does not activate it. Preserve an explicit preference for ordinary Codex agents. Ask about ambiguous wording before creating chats.

## Find the installed controller

On Windows, the default installation root is `%LOCALAPPDATA%\CodexBridge`. Inspect its installation record rather than choosing an extension version by folder sorting:

- A versioned installation has `installation.json`, `data/config.json`, and an active payload at `versions/<active.id>`.
- A legacy managed installation has `runtime/config.json` and the program directly in the installation root.
- Use a custom installation root when the user or actual local installation record supplies one. Do not silently use a stale source checkout or start another Bridge instance.

Use the program's bundled `bin/node.exe` and `scripts/chat-supervisor.mjs`, with `--runtime` pointing to the active **data directory**. If the installed controller lacks the required command, report that version boundary; do not inject private native methods or stop other sessions.

Read `process.env.CODEX_THREAD_ID` for the current main conversation ID. Do not infer it from a title, recent-chat order, or another running chat. If unavailable, establish the exact ID before creating a team.

## Coordinate the team

1. Run `list --runtime <data> --parent <main>` first. Different supervising chats can have concurrent teams. Each parent has at most one open team, with one to three workers and memory admission. Reuse existing workers; do not create duplicates after a disconnect. Default to two workers unless the user chooses another count. Do not substitute native subagents when admission is refused.
2. Divide work into cohesive tasks with disjoint files or separate worktrees where needed. Give each worker its actual scope, verification, ownership constraints, and output needed for integration. Workers must not recursively start teams. Keep pushing/merging and other main coordinating actions in the supervisor unless explicitly delegated by the user.
3. Pipe a JSON request to `prepare --runtime <data> --parent <main>`. It writes an encrypted request file with a durable request ID; it does **not** send it. Never save delegated prompts as plaintext files or place them on a command argument. A start request has this shape:

   ```json
   {
     "activation": "bridge-supervisor",
     "workspace": "<actual configured workspace>",
     "workers": [
       {"title": "First task", "text": "<scoped delegation>"},
       {"title": "Second task", "text": "<scoped delegation>"}
     ]
   }
   ```

4. Run `start --runtime <data> --input <prepared encrypted file>`. Retain the returned thread IDs and the original encrypted request. For follow-ups, prepare `{ "threadId": "<worker>", "text": "<instruction>" }`, then run `prompt --runtime <data> --parent <main> --input <file>`. Follow-ups use **Queue**.

   To reuse a closed team, prepare `{ "activation": "bridge-supervisor", "workspace": "<configured workspace>", "workerThreadIds": ["<original worker ID>"] }`, then run `reopen --runtime <data> --parent <main> --input <file>`. Supply the exact original worker set from `list`. Reopening restores team membership only; it does not recreate chats, send prompts, resume writers or discard uncertain deliveries. Read current worker state before choosing follow-ups.

   To add workers to an existing open team, prepare `{ "activation": "bridge-supervisor", "workers": [{ "title": "Additional task", "text": "<scoped delegation>" }] }`, then run `add --runtime <data> --parent <main> --input <file>`. Existing workers stay in the same team; only the additional chats are created and prompted. The server enforces at most three workers in total and memory admission. Keep the original encrypted input and request ID if creation or delivery is uncertain; inspect the team before deciding the next action. Team changes remain supervisor CLI/API operations, with no browser control.
5. Run `watch --runtime <data> --parent <main>` to wait on the existing encrypted event stream. Do not poll status on an interval. Keep useful independent main work moving while workers run.
6. Collect visible results through the authenticated read helper exported by the installed `scripts/device-control.mjs`: `localDeviceRead(data, '/api/threads/<worker>/transcript')`. Follow its cursor when necessary. These reads are passive; do not resume a thread or take its writer merely to inspect it. The Bridge UI also embeds the results.
7. Review changes and run appropriate integration checks before committing or publishing. A worker's completion claim is evidence to inspect, not an automatic approval.
8. Stop only an explicitly selected worker's exact active turn: prepare `{ "threadId": "<worker>", "turnId": "<current turn>" }`, then use `stop` with the same parent/input flags. Do not kill VS Code, shared engines, or unrelated chats.
9. Close the team with `close --runtime <data> --parent <main>` once its workers are settled and their results are collected. Retain meaningful worker history. Archive only disposable test chats you own through the native archive operation.

An uncertain creation or delivery is **not** permission to generate a new request ID and retry. Preserve its encrypted input and IDs, inspect the team's passive state and actual child history, and reconcile before further action. A memory or compatibility refusal should remain visible. Never erase pending prompts, change permissions, or fabricate an approval to make coordination continue.
