-- "Verify your project" (9 Dec): a creator asks the Qwoop team to check their token by hand. The
-- request carries the project's links (GitHub, site, X, Telegram, demo), what the token does, the
-- team and its wallets, and whether the lead agrees to a short video call. No identity documents are
-- ever stored: the identity check is that call, nothing is recorded. The wallet session that sends the
-- request must be the token's creator, which proves the wallet. A team member reviews it; an approved
-- token gets the 'qwoop-verified' label in the public moderation log (target 'launch', its asset id),
-- and the token page shows the badge from there.
--
-- People's data: the API reads and writes it, the indexer never sees it.

create table qwoop.verify_requests (
  id              uuid primary key,
  factory_app_id  bigint not null,
  launch_id       bigint not null,
  asset_id        bigint not null,
  creator         qwoop.address not null,
  project         text not null check (char_length(project) between 1 and 60),
  summary         text not null check (char_length(summary) between 1 and 280),
  utility         text not null check (char_length(utility) between 1 and 1500),
  website         text check (website is null or char_length(website) <= 200),
  github          text check (github is null or char_length(github) <= 200),
  demo            text check (demo is null or char_length(demo) <= 200),
  docs            text check (docs is null or char_length(docs) <= 200),
  x               text check (x is null or char_length(x) <= 60),
  telegram        text check (telegram is null or char_length(telegram) <= 60),
  team            text not null check (char_length(team) between 1 and 1500),
  team_public     boolean not null,
  team_wallets    text check (team_wallets is null or char_length(team_wallets) <= 1500),
  tokenomics      text check (tokenomics is null or char_length(tokenomics) <= 1500),
  contact         text not null check (char_length(contact) between 2 and 120),
  kyc_call        boolean not null,
  timezone        text check (timezone is null or char_length(timezone) <= 60),
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  review_note     text check (review_note is null or char_length(review_note) <= 1000),
  created_at      timestamptz not null default now(),
  reviewed_at     timestamptz
);
create index verify_requests_creator on qwoop.verify_requests (creator, created_at desc);
create index verify_requests_pending on qwoop.verify_requests (created_at) where status = 'pending';
-- one open request per token at a time
create unique index verify_requests_one_pending on qwoop.verify_requests (factory_app_id, launch_id) where status = 'pending';

alter table qwoop.verify_requests enable row level security;
revoke all on qwoop.verify_requests from public;
grant select, insert, update on qwoop.verify_requests to qwoop_api;
create policy api_rw on qwoop.verify_requests for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.verify_requests from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.verify_requests from authenticated;
  end if;
end
$$;
