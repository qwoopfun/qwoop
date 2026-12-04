-- After graduation a token moves in plain ASA transfers, which the indexer does not follow one by
-- one: the holders of a graduated launch are re-read from the Algorand indexer's balances (a
-- snapshot), soon after any activity on the token and at least hourly. Trades still move the rows
-- between snapshots; each snapshot replaces the wallet balances.
alter table qwoop.launches
  add column holders_dirty boolean not null default false,  -- activity since the last snapshot
  add column holders_round bigint,                          -- the indexer round of the last snapshot
  add column holders_at timestamptz;                        -- when it was taken
create index launches_holders_due on qwoop.launches (holders_at nulls first) where status = 'graduated';

-- What an address is, so the pool, the BurnVault and Qwoop's apps never count as a top holder.
alter table qwoop.holders
  add column kind text not null default 'wallet' check (kind in ('wallet', 'pool', 'burn', 'app'));
drop index qwoop.holders_top;
create index holders_top on qwoop.holders (launch_id, (balance + balance_asa + locked) desc) where kind = 'wallet';
