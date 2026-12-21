-- The outbox is read by a cursor. With one writer an id cursor was enough; the event stream for bots
-- (21 Dec) adds a second writer (the Terminal's trades, from the market loop, alongside the launchpad's
-- events), and two writers break an id cursor: transaction A takes id 100, B takes 101 and commits
-- first, a reader moves past 101, and A's row 100 is never read. Each row now carries the id of the
-- transaction that wrote it, and readers take only rows of transactions older than every transaction
-- still running (pg_snapshot_xmin), in (xid, id) order: a row that commits later always sorts after
-- what was already read. Postgres 13+.

alter table qwoop.outbox add column xid xid8 not null default pg_current_xact_id();
create index outbox_xid on qwoop.outbox (xid, id);
