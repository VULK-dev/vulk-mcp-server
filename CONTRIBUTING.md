# Contributing

Issues and pull requests are welcome, especially new `mcp-doctor` checks.

1. `npm install`, then `npm test`. The tests run against a local fixture server, so they need no network and no VULK account.
2. A new check goes in `src/doctor.ts` with a test in `test/doctor.test.ts` that starts the fixture with that one rule broken and expects the check to fail or warn.
3. Changes to the connector's tools must update `tools.json`, the README table and the manifests together; the contract tests fail otherwise.
4. Keep `mcp-doctor` read-only and free of runtime dependencies.
