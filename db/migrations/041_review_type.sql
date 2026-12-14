-- Adds review_type ('AI' | 'Human') to peer_review and revised_submissions,
-- so the chair's new "Import Reviews" feature on view-submissions (CSV/
-- Excel import, for conferences that run review offline) can tag each
-- imported row as an AI or Human reviewer. Meta-type import rows don't use
-- this column at all - they're written straight into meta_reviewer_decision,
-- same table/shape the meta-reviewer's own recommendation already uses.
--
-- Nullable, defaulting existing (and future ordinary) rows to 'Human' -
-- every review recorded before this feature existed was a human reviewer's
-- own submission through POST /mark-as-reviewed or /mark-as-re-reviewed,
-- and those two routes are untouched, so they'll keep writing 'Human' here
-- via the column default without needing any code change.
ALTER TABLE peer_review ADD COLUMN IF NOT EXISTS review_type text DEFAULT 'Human';
ALTER TABLE revised_submissions ADD COLUMN IF NOT EXISTS review_type text DEFAULT 'Human';

UPDATE peer_review SET review_type = 'Human' WHERE review_type IS NULL;
UPDATE revised_submissions SET review_type = 'Human' WHERE review_type IS NULL;
