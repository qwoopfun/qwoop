-- Governance only for $QWOOP, proposals reviewed by the team (17 Dec):
--
-- 1. The team's proposals open directly (qwoop.proposals, as before). Anyone else may only SUBMIT one,
--    with at least 1% of the vote token's supply locked in QwoopLocker past the vote's end; it waits in
--    qwoop.proposal_requests, not public and with no snapshot, until the team approves it (the vote then
--    opens with its snapshot taken at the approval, as a new row in qwoop.proposals) or rejects it with a
--    short reason its author sees. A request never counts toward the open-proposal limit or a result.
-- 2. A vote from a Falcon account (Pera Quantum) carries a ~1,280-byte signature and its 1,793-byte key:
--    proposal_votes.signed_txn takes up to 6,000 characters of base64 (VOTE_SIGNED_TXN_MAX_CHARS in
--    apps/api/src/signature.ts), not 4,000.
--
-- Renumbered on main (17 Dec): main's 0030 and 0031 are other migrations, so governance is 0032,
-- 0033 and 0034, and this review queue is 0035.

create table qwoop.proposal_requests (
  id              bigint generated always as identity primary key,
  locker_app_id   bigint not null check (locker_app_id > 0),
  asset_id        bigint not null check (asset_id > 0),
  author          qwoop.address not null,
  kind            text not null check (kind in ('poll', 'standard', 'critical')),
  title           text not null check (char_length(title) between 4 and 100),
  body            text not null check (char_length(body) between 1 and 2000),
  options         text[] not null check (cardinality(options) between 2 and 5),
  -- the vote's length the author chose: it starts at the approval and lasts this many days
  days            smallint not null check (days between 1 and 60),
  -- the author's locked amount when it was submitted (base units; checked again at the approval)
  locked          numeric(20, 0) not null check (locked >= 0),
  status          text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  reject_reason   text check (reject_reason is null or char_length(reject_reason) between 1 and 300),
  proposal_id     bigint unique references qwoop.proposals (id),
  created_at      timestamptz not null default now(),
  reviewed_at     timestamptz,
  constraint proposal_requests_kind_rules check (
    kind = 'poll' or options = array['For', 'Against', 'Abstain']::text[]
  ),
  constraint proposal_requests_state check (
    (status = 'pending' and reviewed_at is null and proposal_id is null and reject_reason is null)
    or (status = 'approved' and reviewed_at is not null and proposal_id is not null and reject_reason is null)
    or (status = 'rejected' and reviewed_at is not null and proposal_id is null and reject_reason is not null)
  )
);
-- one proposal per wallet per day counts requests too; the review queue reads the pending ones
create index proposal_requests_author on qwoop.proposal_requests (author, created_at desc);
create index proposal_requests_pending on qwoop.proposal_requests (created_at) where status = 'pending';

-- A request is reviewed once: what was submitted never changes, a decision is final, and an approved
-- request names the proposal that opened from it, with the same author, token, kind, text and options.
create function qwoop.proposal_requests_review() returns trigger
language plpgsql set search_path = '' as $$
declare
  p record;
begin
  if (new.id, new.locker_app_id, new.asset_id, new.author, new.kind, new.title, new.body, new.options, new.days,
      new.locked, new.created_at)
     is distinct from
     (old.id, old.locker_app_id, old.asset_id, old.author, old.kind, old.title, old.body, old.options, old.days,
      old.locked, old.created_at) then
    raise exception 'proposal request %: what was submitted never changes', old.id using errcode = 'check_violation';
  end if;
  if old.status <> 'pending' then
    raise exception 'proposal request %: already %', old.id, old.status using errcode = 'check_violation';
  end if;
  if new.status = 'approved' then
    select locker_app_id, asset_id, author, kind, title, body, options into p from qwoop.proposals where id = new.proposal_id;
    if not found or (p.locker_app_id, p.asset_id, p.author, p.kind, p.title, p.body, p.options)
                    is distinct from (new.locker_app_id, new.asset_id, new.author, new.kind, new.title, new.body, new.options) then
      raise exception 'proposal request %: approved as a proposal that is not this request', old.id using errcode = 'check_violation';
    end if;
  end if;
  return new;
end
$$;
create trigger proposal_requests_review before update on qwoop.proposal_requests
  for each row execute function qwoop.proposal_requests_review();
revoke all on function qwoop.proposal_requests_review() from public;

-- The API (and the review command, apps/api/scripts/gov-review.ts, with the same login) writes a request
-- once, as pending, and then only its decision. No delete.
alter table qwoop.proposal_requests enable row level security;
revoke all on qwoop.proposal_requests from public;
grant select, insert on qwoop.proposal_requests to qwoop_api;
grant update (status, reject_reason, proposal_id, reviewed_at) on qwoop.proposal_requests to qwoop_api;
create policy api_read on qwoop.proposal_requests for select to qwoop_api using (true);
create policy api_insert on qwoop.proposal_requests for insert to qwoop_api with check (
  status = 'pending' and reviewed_at is null and proposal_id is null and reject_reason is null
);
create policy api_review on qwoop.proposal_requests for update to qwoop_api
  using (status = 'pending')
  with check (status in ('approved', 'rejected'));
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on qwoop.proposal_requests from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on qwoop.proposal_requests from authenticated;
  end if;
end
$$;

-- a Falcon vote is longer than 4,000 characters of base64
alter table qwoop.proposal_votes drop constraint proposal_votes_signed_txn_check;
alter table qwoop.proposal_votes add constraint proposal_votes_signed_txn_check check (char_length(signed_txn) <= 6000);
