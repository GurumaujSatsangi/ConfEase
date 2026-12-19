-- Answers collected outside the app (a Google Form) that prefill the
-- registration form. Kept apart from registration, where a row means the
-- paper is already registered and the form is closed.
CREATE TABLE IF NOT EXISTS public.registration_prefill (
    submission_id uuid PRIMARY KEY REFERENCES public.submissions(submission_id) ON DELETE CASCADE,
    mode_of_presentation text NOT NULL CHECK (mode_of_presentation IN ('Online', 'Offline')),
    attending_offline integer NOT NULL CHECK (attending_offline BETWEEN 0 AND 999)
);
