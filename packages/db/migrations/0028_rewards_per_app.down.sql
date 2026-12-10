-- Back to one rewards app: the rows of every app but the oldest (the smallest id) go.
delete from qwoop.reward_epochs where rewards_app_id <> (select coalesce(min(rewards_app_id), 0) from qwoop.reward_epochs);
delete from qwoop.reward_claims where rewards_app_id <> (select coalesce(min(rewards_app_id), 0) from qwoop.reward_claims);

alter table qwoop.reward_entries drop constraint if exists reward_entries_epoch_fkey;
alter table qwoop.reward_entries drop constraint if exists reward_entries_pkey;
alter table qwoop.reward_epochs drop constraint if exists reward_epochs_pkey;

alter table qwoop.reward_entries drop column if exists rewards_app_id;
alter table qwoop.reward_epochs drop column if exists rewards_app_id;
alter table qwoop.reward_claims drop column if exists rewards_app_id;

alter table qwoop.reward_epochs add primary key (week_start);
alter table qwoop.reward_entries add primary key (week_start, address);
alter table qwoop.reward_entries add constraint reward_entries_week_start_fkey foreign key (week_start) references qwoop.reward_epochs on delete cascade;
