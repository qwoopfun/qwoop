-- Profile banner and links (6 dec): a wide picture over the profile (1500 x 500 WebP, made by the API
-- from the wallet's upload and kept here, not on IPFS: Pinata's free plan holds 500 files for good)
-- and three links: an X handle, a Telegram username and an https website.
alter table qwoop.profiles
  add column banner    bytea check (banner is null or octet_length(banner) <= 400000),
  add column banner_v  text  check (banner_v is null or banner_v ~ '^[0-9a-f]{16}$'),
  add column x         text  check (x is null or x ~ '^[A-Za-z0-9_]{1,15}$'),
  add column telegram  text  check (telegram is null or telegram ~ '^[A-Za-z0-9_]{5,32}$'),
  add column website   text  check (website is null or (char_length(website) <= 100 and website ~ '^https://'));
