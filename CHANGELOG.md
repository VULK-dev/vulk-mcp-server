# Changelog

## 2.0.0 (2026-12-13)

- The repository now describes and tests only the hosted connector at `https://app.vulk.dev/mcp` (OAuth 2.0 with PKCE, no API key).
- New: `mcp-doctor`, a read-only checker for any remote MCP server's OAuth discovery (RFC 9728, RFC 8414, PKCE S256, RFC 7591, RFC 7009), usable from the command line or as a library.
- New: `tools.json`, the published tool contract, kept in step with the README and every client manifest by tests.
- New: tests and CI on every pull request.
- Removed: the 1.x local API-key server (kept on the `legacy/1.x` branch), its Smithery configuration and the Glama maintainer file. The npm packages `vulk-mcp-server` 1.x and `@vulk/mcp-server` 1.0.0 are retired.
- All manifests now share one version and the `io.github.VULK-dev/vulk-mcp-server` registry name.

## 1.2.0 (2026-10-08)

- Registry record under `io.github.VULK-dev` with an OIDC publish workflow; Cursor plugin manifest.
