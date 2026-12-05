-- The Qwoop Terminal for every Algorand token (4 dec).
-- Not only our launches: every ASA/ALGO pool on Tinyman v2, the venue for most DEX volume on
-- Algorand. Written by its own indexer pass (indexer_state row 'market', its own start round), so a
-- problem here never stops the launchpad's indexer, and the whole set can be dropped and rebuilt
-- from the chain.
--
-- Amounts of an arbitrary ASA can reach 2^64 - 1, past bigint: they are numeric(20,0). ALGO stays
-- bigint microAlgo. Prices are raw: microAlgo per base unit of the asset, so the decimals (known
-- only once the asset's parameters are read) are applied when the price is shown.

create table qwoop.market_assets (
  asset_id        bigint primary key check (asset_id > 0),
  name            text not null default '',
  unit_name       text not null default '',
  decimals        smallint not null check (decimals between 0 and 19),
  total           numeric(20, 0) not null check (total >= 0),
  creator         qwoop.address,
  manager         qwoop.address,
  reserve         qwoop.address,
  "freeze"        qwoop.address,
  clawback        qwoop.address,
  default_frozen  boolean not null default false,
  url             text not null default '',
  deleted         boolean not null default false,
  fetched_at      timestamptz not null default now()
);

create table qwoop.market_pools (
  pool              qwoop.address primary key,
  asset_id          bigint not null check (asset_id > 0),
  app_id            bigint not null check (app_id > 0),
  reserve_asset     numeric(20, 0),
  reserve_algo      qwoop.micro,
  price             numeric,                       -- raw, microAlgo per base unit, after the last trade
  trades            bigint not null default 0,
  volume_micro      numeric(30, 0) not null default 0,
  first_round       bigint not null,
  first_trade_at    timestamptz not null,
  last_round        bigint not null,
  last_offset       integer not null,
  last_event        smallint not null,
  last_trade_at     timestamptz not null,
  unique (app_id, asset_id)
);
create index market_pools_asset on qwoop.market_pools (asset_id);
create index market_pools_last on qwoop.market_pools (last_trade_at desc);
create index market_pools_first on qwoop.market_pools (first_trade_at desc);

create table qwoop.market_trades (
  txid                text not null,
  event_index         smallint not null,
  pool                qwoop.address not null,
  asset_id            bigint not null,
  round               bigint not null,
  intra_round_offset  integer not null,
  trader              qwoop.address not null,
  side                text not null check (side in ('buy', 'sell')),
  algo_micro          qwoop.micro not null,
  tokens              numeric(20, 0) not null check (tokens > 0),
  price_after         numeric not null,
  via                 text not null default 'extern' check (via in ('qwoop', 'extern')),
  signer              text check (signer in ('sig', 'pqsig', 'lsig', 'msig')),
  block_time          timestamptz not null,
  primary key (txid, event_index)
);
create index market_trades_asset on qwoop.market_trades (asset_id, round desc, intra_round_offset desc);
create index market_trades_time on qwoop.market_trades (block_time);
create index market_trades_trader on qwoop.market_trades (trader, block_time desc);

create table qwoop.market_candles (
  asset_id      bigint not null,
  span          text not null check (span in ('1m', '5m', '15m', '1h', '4h', '1d')),
  start_at      timestamptz not null,
  open          numeric not null,
  high          numeric not null,
  low           numeric not null,
  close         numeric not null,
  volume_micro  numeric(30, 0) not null default 0,
  buys          integer not null default 0,
  sells         integer not null default 0,
  last_round    bigint not null,
  last_offset   integer not null,
  last_event    smallint not null,
  primary key (asset_id, span, start_at)
);

do $$
declare
  t text;
begin
  foreach t in array array['market_assets', 'market_pools', 'market_trades', 'market_candles'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
    execute format('grant select, insert, update, delete on qwoop.%I to qwoop_indexer', t);
    execute format('create policy indexer_all on qwoop.%I for all to qwoop_indexer using (true) with check (true)', t);
    execute format('grant select on qwoop.%I to qwoop_api', t);
    execute format('create policy api_read on qwoop.%I for select to qwoop_api using (true)', t);
  end loop;
end
$$;
