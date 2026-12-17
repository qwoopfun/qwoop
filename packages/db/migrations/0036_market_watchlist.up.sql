-- A watchlist of Terminal tokens (17 Dec): any ASA, by its asset id, for the signed-in wallet. The
-- older qwoop.watchlists keeps Qwoop launches by (factory, launch id); a token from outside Qwoop has
-- no launch, so it gets its own table. Filled from the Market and from qwoop.fun/vestige, where a
-- Vestige user pastes their list of asset ids (Vestige closes on 31 Dec 2026).
--
-- People's data: the API reads and writes it, the indexer never sees it. The API caps a wallet at
-- 200 tokens.

create table qwoop.market_watchlist (
  address     qwoop.address not null references qwoop.accounts,
  asset_id    bigint not null check (asset_id > 0),
  created_at  timestamptz not null default now(),
  primary key (address, asset_id)
);

alter table qwoop.market_watchlist enable row level security;
revoke all on qwoop.market_watchlist from public;
grant select, insert, delete on qwoop.market_watchlist to qwoop_api;
create policy api_rw on qwoop.market_watchlist for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.market_watchlist from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.market_watchlist from authenticated;
  end if;
end
$$;
