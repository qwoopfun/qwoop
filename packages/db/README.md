# @qwoop/db

The Postgres schema (`migrations/`), the roles, RLS, the Kysely types and the idempotent writes the indexer uses.

## Rules

- **Schema `qwoop` is never exposed.** On Supabase it stays out of the Data API's exposed schemas, so `anon` and `authenticated` get nothing. They have no schema usage, and RLS is on everywhere with policies only for the two roles below.
- **Two group roles, both NOLOGIN:**
  - `qwoop_indexer` writes the chain tables and never touches people's data;
  - `qwoop_api` reads the chain tables and writes people's data.
  - Both write `outbox`.
- **Logins and passwords never go in git.** Each environment makes its own login role, as the owner (`postgres`):
  ```sql
  create role qwoop_indexer_prod login password '<from a password manager>' in role qwoop_indexer;
  create role qwoop_api_prod login password '<from a password manager>' in role qwoop_api;
  alter role qwoop_indexer_prod set search_path = qwoop;
  alter role qwoop_api_prod set search_path = qwoop;
  ```
  The owner creates them and puts the URLs straight into Railway's variables. Claude never sees them.
- **The chain is the source of truth.** Every table the indexer writes can be dropped and rebuilt from the factories' first rounds. Only people's data needs backups.
- **Several factories.** The contracts are immutable, so a new QwoopFactory version is deployed next to the old ones. A launch is `(factory_app_id, launch_id)`, as on chain: every table keyed by a launch carries both. `asset_id` is unique on its own. A moderation or report row about a launch (target `launch`) names its asset id.
- **Money is `bigint` in micro units, prices are `numeric` strings.** No floats anywhere.

## Migrations

```
QWOOP_DATABASE_URL=postgres://postgres:...@<supavisor host>:5432/postgres npm run migrate -w @qwoop/db -- up
QWOOP_DATABASE_URL=... npm run migrate -w @qwoop/db -- down 1
```

- Run them as the owner role.
- Each migration runs in its own transaction, under an advisory lock.
- A migration that changed after it ran is refused. Add a new migration instead.

## Tests

The tests drop and recreate schema `qwoop`, so they only run against a local throwaway Postgres 17 (the version Supabase runs):

```
docker run -d --name qwoop-db-test -e POSTGRES_PASSWORD=qwoop_test -e POSTGRES_DB=qwoop -p 127.0.0.1:54329:5432 postgres:17-alpine
npm test -w @qwoop/db
```
