-- The traders' cashback (docs/RULES.md §6d). Written by the keeper in the
-- indexer's process, read by the API. One row per week: what the week's budget was, what each trader
-- earned, and the exact list whose sha256 went on chain with the Merkle root, so anyone can check it.
-- A week that posts nothing (no fees, a budget too small) or whose root is cancelled does not close
-- its trades: they count again in the next week's window, which starts where the last posted one ended.
create table qwoop.reward_epochs (
  week_start  timestamptz primary key,          -- Monday 00:00 UTC
  window_start timestamptz not null,            -- the trades counted: [window_start, week_end)
  week_end    timestamptz not null check (week_end > week_start and week_end > window_start),
  state       text not null check (state in ('built', 'posted', 'live', 'cancelled', 'empty', 'failed')),
  chain_epoch bigint,                           -- QwoopRewards' epoch counter after the post
  budget      qwoop.micro not null,             -- unallocated ALGO in QwoopRewards when built
  allocated   qwoop.micro not null,             -- new this week
  to_buyback  qwoop.micro not null,             -- over the traders' cap
  total       qwoop.micro not null,             -- cumulative total the root allocates
  root        bytea check (octet_length(root) = 32),
  data_hash   bytea check (octet_length(data_hash) = 32),
  list_json   text not null,                    -- the published list, byte for byte
  txid        text,
  live_at     timestamptz,
  last_error  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

-- Every address in a week's tree: its cumulative total, and what the week added.
create table qwoop.reward_entries (
  week_start  timestamptz not null references qwoop.reward_epochs on delete cascade,
  address     qwoop.address not null,
  fee_paid    qwoop.micro not null,             -- platform fees paid on the curves that week
  share       qwoop.micro not null,             -- cashback earned that week
  total       qwoop.micro not null,             -- earned so far, as in the leaf
  primary key (week_start, address)
);
create index reward_entries_address on qwoop.reward_entries (address, week_start desc);

do $$
declare
  t text;
begin
  foreach t in array array['reward_epochs', 'reward_entries'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
    execute format('grant select, insert, update, delete on qwoop.%I to qwoop_indexer', t);
    execute format('create policy indexer_all on qwoop.%I for all to qwoop_indexer using (true) with check (true)', t);
    execute format('grant select on qwoop.%I to qwoop_api', t);
    execute format('create policy api_read on qwoop.%I for select to qwoop_api using (true)', t);
  end loop;
end
$$;
