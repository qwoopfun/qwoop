-- Drops what 0009 added, back to one factory keyed by launch_id alone. Refused when launches of
-- more than one factory are stored: their launch ids collide.
do $$
begin
  if (select count(distinct factory_app_id) from qwoop.launches) > 1 then
    raise exception 'reverting 0009_factories: launches of several factories are stored, their launch ids would collide';
  end if;
end
$$;

do $$
declare
  r record;
begin
  for r in select conrelid::regclass::text as tbl, conname from pg_constraint where contype = 'f' and confrelid = 'qwoop.launches'::regclass loop
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
  end loop;
end
$$;

-- dropping the column drops the composite keys and the indexes on it
alter table qwoop.keeper_jobs drop column factory_app_id;
alter table qwoop.keeper_jobs add primary key (kind, launch_id, due_round);
alter table qwoop.platform_sweeps drop column factory_app_id;

do $$
declare
  t text;
begin
  foreach t in array array['curves', 'window_deposits', 'window_settlements', 'window_claims', 'trades', 'candles', 'holders',
    'graduations', 'harvests', 'token_claims', 'creator_claims', 'theses', 'risk_scores', 'creator_profiles', 'posts', 'watchlists'] loop
    execute format('alter table qwoop.%I drop column factory_app_id', t);
  end loop;
end
$$;

drop index qwoop.launches_recent;
alter table qwoop.launches drop column factory_app_id;
alter table qwoop.launches add primary key (launch_id);
drop index qwoop.launches_status;
create index launches_status on qwoop.launches (status, launch_id desc);

alter table qwoop.curves add primary key (launch_id);
alter table qwoop.window_settlements add primary key (launch_id);
alter table qwoop.graduations add primary key (launch_id);
alter table qwoop.risk_scores add primary key (launch_id);
alter table qwoop.candles add primary key (launch_id, span, start_at);
alter table qwoop.holders add primary key (launch_id, address);
alter table qwoop.creator_profiles add primary key (launch_id, version);
alter table qwoop.watchlists add primary key (address, launch_id);

do $$
declare
  t text;
begin
  foreach t in array array['curves', 'window_deposits', 'window_settlements', 'window_claims', 'trades', 'candles', 'holders',
    'graduations', 'harvests', 'token_claims', 'creator_claims', 'theses', 'risk_scores', 'creator_profiles', 'posts', 'watchlists'] loop
    execute format('alter table qwoop.%I add foreign key (launch_id) references qwoop.launches', t);
  end loop;
end
$$;

create index window_deposits_launch on qwoop.window_deposits (launch_id, round);
create index trades_launch_time on qwoop.trades (launch_id, round desc, intra_round_offset desc, event_index desc);
create index trades_launch_block_time on qwoop.trades (launch_id, block_time desc, round desc, intra_round_offset desc, event_index desc);
create index holders_top on qwoop.holders (launch_id, (balance + balance_asa + locked) desc) where kind = 'wallet';
create index theses_launch on qwoop.theses (launch_id, round desc);
create index posts_launch on qwoop.posts (launch_id, created_at desc);
create index posts_launch_feed on qwoop.posts (launch_id, created_at desc, id desc) where parent_id is null;
