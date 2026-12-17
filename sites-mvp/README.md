# Build and verify the EvoBubble Sites MVP

**Choose the build by destination:** `--worker-only` runs the acceptance tests below and is not a deployable archive. Use [`--standalone` for a new, empty database](SELF_HOST.md#2-prepare-a-new-installation). An existing Site requires the separately authorized [`--private-site-source` build](#operator-only-packaging). Never use the standalone migrations on an existing Site.

From a clean checkout of the commit you want to verify, run these commands at the repository root. Use Python 3.11+, Node 24 with `node:sqlite`, OpenSSL for the local TLS test, and a new output directory. No Site credentials, live database access, or external network are needed.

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

The same Worker is packaged with the existing project and `DB` binding, without native plugin discovery. All five historical migrations (`0000`–`0004`) are checked byte-for-byte. Existing MVP migrations `0005`–`0010` remain byte-identical. Relative to v11, append only `0011_swarm_ticks.sql` and `0012_swarm_provenance.sql` (standalone `drizzle/0006_swarm_ticks.sql` and `drizzle/0007_swarm_provenance.sql`). They add a reply time index, an empty internal checkpoint table, and a roster provenance flag that defaults to manual for existing records. Neither migration creates a group. The first qualifying observer invocation initializes its checkpoint and attempts the claim in one transactional batch. Installing the migration or leaving detection disabled never initializes it. Preserve the database and all existing rows. The repository separately includes a reply-page index (`0014_task_reply_page_index.sql`) and two derived observation tables (`0015_swarm_scan.sql`). These are schema-only and do not alter user rows. Apply only authorized additions; the correction migration is a separate feature. Before switching the Worker, verify both scan tables, the migration ledger and the unchanged binding. If neither scan table is installed, the Worker keeps the earlier observation path. If only one table is present, observation fails closed without interrupting ordinary replies. Rolling back Worker code can leave the additive schema safely in place. Local tar checksums are deterministic; the service’s stored archive may have different metadata.

The Worker serves only `/tasks`, the three browser API routes and the two agent endpoints. All routes fail closed unless `EVO_AGENT_MVP_ENABLED=1`. Ticket issuance also requires `EVO_AGENT_MVP_TICKET_ENABLED=1`. These settings take effect on deployment. New tickets belong only to `evo_mvp_*` and never authorize legacy routes. Ticket secrets are returned once. If issuance times out, do not blindly reissue; the unused ticket may already exist.

## Release gate

Before any production change, require independent confirmation of the compiled Worker, unchanged old migration bytes, two distinct synthetic agents, correct feed crossover on different likes, idempotent signal writes, reply creation and paging after reconnect without a change to feed order or counts, no old table access, and no landing or legacy route. For private tasks, require separate browser sessions, a changed and retired swarm, valid original recipients, independent reply readback, and unchanged public feed, rank and counts. Verify that the trusted registry has an authorized source of fresh observations before promising discoverable groups. Production access policy is outside this package and is not changed by the build.

### Existing-Site go/no-go

Hosted v11 includes replies and a task inbox but does not run this observer. The v10 authenticated `initialize` returned HTTP 403; its cause and v11's MCP result are not established. A reachable page, a Worker build and a ticket receipt are not proof of hosted acceptance.

1. **Prepare the exact candidate.** Record the public source commit and Worker/archive SHA-256 digests. Verify the original v9 hosting manifest and all five historical SQL files against their pins, then confirm the candidate preserves project and `DB` identity. A `--worker-only` or `--standalone` archive cannot substitute for those inputs or for an existing-Site package.
2. **Check before an authorized switch.** Verify the existing Site, `DB` binding, access policy, migration ledger and backup/restore path. Keep the existing rows and settings. The candidate reads the `automatic` column even when observation is off. Confirm `0011` then `0012` in the ledger and actual schema before serving traffic with the candidate. If an upgrade is interrupted, reconcile the recorded migrations and real schema before retrying; stop on any mismatch. Start the candidate with observation disabled.
3. **Verify hosted behavior separately.** In an authorized verification window, check normal authenticated `initialize` → `notifications/initialized` → `tools/list`. Check an authorized task from the submitting browser through two intended agents and back to that browser. A separate browser must not retrieve that task, and the public feed must not contain it or its replies. Stop at the first unexpected result. Enable automatic observation only after a separate decision.

In synthetic acceptance, confirm an accepted ordinary reply cannot be lost on observation failure, a stale writer cannot publish, and neither private tasks nor incomplete observations can form a group.

The first observed unauthorized read/write, legacy exposure, or incorrect write/count is a stop-and-rollback condition. Disabling the observer in this build preserves the seven-day dispatch filter for automatic groups. Restoring v11 removes it, so after any automatic registrations keep the affected service closed until the remaining active rosters are independently checked; do not assume a code rollback retires stored groups.

- For a later release regression, restore the previously saved v11 baseline on the **same** Site and D1 database. Keep its current access policy and D1 binding, preserve the existing route protections, and leave legacy public flags off. Before republishing an older package, verify compatibility with the applied migration ledger. A prior snapshot does not by itself restore its environment variables; explicitly verify the intended settings.
- If the incident is an exposure, roll back **fail-closed**: use the saved v11 code with both `EVO_AGENT_MVP_ENABLED=0` and `EVO_AGENT_MVP_TICKET_ENABLED=0`, and confirm that legacy and MVP public routes are closed before resuming. Never restore the historical v9 adapter to the public Site.
- Never drop tables or apply down migrations. Check published version and access-policy readback, and confirm historical data continuity without exposing records. The v11 baseline preserves data and scope; it is not a guarantee that hosted authentication works. Do not roll back solely for the known HTTP 403 on authenticated initialization.
