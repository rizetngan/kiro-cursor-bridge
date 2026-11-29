<div align="center">

<img src="assets/bridge.svg" width="88" alt="Kiro Bridge">

# Kiro Bridge

**Bring Kiro models into Cursor's native chat and Agent workflow.**

Native model routing · Cursor-hosted tools · Local gateway · Reversible integration

[![Release](https://img.shields.io/github/v/release/rizetngan/kiro-cursor-bridge?include_prereleases&label=release)](https://github.com/rizetngan/kiro-cursor-bridge/releases)
[![License](https://img.shields.io/github/license/rizetngan/kiro-cursor-bridge)](LICENSE)
[![Tests](https://github.com/rizetngan/kiro-cursor-bridge/actions/workflows/test.yml/badge.svg)](https://github.com/rizetngan/kiro-cursor-bridge/actions/workflows/test.yml)

English · [简体中文](README.zh-CN.md)

[Download](#download) · [Highlights](#highlights) · [Compatibility](#compatibility) · [Quick start](#quick-start) · [Security](#security)

</div>

> **Compatibility preview — v0.4.4.** The recorded 0.4.x development baseline is Cursor 3.28.7. The current Cursor 3.32.4 build no longer exposes four required internal integration anchors. Kiro Bridge detects this and refuses to patch the installation. Do not install or enable v0.4.4 on Cursor 3.32.4.

<p align="center">
<img src="docs/images/readme-hero.svg" width="100%" alt="Kiro Bridge architecture: Cursor native chat and Agent through a local gateway to Kiro APIs">
</p>

Kiro Bridge is a Cursor extension that connects your own Kiro account and exposes its available models through Cursor's native model and Agent workflow. Cursor remains the editor and tool host; Kiro provides the upstream model inference.

## Highlights

<p align="center">
<img src="docs/images/account-panel.png" width="88%" alt="Kiro Bridge account management panel preview">
<br><sub>Control panel preview with synthetic fixture data — no real Kiro credentials or live model calls.</sub>
</p>


- **Native model routing** — discover Kiro models, keep a local model catalogue, switch accounts and refresh model availability.
- **Cursor-native Agent workflow** — preserve Cursor's native file, terminal, approval and conversation experience on supported builds.
- **Local model gateway** — loopback-only gateway with OpenAI Chat Completions and optional Anthropic Messages dialects.
- **Agent tools** — file read/write/edit, directory listing, search, terminal and background commands, todos, lint diagnostics, subagents and web tools.
- **Thinking and multimodal context** — preserve supported reasoning events, summaries, image input and conversation checkpoints.
- **Account management** — multiple Kiro accounts, token refresh, encrypted local conversation history and connection tests.
- **Diagnostics and rule packs** — environment checks, redacted diagnostic export and optional project-level Cursor rules.
- **Reversible integration** — back up target files, verify hashes, detect conflicts and restore the original Cursor files.

<p align="center">
<img src="docs/images/model-catalog.png" width="88%" alt="Kiro Bridge model catalogue preview">
<br><sub>Model catalogue preview with synthetic fixture data.</sub>
</p>

## Architecture

~~~mermaid
flowchart LR
  C[Cursor Chat / Agent] -->|Kiro model request| B[Kiro Bridge extension]
  B --> G[Local gateway<br/>127.0.0.1:28742]
  G --> K[Kiro APIs]
  K -->|streamed response| G
  G --> B
  B -->|native tool events| C
  B --> S[Cursor SecretStorage]
  B --> H[Encrypted local history]
~~~

The extension runs locally. It does not require a hosted relay service.

## Download

**v0.4.3 Preview** · VSIX + source archive

- [GitHub Release v0.4.4](https://github.com/rizetngan/kiro-cursor-bridge/releases/tag/v0.4.4)
- [All releases](https://github.com/rizetngan/kiro-cursor-bridge/releases)
- [SHA-256 manifest](https://github.com/rizetngan/kiro-cursor-bridge/releases/download/v0.4.4/SHA256SUMS.txt)

The v0.4.3 release is marked as a preview because Cursor 3.32.4 no longer matches the integration anchors expected by this build.

## Compatibility

| Environment | v0.4.3 status |
|---|---|
| Cursor 3.28.7 | Historical 0.4.x development baseline; not re-certified in this release run |
| Cursor 3.32.4 | **Not compatible** — preflight detects missing client-factory, model-catalog, Agent Host and Glass allow-list anchors; stops before writing |
| Other Cursor versions | Run the read-only compatibility check before enabling integration |
| Windows | Primary development environment; Windows elevation helper included |
| macOS / Linux | Not certified; the Cursor application directory must be writable |

The patcher checks both <code>workbench.desktop.main.js</code> and <code>workbench.glass.main.js</code>. A failed preflight is a hard stop; it does not attempt a partial patch.

## Quick start

1. Download <code>kiro-cursor-bridge-0.4.4.vsix</code> from the [Release](https://github.com/rizetngan/kiro-cursor-bridge/releases/tag/v0.4.4).
2. In Cursor, open **Extensions → … → Install from VSIX…** and select the file.
3. Reload the Cursor window.
4. Open **Kiro Bridge** from the Activity Bar or Command Palette.
5. Import your own Kiro account JSON, refresh the model list and test the account.
6. Only on a compatible Cursor build, select **Enable native integration** and follow the backup / permission prompts.
7. Reload Cursor and select a model prefixed with <code>Kiro ·</code> or the Kiro Bridge model identifier shown in the picker.

### PowerShell installer

From a downloaded source archive or a cloned repository:

~~~powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1 -Version 0.4.3
~~~

The script downloads the VSIX, verifies its SHA-256 against <code>SHA256SUMS.txt</code>, and installs it through the Cursor CLI when available. If the CLI is not on PATH, it leaves the verified VSIX ready for **Install from VSIX**.

### Agent-assisted installation

Give your coding agent this task:

> Download the Kiro Bridge v0.4.3 VSIX from the official GitHub Release, verify it against the release <code>SHA256SUMS.txt</code>, and install it into the existing Cursor profile using <code>cursor --install-extension &lt;file&gt; --force</code> if the Cursor CLI is available. Do not import credentials, enable native integration, or modify Cursor application files. After installation, tell me to open the Kiro Bridge panel and complete account setup myself.

## Configure an account

Import the JSON exported from your own Kiro account. The example below is a format illustration only; replace every placeholder with your own values.

~~~json
[
  {
    "email": "your-account@example.com",
    "accessToken": "YOUR_ACCESS_TOKEN",
    "refreshToken": "YOUR_REFRESH_TOKEN",
    "profileArn": "YOUR_PROFILE_ARN",
    "provider": "Github"
  }
]
~~~

Credentials are stored in the user's local Cursor SecretStorage. The sample values above are placeholders; tests use synthetic credentials. Real account JSON, tokens and diagnostic exports must never be committed or included in a release.

## Restore the original Cursor installation

Before uninstalling or replacing the extension:

1. Open the Kiro Bridge panel.
2. Choose **Disable and restore native integration**.
3. Wait for the restore verification to finish.
4. Reload Cursor, then uninstall the extension if desired.

The restore operation checks the current files against the recorded hashes. If another program has changed a target file, it stops rather than overwriting that change.

## Settings

| Setting | Default | Purpose |
|---|---:|---|
| <code>kiroBridge.port</code> | <code>28742</code> | Local gateway port |
| <code>kiroBridge.proxy</code> | empty | Kiro upstream proxy; falls back to Cursor <code>http.proxy</code> |
| <code>kiroBridge.region</code> | <code>us-east-1</code> | Fallback Kiro region |
| <code>kiroBridge.nativeLoop</code> | <code>true</code> | Use Cursor's local Agent loop for Kiro models |
| <code>kiroBridge.gateway.anthropicDialect</code> | <code>false</code> | Use Anthropic Messages instead of OpenAI Chat Completions |
| <code>kiroBridge.webSearch.provider</code> | <code>engines</code> | <code>engines</code>, <code>brave</code>, <code>searxng</code> or <code>off</code> |
| <code>kiroBridge.web.requireApproval</code> | <code>false</code> | Ask for Cursor-native approval before web search/fetch |

Search queries are sent to the selected search provider. The default <code>engines</code> mode queries public search engines; use <code>off</code>, Brave or a self-hosted SearXNG endpoint if that better fits your environment.

## Security

- Kiro credentials are supplied by each user and stored only in local Cursor SecretStorage; no real account credentials are included in the repository or release packages.
- The local gateway binds to <code>127.0.0.1</code> and requires a per-installation bearer token.
- Local conversation history is encrypted with AES-256-GCM.
- Logs and exported diagnostics redact credentials, email addresses and user-folder segments.
- Cursor integration files are backed up and hash-checked before replacement.
- The extension does not install a system certificate or change the system proxy.

See [Security model](docs/security.md), [Architecture](docs/architecture.md) and [Compatibility](docs/compatibility.md).

## Development

~~~bash
npm ci --ignore-scripts
npm test
npm run check:cursor -- /path/to/Cursor/resources/app
npm run package
~~~

<code>npm test</code> includes protocol round-trip tests against an installed Cursor build when <code>CURSOR_APP_ROOT</code> points to that installation. Those tests are skipped when no Cursor build is available.

See [Validation report](docs/validation.md) for the v0.4.3 test and compatibility results.

## License

First-party source code is licensed under [MPL-2.0](LICENSE). Original documentation text and diagrams are licensed under [CC BY 4.0](CONTENT-LICENSE). Product screenshots, logos and third-party materials are excluded. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Releases and tags predating this license change retain their original MIT terms. The existing VS Code publisher identifier is retained to preserve the extension ID and existing users' local SecretStorage namespace. Public project branding, authorship and copyright attribution are unified as Rizet Ngan.


## Updates

The extension checks stable releases after startup and every six hours. Use the **Check for Updates** command for a manual check. Confirm installation of a checksum-verified VSIX. If native integration is active, restore it and restart Cursor first; re-enable it only after compatibility checks in the new version. The extension ID and local credentials are unchanged.

> **Update-enabled v0.4.4**: automatic release checks at startup and every six hours; confirm updates using the platform-specific flow. Compatibility preview, not a stable release.
