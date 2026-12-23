-- the pools nobody traded have no first and last trade to go back to
delete from qwoop.market_pools where last_trade_at is null;
alter table qwoop.market_pools
  drop constraint market_pools_untraded,
  drop constraint market_pools_read,
  drop column known_before_trade,
  drop column reserves_read_at,
  drop column reserves_round,
  alter column last_event drop default,
  alter column last_offset drop default,
  alter column last_round drop default,
  alter column last_trade_at set not null,
  alter column first_trade_at set not null,
  alter column first_round set not null;
