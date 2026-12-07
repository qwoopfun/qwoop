-- Pact V2 pools in the Terminal (7 dec): a market_pools row is a Tinyman v2 pool or a Pact V2 pool.
-- A Pact pool's `pool` is its app's address and app_id the pool app (each Pact pool is its own app,
-- all funds sit in one vault). Pact trades go into market_trades like any other; they feed a
-- token's candles only while the token has no Tinyman pool, so a chart never mixes two venues.
alter table qwoop.market_pools add column amm text not null default 'tinyman' check (amm in ('tinyman', 'pact'));
create index market_pools_asset_amm on qwoop.market_pools (asset_id, amm);
