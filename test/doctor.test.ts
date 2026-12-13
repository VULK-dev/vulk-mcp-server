import { test } from "node:test";
import assert from "node:assert/strict";
import { diagnose, isPrivateIp, parseBearerChallenge, resourceMetadataUrl, authServerMetadataUrls, type Report } from "../src/doctor.js";
import { startFixture, type FixtureOptions } from "./fixture.js";

const statusOf = (r: Report, id: string) => r.checks.find((c) => c.id === id)?.status;

async function run(opts: FixtureOptions = {}) {
  const f = await startFixture(opts);
  try {
    return await diagnose(f.url, { timeoutMs: 5_000, allowLocal: true });
  } finally {
    await f.close();
  }
}

test("a conformant server passes every check", async () => {
  const r = await run();
  assert.equal(r.ok, true);
  assert.deepEqual(r.checks.filter((c) => c.status !== "pass"), []);
});

const breaks: Array<[string, FixtureOptions, string, "fail" | "warn"]> = [
  ["accepts a request without a token", { unauthorizedStatus: 200 }, "unauthorized", "fail"],
  ["sends no challenge", { challenge: null }, "challenge", "fail"],
  ["sends a challenge without resource_metadata", { challenge: 'Bearer realm="mcp"' }, "challenge", "fail"],
  ["redirects the request elsewhere", { redirect: true }, "redirect", "fail"],
  ["lacks the code response type", { responseTypes: ["token"] }, "response-type", "fail"],
  ["adds a trailing slash to its resource", { resource: (b) => `${b}/mcp/` }, "resource-match", "fail"],
  ["hides WWW-Authenticate from browsers", { exposeHeaders: "Mcp-Session-Id" }, "cors", "warn"],
  ["names another resource in its metadata", { resource: (b) => `${b}/other` }, "resource-match", "fail"],
  ["lacks PKCE S256", { pkce: ["plain"] }, "pkce", "fail"],
  ["lacks dynamic registration", { registration: false }, "dcr", "warn"],
  ["lacks the authorization-code grant", { grants: ["client_credentials"] }, "grant", "fail"],
  ["issues no refresh tokens", { grants: ["authorization_code"] }, "refresh", "warn"],
  ["reports another issuer", { issuer: () => "https://evil.example" }, "issuer", "fail"],
];

for (const [name, opts, id, expected] of breaks) {
  test(`detects a server that ${name}`, async () => {
    const r = await run(opts);
    assert.equal(statusOf(r, id), expected);
    assert.equal(r.ok, expected !== "fail");
  });
}

for (const url of ["https://user:pw@example.com/mcp", "http://example.com/mcp", "https://localhost/mcp", "https://10.0.0.5/mcp", "https://169.254.169.254/mcp", "https://[::1]/mcp", "https://db.internal/mcp"]) {
  test(`refuses ${url} unless local servers are allowed`, async () => {
    let fetched = false;
    const r = await diagnose(url, { fetch: async () => { fetched = true; return new Response(null, { status: 401 }); } });
    assert.equal(r.ok, false);
    assert.equal(statusOf(r, "url"), "fail");
    assert.equal(fetched, false);
  });
}

test("does not follow metadata to a private address", async () => {
  const f = await startFixture({ challenge: 'Bearer resource_metadata="https://10.0.0.5/.well-known/oauth-protected-resource"' });
  try {
    const urls: string[] = [];
    const r = await diagnose("https://mcp.example.com/mcp", {
      fetch: async (u, init) => { urls.push(u); return fetch(f.url, init); },
    });
    assert.equal(statusOf(r, "resource-metadata"), "fail");
    assert.deepEqual(urls, ["https://mcp.example.com/mcp"]);
  } finally {
    await f.close();
  }
});

test("parses Bearer challenges, quoted and bare", () => {
  assert.deepEqual(parseBearerChallenge('Bearer resource_metadata="https://a/b", scope=x'), { resource_metadata: "https://a/b", scope: "x" });
  assert.equal(parseBearerChallenge("Basic realm=x"), null);
  assert.equal(parseBearerChallenge(null), null);
  assert.deepEqual(parseBearerChallenge('Basic realm="x", Bearer resource_metadata="https://m"'), { resource_metadata: "https://m" });
  assert.deepEqual(parseBearerChallenge('Bearer realm="a", DPoP algs="ES256"'), { realm: "a" });
  assert.deepEqual(parseBearerChallenge('Negotiate abc==, Bearer resource_metadata="https://m"'), { resource_metadata: "https://m" });
  assert.deepEqual(parseBearerChallenge('Negotiate a/b+c==, Bearer resource_metadata="https://m"'), { resource_metadata: "https://m" });
  assert.deepEqual(parseBearerChallenge('Bearer error="invalid_token", error_description="a, b"'), { error: "invalid_token", error_description: "a, b" });
  assert.deepEqual(parseBearerChallenge('Bearer a="1", Bearer b="2"'), { a: "1" });
  assert.deepEqual(parseBearerChallenge('Bearer error="x", Bearer resource_metadata="https://m"'), { resource_metadata: "https://m" });
});

test("builds well-known URLs by inserting before the path", () => {
  assert.equal(resourceMetadataUrl("https://app.vulk.dev/mcp"), "https://app.vulk.dev/.well-known/oauth-protected-resource/mcp");
  assert.equal(resourceMetadataUrl("https://x.dev/"), "https://x.dev/.well-known/oauth-protected-resource");
  assert.deepEqual(authServerMetadataUrls("https://app.vulk.dev").slice(0, 1), ["https://app.vulk.dev/.well-known/oauth-authorization-server"]);
});

test("classifies private and public addresses", () => {
  for (const ip of ["198.18.0.1", "192.0.2.1", "203.0.113.9", "64:ff9b::a00:1", "2001:db8::1", "fec0::1", "2002:a00:1::1", "100::1", "2001:2::1", "3fff::1", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:10.0.0.1"]) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ["1.1.1.1", "104.16.0.1", "2606:4700::1111"]) assert.equal(isPrivateIp(ip), false, ip);
});

test("survives malformed metadata arrays", async () => {
  const f = await startFixture({ scopes: [{ toString: null }, "projects.read"] as unknown as string[] });
  try {
    const r = await diagnose(f.url, { allowLocal: true, timeoutMs: 5_000 });
    assert.equal(statusOf(r, "scopes"), "pass");
  } finally {
    await f.close();
  }
});

test("prefers an authorization server that supports PKCE S256", async () => {
  const f = await startFixture({ extraAuthServerFirst: true });
  try {
    const r = await diagnose(f.url, { allowLocal: true, timeoutMs: 5_000 });
    assert.equal(statusOf(r, "pkce"), "pass");
    assert.equal(r.ok, true);
  } finally {
    await f.close();
  }
});

test("refuses an oversized metadata document", async () => {
  const f = await startFixture({ hugeMetadata: true });
  try {
    const r = await diagnose(f.url, { allowLocal: true, timeoutMs: 5_000 });
    assert.equal(statusOf(r, "resource-metadata"), "fail");
  } finally {
    await f.close();
  }
});

test("accepts a public IPv6 literal and refuses a private one", async () => {
  let fetched = 0;
  const fake = async () => { fetched++; return new Response(null, { status: 500 }); };
  const pub = await diagnose("https://[2606:4700::1111]/mcp", { fetch: fake });
  assert.notEqual(statusOf(pub, "url"), "fail");
  assert.ok(fetched >= 1);
  const priv = await diagnose("https://[fd00::1]/mcp");
  assert.equal(priv.ok, false);
});

for (const url of ["https://user:secretpw@example.com/mcp", "https:user:secretpw@example.com/mcp", "https://a b@c:secretpw@example.com/mcp", "ht tp://u:secretpw@x", "https:\\\\user:secretpw@example.com/mcp"]) {
  test(`never prints credentials from ${url.replace("secretpw", "…")}`, async () => {
    const r = await diagnose(url);
    assert.doesNotMatch(JSON.stringify(r), /secretpw/);
  });
}

test("refuses a server URL with a fragment", async () => {
  const r = await diagnose("https://example.com/mcp#x", { fetch: async () => new Response(null, { status: 401 }) });
  assert.equal(r.ok, false);
  assert.equal(statusOf(r, "url"), "fail");
});

test("never prints credentials hidden in opaque values or lists", async () => {
  const f = await startFixture({ scopes: ["https://ok.example/a", "mailto:u:secretpw@x", "https://x.example/?next=https://u:secretpw@y"] });
  try {
    const r = await diagnose(f.url, { allowLocal: true, timeoutMs: 5_000 });
    assert.doesNotMatch(JSON.stringify(r), /secretpw/);
  } finally {
    await f.close();
  }
});
