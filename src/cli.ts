#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { diagnose, formatReport } from "./doctor.js";

const USAGE = `Usage: mcp-doctor <server-url> [--json] [--allow-local] [--timeout <seconds>]
       mcp-doctor --version

Checks that a remote MCP server can be found and connected to over OAuth
(RFC 9728, RFC 8414, PKCE S256, client registration), from what it advertises.
Read-only; follows no redirects; HTTPS public hosts only unless --allow-local.

Exit codes: 0 all required checks pass, 1 a required check fails, 2 usage error.`;

function usage(message: string): never {
  console.error(`mcp-doctor: ${message}\n\n${USAGE}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let json = false;
let allowLocal = false;
let timeoutMs: number | undefined;
let server: string | undefined;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--help" || a === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else if (a === "--version" || a === "-v") {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    console.log(pkg.version);
    process.exit(0);
  } else if (a === "--json") json = true;
  else if (a === "--allow-local") allowLocal = true;
  else if (a === "--timeout") {
    const seconds = Number(args[++i]);
    if (!Number.isFinite(seconds) || seconds <= 0) usage("--timeout needs a positive number of seconds");
    timeoutMs = seconds * 1000;
  } else if (a.startsWith("-")) usage(`unknown option ${a}`);
  else if (server) usage("only one server URL is accepted");
  else server = a;
}
if (!server) usage("a server URL is required");

const report = await diagnose(server, { allowLocal, timeoutMs, totalTimeoutMs: timeoutMs ? timeoutMs * 4 : undefined });
console.log(json ? JSON.stringify(report, null, 2) : formatReport(report));
process.exit(report.ok ? 0 : 1);
