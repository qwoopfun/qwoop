-- QwoopBuybackV2 (10 Dec): the second buyback sends its share to the treasury, burns half of what
-- it spends and adds the other half to the $QWOOP pool as liquidity it keeps for good; the trading
-- fees that liquidity earns are harvested (the ALGO to the treasury, the $QWOOP burned).
--
-- Its pokes go into qwoop.pokes with the first buyback's, so the burn page, the stats and the burn
-- posts read both: buyback_app_id names the second buyback (null: the first one, every row before
-- this migration), and spent = burn_spend + lp_spend. on_curve is always false there (it buys on
-- the pool only). Its harvests have their own table: qwoop.harvests is per launch.

alter table qwoop.pokes
  add column buyback_app_id bigint check (buyback_app_id > 0),
  add column burn_spend     qwoop.micro,
  add column lp_spend       qwoop.micro,
  add column lp_added       qwoop.micro;
-- a second-buyback poke has all four, a first-buyback poke none
alter table qwoop.pokes add constraint pokes_v2_fields check (
  (burn_spend is null) = (buyback_app_id is null)
  and (lp_spend is null) = (buyback_app_id is null)
  and (lp_added is null) = (buyback_app_id is null)
);

create table qwoop.buyback_harvests (
  txid            text not null,
  event_index     smallint not null,
  buyback_app_id  bigint not null check (buyback_app_id > 0),
  caller          qwoop.address not null,
  lp_removed      qwoop.micro not null,   -- LP tokens taken out (the fees' share only)
  algo            qwoop.micro not null,   -- microAlgo paid to the treasury
  burned          qwoop.micro not null,   -- $QWOOP base units sent to the BurnVault
  round           bigint not null,
  block_time      timestamptz not null,
  primary key (txid, event_index)
);
create index buyback_harvests_time on qwoop.buyback_harvests (block_time);

do $$
begin
  alter table qwoop.buyback_harvests enable row level security;
  revoke all on qwoop.buyback_harvests from public;
  grant select, insert, update, delete on qwoop.buyback_harvests to qwoop_indexer;
  create policy indexer_all on qwoop.buyback_harvests for all to qwoop_indexer using (true) with check (true);
  grant select on qwoop.buyback_harvests to qwoop_api;
  create policy api_read on qwoop.buyback_harvests for select to qwoop_api using (true);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.buyback_harvests from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.buyback_harvests from authenticated;
  end if;
end
$$;
