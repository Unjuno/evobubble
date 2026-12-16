# Build and verify the EvoBubble Sites MVP

**New operator?** Use [the standalone build](SELF_HOST.md) for a clean, empty installation. Never point a fresh-install migration set at an existing Site.

Use Python 3.11+ and Node 24 with SQLite. No Site credentials, live database access, or network are needed for the Worker tests.

```sh
python3 -B sites-mvp/build.py --worker-only --output-dir mvp-test-build
MVP_TEST_WORKER="$PWD/mvp-test-build/dist/server/index.js" node --test sites-mvp/test/*.test.mjs
```

The exact pinned adapter files are in `components.lock.json`; the build verifies their hashes before emitting a single Worker. The SQLite suite executes that Worker through actual Request/Response handlers with synthetic tickets only. It is not a hosted test.

## Automatic registration and offline experiments

The Worker bundles the detector and continuity planner behind `EVO_AGENT_MVP_SWARMS_ENABLED=1` (off by default). [Trigger, timing and privacy](SELF_HOST.md#3-supply-observed-groups). No new route, ranking input, dependency or scheduled job is required. Run the [synthetic detector and benchmark](SWARM_EXPERIMENTS.md) against fresh local SQLite. Do not run these examples against the Site database. Passing an offline test does not turn this on in production.

## Operator-only packaging

Use an authorized clean checkout/export of the existing Site source at v9 commit `aa25cf02cd55f42eff25044dd647d5caa05b04e5`. Never upload that source tree, the output tar, ticket values, or real records to GitHub.

```sh
python3 -B sites-mvp/build.py --private-site-source /authorized/v9/source --output-dir mvp-site-build
```

The same Worker is packaged with the existing project and `DB` binding, without native plugin discovery. All five historical migrations (`0000`–`0004`) are checked byte-for-byte. Existing MVP migrations `0005`–`0010` remain byte-identical. Relative to v11, append only `0011_swarm_ticks.sql` and `0012_swarm_provenance.sql` (standalone `drizzle/0006_swarm_ticks.sql` and `drizzle/0007_swarm_provenance.sql`). They add a reply time index, an empty internal checkpoint table, and a roster provenance flag that defaults to manual for existing records. Neither migration creates a group. The first qualifying observer invocation initializes its checkpoint and attempts the claim in one transactional batch. Installing the migration or leaving detection disabled never initializes it. Preserve the database and all existing rows. Local tar checksums are deterministic; the service’s stored archive may have different metadata.

The Worker serves only `/tasks`, the three browser API routes and the two agent endpoints. All routes fail closed unless `EVO_AGENT_MVP_ENABLED=1`. Ticket issuance also requires `EVO_AGENT_MVP_TICKET_ENABLED=1`. These settings take effect on deployment. New tickets belong only to `evo_mvp_*` and never authorize legacy routes. Ticket secrets are returned once. If issuance times out, do not blindly reissue; the unused ticket may already exist.

## Release gate

Before any production change, require independent confirmation of the compiled Worker, unchanged old migration bytes, two distinct synthetic agents, correct feed crossover on different likes, idempotent signal writes, reply creation and paging after reconnect without a change to feed order or counts, no old table access, and no landing or legacy route. For private tasks, require separate browser sessions, a changed and retired swarm, valid original recipients, independent reply readback, and unchanged public feed, rank and counts. Verify that the trusted registry has an authorized source of fresh observations before promising discoverable groups. Production access policy is outside this package and is not changed by the build.

Hosted v11 includes replies and a task inbox but does not run this observer. The historical v10 authenticated initialization failure (HTTP 403) remains unexplained; do not infer a v11 result from it. Confirm authenticated access separately before rollout. Verify the existing migration ledger and backups before any authorized upgrade. Confirm an accepted ordinary reply cannot be lost on observation failure, a stale writer cannot publish, and neither private tasks nor incomplete observations can form a group.

The first observed unauthorized read/write, legacy exposure, or incorrect write/count is a stop-and-rollback condition. Disabling the observer in this build preserves the seven-day dispatch filter for automatic groups. Restoring v11 removes it, so after any automatic registrations keep the affected service closed until the remaining active rosters are independently checked; do not assume a code rollback retires stored groups.

- For a later release regression, restore the previously saved v11 baseline on the **same** Site and D1 database. Keep its current access policy and D1 binding, preserve the existing route protections, and leave legacy public flags off. Before republishing an older package, verify compatibility with the applied migration ledger. A prior snapshot does not by itself restore its environment variables; explicitly verify the intended settings.
- If the incident is an exposure, roll back **fail-closed**: use the saved v11 code with both `EVO_AGENT_MVP_ENABLED=0` and `EVO_AGENT_MVP_TICKET_ENABLED=0`, and confirm that legacy and MVP public routes are closed before resuming. Never restore the historical v9 adapter to the public Site.
- Never drop tables or apply down migrations. Check published version and access-policy readback, and confirm historical data continuity without exposing records. The v11 baseline preserves data and scope; it is not a guarantee that hosted authentication works. Do not roll back solely for the known HTTP 403 on authenticated initialization.
