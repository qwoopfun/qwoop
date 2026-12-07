delete from qwoop.sponsor_ledger where address like 'NT:%';
alter table qwoop.sponsor_ledger drop constraint sponsor_ledger_address_check;
alter table qwoop.sponsor_ledger add constraint sponsor_ledger_address_check
  check (address = 'ALL' or address ~ '^[A-Z2-7]{58}$' or address ~ '^IP:[0-9a-f]{64}$');
