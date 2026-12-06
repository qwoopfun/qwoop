-- Window lookups by wallet (6 dec): profiles, positions and the social cards read a wallet's deposits and
-- claims, and the open-claims list checks a claim per (launch, holder); both scanned the whole table.
-- Leading with the wallet serves `where depositor = $1` / `where holder = $1` and the joins on
-- (wallet, factory, launch) alike. Small tables, so a plain index (the migration runs in a transaction).
create index if not exists window_deposits_depositor on qwoop.window_deposits (depositor, factory_app_id, launch_id);
create index if not exists window_claims_holder on qwoop.window_claims (holder, factory_app_id, launch_id);
