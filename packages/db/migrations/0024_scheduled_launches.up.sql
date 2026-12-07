-- Scheduled launches (7 Dec): a creator names a time, the token gets a countdown page and the bot
-- announces it, and at that time the creator launches from that page, so the people waiting there
-- see the Window open (it lasts 10 blocks, ~28 s, from the launch). Nothing here is on chain: the
-- launch itself is the creator's own signed group, as for any launch. A scheduled launch is launched
-- once the creator's wallet has launched a token with that ticker after the schedule was made
-- (apps/api/src/routes/scheduled.ts reads it from qwoop.launches).
--
-- People's data: the API reads and writes it, the indexer never sees it.

create table qwoop.scheduled_launches (
  id            uuid primary key,
  creator       qwoop.address not null,
  name          text not null check (octet_length(name) between 1 and 32),
  unit_name     text not null check (unit_name ~ '^[A-Z0-9$]{1,8}$'),
  url           text not null check (octet_length(url) between 1 and 96),
  thesis        text check (thesis is null or char_length(thesis) <= 280),
  creator_buy   bigint not null default 0 check (creator_buy >= 0),
  website       text check (website is null or char_length(website) <= 200),
  x             text check (x is null or char_length(x) <= 60),
  telegram      text check (telegram is null or char_length(telegram) <= 60),
  discord       text check (discord is null or char_length(discord) <= 200),
  starts_at     timestamptz not null,
  cancelled_at  timestamptz,
  created_at    timestamptz not null default now()
);
create index scheduled_launches_upcoming on qwoop.scheduled_launches (starts_at) where cancelled_at is null;
create index scheduled_launches_creator on qwoop.scheduled_launches (creator, created_at desc);

alter table qwoop.scheduled_launches enable row level security;
revoke all on qwoop.scheduled_launches from public;
grant select, insert, update on qwoop.scheduled_launches to qwoop_api;
create policy api_rw on qwoop.scheduled_launches for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.scheduled_launches from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.scheduled_launches from authenticated;
  end if;
end
$$;
