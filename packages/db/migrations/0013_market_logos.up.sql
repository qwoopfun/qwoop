-- Logos for every token on the Terminal (4 dec).
-- The indexer finds where a token's picture is (packages/market logos.ts: Tinyman's asset list,
-- ARC-19, ARC-3, ARC-69, a plain ipfs:// URL) and writes the location here; the API makes one
-- small WebP copy on first request and keeps it, so browsers never reach a gateway or a CDN.
-- `location` is only ever ipfs://<cid>[/path] or https on the hosts the API allows.

create table qwoop.market_logos (
  asset_id    bigint primary key check (asset_id > 0),
  source      text check (source in ('tinyman', 'arc19', 'arc3', 'arc69', 'url')),
  location    text check (location is null or location ~ '^(ipfs://|https://)'),
  -- in Tinyman's list: verified by Tinyman / Pera, so a name like USDC is the real one
  verified    boolean not null default false,
  checked_at  timestamptz not null default now(),
  thumb       bytea,
  thumb_of    text,                                   -- the location the thumb was made from
  thumb_at    timestamptz
);
create index market_logos_unresolved on qwoop.market_logos (checked_at) where location is null;

alter table qwoop.market_logos enable row level security;
revoke all on qwoop.market_logos from public;
grant select, insert, update, delete on qwoop.market_logos to qwoop_indexer;
create policy indexer_all on qwoop.market_logos for all to qwoop_indexer using (true) with check (true);
grant select on qwoop.market_logos to qwoop_api;
grant update (thumb, thumb_of, thumb_at) on qwoop.market_logos to qwoop_api;
create policy api_read on qwoop.market_logos for select to qwoop_api using (true);
create policy api_thumb on qwoop.market_logos for update to qwoop_api using (true) with check (true);
