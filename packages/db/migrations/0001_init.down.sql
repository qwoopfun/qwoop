-- Drops everything 0001 created. The chain tables are rebuilt by `qwoop-indexer rebuild`;
-- people's data (sessions, profiles, posts) is lost, so this never runs on production without a backup.
drop schema if exists qwoop cascade;
drop role if exists qwoop_indexer;
drop role if exists qwoop_api;
