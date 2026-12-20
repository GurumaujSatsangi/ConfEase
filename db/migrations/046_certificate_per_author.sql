-- Each author and co-author of a paper gets a certificate of their own, so
-- the key becomes (paper, author) instead of the paper alone.
--
-- author_email is stored in lower case. Rows from before this change keep ''
-- (one certificate naming every author); they stay downloadable until the
-- author's own certificate is generated.
--
-- Safe to run more than once.
BEGIN;

ALTER TABLE public.certificates ADD COLUMN IF NOT EXISTS author_email text NOT NULL DEFAULT '';
ALTER TABLE public.certificates DROP CONSTRAINT IF EXISTS certificates_pkey;
ALTER TABLE public.certificates ADD CONSTRAINT certificates_pkey PRIMARY KEY (submission_id, author_email);

COMMIT;
