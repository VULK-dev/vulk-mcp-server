import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const json = (p: string) => JSON.parse(read(p));

const contract = json("tools.json");
const pkg = json("package.json");

test("the README tool table is exactly the published contract", () => {
  const rows = [...read("README.md").matchAll(/^\| `([a-z_]+)` \| (`[a-z.]+`|none) \|/gm)].map((m) => ({
    name: m[1],
    scope: m[2] === "none" ? null : m[2].slice(1, -1),
  }));
  assert.deepEqual(rows, contract.tools.map((t: { name: string; scope: string | null }) => ({ name: t.name, scope: t.scope })));
});

test("every write tool needs projects.write", () => {
  for (const t of contract.tools) assert.equal(t.writes, t.scope === "projects.write", t.name);
});

test("every manifest points at the same server and version", () => {
  const server = json("server.json");
  const gemini = json("gemini-extension.json");
  const cursor = json(".cursor-plugin/plugin.json");
  const mcp = json("mcp.json");
  assert.equal(server.remotes[0].url, contract.server);
  assert.equal(gemini.mcpServers.vulk.httpUrl, contract.server);
  assert.equal(mcp.mcpServers.vulk.url, contract.server);
  for (const v of [server.version, gemini.version, cursor.version]) assert.equal(v, pkg.version);
  assert.equal(server.name, pkg.mcpName);
});

test("nothing points at a personal account or the retired API-key flow", () => {
  const files = ["README.md", "package.json", "server.json", "gemini-extension.json", ".cursor-plugin/plugin.json", "mcp.json"];
  for (const f of files) {
    const text = read(f);
    assert.doesNotMatch(text, /@gmail\.com|github\.com\/(?!VULK-dev\b|modelcontextprotocol\b)[\w-]+\/|VULK_API_KEY=|api-keys/i, f);
  }
});
