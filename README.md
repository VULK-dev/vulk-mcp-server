# VULK MCP connector

VULK builds apps and websites from a written brief. This connector lets an AI assistant work with **your own VULK account** once you have signed in and approved it.

- **Server URL:** `https://app.vulk.dev/mcp` (alias `https://mcp.vulk.dev/mcp`)
- **Transport:** remote, Streamable HTTP
- **Authentication:** OAuth 2.0 authorization code with PKCE (S256), dynamic client registration; no API key
- **Documentation:** https://support.vulk.dev/docs/api/mcp
- **Privacy policy:** https://vulk.dev/privacy-policy

## What an assistant can do

- List your projects, read a project's details and, on a paid plan, its source files.
- Show your plan and renewal date, your credit balance and your usage over the last 30 days.
- Create a new project, or send the next instruction to an existing one. VULK builds it the way it does in its own editor, using the credits your plan already includes. The assistant can then read the progress, any questions VULK asks, and the link that opens the result in the editor.
- Stop a request that is still running.

## What it cannot do

It cannot publish a site, buy credits, change your plan or delete a project: there is no tool for any of those. If your plan has no credits left, VULK refuses the request. There is no standalone image, video or audio generation tool; media is only ever generated as part of building a project, as one of its design assets.

## Connect

- **Claude (claude.ai):** Customize › Connectors › Add custom connector, name `VULK`, URL `https://app.vulk.dev/mcp`.
- **Claude Code:**

  ```bash
  claude mcp add --transport http vulk https://app.vulk.dev/mcp
  ```

- **Codex CLI:**

  ```bash
  codex mcp add vulk --url https://app.vulk.dev/mcp
  codex mcp login vulk
  ```

- **Cursor:** add to `mcp.json`:

  ```json
  { "mcpServers": { "vulk": { "url": "https://app.vulk.dev/mcp" } } }
  ```

- **Any other MCP client** that supports remote servers with OAuth: add the URL above.

The first time, you are sent to app.vulk.dev to sign in and see what the connection can do before you approve it.

## Tools

| Tool | Scope | What it does |
|---|---|---|
| `list_projects` | `projects.read` | Your projects |
| `get_project` | `projects.read` | One project's details and links |
| `get_project_files` | `projects.read` | The file index, or one source file per call (paid plans) |
| `get_usage` | `usage.read` | Plan, renewal date, credit balance, 30-day usage |
| `open_billing` | none | Returns a link to your own billing page; changes nothing |
| `create_project` | `projects.write` | Starts a build of a new project from your brief |
| `continue_project` | `projects.write` | Sends the next instruction or answer to an existing project |
| `get_operation` | `projects.read` | Reads the persisted state of a build you started |
| `stop_operation` | `projects.write` | Asks VULK to stop a build that is still running |

Reading and building are separate permissions: a connection that was not granted `projects.write` never sees the tools that need it, and a call to one anyway returns a tool error that names the missing permission.

## Permissions, data and revocation

- A connection lasts up to 90 days (refresh tokens rotate on every use) and you can remove it at any time in **Settings › Integrations › Connected apps** at app.vulk.dev.
- The connector reads and writes only inside the signed-in account: its projects, plan, credits and usage. The text you ask the assistant to build is sent to VULK as the project brief (up to 8,000 characters).
- Each build request carries a `request_id`; repeating a request with the same id returns the same receipt instead of building twice.

## mcp-doctor: check any remote MCP server's OAuth

This repository also ships `mcp-doctor`, a small, dependency-free checker for **any** remote MCP server. It sends one `initialize` request without a token and reads the public metadata, then reports whether a client can discover and connect to the server the way the MCP authorization spec expects:

- `401` with a `WWW-Authenticate: Bearer` challenge that points at the resource metadata
- protected-resource metadata (RFC 9728) that names the server and an HTTPS authorization server
- authorization-server metadata (RFC 8414) with a matching issuer, PKCE `S256`, the authorization-code grant, refresh tokens, self-registration (client ID metadata documents or dynamic registration, RFC 7591), public clients and token revocation (RFC 7009)
- the CORS header browser clients need to read the challenge

It checks what the server advertises, which catches most discovery mistakes; it cannot prove that registration or token refresh then work. It never registers a client or asks for a token, follows no redirects, and only fetches HTTPS URLs on public hosts (add `--allow-local` for a development server).

```bash
git clone https://github.com/VULK-dev/vulk-mcp-server && cd vulk-mcp-server
npm install && npm run build
node dist/cli.js https://your-server.example/mcp          # readable report
node dist/cli.js https://your-server.example/mcp --json   # for CI
```

It exits with `1` when a required check fails, so it can catch a discovery regression in CI. Run against VULK's own connector:

```text
MCP OAuth check for https://app.vulk.dev/mcp
PASS  Rejects a request without a token with 401
PASS  Challenge points at the resource metadata
PASS  Publishes protected-resource metadata (RFC 9728)
PASS  Authorization server publishes metadata (RFC 8414)
PASS  Supports the `code` response type
PASS  Supports PKCE with S256
PASS  Lets clients register themselves (client ID metadata documents or RFC 7591)
...
18 passed, 0 warnings, 0 failed
```

From a clone it also works as a library: `import { diagnose } from "./dist/doctor.js"`. Options: `--json`, `--allow-local`, `--timeout <seconds>`, `--version`. Exit codes: `0` all required checks pass, `1` a required check fails, `2` usage error.

## Development

```bash
npm install
npm test        # type-checks, then runs the tests against a local fixture server
```

The tests check `mcp-doctor` against a local server that breaks one rule at a time, and check that this README's tool table, `tools.json` and every client manifest describe the same server, scopes and version. See `CONTRIBUTING.md`.

## Older local package

Versions 1.x of the npm package `vulk-mcp-server`, and `@vulk/mcp-server` 1.0.0, were local command-line servers that authenticated with an API key. They are retired in favour of the hosted connector above, and the Smithery and Glama listings that installed them are no longer maintained here. Their source is kept on the `legacy/1.x` branch.

## License

MIT. See `LICENSE`.
