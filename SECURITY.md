# Security

Kiro Bridge handles Kiro account credentials and routes model requests through a local gateway.

## Reporting a vulnerability

Please do not publish access tokens, refresh tokens, account JSON, diagnostic exports or exploit details in a public issue.

For a suspected security vulnerability, use GitHub's **Security → Advisories → Report a vulnerability** flow on this repository so the report stays private while it is triaged.

## Credential handling

- Credentials are stored in Cursor SecretStorage.
- The local gateway binds to loopback and requires an installation-specific bearer token.
- Local conversation history is encrypted with AES-256-GCM.
- Logs and diagnostic exports are designed to redact credentials and personal identifiers.

See [the security model](docs/security.md) for implementation details.
