revoke delete on qwoop.outbox from qwoop_indexer;
drop policy outbox_api_read on qwoop.outbox;
drop policy outbox_indexer on qwoop.outbox;
create policy outbox_all on qwoop.outbox for all to qwoop_indexer, qwoop_api using (true) with check (true);
grant insert, update on qwoop.outbox to qwoop_api;

drop index qwoop.sessions_expires;
drop index qwoop.auth_nonces_expires;
drop index qwoop.outbox_created;
drop index qwoop.sponsor_requests_ip;

delete from qwoop.sponsor_ledger where address like 'IP:%';
alter table qwoop.sponsor_ledger drop constraint sponsor_ledger_address_check;
alter table qwoop.sponsor_ledger add constraint sponsor_ledger_address_check check (address = 'ALL' or address ~ '^[A-Z2-7]{58}$');
