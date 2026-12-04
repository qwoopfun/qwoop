-- Indexer liveness and keeper retries.
--
-- indexer_state: the block time of a round the watermark has reached (the weekly cashback closes a
-- week only once the indexer has seen a block at or past the week's end, so a late trade is never
-- left out), and a heartbeat written on every pass, so /v1/status can tell a stalled process from
-- a quiet chain.
--
-- keeper_jobs: when a pending job may be tried again. A job that failed waits longer each time;
-- a network error waits without counting as an attempt.
alter table qwoop.indexer_state
  add column block_round  bigint check (block_round >= 0),
  add column block_time   timestamptz,
  add column heartbeat_at timestamptz;

alter table qwoop.keeper_jobs
  add column next_attempt_at timestamptz not null default now();

drop index qwoop.keeper_jobs_pending;
create index keeper_jobs_pending on qwoop.keeper_jobs (next_attempt_at) where state = 'pending';

-- The tables keep their RLS policies and grants (indexer_all, api_read): new columns are covered.
