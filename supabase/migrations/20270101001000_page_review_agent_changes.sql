-- What the last fix did to a page, slot by slot (before and after wording), so staff can read each edit in place.
-- Staff only, like the rest of page_reviews; replaced by every fix run.
alter table public.page_reviews add column agent_changes jsonb;
