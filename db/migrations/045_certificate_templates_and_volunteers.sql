-- Canva brand template ids set by the chair on the Manage Certificates page.
-- template_key is 'track:<group_id>', 'area:<track_id>' (a subject area that
-- belongs to no track), 'none' (papers with neither), 'reviewer',
-- 'session_chair' or 'volunteer'.
CREATE TABLE IF NOT EXISTS public.certificate_templates (
    conference_id uuid NOT NULL REFERENCES public.conferences(conference_id) ON DELETE CASCADE,
    template_key text NOT NULL,
    brand_template_id text NOT NULL,
    PRIMARY KEY (conference_id, template_key)
);

-- Volunteers have no portal role, so the chair lists them for certificates.
CREATE TABLE IF NOT EXISTS public.conference_volunteers (
    volunteer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    conference_id uuid NOT NULL REFERENCES public.conferences(conference_id) ON DELETE CASCADE,
    name text NOT NULL,
    email text NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS conference_volunteers_email_idx
    ON public.conference_volunteers (conference_id, lower(email));

ALTER TABLE public.role_certificates DROP CONSTRAINT IF EXISTS role_certificates_role_check;
ALTER TABLE public.role_certificates ADD CONSTRAINT role_certificates_role_check
    CHECK (role IN ('reviewer', 'session_chair', 'invited_speaker', 'volunteer'));
