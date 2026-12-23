-- A price for any token with a funded pool, traded or not (22 Dec). Until now a pool got its row at the
-- first swap the Terminal saw (it reads the chain from 5 Dec 2026), so a token nobody had traded since was
-- missing, whatever its pool held. The indexer now also reads every Tinyman v2 and Pact V2 pool's own state
-- from time to time (apps/indexer poolsweep.ts): a pool it finds gets a row with its reserves and no trade.
--
-- Nothing is invented for such a pool: its first and last trade stay null until a swap is seen, and
-- last_round 0 says no trade was applied. The same read corrects the reserves of the pools already listed
-- after liquidity was added or taken out without a swap.
alter table qwoop.market_pools
  alter column first_round drop not null,
  alter column first_trade_at drop not null,
  alter column last_trade_at drop not null,
  alter column last_round set default 0,
  alter column last_offset set default 0,
  alter column last_event set default 0,
  -- the round and time of the last read of the pool's own state; null: only swaps so far
  add column reserves_round bigint,
  add column reserves_read_at timestamptz,
  -- in the first full read: it was there before we knew it, so its first swap seen is not a new pair
  add column known_before_trade boolean not null default false,
  add constraint market_pools_untraded check ((last_trade_at is null) = (first_trade_at is null) and (last_trade_at is not null or reserves_read_at is not null)),
  add constraint market_pools_read check ((reserves_round is null) = (reserves_read_at is null));
