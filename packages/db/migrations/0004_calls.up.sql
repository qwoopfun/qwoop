-- Calls (4 dec): holders post a short thesis about a coin they hold, with the position behind it
-- read from the chain tables. Posts already exist (0001); this adds what the feed needs:
-- 1. who follows whom (the "Following" tab); the followee need not have signed in yet, so it is a
--    plain address, not a reference to accounts;
-- 2. when a like was given (the "Top" tab counts likes, and a like is never a backdated row);
-- 3. indexes for the newest-first feed, a writer's calls and a launch's calls.
create table qwoop.follows (
  follower    qwoop.address not null references qwoop.accounts,
  followee    qwoop.address not null,
  created_at  timestamptz not null default now(),
  primary key (follower, followee),
  check (follower <> followee)
);
create index follows_followee on qwoop.follows (followee);

alter table qwoop.reactions add column created_at timestamptz not null default now();

create index posts_feed on qwoop.posts (created_at desc, id desc) where parent_id is null;
create index posts_author on qwoop.posts (author, created_at desc);
create index posts_launch_feed on qwoop.posts (launch_id, created_at desc, id desc) where parent_id is null;

-- people's data: the API reads and writes it, the indexer never sees it (same as 0001)
alter table qwoop.follows enable row level security;
revoke all on qwoop.follows from public;
grant select, insert, update, delete on qwoop.follows to qwoop_api;
create policy api_all on qwoop.follows for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.follows from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.follows from authenticated;
  end if;
end
$$;
