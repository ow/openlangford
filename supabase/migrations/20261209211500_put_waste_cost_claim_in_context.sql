-- Put the consultant's average cost finding beside the specific households raised in debate.
WITH target AS (
  SELECT meeting.id AS meeting_id, item.id AS item_id
  FROM public.meetings AS meeting
  JOIN public.municipalities AS city ON city.id = meeting.municipality_id
  JOIN public.agenda_items AS item ON item.meeting_id = meeting.id
  WHERE city.slug = 'langford' AND meeting.id = 991
    AND meeting.slug = '2026-12-08-regular-council' AND meeting.meeting_date = DATE '2026-12-08'
    AND lower(meeting.status) <> 'cancelled'
    AND item.id = 13775 AND item.item_order = '12.1' AND item.title = 'Municipal Waste Management Service'
), copy AS (
  SELECT $old$Councillor Lisa Foxall said a mandatory service could cost more for people who compost or take their own waste to the depot, and worried about losing competition after a proposed seven-year contract. In the City’s spring survey, 248 of 430 respondents said they were satisfied or very satisfied with their existing subscription. On a separate question, 166 of 420 flagged high fees as a frustration.$old$ AS old_text,
    jsonb_build_object(
      'seconds', 12180,
      'title', 'Who might pay more, and what the City projected',
      'text', $new$Councillor Lisa Foxall argued that mandatory collection could cost more for people who compost or haul their own waste cheaply. The City’s June study found that residents would likely pay less on average: it modelled three options at $240–$284 a year per eligible home. In the City’s survey, 248 of 428 respondents reported paying at least $300 for private curbside service, while 61 said they didn’t subscribe. The survey covered different service packages, and Council ended the tender without a final rate.$new$
    ) AS point
), updated_meeting AS (
  UPDATE public.meetings AS meeting
  SET meta = jsonb_set(meeting.meta, '{recording_context,points,2}', copy.point, false)
  FROM target CROSS JOIN copy
  WHERE meeting.id = target.meeting_id
    AND meeting.meta #>> '{recording_context,itemId}' = '13775'
    AND meeting.meta #>> '{recording_context,points,2,seconds}' = '12180'
    AND meeting.meta #>> '{recording_context,points,2,text}' = copy.old_text
)
UPDATE public.agenda_items AS item
SET meta = jsonb_set(item.meta, '{recording_context,points,2}', copy.point, false)
FROM target CROSS JOIN copy
WHERE item.id = target.item_id AND item.meeting_id = target.meeting_id
  AND item.meta #>> '{recording_context,itemId}' = '13775'
  AND item.meta #>> '{recording_context,points,2,seconds}' = '12180'
  AND item.meta #>> '{recording_context,points,2,text}' = copy.old_text;
