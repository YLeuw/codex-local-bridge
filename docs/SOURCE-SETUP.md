# Build and set up from source

This is the developer/legacy installation route. For the packaged Windows application, use [Getting started](GETTING-STARTED.md). Existing source-managed installations retain this layout; graphical setup does not adopt them automatically.

## Requirements

- Windows 10/11 with PowerShell and the .NET Framework C# compiler (Framework64 v4.0.30319).
- Node.js 22.13 or later, Git, and Python 3.
- Microsoft VS Code with the official Codex extension, signed in and working.
- Tailscale on your PC and phone, with permission for the devices to connect.

## Set up the PC

Open PowerShell and download the project:

```powershell
git clone https://github.com/YLeuw/codex-local-bridge.git
cd codex-local-bridge
npm ci
```

Replace both example paths below with your own absolute paths. The Codex executable normally lives under the installed official extension's `bin/windows-*` directory; use the build for your machine's architecture. The workspace is the folder you want Codex to work in.

```powershell
node scripts/setup.mjs --codex 'C:\path\to\codex.exe' --workspace 'C:\path\to\workspace'
.\Start-Bridge.ps1 -OpenBrowser
```

For setup options, run `node scripts/setup.mjs --help`. Setup creates private configuration and credentials under `runtime/`, restricts file access, and compiles the local launcher. It retains existing configuration and credentials. It does not change your normal VS Code settings.

The Bridge should open in your browser. Once connected, select a chat to read it. Sending a message or approving a request performs real work under your Codex account.

## Connect your phone

Keep Tailscale connected on both devices, then run:

```powershell
.\Connect-Phone.ps1
```

Open the private address shown by the script, choose **Connect phone**, and scan the QR code. Approve the exact browser key through the [local operator or an already approved browser](DEVICE-ATTRIBUTION.md). Keep the link and access code private: they grant account-level read access, while controls additionally require an approved browser key.

The script configures private Tailscale Serve on HTTPS port 8443 by default. `-HttpsPort` selects another unused port. It does not configure public Funnel access.

## Background mode and your normal VS Code

After initial setup, these commands install a managed copy at `%LOCALAPPDATA%\CodexBridge`, add sign-in recovery and shortcuts, and connect your normal editor:

```powershell
.\Install-Reliable-Bridge.ps1
.\scripts\Install-Editor-Connection.ps1
```

Background mode keeps Windows awake, including on battery. The editor companion changes the global `chatgpt.cliExecutable` setting. Existing native sessions are not reloaded; new connections use the matching Codex executable. For a separate editor instead, use `Open-Bridge-VSCode.ps1`.

Installing over an existing installation can replace the web process and migrate state. Finish or safely pause work and follow [the upgrade guide](OPERATIONS.md#upgrading-an-installation) first.

## Everyday use

Keep the PC on and connected. Open the paired private link on your phone and select a chat. VS Code stays your main editor. The Bridge runs in your phone browser, not inside the official ChatGPT app.

For help, see [troubleshooting](OPERATIONS.md#troubleshooting), [configuration](CONFIGURATION.md), and [compatibility](COMPATIBILITY.md). Developer checks are in [Contributing](../CONTRIBUTING.md).
