drop index qwoop.platform_sweeps_time;
drop index qwoop.pokes_time;
drop index qwoop.harvests_time;
drop index qwoop.window_deposits_time;
drop index qwoop.graduations_time;
drop index qwoop.launches_time;
drop index qwoop.trades_time;
drop table qwoop.reward_claims;
alter table qwoop.platform_sweeps drop column block_time;
