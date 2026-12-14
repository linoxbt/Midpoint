-- Bounded growth for the attestation log (audit S9).
--
-- Raw upstream bodies are stored once per sha256 in source_bodies; new
-- attestation_sources rows reference them by hash and leave `body` null.
-- Rows written before this migration keep their inline body, and readers
-- take coalesce(inline, shared), so every attestation still returns the
-- exact bytes it was based on.
--
-- Refusals (decision = 'rejected') are pruned in small batches: their source
-- rows after a few days (sources_pruned marks the row), the rows themselves
-- after longer, then shared bodies nothing references any more. Accepted
-- attestations and their sources are never pruned: the verification page
-- and /api/attestations/[digest] serve them for good.

create table if not exists source_bodies (
  sha256       text        primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  body         text        not null,
  -- Touched by every write that references the body, so the orphan sweep
  -- never removes a body that a concurrent write has just started to use.
  last_used_at timestamptz not null default now()
);

alter table attestation_sources alter column body drop not null;
alter table attestations add column if not exists sources_pruned boolean not null default false;

-- The orphan sweep looks sources up by hash.
create index if not exists attestation_sources_sha256_idx on attestation_sources (sha256);
-- The refusal prune walks refusals oldest first.
create index if not exists attestations_refusals_unpruned_idx
  on attestations (created_at) where decision = 'rejected' and not sources_pruned;
create index if not exists attestations_refusals_idx
  on attestations (created_at) where decision = 'rejected';
create index if not exists source_bodies_last_used_idx on source_bodies (last_used_at);
