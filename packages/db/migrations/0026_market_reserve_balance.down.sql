drop index if exists qwoop.market_assets_reserve_due;
alter table qwoop.market_assets
  drop column if exists reserve_balance_at,
  drop column if exists reserve_balance;
