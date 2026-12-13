import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface FixtureOptions {
  unauthorizedStatus?: number;
  challenge?: string | null;
  exposeHeaders?: string;
  resource?: (base: string) => string;
  pkce?: string[];
  registration?: boolean;
  cimd?: boolean;
  grants?: string[];
  issuer?: (base: string) => string;
  responseTypes?: string[];
  redirect?: boolean;
  scopes?: string[];
  /** Lists a second, PKCE-less authorization server (at /legacy) before the good one. */
  extraAuthServerFirst?: boolean;
  hugeMetadata?: boolean;
}

/** A local stand-in for a conformant hosted MCP server; each option breaks one thing. */
export async function startFixture(opts: FixtureOptions = {}): Promise<{ url: string; close: () => Promise<void> }> {
  let base = "";
  const server: Server = createServer((req, res) => {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url === "/mcp" && opts.redirect) {
      res.writeHead(307, { location: "http://169.254.169.254/latest/meta-data" });
      return res.end();
    }
    if (req.method === "POST" && req.url === "/mcp") {
      const headers: Record<string, string> = {
        "access-control-expose-headers": opts.exposeHeaders ?? "WWW-Authenticate, Mcp-Session-Id",
      };
      const challenge = opts.challenge === undefined ? `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` : opts.challenge;
      if (challenge !== null) headers["www-authenticate"] = challenge;
      return json(opts.unauthorizedStatus ?? 401, { error: "unauthorized" }, headers);
    }
    if (req.url === "/.well-known/oauth-protected-resource/mcp") {
      if (opts.hugeMetadata) return json(200, { resource: `${base}/mcp`, pad: "x".repeat(400 * 1024) });
      return json(200, {
        resource: opts.resource ? opts.resource(base) : `${base}/mcp`,
        authorization_servers: opts.extraAuthServerFirst ? [`${base}/legacy`, base] : [base],
        scopes_supported: opts.scopes ?? ["projects.read", "usage.read", "projects.write"],
      });
    }
    if (req.url === "/.well-known/oauth-authorization-server/legacy")
      return json(200, {
        issuer: `${base}/legacy`,
        authorization_endpoint: `${base}/legacy/authorize`,
        token_endpoint: `${base}/legacy/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["plain"],
      });
    if (req.url === "/.well-known/oauth-authorization-server")
      return json(200, {
        issuer: opts.issuer ? opts.issuer(base) : base,
        authorization_endpoint: `${base}/oauth/authorize`,
        token_endpoint: `${base}/oauth/token`,
        ...(opts.registration === false ? {} : { registration_endpoint: `${base}/oauth/register` }),
        ...(opts.cimd ? { client_id_metadata_document_supported: true } : {}),
        revocation_endpoint: `${base}/oauth/revoke`,
        response_types_supported: opts.responseTypes ?? ["code"],
        code_challenge_methods_supported: opts.pkce ?? ["S256"],
        grant_types_supported: opts.grants ?? ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    json(404, { error: "not_found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url: `${base}/mcp`, close: () => new Promise((r) => server.close(() => r())) };
}
