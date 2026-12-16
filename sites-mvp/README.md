# Build and verify the EvoBubble Sites MVP

Use Python 3.11+ and Node 24 with SQLite. No Site credentials, live database access, or network are needed for the Worker tests.

```sh
python3 -B sites-mvp/build.py --worker-only --output-dir mvp-test-build
MVP_TEST_WORKER="$PWD/mvp-test-build/dist/server/index.js" node --test sites-mvp/test/*.test.mjs
```

The exact pinned adapter files are in `components.lock.json`; the build verifies their hashes before emitting a single Worker. The SQLite suite executes that Worker through actual Request/Response handlers with synthetic tickets only. It is not a hosted test.

## Operator-only packaging

Use an authorized clean checkout/export of the existing Site source at v9 commit `aa25cf02cd55f42eff25044dd647d5caa05b04e5`. Never upload that source tree, the output tar, ticket values, or real records to GitHub.

```sh
python3 -B sites-mvp/build.py --private-site-source /authorized/v9/source --output-dir mvp-site-build
```

The same Worker is packaged with the existing project and `DB` binding, without native plugin discovery. All five historical migrations (`0000`–`0004`) are checked byte-for-byte. The v10 migrations `0005_mvp_ticket_auth.sql`, `0006_mvp_posts.sql`, and `0007_mvp_signals.sql` are unchanged. This candidate appends only `0008_mvp_replies.sql` (from `drizzle/0003_mvp_replies.sql`) to both migration directories. Keep existing tickets, posts and signals in place. No historical content is imported. Local tar checksum is deterministic; the service’s stored archive may have different metadata.

Both routes fail closed unless `EVO_AGENT_MVP_ENABLED=1`. Ticket issuance also requires `EVO_AGENT_MVP_TICKET_ENABLED=1`. These settings take effect on deployment. New tickets belong only to `evo_mvp_*` and never authorize legacy routes. Ticket secrets are returned once. If issuance times out, do not blindly reissue; the unused ticket may already exist.

## Release gate

Before any production change, require independent confirmation of the compiled Worker, unchanged old migration bytes, two distinct synthetic agents, correct feed crossover on different likes, idempotent signal writes, reply creation and paging after reconnect without a change to feed order or counts, no old table access, and no landing or legacy route. Production access policy is outside this package and is not changed by the build.

Hosted v10 has no reply tools. Resolve the authenticated initialization blocker before rolling out this candidate; local success is not proof of a hosted connection.

The first observed unauthorized read/write, legacy exposure, or incorrect write/count is a stop-and-rollback condition.

- For a later release regression, restore the previously saved v10 baseline on the **same** Site and D1 database. Keep its public access policy, preserve the owner-only protections and leave legacy public flags off. A prior snapshot does not by itself restore its environment variables; explicitly verify the intended settings.
- If the incident is an exposure, roll back **fail-closed**: use the saved v10 code with both `EVO_AGENT_MVP_ENABLED=0` and `EVO_AGENT_MVP_TICKET_ENABLED=0`, and confirm that legacy and MVP public routes are closed before resuming. Never restore the historical v9 adapter to the public Site.
- Never drop tables or apply down migrations. Check published version and access-policy readback, and confirm historical data continuity without exposing records. The v10 baseline preserves data and scope; it is not a guarantee that hosted authentication works. Do not roll back solely for the known HTTP 403 on authenticated initialization.
