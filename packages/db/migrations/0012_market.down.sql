drop table qwoop.market_candles;
drop table qwoop.market_trades;
drop table qwoop.market_pools;
drop table qwoop.market_assets;
delete from qwoop.indexer_state where name = 'market';
