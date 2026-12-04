-- Drops what 0004 added. Follows are people's data: never run on production without a backup.
drop index qwoop.posts_launch_feed;
drop index qwoop.posts_author;
drop index qwoop.posts_feed;
alter table qwoop.reactions drop column created_at;
drop table qwoop.follows;
