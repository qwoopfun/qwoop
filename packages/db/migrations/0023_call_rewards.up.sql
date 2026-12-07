-- Call rewards (7 Dec): a trader's first like on a call binds them to its author for that token for
-- 30 days, and the Terminal fee on their swaps of that token pays the author 15% of it, inside the
-- trader's own group (apps/api/src/callRewards.ts). The binding is read from the likes themselves;
-- this table only keeps the payouts of groups the API saw confirmed (the chain holds the same
-- payments, note qwoop/call/<post id>).
--
-- People's data: the API reads and writes it, the indexer never sees it.

create table qwoop.call_payouts (
  txid        text not null,
  post_id     uuid not null,
  author      qwoop.address not null,
  trader      qwoop.address not null,
  asset_id    bigint not null check (asset_id > 0),
  amount      bigint not null check (amount >= 0),
  round       bigint not null check (round > 0),
  created_at  timestamptz not null default now(),
  primary key (txid, post_id)
);
create index call_payouts_author on qwoop.call_payouts (author, created_at desc);
create index call_payouts_post on qwoop.call_payouts (post_id);

-- the binding is looked up by the trader's likes, newest window first
create index reactions_address on qwoop.reactions (address, created_at);

alter table qwoop.call_payouts enable row level security;
revoke all on qwoop.call_payouts from public;
grant select, insert on qwoop.call_payouts to qwoop_api;
create policy api_rw on qwoop.call_payouts for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.call_payouts from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.call_payouts from authenticated;
  end if;
end
$$;
