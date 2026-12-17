-- Governance fixes after the Neon review of 16 Dec (review notes of 16 Dec, "Votul"):
--
-- 1. A vote signs the proposal's hash. proposals.content_hash is proposalHash (packages/market,
--    governance.ts) over the title, the description, the options, the times, the cap rules and the
--    snapshot (snapshot_hash, the hash of every wallet's power). proposal_votes.proposal_hash is the
--    hash the vote signed; a trigger refuses a vote whose hash is not the proposal's.
-- 2. The 10% cap switches on from 20 wallets with at least cap_wallet_min_power of power each (dust
--    locks no longer count); the floor is kept on each proposal, so a recount uses the rule it had.
-- 3. The API role writes less: no UPDATE on proposals or on the snapshot (proposal_power), UPDATE on a
--    vote only for the columns a changed vote rewrites. The policies are per command instead of one
--    "for all using (true)": snapshot rows only in the transaction that opens the proposal, votes only
--    on an open proposal that is not hidden.
-- 4. A vote is signed between the snapshot and the end (trigger), and a proposal's content, times and
--    snapshot never change once written (trigger, for every role, the owner included). Hiding a
--    proposal and writing its outcome (hidden_*, outcome_*) stay possible for the owner.
--
-- Proposals written before this migration have no hashes: they can no longer take votes (none exist
-- on mainnet; governance was never deployed there).

alter table qwoop.proposals
  add column cap_wallet_min_power numeric(20, 0) check (cap_wallet_min_power >= 0),
  add column snapshot_hash        text check (snapshot_hash ~ '^[0-9a-f]{64}$'),
  add column content_hash         text check (content_hash ~ '^[0-9a-f]{64}$');

alter table qwoop.proposal_votes
  add column proposal_hash text check (proposal_hash ~ '^[0-9a-f]{64}$');

-- What a proposal is never changes: only its moderation (hidden_*) and its outcome (outcome_*) do.
create function qwoop.proposals_keep_content() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.id, new.locker_app_id, new.asset_id, new.author, new.title, new.body, new.options, new.snapshot_round,
      new.snapshot_at, new.ends_at, new.cap_bps, new.cap_min_wallets, new.cap_wallet_min_power, new.total_raw,
      new.total_power, new.power_cap, new.snapshot_hash, new.content_hash, new.created_at)
     is distinct from
     (old.id, old.locker_app_id, old.asset_id, old.author, old.title, old.body, old.options, old.snapshot_round,
      old.snapshot_at, old.ends_at, old.cap_bps, old.cap_min_wallets, old.cap_wallet_min_power, old.total_raw,
      old.total_power, old.power_cap, old.snapshot_hash, old.content_hash, old.created_at) then
    raise exception 'proposal %: its content, times and snapshot never change (votes signed its hash)', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger proposals_keep_content before update on qwoop.proposals
  for each row execute function qwoop.proposals_keep_content();

-- The snapshot never changes either: a wallet's power is what it was when the proposal opened.
create function qwoop.proposal_power_keep() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception 'proposal %: the snapshot never changes once taken', old.proposal_id
    using errcode = 'check_violation';
end
$$;
create trigger proposal_power_keep before update on qwoop.proposal_power
  for each row execute function qwoop.proposal_power_keep();

-- A vote signs the proposal's hash, at a time between the snapshot and the end; a changed vote keeps
-- the wallet's power from the snapshot.
create function qwoop.proposal_votes_check() returns trigger
language plpgsql set search_path = '' as $$
declare
  p record;
begin
  select snapshot_at, ends_at, content_hash into p from qwoop.proposals where id = new.proposal_id;
  if not found then
    raise exception 'proposal % does not exist', new.proposal_id using errcode = 'foreign_key_violation';
  end if;
  if p.content_hash is null or new.proposal_hash is distinct from p.content_hash then
    raise exception 'vote on proposal %: the signed proposal hash is not the proposal''s', new.proposal_id
      using errcode = 'check_violation';
  end if;
  if new.signed_at < extract(epoch from p.snapshot_at) or new.signed_at >= extract(epoch from p.ends_at) then
    raise exception 'vote on proposal %: signed at %, outside the vote (from its snapshot to its end)', new.proposal_id, new.signed_at
      using errcode = 'check_violation';
  end if;
  if tg_op = 'UPDATE' and (new.proposal_id, new.voter, new.power) is distinct from (old.proposal_id, old.voter, old.power) then
    raise exception 'vote on proposal %: a changed vote keeps its wallet and its power', new.proposal_id
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
create trigger proposal_votes_check before insert or update on qwoop.proposal_votes
  for each row execute function qwoop.proposal_votes_check();

revoke all on function qwoop.proposals_keep_content() from public;
revoke all on function qwoop.proposal_power_keep() from public;
revoke all on function qwoop.proposal_votes_check() from public;

-- The API's rights: what the routes (apps/api/src/routes/governance.ts) actually do.
--   proposals       select, insert (a proposal is written once, in full)
--   proposal_power  select, insert (the snapshot, in the same transaction as its proposal)
--   proposal_votes  select, insert, and update of the columns a newer vote rewrites (never its power)
revoke update on qwoop.proposals from qwoop_api;
revoke update on qwoop.proposal_power from qwoop_api;
revoke update on qwoop.proposal_votes from qwoop_api;
grant update (option, signed_at, signer, signed_txn, proposal_hash, updated_at) on qwoop.proposal_votes to qwoop_api;

drop policy api_rw on qwoop.proposals;
drop policy api_rw on qwoop.proposal_power;
drop policy api_rw on qwoop.proposal_votes;

create policy api_read on qwoop.proposals for select to qwoop_api using (true);
-- a new proposal: visible, without an outcome, with its hashes and its floor, a snapshot taken by now
-- and an end still ahead
create policy api_insert on qwoop.proposals for insert to qwoop_api with check (
  hidden_at is null and hidden_reason is null and outcome_note is null and outcome_txid is null
  and cap_wallet_min_power is not null and snapshot_hash is not null and content_hash is not null
  and snapshot_at <= now() + interval '1 minute' and ends_at > now()
);

create policy api_read on qwoop.proposal_power for select to qwoop_api using (true);
-- created_at defaults to now(), the start of the transaction: equal only in the transaction that wrote
-- the proposal, so no power is ever added to a proposal already open
create policy api_insert on qwoop.proposal_power for insert to qwoop_api with check (
  exists (select 1 from qwoop.proposals p where p.id = proposal_id and p.created_at = now())
);

create policy api_read on qwoop.proposal_votes for select to qwoop_api using (true);
create policy api_insert on qwoop.proposal_votes for insert to qwoop_api with check (
  exists (select 1 from qwoop.proposals p where p.id = proposal_id and p.hidden_at is null and p.ends_at > now())
);
create policy api_update on qwoop.proposal_votes for update to qwoop_api
  using (exists (select 1 from qwoop.proposals p where p.id = proposal_id and p.hidden_at is null and p.ends_at > now()))
  with check (exists (select 1 from qwoop.proposals p where p.id = proposal_id and p.hidden_at is null and p.ends_at > now()));
