-- Put the evidence beside the claims in the December 8 waste recap.
WITH target AS (
  SELECT meeting.id AS meeting_id, item.id AS item_id,
    meeting.meta->'recording_context' AS meeting_context,
    item.meta->'recording_context' AS item_context
  FROM public.meetings AS meeting
  JOIN public.municipalities AS city ON city.id = meeting.municipality_id
  JOIN public.agenda_items AS item ON item.meeting_id = meeting.id
  WHERE city.slug = 'langford' AND meeting.id = 991
    AND meeting.slug = '2026-12-08-regular-council' AND meeting.meeting_date = DATE '2026-12-08'
    AND lower(meeting.status) <> 'cancelled'
    AND item.id = 13775 AND item.item_order = '12.1' AND item.title = 'Municipal Waste Management Service'
), edits(seconds, old_text, new_point) AS (
  VALUES
    (12180, $old$Councillor Lisa Foxall argued that mandatory collection could cost more for people who compost or haul their own waste cheaply. The City’s June study found that residents would likely pay less on average: it modelled three options at $240–$284 a year per eligible home. In the City’s survey, 248 of 428 respondents reported paying at least $300 for private curbside service, while 61 said they didn’t subscribe. The survey covered different service packages, and Council ended the tender without a final rate.$old$, $point$
      {
        "seconds": 12180,
        "title": "Who might pay more, and what the City projected",
        "text": "Councillor Lisa Foxall argued that mandatory collection could cost more for people who compost or haul their own waste cheaply. The City’s June study projected savings on average, modelling three options at $240–$284 a year per eligible home. In the City’s survey, 248 of 428 respondents reported paying at least $300 a year for private collection, while 61 said they didn’t subscribe.",
        "inlineSources": [
          {
            "label": "The City’s June study",
            "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527#:~:text=Table%202%3A%20Estimated%20Collection%20Program%20Costs"
          },
          {
            "label": "the City’s survey",
            "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527#:~:text=What%20is%20the%20approximate%20amount%20your%20household%20currently%20pays"
          }
        ]
      }
    $point$::jsonb),
    (12512, $old$Councillor Colby Harder said coordinated collection would give people who cannot drive to the depot a dependable option. She argued that the current system leaves taxpayers paying for dumping and road wear while households face unpredictable private price increases. She acknowledged some households could pay more under the proposal.$old$, $point$
      {
        "seconds": 12512,
        "title": "The case for continuing",
        "text": "Councillor Colby Harder said coordinated collection would give people who cannot drive to the depot a dependable option. She argued that the current system leaves taxpayers paying for dumping and road wear while households face unpredictable private price increases. In a separate survey question, 166 of 420 respondents flagged high fees as a frustration.",
        "inlineSources": [
          {
            "label": "a separate survey question",
            "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527#:~:text=High%20costs%20or%20expensive%20monthly"
          }
        ]
      }
    $point$::jsonb),
    (10759, $old$Staff said the contractor logged most overflows. Both the contractor and City workers found bags of household waste in or beside public bins. The discussion did not establish how much overflow came from households or how much a citywide collection contract would prevent.$old$, $point$
      {
        "seconds": 10759,
        "title": "What staff knew about overflowing public bins",
        "text": "Staff said the contractor logged most overflows. Both the contractor and City workers found bags of household waste in or beside public bins."
      }
    $point$::jsonb),
    (11628, $old$Staff said the contractor would bill eligible participating households directly, rather than adding the charge to property taxes. They expected some choice, but less than residents have now. The discussion did not settle final prices, bin sizes or service details for stratas.$old$, $point$
      {
        "seconds": 11628,
        "title": "How households would have paid",
        "text": "Staff said the contractor would bill eligible households directly, not through property taxes. The June staff report proposed asking bidders to price a basic service as well as options such as weekly organics or large-item pickup.",
        "inlineSources": [
          {
            "label": "June staff report",
            "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527#:~:text=The%20NRFP%20would%20target%20a%20baseline"
          }
        ]
      }
    $point$::jsonb),
    (12441, $old$Harder tried to split the decision and bring collection back for discussion in fall 2027. No councillor seconded her amendment, so Council voted on closing the procurement and preparing a repeal bylaw together. Council set no date to revisit household collection.$old$, $point$
      {
        "seconds": 12441,
        "title": "No return date was set",
        "text": "Harder proposed splitting the decision and bringing collection back for discussion in fall 2027. No councillor seconded her amendment, so Council voted on closing the procurement and preparing a repeal bylaw together."
      }
    $point$::jsonb)
), records AS (
  SELECT 'meeting' AS kind, meeting_id AS id, meeting_context AS context FROM target
  UNION ALL
  SELECT 'item', item_id, item_context FROM target
), revised AS (
  SELECT kind, id, jsonb_agg(points.point || coalesce(edits.new_point, '{}'::jsonb) ORDER BY points.position) AS points
  FROM records
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(context->'points') = 'array' THEN context->'points' ELSE '[]'::jsonb END
  ) WITH ORDINALITY AS points(point, position)
  LEFT JOIN edits ON points.point->>'seconds' = edits.seconds::text
    AND points.point->>'text' = edits.old_text
  WHERE context->>'itemId' = '13775'
  GROUP BY kind, id
  HAVING bool_or(edits.new_point IS NOT NULL)
), lead AS (
  SELECT $old$The bids were already in when Council stopped the project. Jennifer Dunnett wanted to focus on public bins instead. Closing the tender left the City without a final price to compare against what residents pay now. Mayor Stew Young stepped aside after disclosing a family connection to the waste industry.$old$ AS old_intro,
    $new$Langford spent more than a year studying curbside collection and soliciting bids, then walked away before negotiating a rate it could compare with what residents pay now. Jennifer Dunnett wanted to focus on public bins instead. Mayor Stew Young stepped aside after disclosing a family connection to the waste industry.$new$ AS new_intro
), replacement AS (
  SELECT revised.kind, revised.id, jsonb_build_object('points', revised.points)
    || CASE WHEN records.context->>'intro' = lead.old_intro
      THEN jsonb_build_object('intro', lead.new_intro)
      ELSE '{}'::jsonb END AS patch
  FROM revised JOIN records USING (kind, id) CROSS JOIN lead
), updated_meeting AS (
  UPDATE public.meetings AS meeting
  SET meta = jsonb_set(meeting.meta, '{recording_context}', (meeting.meta->'recording_context') || replacement.patch, false)
  FROM replacement WHERE replacement.kind = 'meeting' AND meeting.id = replacement.id
)
UPDATE public.agenda_items AS item
SET meta = jsonb_set(item.meta, '{recording_context}', (item.meta->'recording_context') || replacement.patch, false)
FROM replacement WHERE replacement.kind = 'item' AND item.id = replacement.id;
