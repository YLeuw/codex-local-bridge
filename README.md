# Codex Phone Control

[![CI](https://github.com/YLeuw/codex-local-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/YLeuw/codex-local-bridge/actions/workflows/ci.yml)

**Keep working with Codex from your phone.** See what it's doing on your PC, send a follow-up, or stop a response without going back to your desk. VS Code stays your main editor.

Runs on **Windows 10/11 x64**. Open it in your phone's browser through a private Tailscale connection. Your PC must stay on and connected.

**Release scope:** the [Windows installer](https://github.com/YLeuw/codex-local-bridge/releases) is unsigned. Fresh-PC, reboot and physical-phone acceptance remain unverified. Read the [1.0 compatibility contract](docs/COMPATIBILITY.md#10-compatibility-contract) for supported versions and candidate native-draft limits. This does not add phone control to the official ChatGPT app.

![Codex Phone Control showing a queued message](docs/images/queue-fixture.png)

*Actual interface with synthetic example content. [Recreate the preview](CONTRIBUTING.md#updating-the-preview).*

## What you can do

- Watch conversations, commands, and results as they arrive.
- Send follow-ups, change queued messages, or stop work.
- Copy your messages, Codex replies, or individual code blocks. For a shortened message, tap **Show full message** before copying if your browser requires it.
- Answer Codex's questions and approval requests from your phone.
- Send photos, use Plan mode, schedule messages, and manage goals.

Codex Phone Control encrypts its saved prompts and photos on your PC. See [storage protection and recovery](docs/PROTECTED-STORAGE.md) for what it covers.

Approve each browser once to use controls. Its key signs later actions automatically; [pairing and audit evidence](docs/DEVICE-ATTRIBUTION.md) explains the setup and limits.

## Quickstart

Set it up once on your PC, then keep using the same private link from your phone.

1. Have VS Code with Codex installed and signed in.
2. Install Tailscale on your PC and phone and connect both devices.
3. Download the Windows **Setup.exe** and follow the [PC setup guide](docs/GETTING-STARTED.md): choose your workspace, scan the pairing QR and approve the browser key.
4. Open your private link on your phone and choose a chat.

Packaged setup needs .NET Framework 4.8, with no developer tools or terminal. Existing source installations use the separate [source setup and upgrade route](docs/SOURCE-SETUP.md). For help, start with [troubleshooting](docs/OPERATIONS.md#troubleshooting).

## Using it

| Control | What it does |
| --- | --- |
| **Send** | Starts a response. |
| **Queue** | Saves a follow-up for the next response. |
| **Steer** | Gives the running response a new instruction, when available. |
| **Stop** | Stops the response and pauses automatic follow-up work. |

You can keep using VS Code while the phone view is open. Some native queue features need extra setup; see [supported features and limits](docs/COMPATIBILITY.md).

## Keep access private

Your paired phone can instruct Codex and answer its approvals. Keep your pairing link and access code private, use your own trusted devices, and keep Codex's approval controls enabled. Choose startup and keep-awake behavior in the PC app; battery keep-awake consumes power.

## Help and development

- [Setup](docs/GETTING-STARTED.md) · [Troubleshooting and upgrades](docs/OPERATIONS.md) · [Report a bug](https://github.com/YLeuw/codex-local-bridge/issues)
- [Configuration](docs/CONFIGURATION.md) · [Compatibility](docs/COMPATIBILITY.md) · [Change history](docs/CHANGELOG.md)
- [Contributing and tests](CONTRIBUTING.md) · [Architecture](docs/ARCHITECTURE.md) · [Security](SECURITY.md)
- [Release process](docs/RELEASE.md)

Independent project, unaffiliated with OpenAI, Microsoft, or Tailscale. [MIT licensed](LICENSE); [third-party notices](docs/THIRD-PARTY-NOTICES.md).
