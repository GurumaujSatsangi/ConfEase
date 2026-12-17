-- Co-author details collected on the conference registration form: a short
-- bio and a photograph (stored on Cloudinary) for each co-author.
CREATE TABLE IF NOT EXISTS public.registration_co_authors (
    submission_id uuid NOT NULL REFERENCES public.submissions(submission_id) ON DELETE CASCADE,
    email character varying NOT NULL,
    name text,
    bio text NOT NULL,
    photo_url text NOT NULL,
    photo_public_id text,
    PRIMARY KEY (submission_id, email)
);
