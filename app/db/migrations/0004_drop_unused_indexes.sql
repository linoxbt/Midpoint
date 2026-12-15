-- Drop two indexes no query uses (audit S19).
--
-- attestations_deal_idx and attestations_mint_idx (0001) served lookups by
-- deal and by mint that the app never makes: every read is by
-- message_digest (attestations_digest_idx), and the prune steps filter on
-- decision and created_at. Each insert paid to maintain both.

drop index if exists attestations_deal_idx;
drop index if exists attestations_mint_idx;
