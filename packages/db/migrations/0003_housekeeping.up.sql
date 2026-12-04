-- Housekeeping after the backend audit (4 dec):
-- 1. the sponsor's per-IP cap is reserved in sponsor_ledger, in the same transaction as the others,
--    under the key 'IP:<sha256 hex>' (the IP itself is never stored);
-- 2. the tables that only grow get cleaned: the indexer may delete old outbox rows, the API cleans
--    its own (nonces, sessions, sponsor requests);
-- 3. the API reads the outbox and never writes it.
alter table qwoop.sponsor_ledger drop constraint sponsor_ledger_address_check;
alter table qwoop.sponsor_ledger add constraint sponsor_ledger_address_check
  check (address = 'ALL' or address ~ '^[A-Z2-7]{58}$' or address ~ '^IP:[0-9a-f]{64}$');

create index sponsor_requests_ip on qwoop.sponsor_requests (ip_hash, created_at);
create index outbox_created on qwoop.outbox (created_at);
create index auth_nonces_expires on qwoop.auth_nonces (expires_at);
create index sessions_expires on qwoop.sessions (expires_at);

revoke insert, update on qwoop.outbox from qwoop_api;
drop policy outbox_all on qwoop.outbox;
create policy outbox_indexer on qwoop.outbox for all to qwoop_indexer using (true) with check (true);
create policy outbox_api_read on qwoop.outbox for select to qwoop_api using (true);
grant delete on qwoop.outbox to qwoop_indexer;
