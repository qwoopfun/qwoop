alter table qwoop.profiles
  drop column if exists banner,
  drop column if exists banner_v,
  drop column if exists x,
  drop column if exists telegram,
  drop column if exists website;
