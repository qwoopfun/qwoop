-- The reserve watch (5 dec). Tinyman v1 / v1.1 pools
-- were drained in the past; v2 has other contracts and no known flaw, and like ours it cannot be
-- patched. The indexer reads each watched pool's state from the chain and keeps one number: the
-- value behind one LP share, sqrt(ALGO reserve * token reserve) / pool tokens issued. Swaps only
-- raise it (the fee stays in the pool); adding or removing liquidity leaves it where it was. A fall
-- means value left the pool without pool tokens being burned: the shape of a drain. The API then
-- stops building buys into that pool, and the site says what was seen.

create table qwoop.market_pool_watch (
  pool             qwoop.address primary key,
  asset_id         bigint not null check (asset_id > 0),
  app_id           bigint not null check (app_id > 0),
  checked_at       timestamptz not null default now(),
  reserve_algo     numeric(20, 0) not null check (reserve_algo >= 0),
  reserve_asset    numeric(20, 0) not null check (reserve_asset >= 0),
  issued           numeric(20, 0) not null check (issued >= 0),
  -- sqrt(reserve_algo * reserve_asset) * 10^12 / issued, an integer; 0 for an empty pool
  share_value      numeric(40, 0) not null check (share_value >= 0),
  peak_value       numeric(40, 0) not null check (peak_value >= 0),
  alert_at         timestamptz,
  alert_drop_bps   integer check (alert_drop_bps is null or alert_drop_bps > 0),
  alert_from       numeric(40, 0),
  alert_to         numeric(40, 0)
);
create index market_pool_watch_due on qwoop.market_pool_watch (checked_at);
create index market_pool_watch_alerts on qwoop.market_pool_watch (alert_at desc) where alert_at is not null;
create index market_pool_watch_asset on qwoop.market_pool_watch (asset_id);

alter table qwoop.market_pool_watch enable row level security;
revoke all on qwoop.market_pool_watch from public;
grant select, insert, update, delete on qwoop.market_pool_watch to qwoop_indexer;
create policy indexer_all on qwoop.market_pool_watch for all to qwoop_indexer using (true) with check (true);
grant select on qwoop.market_pool_watch to qwoop_api;
create policy api_read on qwoop.market_pool_watch for select to qwoop_api using (true);
