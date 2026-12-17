-- Governance anti-whale package (16 Dec, after a second review):
--
-- 1. The 10% per-wallet cap is gone (it was computed from the total raw power, so one wallet could
--    still hold 84% while "capped", and splitting across wallets got around it anyway): the cap columns
--    go, and a wallet's power in the snapshot is its one number (proposal_power.power).
-- 2. Every proposal has a kind: poll (2-5 options, plurality, quorum 5%), standard (For / Against /
--    Abstain, more than 50% of For + Against, quorum 10%) or critical (the same ballot, at least 66.7%,
--    quorum 20%, only locks that run 30 days past the end, 7 days before it is implemented). The kind
--    and its thresholds are kept on the proposal and are part of its hash (proposalHash v2 in
--    packages/market), so a recount uses the rules the proposal opened with.
--
-- A new migration rather than an edit of 0033: 0033 may already be applied to a rehearsal database.
-- Proposals written before this one keep their old hash, which no longer recomputes, so they take no
-- votes (none exist on mainnet; governance was never deployed there).

-- the insert policy names cap_wallet_min_power: it goes first, and comes back below without it
drop policy api_insert on qwoop.proposals;

alter table qwoop.proposals
  drop column cap_bps,
  drop column cap_min_wallets,
  drop column cap_wallet_min_power,
  drop column total_raw,
  drop column power_cap,
  add column kind       text not null default 'poll' check (kind in ('poll', 'standard', 'critical')),
  add column quorum_bps integer not null default 10000 check (quorum_bps between 1 and 10000),
  add column pass_bps   integer check (pass_bps between 1 and 10000);
alter table qwoop.proposals
  alter column kind drop default,
  alter column quorum_bps drop default,
  -- a poll has no majority threshold; standard and critical have one, and the fixed ballot
  add constraint proposals_kind_rules check (
    (kind = 'poll' and pass_bps is null)
    or (kind in ('standard', 'critical') and pass_bps is not null and options = array['For', 'Against', 'Abstain']::text[])
  );
-- "max 5 open proposals per token" counts these
create index proposals_asset_open on qwoop.proposals (asset_id, ends_at) where hidden_at is null;

-- the snapshot keeps one power per wallet (dropping raw drops the old "power <= raw" check with it)
alter table qwoop.proposal_power drop column raw;
alter table qwoop.proposal_power add constraint proposal_power_positive check (power > 0);

-- What a proposal is never changes: only its moderation (hidden_*) and its outcome (outcome_*) do.
create or replace function qwoop.proposals_keep_content() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (new.id, new.locker_app_id, new.asset_id, new.author, new.kind, new.quorum_bps, new.pass_bps, new.title, new.body,
      new.options, new.snapshot_round, new.snapshot_at, new.ends_at, new.total_power, new.snapshot_hash, new.content_hash,
      new.created_at)
     is distinct from
     (old.id, old.locker_app_id, old.asset_id, old.author, old.kind, old.quorum_bps, old.pass_bps, old.title, old.body,
      old.options, old.snapshot_round, old.snapshot_at, old.ends_at, old.total_power, old.snapshot_hash, old.content_hash,
      old.created_at) then
    raise exception 'proposal %: its content, times and snapshot never change (votes signed its hash)', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end
$$;
revoke all on function qwoop.proposals_keep_content() from public;

-- a new proposal: visible, without an outcome, with its hashes, a snapshot taken by now and an end still ahead
create policy api_insert on qwoop.proposals for insert to qwoop_api with check (
  hidden_at is null and hidden_reason is null and outcome_note is null and outcome_txid is null
  and snapshot_hash is not null and content_hash is not null
  and snapshot_at <= now() + interval '1 minute' and ends_at > now()
);
