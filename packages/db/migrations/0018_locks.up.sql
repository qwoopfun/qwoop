-- Token locks (6 dec): QwoopLocker's time-locks, as its ARC-28 events tell them (Locked, Extended,
-- Unlocked). Anyone may lock any ASA in the locker until a date; nobody, the owner and Qwoop
-- included, can take it out before that date, and only the owner can after it. The site shows every
-- lock of a token and the share of its supply they hold.
--
-- Chain data: the indexer writes it (one row per lock, keyed on the locker app and the lock id, so a
-- later locker version numbering its locks from 0 again sits next to this one), the API reads it.
-- Amounts of an arbitrary ASA can reach 2^64 - 1, past bigint: numeric(20,0), as in market_*.
create table qwoop.locks (
  locker_app_id   bigint not null check (locker_app_id > 0),
  lock_id         bigint not null check (lock_id >= 0),
  owner           qwoop.address not null,
  asset_id        bigint not null check (asset_id > 0),
  amount          numeric(20, 0) not null check (amount > 0),
  unlock_at       timestamptz not null,           -- the latest unlock time (Extended moves it later, never earlier)
  created_at      timestamptz not null,           -- block time of the lock
  lock_txid       text not null,
  lock_round      bigint not null,
  extended_txid   text,                           -- the last extension, if any
  extended_round  bigint,
  withdrawn_at    timestamptz,                    -- block time of the withdrawal; null while locked
  withdraw_txid   text,
  withdraw_round  bigint,
  primary key (locker_app_id, lock_id)
);
-- a token's open locks (the token page), a wallet's locks (the profile)
create index locks_asset_open on qwoop.locks (asset_id, unlock_at) where withdrawn_at is null;
create index locks_owner on qwoop.locks (owner, created_at desc);

do $$
begin
  alter table qwoop.locks enable row level security;
  revoke all on qwoop.locks from public;
  grant select, insert, update, delete on qwoop.locks to qwoop_indexer;
  create policy indexer_all on qwoop.locks for all to qwoop_indexer using (true) with check (true);
  grant select on qwoop.locks to qwoop_api;
  create policy api_read on qwoop.locks for select to qwoop_api using (true);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.locks from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.locks from authenticated;
  end if;
end
$$;
