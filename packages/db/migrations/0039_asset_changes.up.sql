-- Who controls an asset, over time (22 Dec). The Terminal read an ASA's parameters once, when it first
-- saw the token trade. Its manager can still move or drop the manager, reserve, freeze and clawback
-- addresses, or destroy the asset, and the site would have gone on showing the old ones. The indexer now
-- reads every asset configuration on the chain (inner transactions included), keeps market_assets as the
-- chain has it, and records each change here with its transaction: a history nobody publishes for ASAs.
--
-- One row per address changed. old/new are null for "none"; a role that is none can never be set again
-- (the protocol ignores it), so a row whose new is null is final. field 'destroyed' has neither.

create table qwoop.market_asset_changes (
  asset_id    bigint not null check (asset_id > 0),
  round       bigint not null check (round > 0),
  -- the order within the round, then within the transaction (0 for the transaction itself, then its inner ones)
  intra       integer not null check (intra >= 0),
  step        integer not null check (step >= 0),
  field       text not null check (field in ('manager', 'reserve', 'freeze', 'clawback', 'destroyed')),
  old         qwoop.address,
  new         qwoop.address,
  -- the top-level transaction, as an explorer finds it
  txid        text not null check (length(txid) between 1 and 80),
  sender      qwoop.address not null,
  block_time  timestamptz not null,
  primary key (asset_id, round, intra, step, field),
  check (field <> 'destroyed' or (old is null and new is null)),
  check (field = 'destroyed' or old is not null)
);
create index market_asset_changes_latest on qwoop.market_asset_changes (round desc, intra desc, step desc);

-- when the asset's whole history was last read from the chain (null: not yet, so its list may be partial)
alter table qwoop.market_assets add column history_at timestamptz;
create index market_assets_history_due on qwoop.market_assets (history_at nulls first);

alter table qwoop.market_asset_changes enable row level security;
revoke all on qwoop.market_asset_changes from public;
grant select, insert, update, delete on qwoop.market_asset_changes to qwoop_indexer;
create policy indexer_all on qwoop.market_asset_changes for all to qwoop_indexer using (true) with check (true);
grant select on qwoop.market_asset_changes to qwoop_api;
create policy api_read on qwoop.market_asset_changes for select to qwoop_api using (true);
