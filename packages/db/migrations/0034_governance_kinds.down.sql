-- Back to 0033: the cap columns return (filled as "no cap": the raw power is the power), the kinds go.

drop policy api_insert on qwoop.proposals;
drop index if exists qwoop.proposals_asset_open;

alter table qwoop.proposal_power drop constraint proposal_power_positive;
alter table qwoop.proposal_power add column raw numeric(20, 0);
alter table qwoop.proposal_power disable trigger proposal_power_keep;
update qwoop.proposal_power set raw = power;
alter table qwoop.proposal_power enable trigger proposal_power_keep;
alter table qwoop.proposal_power
  alter column raw set not null,
  add constraint proposal_power_check check (raw > 0 and power > 0 and power <= raw);

alter table qwoop.proposals disable trigger proposals_keep_content;
alter table qwoop.proposals
  drop constraint proposals_kind_rules,
  drop column kind,
  drop column quorum_bps,
  drop column pass_bps,
  add column cap_bps integer not null default 1000 check (cap_bps between 1 and 10000),
  add column cap_min_wallets integer not null default 20 check (cap_min_wallets between 1 and 1000),
  add column cap_wallet_min_power numeric(20, 0) check (cap_wallet_min_power >= 0),
  add column total_raw numeric(20, 0) not null default 0 check (total_raw >= 0),
  add column power_cap numeric(20, 0) not null default 0 check (power_cap >= 0);
update qwoop.proposals set total_raw = total_power, power_cap = total_power;
alter table qwoop.proposals enable trigger proposals_keep_content;
alter table qwoop.proposals
  alter column cap_bps drop default,
  alter column cap_min_wallets drop default,
  alter column total_raw drop default,
  alter column power_cap drop default;

create or replace function qwoop.proposals_keep_content() returns trigger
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
revoke all on function qwoop.proposals_keep_content() from public;

create policy api_insert on qwoop.proposals for insert to qwoop_api with check (
  hidden_at is null and hidden_reason is null and outcome_note is null and outcome_txid is null
  and cap_wallet_min_power is not null and snapshot_hash is not null and content_hash is not null
  and snapshot_at <= now() + interval '1 minute' and ends_at > now()
);
