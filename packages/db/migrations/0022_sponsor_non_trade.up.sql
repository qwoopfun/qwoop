-- The sponsor's own cap on groups that earn the platform nothing (claims, locks, a launch): they are
-- counted under 'NT:<address>' (per address) and 'NT:ALL' (their share of the day's budget), next to
-- the existing rows, so free claims or lock extensions cannot spend the whole daily budget.
alter table qwoop.sponsor_ledger drop constraint sponsor_ledger_address_check;
alter table qwoop.sponsor_ledger add constraint sponsor_ledger_address_check
  check (address = 'ALL' or address ~ '^[A-Z2-7]{58}$' or address ~ '^IP:[0-9a-f]{64}$' or address ~ '^NT:(ALL|[A-Z2-7]{58})$');
