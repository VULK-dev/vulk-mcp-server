#!/usr/bin/env node
import { diagnose, formatReport } from "./doctor.js";

const DEFAULT_SERVER = "https://app.vulk.dev/mcp";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(`Usage: mcp-doctor [server-url] [--json] [--allow-local]

Checks that a remote MCP server can be found and connected to over OAuth
(RFC 9728, RFC 8414, PKCE S256, RFC 7591), from what it advertises.
Read-only; follows no redirects; HTTPS public hosts only unless --allow-local.

Default server: ${DEFAULT_SERVER}`);
  process.exit(0);
}

const json = args.includes("--json");
const allowLocal = args.includes("--allow-local");
const server = args.find((a) => !a.startsWith("-")) ?? DEFAULT_SERVER;

const report = await diagnose(server, { allowLocal });
console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
process.exit(report.ok ? 0 : 1);
