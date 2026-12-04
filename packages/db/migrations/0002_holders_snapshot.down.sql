drop index qwoop.holders_top;
create index holders_top on qwoop.holders (launch_id, (balance + balance_asa) desc);
alter table qwoop.holders drop column kind;
drop index qwoop.launches_holders_due;
alter table qwoop.launches drop column holders_at, drop column holders_round, drop column holders_dirty;
