-- Attestation log: every decision the price signer makes, accepted or rejected,
-- with the raw upstream responses it was based on. Written before a signature
-- is returned; the verification page and the Pump Test read from it.

create table if not exists attestations (
  id                  bigint generated always as identity primary key,
  deal                text        not null,
  mint                text        not null,
  -- live: CoinGecko data; fixture: the recorded devnet market (simulated test data).
  mode                text        not null check (mode in ('live', 'fixture')),
  decision            text        not null check (decision in ('accepted', 'rejected')),
  reason              text,
  code                text,
  price_usd_e18       numeric(40, 0),
  liquidity_usd_cents numeric(40, 0),
  pool_count          smallint,
  pools_json          jsonb       not null,
  pools_hash          text,
  flags               smallint,
  -- Unix seconds. evaluated_at is the guard window's end; issued_at and
  -- expires_at are the signed message's fields (accepted only).
  evaluated_at        bigint      not null,
  issued_at           bigint,
  expires_at          bigint,
  message_hex         text,
  message_digest      text,
  signature_hex       text,
  attester            text        not null,
  guard_report_json   jsonb       not null,
  source_hashes_json  jsonb       not null,
  created_at          timestamptz not null default now(),
  constraint accepted_is_signed check (
    (decision = 'accepted') = (message_hex is not null and signature_hex is not null and message_digest is not null)
  )
);

create index if not exists attestations_deal_idx on attestations (deal, created_at desc);
create index if not exists attestations_mint_idx on attestations (mint, created_at desc);
create unique index if not exists attestations_digest_idx on attestations (message_digest) where message_digest is not null;

-- The raw response bodies, kept alongside so any decision can be re-checked.
create table if not exists attestation_sources (
  attestation_id bigint not null references attestations (id) on delete cascade,
  ordinal        smallint not null,
  kind           text     not null check (kind in ('token', 'candles')),
  pool           text,
  url            text     not null,
  sha256         text     not null,
  fetched_at_ms  bigint   not null,
  body           text     not null,
  primary key (attestation_id, ordinal)
);
