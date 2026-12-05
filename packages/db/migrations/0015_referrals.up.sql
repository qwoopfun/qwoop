-- Terminal referrals (5 dec), three levels. Whoever brought a trader in gets 20% of the Terminal fee
-- on that trader's swaps, the one who brought them in 3%, the level above 2%; the rest goes to
-- QwoopBuyback as before, and the trader pays the same 0.5%. The shares are paid on chain, inside
-- the trader's own swap group (apps/api/src/referrals.ts); these tables only remember who brought
-- whom, the codes in the links, and the payouts of groups the API saw confirmed.
--
-- People's data: the API reads and writes it, the indexer never sees it.

-- the short code in a qwoop.fun/?ref=<code> link: 8 base32 characters derived from the address
create table qwoop.referral_codes (
  code        text primary key check (code ~ '^[a-z2-7]{8}$'),
  address     qwoop.address not null unique,
  created_at  timestamptz not null default now()
);

-- who brought whom: set once, by the trader's first confirmed swap carrying a referral, never changed
create table qwoop.referrals (
  trader      qwoop.address primary key,
  referrer    qwoop.address not null,
  created_at  timestamptz not null default now(),
  check (trader <> referrer)
);
create index referrals_referrer on qwoop.referrals (referrer);

-- one row per referral payment in a confirmed group (the chain holds the same payments)
create table qwoop.referral_payouts (
  txid        text not null,
  level       smallint not null check (level between 1 and 3),
  referrer    qwoop.address not null,
  trader      qwoop.address not null,
  amount      bigint not null check (amount >= 0),
  round       bigint not null check (round > 0),
  created_at  timestamptz not null default now(),
  primary key (txid, level)
);
create index referral_payouts_referrer on qwoop.referral_payouts (referrer, created_at desc);

do $$
declare t text;
begin
  foreach t in array array['referral_codes', 'referrals', 'referral_payouts'] loop
    execute format('alter table qwoop.%I enable row level security', t);
    execute format('revoke all on qwoop.%I from public', t);
    execute format('grant select, insert on qwoop.%I to qwoop_api', t);
    execute format('create policy api_rw on qwoop.%I for all to qwoop_api using (true) with check (true)', t);
    if exists (select 1 from pg_roles where rolname = 'anon') then
      execute format('revoke all on qwoop.%I from anon', t);
    end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then
      execute format('revoke all on qwoop.%I from authenticated', t);
    end if;
  end loop;
end
$$;
