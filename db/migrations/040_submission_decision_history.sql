-- Keeps every published decision round for a submission, not just the
-- latest one. Before this, submissions.meta_reviewer_status/
-- meta_reviewer_remarks and submission_status/remarks (migration 039)
-- held only the CURRENT round's decision - once a revised paper went
-- through a second round of review/meta-review/chair decision, publishing
-- that round silently overwrote the first round's decision, so the chair
-- could no longer see what they (or the meta-reviewer) had decided the
-- first time around.
--
-- One row is appended here every time a decision is actually published
-- (POST /publish/review-results or POST
-- /chair/dashboard/publish-submission-decision/:id) - never updated or
-- deleted afterwards, so "Round 1", "Round 2", etc. on the chair's Review
-- Details modal are simply this table's rows for that submission, in order.
CREATE TABLE IF NOT EXISTS public.submission_decision_history (
    id bigserial PRIMARY KEY,
    submission_id uuid NOT NULL,
    meta_reviewer_status character varying,
    meta_reviewer_remarks text,
    chair_status character varying,
    chair_remarks text,
    decided_at timestamp without time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS submission_decision_history_submission_id_idx
  ON public.submission_decision_history (submission_id);
