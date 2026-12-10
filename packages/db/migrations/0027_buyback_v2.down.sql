drop table if exists qwoop.buyback_harvests;
delete from qwoop.pokes where buyback_app_id is not null;
alter table qwoop.pokes drop constraint if exists pokes_v2_fields;
alter table qwoop.pokes
  drop column if exists lp_added,
  drop column if exists lp_spend,
  drop column if exists burn_spend,
  drop column if exists buyback_app_id;
