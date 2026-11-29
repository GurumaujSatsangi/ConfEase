-- Lets a chair manually add an invited speaker's full invited-talk entry
-- (name, email, photo, title, abstract, about me) from the Manage Invited
-- Talks page, without creating a portal account or sending any email -
-- for speakers who already agreed offline and won't use the portal
-- themselves. manually_added flags these rows so the UI can badge them.
ALTER TABLE invited_talk_submissions
  ADD COLUMN IF NOT EXISTS about_me text,
  ADD COLUMN IF NOT EXISTS manually_added boolean NOT NULL DEFAULT false;
