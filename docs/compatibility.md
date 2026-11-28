# Compatibility

## v0.4.3 compatibility status

| Environment | Result | Evidence |
|---|---|---|
| Cursor 3.28.7 | Historical development baseline | Recorded in earlier 0.2.x project documentation; not re-certified during this release run |
| Cursor 3.32.4 | Blocked | Read-only preflight reports four missing required anchors in both desktop and Glass bundles |
| Other Cursor builds | Unknown until checked | Run <code>npm run check:cursor -- &lt;Cursor resources/app path&gt;</code> |

### Cursor 3.32.4 findings

The installed Windows Cursor build is 3.32.4. The preflight reports the following counts in both <code>workbench.desktop.main.js</code> and <code>workbench.glass.main.js</code>:

| Anchor | Desktop | Glass | Meaning |
|---|---:|---:|---|
| <code>promise_client</code> | 1 | 1 | Promise client marker |
| <code>client_factory</code> | 0 | 0 | Client factory entry point |
| <code>model_getter</code> | 0 | 0 | Native model catalogue getter |
| <code>agent_host</code> | 0 | 0 | Agent Host gate |
| <code>glass_list</code> | 0 | 0 | Glass extension allow-list |
| <code>local_loop</code> | 1 | 1 | Local Agent loop seam |
| <code>subagent_override</code> | 1 | 1 | Subagent model override |
| Native conversation message types | 1 | 1 | Required UserMessage / ConversationStep / ConversationTurnStructure types |

Four required anchors are missing in both bundles: <code>client_factory</code>, <code>model_getter</code>, <code>agent_host</code> and <code>glass_list</code>. The compatibility planner refuses to continue. It does not attempt a partial patch.

The check is read-only. No Cursor application file or <code>product.json</code> was modified.

### Platform notes

- Windows is the primary development environment and includes a one-time PowerShell elevation helper for protected Cursor installation folders.
- macOS and Linux packaging is universal at the VSIX level, but installation, permissions and real Kiro traffic have not been certified on those platforms.
- The adapter checks both desktop and Glass bundles. Both must pass the required anchor checks.

## Run the preflight

~~~powershell
$env:CURSOR_APP_ROOT = "C:\Path\To\Cursor\resources\app"
npm run check:cursor -- $env:CURSOR_APP_ROOT
~~~

A successful preflight reports unique required anchors and validates the syntax of the planned patched modules without writing to the Cursor installation.

If preflight fails, do not force the patch. Wait for a build that explicitly supports that Cursor version.
