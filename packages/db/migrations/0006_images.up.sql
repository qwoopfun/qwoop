-- Token images (4 dec): the API keeps one small copy of each token's image, so the site never sends
-- browsers to an IPFS gateway (free gateways allow a few thousand requests a month; a page of coins
-- shows fifty images). A CID names its bytes forever, so a copy never goes stale.
-- Served only for CIDs that a launch on chain points to (ipfs://<cid> in its URL) and that the public
-- moderation log does not hide: the API is not an open IPFS proxy.
create table qwoop.images (
  cid         text primary key check (cid ~ '^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,100})$'),
  thumb       bytea not null check (octet_length(thumb) <= 200000),  -- 256 x 256 WebP
  source      text not null check (source in ('upload', 'gateway')),
  uploader    qwoop.address,                                         -- set for uploads
  created_at  timestamptz not null default now(),
  check ((source = 'upload') = (uploader is not null))
);
create index images_uploader on qwoop.images (uploader, created_at) where uploader is not null;

alter table qwoop.images enable row level security;
revoke all on qwoop.images from public;
grant select, insert on qwoop.images to qwoop_api;
create policy api_all on qwoop.images for all to qwoop_api using (true) with check (true);
