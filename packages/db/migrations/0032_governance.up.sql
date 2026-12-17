-- Governance (plan of 9 Dec): $QWOOP locked in QwoopLocker gives vote power,
-- holders over a power threshold post proposals, every wallet with power votes once (and may change its
-- vote until the end).
--
-- proposals        what is voted on, with the snapshot it was opened at;
-- proposal_power   every wallet's power at that snapshot, with the locks behind it, so anyone can recount
--                  it from the chain (locks made before the snapshot that stay locked past the end);
-- proposal_votes   each wallet's latest vote, with the signed 0 ALGO transaction (never sent) that proves it.
--
-- The API writes all three (from the locks the indexer wrote); the indexer never touches them.

create table qwoop.proposals (
  id              bigint generated always as identity primary key,
  locker_app_id   bigint not null check (locker_app_id > 0),
  asset_id        bigint not null check (asset_id > 0),
  author          qwoop.address not null,
  title           text not null check (char_length(title) between 4 and 100),
  body            text not null check (char_length(body) between 1 and 2000),
  options         text[] not null check (cardinality(options) between 2 and 5),
  snapshot_round  bigint not null check (snapshot_round > 0),
  snapshot_at     timestamptz not null,
  ends_at         timestamptz not null check (ends_at > snapshot_at),
  cap_bps         integer not null check (cap_bps between 1 and 10000),
  -- the cap applies only when at least this many wallets have power (Lucian, 11 Dec: 20)
  cap_min_wallets integer not null check (cap_min_wallets between 1 and 1000),
  total_raw       numeric(20, 0) not null check (total_raw >= 0),
  total_power     numeric(20, 0) not null check (total_power >= 0),
  power_cap       numeric(20, 0) not null check (power_cap >= 0),
  created_at      timestamptz not null default now(),
  hidden_at       timestamptz,
  hidden_reason   text check (hidden_reason is null or char_length(hidden_reason) <= 300),
  outcome_note    text check (outcome_note is null or char_length(outcome_note) <= 600),
  outcome_txid    text check (outcome_txid is null or outcome_txid ~ '^[A-Z2-7]{52}$')
);
create index proposals_open on qwoop.proposals (ends_at desc) where hidden_at is null;
create index proposals_author on qwoop.proposals (author, created_at desc);

create table qwoop.proposal_power (
  proposal_id     bigint not null references qwoop.proposals (id) on delete cascade,
  owner           qwoop.address not null,
  raw             numeric(20, 0) not null check (raw > 0),
  power           numeric(20, 0) not null check (power > 0 and power <= raw),
  locks           jsonb not null,
  primary key (proposal_id, owner)
);

create table qwoop.proposal_votes (
  proposal_id     bigint not null,
  voter           qwoop.address not null,
  option          smallint not null check (option between 0 and 4),
  power           numeric(20, 0) not null check (power > 0),
  signed_at       bigint not null,               -- the "at" in the signed note (unix seconds)
  signer          qwoop.address not null,        -- the key that signed: the voter, or its auth address if rekeyed
  signed_txn      text not null check (char_length(signed_txn) <= 4000),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  primary key (proposal_id, voter),
  foreign key (proposal_id, voter) references qwoop.proposal_power (proposal_id, owner) on delete cascade
);

do $$
declare t text;
begin
  foreach t in array array['proposals', 'proposal_power', 'proposal_votes'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
    execute format('grant select, insert, update on qwoop.%I to qwoop_api', t);
    execute format('create policy api_rw on qwoop.%I for all to qwoop_api using (true) with check (true)', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on qwoop.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on qwoop.%I from authenticated', t);
    end if;
  end loop;
end
$$;
