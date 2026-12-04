-- Drops what 0008 added.
drop index qwoop.keeper_jobs_pending;
create index keeper_jobs_pending on qwoop.keeper_jobs (due_round) where state = 'pending';

alter table qwoop.keeper_jobs drop column next_attempt_at;

alter table qwoop.indexer_state
  drop column block_round,
  drop column block_time,
  drop column heartbeat_at;
