# Set up phone access

Your PC runs Codex; your phone opens a private browser view. The PC must be on, signed in and connected.

## Before you start

Use Windows 10/11 **x64**, with .NET Framework 4.8, standard Microsoft VS Code and the official Codex extension. Open Codex in VS Code and make sure it works. Install Tailscale on the PC and phone and connect both devices to the same tailnet.

The [Windows installer](https://github.com/YLeuw/codex-local-bridge/releases) is **unsigned**. Fresh-PC, reboot and physical-phone acceptance remain unverified. Read the selected release notes and [compatibility contract](COMPATIBILITY.md#10-compatibility-contract) before relying on it for unattended work. Packaged setup needs no Git, Node, Python or terminal.

## Install on the PC

1. Choose a version and download its `CodexBridge-<version>-win-x64-Setup.exe` asset. Read that release's limitations and use this repository's release assets; [verify the download](RELEASE.md#verify-a-download) before running it. An unknown-publisher warning does not establish whether a download is trustworthy.
2. Run setup. Select the detected VS Code/Codex installation and choose your workspace using the folder picker. Follow the official installation or sign-in guidance if a prerequisite is missing, then recheck.
3. Choose whether Bridge should start at sign-in and keep the PC awake. Enable sign-in startup for unattended schedules. Battery keep-awake consumes power; the default is off. Windows lid and critical-battery actions remain in control.
4. Check Tailscale. Setup preserves existing routes and asks you to choose another port if one is occupied. Complete any Tailscale approval yourself, then recheck.
5. Scan the pairing QR on your phone. Keep Tailscale connected. Compare the browser key shown on the phone with the PC and approve that exact key.
6. Review readiness, then open Bridge. Save the private address and use it whenever your PC is available.

Open **Codex Phone Control** from the Start menu for Start, Stop, settings, health, phone revocation or uninstall. Stopping Codex Phone Control stops its recovery loop and preserves native Codex sessions. Uninstall retains private data by default and preserves unrelated applications.

Already using the PowerShell/source-managed version? Keep the existing installation and follow [its upgrade instructions](OPERATIONS.md#upgrading-an-installation). Graphical setup refuses an existing legacy destination; it does not migrate or overwrite that data.

## On your phone

If someone changes a scheduled message while you are editing it, the PC refuses the older edit or cancellation. Your unsaved text stays in the editor. Copy any changes you want to keep, close the editor and reopen the latest schedule before trying again.

If you see **This goal changed**, reopen the goal and check its latest text, budget and status before trying again. The PC checks the goal before editing, pausing, resuming or deleting it. Avoid changing the same goal in VS Code at the same time. Codex can accept another change between the check and the update, and an identical replacement created in the same timestamp may look unchanged.

If the connection drops while starting a chat, saving a schedule or changing a goal, check whether the change appears first. To retry, keep the same tab open and submit the same details again. The page reuses the original request ID so the PC can return a saved result. Reloading, signing out or changing the details can start a new request. If delivery remains uncertain, check the original chat or schedule before trying a different action.

Open the saved private link and choose a conversation. **Send** starts a response; **Queue** adds the next instruction; **Steer** changes a running response when available; **Stop** interrupts it. Questions and approvals appear in the same view. VS Code remains your main editor.

Use **Model & reasoning** beside the message box to choose a model and its supported reasoning effort. The list comes from Codex. Apply changes for new responses; current work keeps running, and existing queued messages keep their saved settings. Plan mode stays selected when you change models.

Ask Codex explicitly to use `bridge-supervisor` to start real subchats. Its read-only Team progress section shows worker status and streamed output automatically. The supervising chat assigns work and manages the team; there are no team controls in the website.

To attach an image, copy an image or screenshot and paste into the message box with **Ctrl+V** (**⌘V** on Mac). The preview appears beside your draft; you can remove it before sending. The photo picker remains available. Attach up to four images per message.

Codex Phone Control runs in your browser, outside the official ChatGPT app. Clearing browser storage requires pairing again. Keep the private link and paired devices protected.

For help, open the PC app's Health screen or see [troubleshooting](OPERATIONS.md#troubleshooting). [Source setup](SOURCE-SETUP.md) and [contributor checks](../CONTRIBUTING.md) are separate developer instructions.
