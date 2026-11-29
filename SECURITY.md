# Security

Kiro Bridge handles user-owned Kiro account credentials and routes model requests through a local gateway.

## Reporting a vulnerability

Please do not publish access tokens, refresh tokens, account JSON, diagnostic exports or exploit details in a public issue.

For a suspected security vulnerability, use GitHub's **Security → Advisories → Report a vulnerability** flow on this repository so the report stays private while it is triaged.

## Credential handling

- Users import credentials from their own Kiro accounts. These credentials belong to the user, not to the project maintainer.
- Kiro credentials are stored locally through Cursor SecretStorage. They are not part of the GitHub repository, source archive or VSIX package.
- The extension sends authentication credentials to the Kiro service endpoints required for the user's own model requests. It does not send them to the project maintainer or a hosted project relay.
- The local gateway binds to loopback and requires an installation-specific bearer token.
- Local conversation history is encrypted with AES-256-GCM.
- Logs and diagnostic exports are designed to redact credentials and personal identifiers.
- Examples use placeholders only; tests use synthetic fixtures, never real user credentials.

## Repository safeguards

- The .gitignore file excludes common credential exports, private keys, local databases and diagnostic exports.
- The release packager includes Git-tracked files only and refuses to package files with credential-like filenames or private-key/database extensions.
- GitHub Actions runs Gitleaks against the full Git history on pushes, pull requests and a daily schedule.
- Never force-add account exports, token files, local session data or unredacted diagnostics.

See [the security model](docs/security.md) for implementation details.
