-- Several factories (4 dec). The contracts are immutable: a bug is never fixed in place, a new
-- QwoopFactory (v2) is deployed next to v1, and v1's curves keep trading forever. Each factory
-- numbers its launches from 0, so a launch is (factory_app_id, launch_id), exactly as on chain:
--  1. launches gets factory_app_id and the composite primary key; asset_id stays unique on its own
--     (an ASA id is unique on the whole chain);
--  2. every table keyed by or pointing at a launch carries factory_app_id, with composite primary
--     and foreign keys, and its indexes lead with it;
--  3. platform_sweeps (logged by a factory) gets factory_app_id; pokes are logged by QwoopBuyback,
--     which every factory shares, so they stay as they are;
--  4. keeper_jobs is keyed on (kind, factory_app_id, launch_id, due_round); the poke, a buyback job,
--     uses factory 0 (and launch -1, as before);
--  5. by convention, a moderation or report row about a launch (target 'launch') names its asset id.
-- No data is carried over: the migration refuses to run once a launch is indexed (there is no
-- backfill path, on purpose). The new columns are covered by the tables' RLS policies and grants.

do $$
begin
  if exists (select 1 from qwoop.launches) then
    raise exception '0009_factories needs an empty qwoop.launches: it has no backfill path. Rebuild the chain tables from the factories'' first rounds instead.';
  end if;
end
$$;

-- the foreign keys to launches hang on its primary key: they go first
do $$
declare
  r record;
begin
  for r in select conrelid::regclass::text as tbl, conname from pg_constraint where contype = 'f' and confrelid = 'qwoop.launches'::regclass loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end
$$;

alter table qwoop.launches drop constraint launches_pkey;
alter table qwoop.launches add column factory_app_id bigint not null check (factory_app_id > 0);
alter table qwoop.launches add primary key (factory_app_id, launch_id);
-- the feed's "new" order: launch ids restart at 0 on every factory, rounds do not
drop index qwoop.launches_status;
create index launches_status on qwoop.launches (status, launch_round desc);
create index launches_recent on qwoop.launches (launch_round desc, factory_app_id desc, launch_id desc);

do $$
declare
  t text;
begin
  foreach t in array array['curves', 'window_deposits', 'window_settlements', 'window_claims', 'trades', 'candles', 'holders',
    'graduations', 'harvests', 'token_claims', 'creator_claims', 'theses', 'risk_scores', 'creator_profiles', 'posts', 'watchlists'] loop
    execute format('alter table qwoop.%I add column factory_app_id bigint not null', t);
    execute format('alter table qwoop.%I add foreign key (factory_app_id, launch_id) references qwoop.launches (factory_app_id, launch_id)', t);
  end loop;
end
$$;

alter table qwoop.curves drop constraint curves_pkey;
alter table qwoop.curves add primary key (factory_app_id, launch_id);
alter table qwoop.window_settlements drop constraint window_settlements_pkey;
alter table qwoop.window_settlements add primary key (factory_app_id, launch_id);
alter table qwoop.graduations drop constraint graduations_pkey;
alter table qwoop.graduations add primary key (factory_app_id, launch_id);
alter table qwoop.risk_scores drop constraint risk_scores_pkey;
alter table qwoop.risk_scores add primary key (factory_app_id, launch_id);
alter table qwoop.candles drop constraint candles_pkey;
alter table qwoop.candles add primary key (factory_app_id, launch_id, span, start_at);
alter table qwoop.holders drop constraint holders_pkey;
alter table qwoop.holders add primary key (factory_app_id, launch_id, address);
alter table qwoop.creator_profiles drop constraint creator_profiles_pkey;
alter table qwoop.creator_profiles add primary key (factory_app_id, launch_id, version);
alter table qwoop.watchlists drop constraint watchlists_pkey;
alter table qwoop.watchlists add primary key (address, factory_app_id, launch_id);

drop index qwoop.window_deposits_launch;
create index window_deposits_launch on qwoop.window_deposits (factory_app_id, launch_id, round);
drop index qwoop.trades_launch_time;
create index trades_launch_time on qwoop.trades (factory_app_id, launch_id, round desc, intra_round_offset desc, event_index desc);
drop index qwoop.trades_launch_block_time;
create index trades_launch_block_time on qwoop.trades (factory_app_id, launch_id, block_time desc, round desc, intra_round_offset desc, event_index desc);
drop index qwoop.holders_top;
create index holders_top on qwoop.holders (factory_app_id, launch_id, (balance + balance_asa + locked) desc) where kind = 'wallet';
drop index qwoop.theses_launch;
create index theses_launch on qwoop.theses (factory_app_id, launch_id, round desc);
drop index qwoop.posts_launch;
create index posts_launch on qwoop.posts (factory_app_id, launch_id, created_at desc);
drop index qwoop.posts_launch_feed;
create index posts_launch_feed on qwoop.posts (factory_app_id, launch_id, created_at desc, id desc) where parent_id is null;

alter table qwoop.platform_sweeps add column factory_app_id bigint not null check (factory_app_id > 0);

alter table qwoop.keeper_jobs add column factory_app_id bigint not null check (factory_app_id >= 0);
alter table qwoop.keeper_jobs add constraint keeper_jobs_poke_factory check ((kind = 'poke') = (factory_app_id = 0));
alter table qwoop.keeper_jobs drop constraint keeper_jobs_pkey;
alter table qwoop.keeper_jobs add primary key (kind, factory_app_id, launch_id, due_round);
