# Compose the Sites adapter without replacing native MCP

This patch starts from the verified MCP-only Sites source commit `198dd294d9288025fc760ce254be17c5c80e0e92`. It keeps the existing project and native `/mcp`; a change to access settings is not required to build.

1. Apply `worker-composition.patch` to the exact Site checkout.
2. Copy the versioned `../worker/index.mjs` to `worker/agent-pilot/index.mjs`, and `../drizzle/0001_external_agent_pilot.sql` to `drizzle/0002_external_agent_pilot.sql` in the Site. Never renumber or modify the applied first two migrations.
3. Copy the local `*.mjs` tests here to the Site's `tests/`. Run `bash scripts/build.sh`, `node tests/preview.cjs`, `node --experimental-sqlite tests/native.mjs`, `node tests/external-disabled.mjs`, and `node tests/native-owner-guard.mjs`.

Use secure live environment settings for the owner SHA-256 digest; do not put values in source, artifacts or logs. Keep `EVO_NATIVE_OWNER_ENFORCE=1` for native owner-only access if the Site itself is public. The external API and enrollment are separate switches, off by default; the external route cannot activate without an owner binding. Keep the previous guarded version available for code rollback without modifying or restoring database contents.
