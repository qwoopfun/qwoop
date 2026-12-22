-- How often an asset's freeze and clawback were used (22 Dec). 0039 says who can freeze a wallet or take
-- tokens back; this says what they did with it. The indexer reads every freeze and every clawback of the
-- assets that have (or had) such an address, inner transactions included, and keeps: totals per asset, the
-- last state it set on each wallet, and the latest uses with their transactions. Not every use: an asset
-- whose contract freezes on each trade makes tens of thousands of them, and the chain keeps those.
--
-- `by contract` is an inner transaction: a program did it, by its own rules. The rest were signed by the
-- address itself. What the chain does not say is why, so nothing here does either.

create table qwoop.market_asset_use (
  asset_id             bigint primary key check (asset_id > 0),
  -- applied up to this round, and when; complete is false while the first read is still catching up
  read_to              bigint not null check (read_to >= 0),
  read_at              timestamptz not null,
  complete             boolean not null,
  freezes              bigint not null default 0 check (freezes >= 0),
  freezes_contract     bigint not null default 0 check (freezes_contract between 0 and freezes),
  unfreezes            bigint not null default 0 check (unfreezes >= 0),
  unfreezes_contract   bigint not null default 0 check (unfreezes_contract between 0 and unfreezes),
  clawbacks            bigint not null default 0 check (clawbacks >= 0),
  clawbacks_contract   bigint not null default 0 check (clawbacks_contract between 0 and clawbacks),
  -- base units moved by clawbacks, all of them together
  clawed_back          numeric(40, 0) not null default 0 check (clawed_back >= 0),
  first_at             timestamptz,
  last_at              timestamptz
);
create index market_asset_use_last on qwoop.market_asset_use (last_at desc) where last_at is not null;

create table qwoop.market_asset_wallets (
  asset_id    bigint not null references qwoop.market_asset_use (asset_id) on delete cascade,
  wallet      qwoop.address not null,
  -- what the last freeze transaction on this wallet left it as, and whether one ever froze it
  frozen      boolean not null,
  ever_frozen boolean not null,
  round       bigint not null,
  primary key (asset_id, wallet),
  check (ever_frozen or not frozen)
);

create table qwoop.market_asset_use_log (
  asset_id    bigint not null references qwoop.market_asset_use (asset_id) on delete cascade,
  round       bigint not null check (round > 0),
  intra       integer not null check (intra >= 0),
  step        integer not null check (step >= 0),
  kind        text not null check (kind in ('freeze', 'unfreeze', 'clawback')),
  -- the wallet frozen, unfrozen or taken from; receiver and amount for a clawback only
  wallet      qwoop.address not null,
  receiver    qwoop.address,
  amount      numeric(20, 0),
  contract    boolean not null,
  sender      qwoop.address not null,
  txid        text not null check (length(txid) between 1 and 80),
  block_time  timestamptz not null,
  primary key (asset_id, round, intra, step),
  check ((kind = 'clawback') = (receiver is not null and amount is not null))
);

do $$
declare t text;
begin
  foreach t in array array['market_asset_use', 'market_asset_wallets', 'market_asset_use_log'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
    execute format('grant select, insert, update, delete on qwoop.%I to qwoop_indexer', t);
    execute format('create policy indexer_all on qwoop.%I for all to qwoop_indexer using (true) with check (true)', t);
    execute format('grant select on qwoop.%I to qwoop_api', t);
    execute format('create policy api_read on qwoop.%I for select to qwoop_api using (true)', t);
  end loop;
end $$;
