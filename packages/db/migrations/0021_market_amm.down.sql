drop index if exists qwoop.market_pools_asset_amm;
delete from qwoop.market_pools where amm = 'pact';
alter table qwoop.market_pools drop column if exists amm;
