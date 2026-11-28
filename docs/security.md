# Security model

## Credentials and local data

- Kiro account credentials are stored through Cursor SecretStorage.
- Account JSON is parsed and validated before import.
- Local conversation history is encrypted with AES-256-GCM.
- The local gateway binds to <code>127.0.0.1</code>; it is not intended to be reachable from the LAN.
- Requests to the local gateway require an installation-specific bearer token.
- Logs avoid recording access tokens, refresh tokens, prompts and file contents.

## Cursor application changes

Native integration is an explicit user action. Before replacing Cursor files, the extension:

1. Checks the expected internal anchors.
2. Creates a copy of the original workbench files and product integrity metadata.
3. Verifies the source hashes have not changed since planning.
4. Writes through a controlled file replacement path.
5. Verifies the resulting hashes and records the installation state.

Restore checks the current file against the recorded adapted hash. If another program changed the file, the extension stops instead of overwriting that change.

## Diagnostics

Exported diagnostics redact:
- access tokens, refresh tokens, client secrets and authorization headers;
- email addresses;
- Windows user-folder names and Unix home-folder names.

Review a report before attaching it to a public issue.

## Web search and fetching

Search terms are sent to the configured search provider. The default <code>engines</code> mode queries public search engines. You can turn web search off, configure Brave Search, or use a self-hosted SearXNG endpoint.

<code>kiroBridge.web.requireApproval</code> can request Cursor-native approval before web search or page fetching. The default is <code>false</code>.

## Safe handling

- Never commit account JSON, token exports, <code>.env</code> files or unredacted diagnostics.
- Do not paste real Kiro credentials into GitHub issues or pull requests.
- Use **Disable and restore native integration** before uninstalling the extension.
