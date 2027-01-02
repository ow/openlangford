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
  (30, 1, 1, 'Regular Council Meeting', '2010-02-01', 'Regular Council', 'Occurred', true, true, '2010-02-01-regular-council'),
  (11, 1, 1, 'Regular Council Meeting', '2022-04-05', 'Regular Council', 'Occurred', true, true, '2022-04-05-regular-council'),
  (12, 1, 1, 'Regular Council Meeting', '2022-05-17', 'Regular Council', 'Occurred', true, true, '2022-05-17-regular-council'),
  (13, 1, 1, 'Regular Council Meeting', '2021-12-20', 'Regular Council', 'Occurred', true, true, '2021-12-20-regular-council'),
  (14, 1, 1, 'Regular Council Meeting', '2022-01-17', 'Regular Council', 'Occurred', true, true, '2022-01-17-regular-council'),
  (15, 1, 1, 'Regular Council Meeting', '2020-06-01', 'Regular Council', 'Occurred', true, true, '2020-06-01-regular-council'),
  (16, 1, 1, 'Special Council Meeting', '2020-06-29', 'Special Council', 'Occurred', true, true, '2020-06-29-special-council'),
  (17, 1, 1, 'Regular Council Meeting', '2022-06-06', 'Regular Council', 'Occurred', true, true, '2022-06-06-regular-council'),
  (18, 1, 1, 'Regular Council Meeting', '2022-06-20', 'Regular Council', 'Occurred', true, true, '2022-06-20-regular-council');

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

-- 3. Minutes as the City prints them: one section for the whole "Bylaws" heading, filed under no agenda item, holding
--    two adoptions one after the other. Each vote is its own agenda item in the motions, and neither item is linked
--    to a topic. The page for the second bylaw stops at third reading.
insert into matters (id, municipality_id, title, identifier, slug, category, status, first_seen, last_seen, plain_english_summary, meta) values
  (301, 1, 'Cedar Lane townhouses (Bylaw No. 4027)', 'Bylaw 4027', 'cedar-lane-townhouses-bylaw-4027', 'Development', 'Third Reading', '2022-04-05', '2022-04-05',
   'A proposal to rezone 30 Cedar Lane for twelve townhouses.',
   '{"status_line": "One step from final approval: Council gave the bylaw third reading on April 5, 2022."}');
insert into agenda_items (id, meeting_id, matter_id, item_order, title, plain_english_summary, slug) values
  (41,   11, 301,  '8.1',  'Bylaw No. 4027: 30 Cedar Lane (THIRD READING)', 'Council gave third reading to Bylaw No. 4027, which rezones 30 Cedar Lane for twelve townhouses.', '8-1-bylaw-4027-third-reading'),
  (4101, 12, null, '10.3', 'Bylaw No. 4011: 12 Cedar Lane (ADOPTION)', null, '10-3-bylaw-4011-adoption'),
  (4102, 12, null, '10.4', 'Bylaw No. 4027: 30 Cedar Lane (ADOPTION)', null, '10-4-bylaw-4027-adoption');
insert into motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) values
  (41,   11, 41,   'That Council give Bylaw No. 4027 third reading.', 'CARRIED', 'Carried', 'm-41'),
  (4101, 12, 4101, 'That Council adopt Bylaw No. 4011.', 'CARRIED', 'Carried', 'm-4101'),
  (4102, 12, 4102, 'THAT Council adopt Bylaw No. 4027.', 'CARRIED', 'Carried', 'm-4102');
insert into documents (id, meeting_id, municipality_id, title, category, file_path) values
  (12, 12, 1, 'Regular Council Minutes, May 17, 2022', 'Minutes', 'synthetic/2022-05-17-minutes.pdf');
insert into document_sections (id, document_id, municipality_id, agenda_item_id, section_order, section_title, section_text) values
  (18499, 12, 1, null, 10, '10. BYLAWS',
   E'10.3 Bylaw No. 4011 (12 Cedar Lane)\nMOVED BY: COUNCILLOR ALDER\nSECONDED: COUNCILLOR BIRCH\nThat Council adopt Bylaw No. 4011.\nCARRIED\n10.4 Bylaw No. 4027 (30 Cedar Lane)\nMOVED BY: COUNCILLOR BIRCH\nSECONDED: COUNCILLOR CEDAR\nTHAT Council adopt Bylaw No. 4027.\nCARRIED');

-- 4. A permit Council voted to issue at two meetings. Both items are on the page's timeline. The second has no motion
--    row: its vote is only in the minutes, in a section filed under no agenda item, under the item's printed heading
--    and beside the next item's vote. The page's summary gives no date.
insert into matters (id, municipality_id, title, identifier, slug, category, status, first_seen, last_seen, plain_english_summary, meta) values
  (401, 1, 'Temporary use permit for a climbing school', 'TUP21-0005', 'temporary-use-permit-for-a-climbing-school', 'Development', 'Issued', '2021-12-20', '2022-01-17',
   'Council issued a temporary use permit that lets a climbing school operate at 40-120 Quarry Road for 12 months.',
   '{"status_line": "Issued: a 12-month temporary use permit for a climbing school."}');
insert into agenda_items (id, meeting_id, matter_id, item_order, title, plain_english_summary, slug) values
  (51, 13, 401,  '9.1', 'TUP21-0005 – 40-120 Quarry Road', 'Council voted to issue a 12-month temporary use permit for a climbing school at 40-120 Quarry Road, once public notice has been given.', '9-1-tup21-0005'),
  (52, 14, 401,  'a)',  'TUP21-0005 – 40-120 Quarry Road', 'Council issued Temporary Use Permit TUP21-0005 for a climbing school at 40-120 Quarry Road, for 12 months.', 'a-tup21-0005'),
  (53, 14, null, 'b)',  'DP21-0042 – 8 Quarry Road', null, 'b-dp21-0042');
insert into motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) values
  (51, 13, 51, 'That Council issue Temporary Use Permit No. TUP21-0005 to allow a climbing school at 40-120 Quarry Road for a period of 12 months, subject to public notice being given.', 'CARRIED', 'Carried', 'm-51'),
  (53, 14, 53, 'That Council issue Development Permit No. DP21-0042.', 'CARRIED', 'Carried', 'm-53');
insert into documents (id, meeting_id, municipality_id, title, category, file_path) values
  (14, 14, 1, 'Regular Council Minutes, January 17, 2022', 'Minutes', 'synthetic/2022-01-17-minutes.pdf');
insert into document_sections (id, document_id, municipality_id, agenda_item_id, section_order, section_title, section_text) values
  (40451, 14, 1, null, 8, '8. PERMITS',
   E'a) TUP21-0005 – 40-120 Quarry Road\nMOVED BY: COUNCILLOR ALDER\nSECONDED: COUNCILLOR BIRCH\nThat Council issue Temporary Use Permit No. TUP21-0005 to allow a climbing school at 40-120 Quarry Road for a period of 12 months.\nCARRIED.\nb) DP21-0042 – 8 Quarry Road\nMOVED BY: COUNCILLOR BIRCH\nSECONDED: COUNCILLOR CEDAR\nThat Council issue Development Permit No. DP21-0042.\nCARRIED.');

-- 5. A road closure bylaw whose page stops at third reading. Council adopted it four weeks later at a meeting whose
--    agenda items stop before the bylaws: no agenda item and no motion row holds the adoption, only the signed
--    minutes, filed under no item. The one item that meeting does have is another bylaw's. Two years on Council
--    adopted a second bylaw that amends the plan; nothing of it is filed under this topic. A chain that follows the
--    story to its end finishes on the second bylaw's adoption.
insert into matters (id, municipality_id, title, identifier, slug, category, status, first_seen, last_seen, plain_english_summary, meta) values
  (501, 1, 'Harbour Lane road closure (Bylaw No. 4916)', 'Bylaw 4916', 'harbour-lane-road-closure-bylaw-4916', 'Development', 'Third Reading', '2020-06-01', '2020-06-01',
   'A proposal to close part of Harbour Lane so the land can be sold to the neighbouring owner.',
   '{"status_line": "One step from final approval: Council gave the bylaw third reading on June 1, 2020."}');
insert into agenda_items (id, meeting_id, matter_id, item_order, title, plain_english_summary, slug) values
  (61,   15, 501,  '9.1',  'Bylaw No. 4916: Harbour Lane road closure (THIRD READING)', 'Council gave third reading to Bylaw No. 4916, which closes part of Harbour Lane.', '9-1-bylaw-4916-third-reading'),
  (6001, 16, null, '9.d',  'Bylaw No. 4883: 700 Quay Road (ADOPTION)', null, '9-d-bylaw-4883-adoption'),
  (6002, 17, null, '8.2',  'Bylaw No. 5095: change to the road closure plan of Bylaw No. 4916', null, '8-2-bylaw-5095'),
  (6003, 18, null, '10.1', 'Bylaw No. 5095: Harbour Lane road closure plan (ADOPTION)', null, '10-1-bylaw-5095-adoption');
insert into motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) values
  (61,   15, 61,   'That Council give Bylaw No. 4916 third reading.', 'CARRIED', 'Carried', 'm-61'),
  (6001, 16, 6001, 'That Council adopt Bylaw No. 4883.', 'CARRIED', 'Carried', 'm-6001'),
  (6003, 18, 6003, 'THAT Council adopt Bylaw No. 5095.', 'CARRIED', 'Carried', 'm-6003');
insert into documents (id, meeting_id, municipality_id, title, category, file_path) values
  (16, 16, 1, 'Special Council Minutes, June 29, 2020', 'Minutes', 'synthetic/2020-06-29-minutes.pdf'),
  (17, 17, 1, 'Staff report: Bylaw No. 5095', 'Staff Report', 'synthetic/2022-06-06-report-5095.pdf');
insert into document_sections (id, document_id, municipality_id, agenda_item_id, section_order, section_title, section_text) values
  (11654, 16, 1, null, 9, '9. BYLAWS',
   E'd) Bylaw No. 4883 (700 Quay Road)\nMOVED BY: COUNCILLOR ALDER\nSECONDED: COUNCILLOR BIRCH\nThat Council adopt Bylaw No. 4883.\nCARRIED.\nf) Road Closure Bylaw No. 4916 (Harbour Lane)\nMOVED BY: COUNCILLOR BIRCH\nSECONDED: COUNCILLOR CEDAR\nThat Council adopt Bylaw No. 4916.\nCARRIED.'),
  (20574, 17, 1, 6002, 1, 'Purpose',
   'This report is for Council to consider Bylaw No. 5095, which will amend Bylaw No. 4916 by changing the road closure plan.');
commit;
