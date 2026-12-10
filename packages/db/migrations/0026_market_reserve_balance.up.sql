-- The Terminal's market cap (10 Dec, asked in the Telegram group): price x the supply in
-- circulation, which is the ASA's total minus what its reserve address holds (by convention the
-- tokens not yet released). The indexer reads that balance and refreshes it every few hours for the
-- tokens that still trade; until it is read, a token with a reserve address shows no market cap.
alter table qwoop.market_assets
  add column reserve_balance    numeric(20, 0) check (reserve_balance >= 0),
  add column reserve_balance_at timestamptz;
create index market_assets_reserve_due on qwoop.market_assets (reserve_balance_at nulls first) where reserve is not null and not deleted;
