-- The round a cashback root was posted in (16 Dec, Neon review I3). A read of QwoopRewards from a node
-- that lags behind that round still shows the previous state: without the round, the poster could take
-- its own fresh root for one the guardian cancelled, mark the week 'cancelled' for good, and every later
-- week would stop on a live root the database calls cancelled. Null for the weeks posted before it.

alter table qwoop.reward_epochs add column posted_round bigint check (posted_round is null or posted_round > 0);
