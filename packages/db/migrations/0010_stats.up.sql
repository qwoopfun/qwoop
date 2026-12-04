-- The public numbers page (/stats, 4 dec): totals and series by calendar period, read by time.
--  1. platform_sweeps gets block_time, like every other chain table, so a sweep can be put in a
--     period. Nullable: rows indexed before this migration have no time (there are none: every
--     database was empty when it shipped); the indexer always writes it from now on.
--  2. reward_claims: QwoopRewards' Claimed events, the cashback actually paid out (the posted roots
--     are in reward_epochs, written by the keeper that posts them).
--  3. indexes on the time columns the page filters on. Every other index leads with the launch,
--     so a period over all launches would scan the whole table.

alter table qwoop.platform_sweeps add column block_time timestamptz;

create table qwoop.reward_claims (
  txid         text not null,
  event_index  smallint not null,
  account      qwoop.address not null,
  amount       qwoop.micro not null,           -- paid by this claim
  total        qwoop.micro not null,           -- the account's cumulative total in the root it claimed against
  round        bigint not null,
  block_time   timestamptz not null,
  primary key (txid, event_index)
);
create index reward_claims_time on qwoop.reward_claims (block_time);
create index reward_claims_account on qwoop.reward_claims (account, round desc);

create index trades_time on qwoop.trades (block_time);
create index launches_time on qwoop.launches (launched_at);
create index graduations_time on qwoop.graduations (block_time);
create index window_deposits_time on qwoop.window_deposits (block_time);
create index harvests_time on qwoop.harvests (block_time);
create index pokes_time on qwoop.pokes (block_time);
create index platform_sweeps_time on qwoop.platform_sweeps (block_time);

alter table qwoop.reward_claims enable row level security;
revoke all on qwoop.reward_claims from public;
grant select, insert, update, delete on qwoop.reward_claims to qwoop_indexer;
create policy indexer_all on qwoop.reward_claims for all to qwoop_indexer using (true) with check (true);
grant select on qwoop.reward_claims to qwoop_api;
create policy api_read on qwoop.reward_claims for select to qwoop_api using (true);
