# v0.4.3 validation report

**Run date:** 2026-11-29  
**Extension:** <code>kiro-cursor-bridge</code> 0.4.3  
**Local Cursor build inspected:** 3.32.4  
**Environment:** Windows desktop

## Automated tests

| Check | Result |
|---|---:|
| Node test cases | 153 passed |
| GitHub Actions | Windows · Node 22 passed |
| Failed | 0 |
| Skipped | 0 |
| Cursor protobuf schema definitions extracted | 9,756 |
| Key Agent / Exec / Tool / Interaction message types | Found |

The schema extractor recognizes Cursor's minified protobuf runtime alias rather than assuming a fixed local variable name. The full test suite passed against the installed Cursor 3.32.4 bundle.

## Cursor patch compatibility

The separate read-only compatibility preflight does **not** pass on Cursor 3.32.4:

| Required anchor | Desktop bundle | Glass bundle |
|---|---:|---:|
| Promise client marker | 1 | 1 |
| Client factory | 0 | 0 |
| Model catalogue getter | 0 | 0 |
| Agent Host gate | 0 | 0 |
| Glass extension allow-list | 0 | 0 |
| Local Agent loop seam | 1 | 1 |
| Subagent model override | 1 | 1 |
| Native conversation message types | 1 | 1 |

Four required integration anchors are absent from both bundles. The patch planner refuses to continue and does not write to Cursor. No Cursor application files or <code>product.json</code> were modified.

Passing protocol schema and automated unit tests does not imply that the native patcher supports a particular Cursor release. These are separate checks.

## Source hygiene

- 71 source and documentation files scanned for common GitHub PAT, AWS key, OpenAI key and long credential-like literals.
- No matching credential patterns found.
- <code>node_modules</code>, caches, generated packages, archives and local validation artifacts are excluded from Git.

## Release classification

v0.4.3 is a **Preview release**, not a stable compatibility claim. Cursor 3.32.4 is explicitly blocked until its changed internal entry points are re-mapped and validated.
