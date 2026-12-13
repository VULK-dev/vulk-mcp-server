import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Readable } from "node:stream";

/**
 * Checks that a remote MCP server is discoverable and connectable over OAuth,
 * the way the MCP authorization spec expects:
 *
 *   1. An unauthenticated request gets 401 and a `WWW-Authenticate: Bearer`
 *      header that points at the protected-resource metadata (RFC 9728).
 *   2. That metadata names the resource and at least one authorization server.
 *   3. The authorization server publishes RFC 8414 metadata with PKCE S256,
 *      the authorization-code grant and (for clients that are not
 *      pre-registered) dynamic client registration (RFC 7591).
 *   4. Browser clients can read the headers they need (CORS).
 *
 * It checks what the server advertises; it cannot prove that registration,
 * refresh or revocation then work. Read-only: one `initialize` request without
 * a token and the public metadata. It never registers a client or asks for a
 * token, follows no redirects, and only fetches HTTPS URLs on public hosts
 * unless `allowLocal` is set.
 */

export type Status = "pass" | "warn" | "fail";

export interface Check {
  id: string;
  status: Status;
  title: string;
  detail?: string;
}

export interface Report {
  server: string;
  checks: Check[];
  ok: boolean;
}


export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_AUTH_SERVERS = 3;

export interface DoctorOptions {
  /**
   * Replaces the built-in fetch. The built-in one refuses private addresses at
   * connect time (after DNS); a custom fetch only gets the host-name check, so
   * it must apply its own address policy.
   */
  fetch?: Fetch;
  /** Per request. Default 15 000 ms. */
  timeoutMs?: number;
  /** For the whole diagnosis. Default 60 000 ms. */
  totalTimeoutMs?: number;
  /** Allow http:// and loopback or private hosts. Off by default; for local development servers and tests only. */
  allowLocal?: boolean;
}

const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "mcp-doctor", version: "2.0.0" },
  },
};

/**
 * Finds the Bearer challenge in a WWW-Authenticate header (which may list
 * several schemes) and returns its parameters. Parameters of other schemes
 * are not mixed in.
 */
export function parseBearerChallenge(header: string | null): Record<string, string> | null {
  if (!header) return null;
  // Split on commas that are outside quoted strings (RFC 9110 §11.6.1).
  const items: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (quoted && ch === "\\") {
      cur += ch + (header[i + 1] ?? "");
      i++;
      continue;
    }
    if (ch === '"') quoted = !quoted;
    if (ch === "," && !quoted) {
      items.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  items.push(cur.trim());

  const param = /^([!#$%&'*+.^_`|~\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s"]+))$/;
  const bearers: Record<string, string>[] = [];
  let current: Record<string, string> | null = null;
  let inBearer = false;
  for (const item of items) {
    if (!item) continue;
    let rest = item;
    if (!param.test(item)) {
      // A new challenge: "scheme", "scheme token68" or "scheme name=value".
      const m = /^([!#$%&'*+.^_`|~\w-]+)(?:\s+(.*))?$/.exec(item);
      if (!m) continue;
      inBearer = m[1].toLowerCase() === "bearer";
      current = inBearer ? {} : null;
      if (current) bearers.push(current);
      rest = m[2] ?? "";
    }
    const p = param.exec(rest);
    if (p && inBearer && current) current[p[1].toLowerCase()] = p[2] !== undefined ? p[2].replace(/\\(.)/g, "$1") : p[3];
  }
  // Several Bearer challenges: prefer the one that names the resource metadata.
  return bearers.find((b) => b.resource_metadata) ?? bearers[0] ?? null;
}

/** RFC 9728 §3: the well-known URL is inserted between the host and the path. */
export function resourceMetadataUrl(resource: string): string {
  const u = new URL(resource);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  return `${u.origin}/.well-known/oauth-protected-resource${path}`;
}

/** RFC 8414 §3: same insertion rule for the authorization server's issuer. */
export function authServerMetadataUrls(issuer: string): string[] {
  const u = new URL(issuer);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  return [
    `${u.origin}/.well-known/oauth-authorization-server${path}`,
    `${u.origin}/.well-known/openid-configuration${path}`,
    ...(path ? [`${u.origin}${path}/.well-known/openid-configuration`] : []),
  ];
}

const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|0\.0\.0\.0)$/i;

const IPV6_GLOBAL = new BlockList();
IPV6_GLOBAL.addSubnet("2000::", 3, "ipv6");
const IPV6_NOT_PUBLIC = new BlockList();
for (const [net, bits] of [["2001:db8::", 32], ["2001::", 32], ["2001:2::", 48], ["2002::", 16], ["2001:10::", 28], ["2001:20::", 28], ["3fff::", 20], ["5f00::", 16]] as const)
  IPV6_NOT_PUBLIC.addSubnet(net, bits, "ipv6");

/** True for loopback, private, link-local, CGNAT, unique-local and unspecified addresses. */
export function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split(".").map(Number);
    const c = Number(ip.split(".")[2]);
    return (
      a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127) || // CGNAT
      (a === 198 && (b === 18 || b === 19)) || // benchmarking
      (a === 192 && b === 0 && (c === 0 || c === 2)) || // IETF, TEST-NET-1
      (a === 198 && b === 51 && c === 100) || // TEST-NET-2
      (a === 203 && b === 0 && c === 113) // TEST-NET-3
    );
  }
  if (isIP(ip) !== 6) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPrivateIp(mapped[1]);
  // Only global unicast (2000::/3) is public, minus the ranges inside it that
  // are documentation or can tunnel to IPv4 private space.
  return !IPV6_GLOBAL.check(ip, "ipv6") || IPV6_NOT_PUBLIC.check(ip, "ipv6");
}

/**
 * DNS lookup used for every connection the default fetch makes: it resolves
 * the name and fails if any address is private. Because the socket connects to
 * the address this function returns, the address that was checked is the one
 * dialed (no gap between check and connection), and TLS still verifies the
 * certificate against the host name.
 */
export function makePublicOnlyLookup(resolve: typeof dnsLookup = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
  resolve(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as LookupAddress[];
    const bad = list.find((a) => isPrivateIp(a.address));
    if (!list.length || bad) return callback(new Error(`${hostname} resolves to a private address`), "", 0);
    if ((options as { all?: boolean }).all) return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, list);
    callback(null, list[0].address, list[0].family);
  });
  };
}

const publicOnlyLookup = makePublicOnlyLookup();

/** A private agent: every socket it opens goes through publicOnlyLookup, and it shares none with other callers. */
const GUARDED_AGENT = new HttpsAgent({ keepAlive: false, lookup: publicOnlyLookup });

/** The default fetch: HTTPS only, private addresses refused at connect time, no redirects followed. */
async function guardedFetch(input: string, init: RequestInit = {}): Promise<Response> {
  const url = new URL(input);
  if (url.protocol !== "https:") throw new Error("only https is allowed");
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) && isPrivateIp(url.hostname.replace(/^\[|\]$/g, ""))) throw new Error(`${url.hostname} is a private address`);
  const headers: Record<string, string> = {};
  new Headers(init.headers).forEach((v, k) => (headers[k] = v));
  headers["accept-encoding"] = "identity";
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(url, { method: init.method ?? "GET", headers, agent: GUARDED_AGENT, lookup: publicOnlyLookup, signal: init.signal ?? undefined }, (res) => {
      const out = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) out.set(k, Array.isArray(v) ? v.join(", ") : v);
      const status = res.statusCode ?? 0;
      try {
        if (status < 200 || status > 599) throw new Error(`unexpected HTTP status ${status}`);
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) res.resume();
        resolve(new Response(nullBody ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers: out }));
      } catch (e) {
        res.destroy();
        reject(e);
      }
    });
    req.on("error", reject);
    req.end(typeof init.body === "string" ? init.body : undefined);
  });
}

/**
 * Every URL the checker fetches, including the ones the server's metadata
 * points to, must pass this: HTTPS and a public host name, unless allowLocal.
 * Discovery is driven by the remote server, so this keeps a hostile server
 * from steering the checker at internal addresses.
 */
function allowedUrl(value: unknown, allowLocal: boolean): boolean {
  if (typeof value !== "string") return false;
  try {
    const u = new URL(value);
    // Credentials in the URL would be sent as Basic auth and printed in reports.
    if (u.username || u.password) return false;
    if (allowLocal) return u.protocol === "https:" || u.protocol === "http:";
    if (u.protocol !== "https:") return false;
    const host = u.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
    return isIP(host) ? !isPrivateIp(host) : !PRIVATE_HOST.test(host);
  } catch {
    return false;
  }
}

/**
 * Values that could carry credentials are never echoed as written: a string
 * with "@" is printed only as a URL re-serialized with its username and
 * password cleared, and omitted when it is not a URL.
 */
function redact(text: string): string {
  if (!text.includes("@")) return text;
  try {
    const u = new URL(text);
    u.username = "";
    u.password = "";
    if ((u.protocol === "https:" || u.protocol === "http:") && u.host && !u.href.includes("@")) return u.href;
  } catch {
    // not a URL
  }
  return "(value omitted: it contains @ and is not a plain web URL)";
}

/** Shortens remote-controlled text and strips control and bidi characters before it is printed (CI logs). */
function clip(value: unknown): string {
  let text: string;
  if (typeof value === "string") text = value;
  else if (Array.isArray(value)) text = value.filter((v): v is string => typeof v === "string").map(redact).join(" ") || `array of ${value.length}`;
  else if (value === null || typeof value !== "object") text = String(value);
  else text = "object";
  const clean = redact(String(text)).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ");
  return clean.length > 160 ? `${clean.slice(0, 157)}...` : clean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The string entries of a metadata array; anything else is ignored. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** Reads at most MAX_BODY_BYTES of a response body. */
async function readCapped(res: Response): Promise<string | null> {
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function getJson(fetcher: Fetch, url: string, signal: () => AbortSignal): Promise<{ status: number; body: unknown }> {
  // Redirects are not followed: each hop would need the same URL policy, and
  // well-known metadata is expected at the exact URL.
  const res = await fetcher(url, { headers: { accept: "application/json" }, redirect: "manual", signal: signal() });
  let body: unknown = null;
  try {
    const text = await readCapped(res);
    body = text === null ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

export async function diagnose(rawServer: string, options: DoctorOptions = {}): Promise<Report> {
  const shown = clip(rawServer);
  const fetcher: Fetch = options.fetch ?? (options.allowLocal ? (i, init) => fetch(i, init) : guardedFetch);
  const timeoutMs = options.timeoutMs ?? 15_000;
  const deadline = AbortSignal.timeout(options.totalTimeoutMs ?? 60_000);
  const signal = () => AbortSignal.any([AbortSignal.timeout(timeoutMs), deadline]);
  const allowLocal = options.allowLocal ?? false;
  const isHttps = (v: unknown) => allowedUrl(v, allowLocal);
  const checks: Check[] = [];
  const add = (id: string, status: Status, title: string, detail?: string) => checks.push({ id, status, title, detail });
  const done = (): Report => ({ server: shown, checks, ok: checks.every((c) => c.status !== "fail") });

  if (/#/.test(rawServer)) {
    add("url", "fail", "Server URL has no fragment", "RFC 9728 resource identifiers cannot contain a fragment");
    return done();
  }
  if (!isHttps(rawServer)) {
    add("url", "fail", "Server URL is HTTPS on a public host", `${clip(rawServer)} is not allowed; use --allow-local for a development server`);
    return done();
  }
  // Compared and derived in normalized form, so "HOST:443" and "host" are the same server.
  const server = new URL(rawServer).href;

  // 1. Unauthenticated initialize → 401 + WWW-Authenticate
  let challenge: Record<string, string> | null = null;
  try {
    const res = await fetcher(server, {
      method: "POST",
      // An Origin makes servers that only send CORS headers to browsers show them.
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", origin: "https://mcp-doctor.invalid" },
      body: JSON.stringify(INITIALIZE),
      redirect: "manual",
      signal: signal(),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status >= 300 && res.status < 400) {
      const to = res.headers.get("location");
      add("redirect", "fail", "Answers at its own URL", `redirected${to ? ` to ${clip(to)}` : ""}; MCP clients and this checker do not follow redirects here`);
      return done();
    }
    if (res.status === 401) add("unauthorized", "pass", "Rejects a request without a token with 401");
    else add("unauthorized", "fail", "Rejects a request without a token with 401", `got HTTP ${res.status}`);

    challenge = parseBearerChallenge(res.headers.get("www-authenticate"));
    if (!challenge) add("challenge", "fail", "Sends a WWW-Authenticate: Bearer challenge", "header missing or not Bearer");
    else if (!challenge.resource_metadata) add("challenge", "fail", "Challenge points at the resource metadata", "no resource_metadata parameter (required by the MCP authorization spec)");
    else add("challenge", "pass", "Challenge points at the resource metadata", clip(challenge.resource_metadata));

    const exposed = (res.headers.get("access-control-expose-headers") ?? "").toLowerCase();
    const exposedList = exposed.split(",").map((h) => h.trim());
    if (exposedList.includes("www-authenticate") || exposedList.includes("*")) add("cors", "pass", "Lists WWW-Authenticate in Access-Control-Expose-Headers");
    else add("cors", "warn", "Lists WWW-Authenticate in Access-Control-Expose-Headers", "browser-based clients may not see the challenge (preflight is not checked)");
  } catch (e) {
    add("unauthorized", "fail", "Server answers", clip(e instanceof Error ? e.message : String(e)));
    return done();
  }

  // 2. Protected resource metadata (RFC 9728)
  const prmUrl = challenge?.resource_metadata ?? resourceMetadataUrl(server);
  if (!isHttps(prmUrl)) {
    add("resource-metadata", "fail", "Resource metadata URL is HTTPS on a public host", clip(prmUrl));
    return done();
  }
  const prm = await getJson(fetcher, prmUrl, signal).catch((e) => ({ status: 0, body: String(e) }));
  if (prm.status !== 200 || !isObject(prm.body)) {
    add("resource-metadata", "fail", "Publishes protected-resource metadata (RFC 9728)", `HTTP ${prm.status} at ${clip(prmUrl)}`);
    return done();
  }
  const prmBody = prm.body;
  add("resource-metadata", "pass", "Publishes protected-resource metadata (RFC 9728)", clip(prmUrl));

  // RFC 9728 §3.3: the resource value must be identical to the server's identifier.
  const normalized = (v: unknown) => {
    try {
      return typeof v === "string" ? new URL(v).href : null;
    } catch {
      return null;
    }
  };
  if (normalized(prmBody.resource) === server) add("resource-match", "pass", "Metadata `resource` is exactly this server");
  else if (typeof prmBody.resource === "string" && prmBody.resource.replace(/\/$/, "") === server.replace(/\/$/, ""))
    add("resource-match", "fail", "Metadata `resource` is exactly this server", `differs by a trailing slash, which clients treat as another resource: ${clip(prmBody.resource)}`);
  else add("resource-match", "fail", "Metadata `resource` is exactly this server", `resource is ${clip(prmBody.resource)}`);

  // RFC 8414 §2: an issuer has no query or fragment; such entries are skipped.
  const listed = strings(prmBody.authorization_servers);
  const valid = listed.filter((v) => isHttps(v) && !/[?#]/.test(v));
  const servers = valid.slice(0, MAX_AUTH_SERVERS);
  if (!servers.length) {
    add("auth-servers", "fail", "Names an HTTPS authorization server", "authorization_servers is empty, not HTTPS, or has a query or fragment");
    return done();
  }
  add("auth-servers", "pass", "Names an HTTPS authorization server", clip(servers.join(" ")));
  const skipped = listed.filter((v) => !valid.includes(v));
  if (skipped.length) add("auth-servers-skipped", "warn", "Every listed authorization server is a valid HTTPS issuer", `skipped ${skipped.length}: ${clip(skipped)}`);
  if (valid.length > MAX_AUTH_SERVERS) add("auth-servers-limit", "warn", "Lists a checkable number of authorization servers", `only the first ${MAX_AUTH_SERVERS} of ${valid.length} were checked`);

  const scopes = strings(prmBody.scopes_supported);
  if (scopes.length) add("scopes", "pass", "Lists the scopes it accepts", clip(scopes.join(" ")));
  else add("scopes", "warn", "Lists the scopes it accepts", "scopes_supported is missing");

  // 3. Authorization server metadata (RFC 8414). Every listed server (up to
  // MAX_AUTH_SERVERS) whose metadata has the exact issuer is a candidate; the
  // first that supports PKCE S256 and the `code` response type is checked,
  // otherwise the first candidate.
  const candidates: Array<{ body: Record<string, unknown>; url: string; issuer: string }> = [];
  let mismatch = "";
  for (const candidate of servers) {
    for (const url of authServerMetadataUrls(candidate)) {
      const r = await getJson(fetcher, url, signal).catch(() => ({ status: 0, body: null }));
      if (r.status !== 200 || !isObject(r.body)) continue;
      // RFC 8414 §3.3: the issuer must be identical to the one the URL was built from.
      if (r.body.issuer !== candidate) {
        mismatch ||= `${clip(url)} says issuer ${clip(r.body.issuer)}`;
        continue;
      }
      candidates.push({ body: r.body, url, issuer: candidate });
      break;
    }
  }
  const noFragment = (v: unknown) => isHttps(v) && !String(v).includes("#");
  const usable = (b: Record<string, unknown>) =>
    strings(b.code_challenge_methods_supported).includes("S256") &&
    strings(b.response_types_supported).includes("code") &&
    (b.grant_types_supported === undefined || strings(b.grant_types_supported).includes("authorization_code")) &&
    noFragment(b.authorization_endpoint) &&
    noFragment(b.token_endpoint);
  const chosen = candidates.find((c) => usable(c.body)) ?? candidates[0];
  const asBody = chosen?.body ?? null;
  const asUrl = chosen?.url ?? "";
  const issuer = chosen?.issuer ?? "";
  if (!asBody) {
    if (mismatch) add("issuer", "fail", "Metadata `issuer` is exactly the authorization server", mismatch);
    else add("as-metadata", "fail", "Authorization server publishes metadata (RFC 8414)", `none of the well-known URLs answered for ${clip(servers.join(" "))}`);
    return done();
  }
  add("as-metadata", "pass", "Authorization server publishes metadata (RFC 8414)", clip(asUrl));
  add("issuer", "pass", "Metadata `issuer` is exactly the authorization server", clip(issuer));

  const responseTypes = strings(asBody.response_types_supported);
  if (responseTypes.includes("code")) add("response-type", "pass", "Supports the `code` response type");
  else add("response-type", "fail", "Supports the `code` response type", `response_types_supported: ${clip(asBody.response_types_supported)}`);

  for (const key of ["authorization_endpoint", "token_endpoint"] as const) {
    if (noFragment(asBody[key])) add(key, "pass", `Has an HTTPS ${key.replace("_", " ")}`);
    else add(key, "fail", `Has an HTTPS ${key.replace("_", " ")}`, clip(asBody[key]));
  }

  const pkce = strings(asBody.code_challenge_methods_supported);
  if (pkce.includes("S256")) add("pkce", "pass", "Supports PKCE with S256");
  else add("pkce", "fail", "Supports PKCE with S256", `code_challenge_methods_supported: ${clip(pkce)}`);

  // RFC 8414 §2: when omitted, the default is ["authorization_code", "implicit"].
  const grants = asBody.grant_types_supported === undefined ? ["authorization_code", "implicit"] : strings(asBody.grant_types_supported);
  if (grants.includes("authorization_code")) add("grant", "pass", "Supports the authorization-code grant");
  else add("grant", "fail", "Supports the authorization-code grant", clip(grants));
  if (grants.includes("refresh_token")) add("refresh", "pass", "Issues refresh tokens");
  else add("refresh", "warn", "Issues refresh tokens", "users will have to reconnect when the access token expires");

  // MCP 2025-11-25: client ID metadata documents are the preferred way; dynamic registration is the fallback.
  const dcrTitle = "Lets clients register themselves (client ID metadata documents or RFC 7591)";
  if (asBody.client_id_metadata_document_supported === true) add("dcr", "pass", dcrTitle, "client ID metadata documents");
  else if (isHttps(asBody.registration_endpoint)) add("dcr", "pass", dcrTitle, "dynamic client registration");
  else add("dcr", "warn", dcrTitle, "clients must be registered by hand");

  const authMethods = asBody.token_endpoint_auth_methods_supported === undefined ? ["client_secret_basic"] : strings(asBody.token_endpoint_auth_methods_supported);
  if (authMethods.includes("none")) add("public-clients", "pass", "Accepts public clients (no client secret)");
  else add("public-clients", "warn", "Accepts public clients (no client secret)", `token_endpoint_auth_methods_supported: ${clip(authMethods)}`);

  if (isHttps(asBody.revocation_endpoint)) add("revocation", "pass", "Lets clients revoke tokens (RFC 7009)");
  else add("revocation", "warn", "Lets clients revoke tokens (RFC 7009)", "no revocation_endpoint");

  return done();
}

export function formatReport(report: Report): string {
  const mark: Record<Status, string> = { pass: "PASS", warn: "WARN", fail: "FAIL" };
  const lines = [`MCP OAuth check for ${clip(report.server)}`, ""];
  for (const c of report.checks) lines.push(`${mark[c.status]}  ${c.title}${c.detail ? `  (${c.detail})` : ""}`);
  const count = (s: Status) => report.checks.filter((c) => c.status === s).length;
  lines.push("", `${count("pass")} passed, ${count("warn")} warnings, ${count("fail")} failed`);
  return lines.join("\n");
}
