-- The registration form asks which author (the primary author or one of the
-- co-authors) will present the paper. Stores that author's email.
-- Nullable: registrations made before this field existed have no value.
ALTER TABLE registration
  ADD COLUMN IF NOT EXISTS presenting_author character varying;
