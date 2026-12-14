# Supabase deploy profile

Status: written from Supabase's documented behaviour and tested against a simulated Supabase role setup (`db/tests/hosted.test.ts`). **Not yet run against a live Supabase project.** Do one dry run on a throwaway project before trusting it with data.

Zettel-Gress uses Supabase as managed Postgres only. Clients never go through PostgREST or Supabase Auth. The zettel-api, zettel-mcp and worker connect with their own Postgres logins, and the agent rung uses its `zg_agent_*` login.

## 1. Project settings

- **Extensions:** enable `vector` in the **public** schema (`create extension vector with schema public;`). Every function pins `search_path = public, pg_temp`, so a `vector` living in the `extensions` schema breaks them. If it is already there: `alter extension vector set schema public;`. Optionally enable `pg_cron` (step 5).
- **API:** under Data API settings, remove `public` from the exposed schemas. Step 3 revokes the grants anyway; this removes the surface too.

## 2. Migrate

Use the **direct** connection or the **session** pooler (port 5432) as `postgres`:

```sh
DATABASE_URL='postgresql://postgres:<pw>@db.<ref>.supabase.co:5432/postgres' pnpm db:migrate
```

Supabase's `postgres` is not a superuser but has `CREATEROLE`; migration 0002 grants it `zg_admin`, which is what the admin CLIs need. If a migration fails on a privilege, stop and record it in BACKLOG rather than working around it.

## 3. Hardening (automatic)

Migration 0014's `zg_harden_api_roles()` revokes every table, sequence and function privilege from `anon`, `authenticated` and `service_role` in `public`, and stops the default privileges that would grant them future objects. `pnpm db:migrate` re-runs it after every run. Check it:

```sql
select count(*) from information_schema.role_table_grants
where table_schema = 'public' and grantee in ('anon', 'authenticated', 'service_role');  -- 0
```

`service_role` bypasses RLS, so never point anything at the service-role key for zgres data.

## 4. Service logins

```sh
DATABASE_URL=... ZG_API_DB_PASSWORD=... ZG_WORKER_DB_PASSWORD=... pnpm db:logins
DATABASE_URL=... ZG_EMBED_URL=<embedder> pnpm db:embed-seed
```

Services then connect as `zgres_api` / `zgres_worker`. The **transaction** pooler (port 6543) works for the API, MCP and worker: tenant and actor are set with `SET LOCAL` per transaction and no named prepared statements are used. Supavisor wants `<user>.<project ref>` as the user name.

## 5. Sleep cycle without a Node worker (optional)

With `pg_cron` enabled:

```sql
select cron.schedule('zg-sleep', '0 */4 * * *', 'select zg_sleep_cron_tick()');
```

The tick runs deterministic jobs and applies pending verdicts, including agent-submitted ones. It never calls a teacher: `api` and `local` rung tenants still need the Node worker, and `agent` rung tenants need their agent (docs/mcp.md, sleep-agent profile).

## 6. Supabase Auth (not implemented)

Doc 04 §2.1 sketches Supabase Auth JWTs as the API's identity. Not built in v0.1.0: the API and MCP accept API keys only. The intended mapping, if it is built: verify the JWT against the project's JWKS, take the tenant from `app_metadata.zg_tenant_id` (never `user_metadata`, which users can edit), the actor from `sub`, admin scope from `app_metadata.zg_admin`. Tracked in BACKLOG.
