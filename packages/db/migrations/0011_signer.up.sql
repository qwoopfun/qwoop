-- How each trade and Window deposit was signed (4 dec): the numbers page shows the post-quantum
-- share, the trades that came from Falcon-1024 accounts. Read from the signature of the user's own
-- transaction (the root of the group when the event is logged by an inner call):
--   sig    an ordinary Ed25519 account
--   pqsig  a native Falcon-1024 account (post-quantum)
--   lsig   a logic signature (a smart signature account, Falcon or not: not counted as post-quantum)
--   msig   a multisig
-- Null for a row whose signature was not seen (indexed before this migration, or an inner call
-- with no signed root). Nothing else reads it, so no backfill: every database was empty.

alter table qwoop.trades add column signer text check (signer in ('sig', 'pqsig', 'lsig', 'msig'));
alter table qwoop.window_deposits add column signer text check (signer in ('sig', 'pqsig', 'lsig', 'msig'));
