-- Qwoop: the first schema.
--
-- Rules:
--  * everything lives in schema `qwoop`, which is never exposed through Supabase's Data API;
--  * RLS is on for every table; the only policies are for qwoop_indexer and qwoop_api, so anon,
--    authenticated and every other role are denied even if someone grants them the schema later;
--  * the chain is the source of truth: every table the indexer writes can be dropped and rebuilt
--    from the factory's first round; only the tables the API writes (people's data) need backups;
--  * money is bigint in micro units (microAlgo, base units), prices are numeric, never floats;
--  * chain rows are idempotent on (txid, event_index).

create schema if not exists qwoop;
revoke all on schema qwoop from public;

-- Group roles, NOLOGIN: each environment creates its own login role IN ROLE one of these,
-- with a password that never enters git (packages/db/README.md).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'qwoop_indexer') then
    create role qwoop_indexer nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'qwoop_api') then
    create role qwoop_api nologin;
  end if;
end
$$;

grant usage on schema qwoop to qwoop_indexer, qwoop_api;

create domain qwoop.address as text check (value ~ '^[A-Z2-7]{58}$');
create domain qwoop.micro as bigint check (value >= 0);

-- ------------------------------------------------------------------ written by the indexer (from the chain)

create table qwoop.indexer_state (
  name        text primary key,
  last_round  bigint not null check (last_round >= 0),
  updated_at  timestamptz not null default now()
);

create table qwoop.launches (
  launch_id        bigint primary key check (launch_id >= 0),
  asset_id         bigint not null unique check (asset_id > 0),
  creator          qwoop.address not null,
  name             text not null default '',
  unit_name        text not null default '',
  url              text not null default '',
  metadata_hash    bytea,
  image_cid        text,
  creator_deposit  qwoop.micro not null,
  launch_round     bigint not null,
  launch_txid      text not null,
  launched_at      timestamptz not null,
  status           text not null default 'window' check (status in ('window', 'curve', 'completed', 'graduated')),
  settled_round    bigint,
  completed_round  bigint,
  graduated_round  bigint,
  pool_address     qwoop.address,
  lp_asset_id      bigint
);
create index launches_creator on qwoop.launches (creator);
create index launches_status on qwoop.launches (status, launch_id desc);

-- Latest state of each curve, rewritten by every event that moves it.
create table qwoop.curves (
  launch_id          bigint primary key references qwoop.launches,
  real_algo          qwoop.micro not null default 0,
  token_reserve      qwoop.micro not null,
  liquidity_fund     qwoop.micro not null default 0,
  creator_fees       qwoop.micro not null default 0,
  window_total       qwoop.micro not null default 0,
  window_depositors  integer not null default 0,
  price              numeric not null check (price > 0),  -- ALGO per whole token, spot
  volume_micro       qwoop.micro not null default 0,       -- all time, both sides
  trades             integer not null default 0,
  last_trade_at      timestamptz,
  last_round         bigint not null
);

create table qwoop.window_deposits (
  txid          text not null,
  event_index   smallint not null,
  launch_id     bigint not null references qwoop.launches,
  depositor     qwoop.address not null,
  amount        qwoop.micro not null,
  wallet_total  qwoop.micro not null,
  window_total  qwoop.micro not null,
  round         bigint not null,
  block_time    timestamptz not null,
  primary key (txid, event_index)
);
create index window_deposits_launch on qwoop.window_deposits (launch_id, round);

create table qwoop.window_settlements (
  launch_id      bigint primary key references qwoop.launches,
  txid           text not null,
  event_index    smallint not null,
  deposits       qwoop.micro not null,
  algo_spent     qwoop.micro not null,
  tokens         qwoop.micro not null,
  refund         qwoop.micro not null,
  fee_creator    qwoop.micro not null,
  fee_platform   qwoop.micro not null,
  fee_liquidity  qwoop.micro not null,
  real_algo      qwoop.micro not null,
  token_reserve  qwoop.micro not null,
  round          bigint not null,
  block_time     timestamptz not null,
  unique (txid, event_index)
);

create table qwoop.window_claims (
  txid         text not null,
  event_index  smallint not null,
  launch_id    bigint not null references qwoop.launches,
  holder       qwoop.address not null,
  deposit      qwoop.micro not null,
  tokens       qwoop.micro not null,
  refund       qwoop.micro not null,
  locked       boolean not null,
  round        bigint not null,
  primary key (txid, event_index)
);

-- Every price-moving event: the window settlement (one aggregate buy), curve trades, pool swaps.
create table qwoop.trades (
  txid                 text not null,
  event_index          smallint not null,
  launch_id            bigint not null references qwoop.launches,
  round                bigint not null,
  intra_round_offset   integer not null,
  trader               qwoop.address,  -- null only for the window settlement
  side                 text not null check (side in ('buy', 'sell')),
  algo_micro           qwoop.micro not null,
  tokens               qwoop.micro not null,
  fee_creator          qwoop.micro not null default 0,
  fee_platform         qwoop.micro not null default 0,
  fee_liquidity        qwoop.micro not null default 0,
  real_algo_after      qwoop.micro,
  token_reserve_after  qwoop.micro,
  price_after          numeric not null check (price_after > 0),
  phase                text not null check (phase in ('window', 'curve', 'pool')),
  via                  text not null default 'extern' check (via in ('qwoop', 'extern')),
  block_time           timestamptz not null,
  primary key (txid, event_index),
  check ((phase = 'window') = (trader is null))
);
create index trades_launch_time on qwoop.trades (launch_id, round desc, intra_round_offset desc, event_index desc);
create index trades_trader on qwoop.trades (trader, round desc);

create table qwoop.candles (
  launch_id     bigint not null references qwoop.launches,
  span          text not null check (span in ('1m', '5m', '15m', '1h', '4h', '1d')),
  start_at      timestamptz not null,
  open          numeric not null,
  high          numeric not null,
  low           numeric not null,
  close         numeric not null,
  volume_micro  qwoop.micro not null default 0,
  buys          integer not null default 0,
  sells         integer not null default 0,
  last_round    bigint not null,   -- position of the trade behind `close`
  last_offset   integer not null,
  last_event    smallint not null,
  phase         text not null check (phase in ('window', 'curve', 'pool')),
  primary key (launch_id, span, start_at),
  check (low > 0 and low <= least(open, close) and high >= greatest(open, close)),
  check (mod(extract(epoch from start_at)::bigint,
         case span when '1m' then 60 when '5m' then 300 when '15m' then 900
                   when '1h' then 3600 when '4h' then 14400 else 86400 end) = 0)
) with (fillfactor = 80);

create table qwoop.holders (
  launch_id    bigint not null references qwoop.launches,
  address      qwoop.address not null,
  balance      qwoop.micro not null default 0,  -- in-app balance (before claim)
  balance_asa  qwoop.micro not null default 0,  -- claimed to the wallet (claims only; transfers after that are not tracked yet)
  locked       qwoop.micro not null default 0,  -- the creator's window tokens, locked until graduation
  first_round  bigint not null,
  last_round   bigint not null,
  primary key (launch_id, address)
);
create index holders_top on qwoop.holders (launch_id, (balance + balance_asa) desc);
create index holders_address on qwoop.holders (address);

create table qwoop.graduations (
  launch_id      bigint primary key references qwoop.launches,
  txid           text not null,
  event_index    smallint not null,
  caller         qwoop.address not null,
  pool_address   qwoop.address not null,
  lp_asset_id    bigint not null,
  lp_locked      qwoop.micro not null,
  pool_algo      qwoop.micro not null,
  pool_tokens    qwoop.micro not null,
  locked_tokens  qwoop.micro not null,
  reward         qwoop.micro not null,
  round          bigint not null,
  block_time     timestamptz not null,
  unique (txid, event_index)
);

create table qwoop.harvests (
  txid         text not null,
  event_index  smallint not null,
  launch_id    bigint not null references qwoop.launches,
  caller       qwoop.address not null,
  lp_removed   qwoop.micro not null,
  algo         qwoop.micro not null,
  creator      qwoop.micro not null,
  platform     qwoop.micro not null,
  burned       qwoop.micro not null,
  round        bigint not null,
  block_time   timestamptz not null,
  primary key (txid, event_index)
);

create table qwoop.token_claims (
  txid         text not null,
  event_index  smallint not null,
  launch_id    bigint not null references qwoop.launches,
  holder       qwoop.address not null,
  amount       qwoop.micro not null,
  round        bigint not null,
  primary key (txid, event_index)
);

create table qwoop.creator_claims (
  txid         text not null,
  event_index  smallint not null,
  launch_id    bigint not null references qwoop.launches,
  creator      qwoop.address not null,
  amount       qwoop.micro not null,
  round        bigint not null,
  primary key (txid, event_index)
);

create table qwoop.platform_sweeps (
  txid         text not null,
  event_index  smallint not null,
  platform     qwoop.address not null,
  amount       qwoop.micro not null,
  round        bigint not null,
  primary key (txid, event_index)
);

create table qwoop.pokes (
  txid          text not null,
  event_index   smallint not null,
  caller        qwoop.address not null,
  treasury_cut  qwoop.micro not null,
  spent         qwoop.micro not null,
  on_curve      boolean not null,
  burned        qwoop.micro not null,
  reward        qwoop.micro not null,
  round         bigint not null,
  block_time    timestamptz not null,
  primary key (txid, event_index)
);

-- Theses live on chain, in the note of the buy (or launch) transaction, in the same group:
-- the chain proves the buy, its size and its time.
create table qwoop.theses (
  txid         text primary key,  -- the transaction whose note holds the thesis
  launch_id    bigint not null references qwoop.launches,
  author       qwoop.address not null,
  kind         text not null check (kind in ('launch', 'window', 'buy', 'update', 'exit')),
  body         text not null check (char_length(body) between 1 and 280),
  algo_micro   qwoop.micro not null default 0,  -- the position the thesis came with
  tokens       qwoop.micro not null default 0,
  round        bigint not null,
  block_time   timestamptz not null
);
create index theses_launch on qwoop.theses (launch_id, round desc);
create index theses_author on qwoop.theses (author, round desc);

-- First funder of each wallet seen trading (for the "bundle %" signal).
create table qwoop.wallet_fundings (
  address             qwoop.address primary key,
  funder              qwoop.address,
  first_funded_round  bigint,
  amount              qwoop.micro
);

create table qwoop.risk_scores (
  launch_id       bigint primary key references qwoop.launches,
  bundle_bps      integer not null check (bundle_bps between 0 and 10000),
  top10_bps       integer not null check (top10_bps between 0 and 10000),
  creator_launches integer not null default 0,
  creator_graduated integer not null default 0,
  computed_round  bigint not null
);

create table qwoop.algo_usd_1m (
  minute   timestamptz primary key check (extract(second from minute) = 0),
  usd      numeric not null check (usd > 0),
  sources  smallint not null check (sources > 0)
);

create table qwoop.keeper_jobs (
  kind        text not null check (kind in ('settle', 'graduate', 'harvest', 'poke')),
  launch_id   bigint not null default -1,  -- -1 for poke, which has no launch
  due_round   bigint not null,
  state       text not null default 'pending' check (state in ('pending', 'sent', 'done', 'skipped', 'failed')),
  attempts    integer not null default 0,
  last_error  text,
  txid        text,
  updated_at  timestamptz not null default now(),
  primary key (kind, launch_id, due_round)
);
create index keeper_jobs_pending on qwoop.keeper_jobs (due_round) where state = 'pending';

-- ------------------------------------------------------------------ written by the API (people's data)

create table qwoop.accounts (
  address       qwoop.address primary key,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  nfd           text,
  banned_at     timestamptz
);

create table qwoop.auth_nonces (
  nonce       text primary key check (char_length(nonce) >= 22),
  address     qwoop.address not null,
  domain      text not null,
  issued_at   timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz,
  check (expires_at > issued_at)
);

create table qwoop.sessions (
  id           uuid primary key,
  address      qwoop.address not null references qwoop.accounts,
  token_hash   bytea not null unique check (octet_length(token_hash) = 32),  -- SHA-256 of the opaque token
  created_at   timestamptz not null default now(),
  expires_at   timestamptz not null,
  revoked_at   timestamptz,
  user_agent   text,
  ip_hash      bytea
);
create index sessions_address on qwoop.sessions (address);

-- The creator's page: links and bio, signed by the creator's wallet; every edit is a new version.
create table qwoop.creator_profiles (
  launch_id   bigint not null references qwoop.launches,
  version     integer not null check (version > 0),
  author      qwoop.address not null,
  links       jsonb not null default '{}'::jsonb,
  bio         text not null default '' check (char_length(bio) <= 1000),
  signature   bytea not null,
  created_at  timestamptz not null default now(),
  primary key (launch_id, version)
);

create table qwoop.posts (
  id          uuid primary key,
  launch_id   bigint not null references qwoop.launches,
  author      qwoop.address not null references qwoop.accounts,
  parent_id   uuid references qwoop.posts,
  body        text not null check (char_length(body) between 1 and 500),
  created_at  timestamptz not null default now()
);
create index posts_launch on qwoop.posts (launch_id, created_at desc);

create table qwoop.reactions (
  post_id  uuid not null references qwoop.posts on delete cascade,
  address  qwoop.address not null references qwoop.accounts,
  kind     text not null check (kind in ('like')),
  primary key (post_id, address, kind)
);

create table qwoop.reports (
  id           uuid primary key,
  target       text not null check (target in ('thesis', 'post', 'launch')),
  target_id    text not null,
  reporter     qwoop.address not null references qwoop.accounts,
  reason       text not null check (char_length(reason) between 1 and 500),
  created_at   timestamptz not null default now(),
  resolved_at  timestamptz,
  resolution   text
);

-- Public moderation log: hiding never deletes, and every action is visible with its reason.
create table qwoop.moderation (
  target      text not null check (target in ('thesis', 'post', 'launch', 'account')),
  target_id   text not null,
  action      text not null check (action in ('hide', 'unhide', 'label')),
  label       text,
  reason      text not null,
  moderator   qwoop.address not null,
  created_at  timestamptz not null default now(),
  primary key (target, target_id, created_at)
);

create table qwoop.watchlists (
  address     qwoop.address not null references qwoop.accounts,
  launch_id   bigint not null references qwoop.launches,
  created_at  timestamptz not null default now(),
  primary key (address, launch_id)
);

create table qwoop.notifications (
  id          uuid primary key,
  address     qwoop.address not null references qwoop.accounts,
  kind        text not null,
  payload     jsonb not null,
  created_at  timestamptz not null default now(),
  read_at     timestamptz
);
create index notifications_unread on qwoop.notifications (address, created_at desc) where read_at is null;

-- One row per address per day, plus address = 'ALL' rows for the global daily budget.
create table qwoop.sponsor_ledger (
  address   text not null check (address = 'ALL' or address ~ '^[A-Z2-7]{58}$'),
  day       date not null,
  txns      integer not null default 0,
  fee_micro qwoop.micro not null default 0,
  primary key (address, day)
);

create table qwoop.sponsor_requests (
  quote_id    uuid primary key,
  address     qwoop.address not null,
  ip_hash     bytea,
  method      text not null,
  fee_micro   qwoop.micro not null,
  state       text not null default 'quoted' check (state in ('quoted', 'signed', 'sent', 'confirmed', 'rejected', 'expired')),
  txid        text,
  created_at  timestamptz not null default now()
);
create index sponsor_requests_created on qwoop.sponsor_requests (created_at);

-- ------------------------------------------------------------------ shared

-- Events to publish (WebSocket, keepers, notifications), written in the same transaction as the data.
create table qwoop.outbox (
  id          bigint generated always as identity primary key,
  topic       text not null,
  payload     jsonb not null,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz
);
create index outbox_unsent on qwoop.outbox (id) where sent_at is null;

-- ------------------------------------------------------------------ RLS and grants

do $$
declare
  t text;
  chain text[] := array['indexer_state', 'launches', 'curves', 'window_deposits', 'window_settlements', 'window_claims',
    'trades', 'candles', 'holders', 'graduations', 'harvests', 'token_claims', 'creator_claims', 'platform_sweeps',
    'pokes', 'theses', 'wallet_fundings', 'risk_scores', 'algo_usd_1m', 'keeper_jobs'];
  people text[] := array['accounts', 'auth_nonces', 'sessions', 'creator_profiles', 'posts', 'reactions', 'reports',
    'moderation', 'watchlists', 'notifications', 'sponsor_ledger', 'sponsor_requests'];
begin
  foreach t in array chain || people || array['outbox'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
  end loop;

  -- the indexer writes the chain tables; the API only reads them
  foreach t in array chain loop
    execute format('grant select, insert, update, delete on qwoop.%I to qwoop_indexer', t);
    execute format('create policy indexer_all on qwoop.%I for all to qwoop_indexer using (true) with check (true)', t);
    execute format('grant select on qwoop.%I to qwoop_api', t);
    execute format('create policy api_read on qwoop.%I for select to qwoop_api using (true)', t);
  end loop;

  -- the API writes people's data; the indexer never touches it
  foreach t in array people loop
    execute format('grant select, insert, update, delete on qwoop.%I to qwoop_api', t);
    execute format('create policy api_all on qwoop.%I for all to qwoop_api using (true) with check (true)', t);
  end loop;

  -- both write to the outbox; the dispatcher (in the indexer) marks rows sent
  grant select, insert, update on qwoop.outbox to qwoop_indexer, qwoop_api;
  create policy outbox_all on qwoop.outbox for all to qwoop_indexer, qwoop_api using (true) with check (true);
end
$$;

-- Supabase's browser roles get nothing, ever (they have no schema usage either).
do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on schema qwoop from anon;
    revoke all on all tables in schema qwoop from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on schema qwoop from authenticated;
    revoke all on all tables in schema qwoop from authenticated;
  end if;
end
$$;
