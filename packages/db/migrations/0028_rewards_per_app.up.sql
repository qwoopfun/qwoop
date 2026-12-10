-- QwoopRewardsV2 (10 Dec): the second factory pays its surplus to a second rewards app (the
-- GHSA-xpm4 fix), while the first factory keeps paying the first one. Each rewards app has its own
-- weekly roots, lists and claims, so the cashback tables are keyed by the app now.
--
-- Every row before this migration belongs to the first rewards app, whose id the database does not
-- know: they get 0, and the indexer writes the app's id over the 0 when it starts
-- (adoptLegacyRewardRows; the entries follow through the foreign key). No row is written with 0 after
-- that: the column has no default.

alter table qwoop.reward_entries drop constraint reward_entries_week_start_fkey;
alter table qwoop.reward_entries drop constraint reward_entries_pkey;
alter table qwoop.reward_epochs drop constraint reward_epochs_pkey;

alter table qwoop.reward_epochs add column rewards_app_id bigint not null default 0 check (rewards_app_id >= 0);
alter table qwoop.reward_entries add column rewards_app_id bigint not null default 0;
alter table qwoop.reward_claims add column rewards_app_id bigint not null default 0 check (rewards_app_id >= 0);
alter table qwoop.reward_epochs alter column rewards_app_id drop default;
alter table qwoop.reward_entries alter column rewards_app_id drop default;
alter table qwoop.reward_claims alter column rewards_app_id drop default;

alter table qwoop.reward_epochs add primary key (rewards_app_id, week_start);
alter table qwoop.reward_entries add primary key (rewards_app_id, week_start, address);
alter table qwoop.reward_entries
  add constraint reward_entries_epoch_fkey foreign key (rewards_app_id, week_start)
  references qwoop.reward_epochs (rewards_app_id, week_start) on delete cascade on update cascade;
