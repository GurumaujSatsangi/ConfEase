-- Separates the chair's own final decision (POST
-- /chair/dashboard/submit-final-decision/:id) from a meta-reviewer's
-- recommendation (POST /submit-meta-reviewer-decision/:id). Both used to
-- share the single meta_reviewer_decision staging slot, so a chair's
-- decision silently overwrote the meta-reviewer's recommendation there -
-- once published, nothing recorded what the meta-reviewer had actually
-- recommended, only what the chair finally decided.
--
-- chair_final_decision mirrors meta_reviewer_decision's shape exactly
-- (same staging-table pattern: one row per submission, cleared once
-- /publish/review-results or /chair/dashboard/publish-submission-decision
-- applies it).
CREATE TABLE IF NOT EXISTS public.chair_final_decision (
    submission_id uuid NOT NULL,
    status character varying,
    remarks text
);

ALTER TABLE ONLY public.chair_final_decision
    DROP CONSTRAINT IF EXISTS chair_final_decision_pkey;
ALTER TABLE ONLY public.chair_final_decision
    ADD CONSTRAINT chair_final_decision_pkey PRIMARY KEY (submission_id);

-- A permanent snapshot of the meta-reviewer's recommendation as it stood
-- at publish time, kept alongside submissions.submission_status/remarks
-- (which hold the chair's actual final decision) so both can be shown
-- side by side afterwards - on the author's final camera-ready page, the
-- rejected-reviews page, and the chair's own Review Details modal.
ALTER TABLE public.submissions
  ADD COLUMN IF NOT EXISTS meta_reviewer_status character varying,
  ADD COLUMN IF NOT EXISTS meta_reviewer_remarks text;
