-- Paper-wise oral presentation slots, imported by the chair from a CSV per
-- Track on the oral presentation page and shown to the authors as
-- "My Presentation Slot". mode is null when the CSV gave none; the author's
-- registered mode is shown instead.
CREATE TABLE IF NOT EXISTS public.presentation_slots (
    submission_id uuid PRIMARY KEY REFERENCES public.submissions(submission_id) ON DELETE CASCADE,
    slot_date date NOT NULL,
    start_time time without time zone NOT NULL,
    end_time time without time zone NOT NULL,
    mode text CHECK (mode IN ('Online', 'Offline')),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CHECK (end_time > start_time)
);
