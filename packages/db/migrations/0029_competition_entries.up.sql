-- The competition (11 Dec): a creator enters one of their tokens in a round, in the utility or the meme
-- category. Signing in with the creator wallet proves the wallet, so no proof transaction is needed. The
-- public list shows the project, its links and the creator wallet; the contact (for the video call with the
-- team) stays private. One entry per token and one per creator wallet in a round. The team marks finalists,
-- winners and entries that are out by hand.
--
-- People's data: the API reads and writes it, the indexer never sees it.

create table qwoop.competition_entries (
  id              uuid primary key,
  round           text not null check (round ~ '^[a-z0-9-]{1,20}$'),
  category        text not null check (category in ('utility', 'meme')),
  factory_app_id  bigint not null,
  launch_id       bigint not null,
  asset_id        bigint not null,
  creator         qwoop.address not null,
  project         text not null check (char_length(project) between 1 and 60),
  pitch           text not null check (char_length(pitch) between 1 and 600),
  demo            text check (demo is null or char_length(demo) <= 200),
  x_post          text check (x_post is null or char_length(x_post) <= 200),
  x               text check (x is null or char_length(x) <= 60),
  telegram        text check (telegram is null or char_length(telegram) <= 60),
  contact         text not null check (char_length(contact) between 2 and 120),
  timezone        text check (timezone is null or char_length(timezone) <= 60),
  status          text not null default 'entered' check (status in ('entered', 'finalist', 'winner', 'out')),
  review_note     text check (review_note is null or char_length(review_note) <= 1000),
  created_at      timestamptz not null default now(),
  reviewed_at     timestamptz
);
create unique index competition_entries_one_per_token on qwoop.competition_entries (round, factory_app_id, launch_id);
create unique index competition_entries_one_per_creator on qwoop.competition_entries (round, creator);
create index competition_entries_round on qwoop.competition_entries (round, created_at);

alter table qwoop.competition_entries enable row level security;
revoke all on qwoop.competition_entries from public;
grant select, insert, update on qwoop.competition_entries to qwoop_api;
create policy api_rw on qwoop.competition_entries for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.competition_entries from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.competition_entries from authenticated;
  end if;
end
$$;
