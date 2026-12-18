-- The numbers page's post-quantum split (18 Dec) reads the swaps built by the Qwoop Terminal
-- (via = 'qwoop') by time. qwoop.market_trades holds every ASA/ALGO swap on Tinyman v2 and Pact, so the
-- time index alone walks all of them for a long period; this partial index holds only the
-- Terminal's own swaps. The answers are the same without it, only slower.

create index market_trades_qwoop_time on qwoop.market_trades (block_time) where via = 'qwoop';
