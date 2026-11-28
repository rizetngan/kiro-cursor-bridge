# Architecture

Kiro Bridge is a local Cursor extension. It connects Cursor's native interaction surface to a Kiro account through a loopback gateway.

## Components

| Component | Responsibility |
|---|---|
| <code>src/app.cjs</code> | Extension lifecycle, dependency wiring, commands, configuration and shared service startup |
| <code>src/panel.cjs</code> + <code>assets/panel.js</code> | Account, model, diagnostics and rule-pack control panel |
| <code>src/accounts.cjs</code> | Account parsing, Cursor SecretStorage integration, token refresh state and encrypted history |
| <code>src/kiro.cjs</code> | Kiro authentication and upstream model / inference requests |
| <code>src/gateway*.cjs</code> | Local OpenAI-compatible and Anthropic Messages gateway dialects |
| <code>src/agent.cjs</code> | Streaming session state, tool orchestration, checkpoint and conversation handling |
| <code>src/renderer.js</code> | Runtime bridge injected into the supported Cursor workbench bundles |
| <code>src/compat.cjs</code> | Read-only preflight, compatibility patch planning, backup, install and restore |
| <code>src/permissions.cjs</code> | Atomic file replacement and Windows elevation helper |
| <code>src/diagnostics.cjs</code> | Environment checks and redacted diagnostic reports |
| <code>src/rules.cjs</code> | Optional <code>.cursor/rules/*.mdc</code> rule packs with ownership markers |
| <code>src/serp.cjs</code>, <code>src/websearch.cjs</code>, <code>src/webfetch.cjs</code> | Search aggregation, page retrieval, redirect handling and page cache |

## Request flow

1. The user selects a Kiro model in Cursor.
2. The supported workbench adapter routes that model to Kiro Bridge's local gateway.
3. The gateway converts the request to the configured Kiro model dialect.
4. Kiro streams text, thinking and tool-use events back to the extension.
5. On supported Cursor builds, native Agent work is handed to Cursor's own local Agent loop and tool host.
6. Cursor continues to own file edits, terminal execution, approvals and the visible conversation.
7. The bridge stores encrypted local conversation history and keeps account credentials in Cursor SecretStorage.

## Runtime boundaries

- Gateway listener: <code>127.0.0.1</code>, default port <code>28742</code>.
- Authentication: installation-specific bearer token.
- Upstream: Kiro APIs, optionally through <code>kiroBridge.proxy</code> or Cursor <code>http.proxy</code>.
- Search: public search engines, Brave Search or a configured SearXNG endpoint.
- Persistent account credentials: Cursor SecretStorage.
- Local history: AES-256-GCM encrypted files in extension storage.

## Cursor compatibility boundary

<code>src/compat.cjs</code> does not blindly replace minified code. It counts required anchors in both the desktop and Glass workbench bundles, refuses missing or ambiguous structures, creates backups, verifies hashes and restores only when the current file still matches the recorded adapted version.

The v0.4.3 compatibility preflight currently fails on Cursor 3.32.4 because the required client-factory, model-catalog, Agent Host and Glass allow-list anchors are absent. See [compatibility.md](compatibility.md) and [validation.md](validation.md).
