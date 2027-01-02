-- Synthetic records for the end-to-end run. Every name, number and date is invented; none is Langford data.
begin;
-- Only into an empty database. On one that holds records (a local copy of the public data, say) these ids would
-- collide with, or sit among, real ones: this stops before the first row.
do $$ begin
  if exists (select from matters) or exists (select from meetings) then
    raise exception 'The replay seed is for an empty database, and this one has records. Nothing was loaded.';
  end if;
end $$;
-- The worker builds a scraper for every job; the base URL is a closed local port so nothing can reach the City's site.
insert into municipalities (id, slug, name, short_name, province, source_config) values (1, 'langford', 'City of Langford', 'Langford', 'BC', '{"type": "civicweb", "base_url": "http://127.0.0.1:9"}');
insert into organizations (id, name, classification, municipality_id) values (1, 'Council', 'Council', 1);
insert into meetings (id, organization_id, municipality_id, title, meeting_date, type, status, has_agenda, has_minutes, slug) values
  (2,  1, 1, 'Regular Council Meeting', '2022-03-01', 'Regular Council', 'Occurred', true, true, '2022-03-01-regular-council'),
  (9,  1, 1, 'Regular Council Meeting', '2022-04-19', 'Regular Council', 'Occurred', true, true, '2022-04-19-regular-council'),
  (30, 1, 1, 'Regular Council Meeting', '2010-02-01', 'Regular Council', 'Occurred', true, true, '2010-02-01-regular-council');

-- 1. A rezoning whose page stops at third reading. Its adoption is filed under another item, beside another bylaw.
insert into matters (id, municipality_id, title, identifier, slug, category, status, first_seen, last_seen, plain_english_summary, meta) values
  (101, 1, 'Rockland Road rezoning (Bylaw No. 3011)', 'Bylaw 3011', 'rockland-road-rezoning-bylaw-3011', 'Development', 'Third Reading', '2022-03-01', '2022-03-01',
   'A proposal to rezone 410 Rockland Road for a four-storey apartment building.',
   '{"status_line": "One step from final approval: Council gave the bylaw third reading on March 1, 2022."}'),
  (102, 1, 'Bylaw adoptions, April 19, 2022', null, 'bylaw-adoptions-2022-04-19', 'Administration', 'Adopted', '2022-04-19', '2022-04-19',
   'Council adopted bylaws at its April 19, 2022 meeting.', '{}');
insert into agenda_items (id, meeting_id, matter_id, item_order, title, plain_english_summary, slug) values
  (21,   2, 101, '8.1', 'Bylaw No. 3011: 410 Rockland Road (THIRD READING)', 'Council gave third reading to Bylaw No. 3011, which rezones 410 Rockland Road for a four-storey apartment building.', '8-1-bylaw-3011-third-reading'),
  (3802, 9, 102, '9.2', 'Bylaws for adoption', 'Council adopted two bylaws.', '9-2-bylaws-for-adoption');
insert into motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) values
  (21,   2, 21,   'That Council give Bylaw No. 3011 third reading.', 'CARRIED', 'Carried', 'm-21'),
  (3802, 9, 3802, 'That Council adopt Bylaw No. 3011.', 'CARRIED', 'Carried', 'm-3802'),
  (3803, 9, 3802, 'That Council adopt Bylaw No. 3027.', 'CARRIED', 'Carried', 'm-3803');

-- 2. One general grants file (1770-01) holding an unrelated applicant's request beside the subject's own.
insert into matters (id, municipality_id, title, identifier, slug, category, status, first_seen, last_seen, plain_english_summary, meta) values
  (201, 1, 'Harvest Fair funding (2010)', '1770-01', 'harvest-fair-funding-2010', 'Finance', 'Approved', '2010-02-01', '2010-02-01',
   'Council funded the 2010 Harvest Fair.', '{"status_line": "Approved: Council granted 5000 dollars on February 1, 2010."}');
insert into agenda_items (id, meeting_id, matter_id, item_order, title, plain_english_summary, slug) values
  (11, 30, 201, '7.1', 'Harvest Fair Society: funding request (File 1770-01)', 'Council approved 5000 dollars for the Harvest Fair.', '7-1-harvest-fair'),
  (12, 30, 201, '7.2', 'Grant request (File 1770-01)', 'Council approved a grant request.', '7-2-grant-request');
insert into motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) values
  (11, 30, 11, 'That Council approve 5000 dollars for the Harvest Fair.', 'CARRIED', 'Carried', 'm-11'),
  (12, 30, 12, 'That Council approve the request of the Lakeside Choir Society for 800 dollars toward its spring concert.', 'CARRIED', 'Carried', 'm-12');
commit;
