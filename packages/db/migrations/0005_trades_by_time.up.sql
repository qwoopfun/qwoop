-- Trades of one launch by block time (4 dec, after a load test on 2,000,000 trades over 300 launches):
-- 1. the coins list reads every launch's last 24 hours of trades; with only trades_launch_time
--    (by round) Postgres scanned the whole table once per launch and hit the 15 s statement timeout,
--    with this index the same list takes about 0.2 s;
-- 2. "the last price before a time" (a call's price, the leaderboard's start price) orders on
--    block_time first, which never goes down from one round to the next, so it is the chain's order
--    and one step down this index.
create index trades_launch_block_time on qwoop.trades (launch_id, block_time desc, round desc, intra_round_offset desc, event_index desc);
