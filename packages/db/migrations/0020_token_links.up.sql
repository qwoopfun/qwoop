-- Token links (6 dec): a token's website, X, Telegram and Discord, shown in its page's header. Set with a
-- wallet session by the launch's creator (a Qwoop launch) or by the ASA's creator (any other token on the
-- Terminal); the API checks who. Each link is stored cleaned, as the API writes it: an https website, an
-- X handle, a Telegram username and a Discord invite (https://discord.gg/<code>).
--
-- People's data: the API reads and writes it, the indexer never sees it. updated_by is the wallet that
-- saved them; null when the team set them directly in the database (a token whose creator is an app).
create table qwoop.token_links (
  asset_id    bigint primary key check (asset_id > 0),
  website     text check (website is null or (char_length(website) <= 100 and website ~ '^https://')),
  x           text check (x is null or x ~ '^[A-Za-z0-9_]{1,15}$'),
  telegram    text check (telegram is null or telegram ~ '^[A-Za-z0-9_]{5,32}$'),
  discord     text check (discord is null or discord ~ '^https://discord\.gg/[A-Za-z0-9-]{2,32}$'),
  updated_by  qwoop.address,
  updated_at  timestamptz not null default now()
);

do $$
begin
  alter table qwoop.token_links enable row level security;
  revoke all on qwoop.token_links from public;
  grant select, insert, update on qwoop.token_links to qwoop_api;
  create policy api_rw on qwoop.token_links for all to qwoop_api using (true) with check (true);
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.token_links from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.token_links from authenticated;
  end if;
end
$$;
