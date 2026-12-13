-- Rate limits and the short-lived per-deal store, for deployments that keep
-- them in Postgres instead of Upstash Redis. Times are Unix milliseconds from
-- the app's clock, so every instance agrees on window boundaries.

-- One counter per key and fixed window; the limiter weighs the previous window
-- to approximate a sliding window.
create table if not exists rate_limit_hits (
  key          text   not null,
  window_start bigint not null,
  hits         integer not null,
  primary key (key, window_start)
);

create table if not exists kv_entries (
  key        text   primary key,
  value      text   not null,
  expires_at bigint not null
);

create index if not exists kv_entries_expires_at on kv_entries (expires_at);
create index if not exists rate_limit_hits_window_start on rate_limit_hits (window_start);
