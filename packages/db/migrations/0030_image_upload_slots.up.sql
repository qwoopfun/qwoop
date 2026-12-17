-- Image upload slots (16 Dec, review A1): every upload takes its slot here, under one lock, before the
-- image is decoded or sent to Pinata. The caps used to count finished uploads (qwoop.images), so
-- requests sent at the same moment all passed the count and could fill the Pinata plan together.
--
--   reserved  taken, the upload is running (or the process stopped mid-way: it keeps counting, the
--             file may be pinned)
--   pinned    on IPFS; counts for the wallet, the day and the plan
--   refused   the image did not pass the checks (too large, not an image): counts for the wallet's day
--             only, since nothing reached Pinata
-- A slot is deleted only when Pinata or the network failed: the wallet may try again.

create table qwoop.image_uploads (
  id          uuid primary key,
  uploader    qwoop.address not null,
  state       text not null default 'reserved' check (state in ('reserved', 'pinned', 'refused')),
  created_at  timestamptz not null default now()
);
create index image_uploads_uploader on qwoop.image_uploads (uploader, created_at);
create index image_uploads_created on qwoop.image_uploads (created_at);

-- the uploads pinned before this table count as before
insert into qwoop.image_uploads (id, uploader, state, created_at)
  select gen_random_uuid(), uploader, 'pinned', created_at from qwoop.images where source = 'upload' and uploader is not null;

alter table qwoop.image_uploads enable row level security;
revoke all on qwoop.image_uploads from public;
grant select, insert, update, delete on qwoop.image_uploads to qwoop_api;
create policy api_rw on qwoop.image_uploads for all to qwoop_api using (true) with check (true);

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.image_uploads from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.image_uploads from authenticated;
  end if;
end
$$;
