-- Context from the recording; it supplements rather than replaces City minutes.
WITH source AS (
  SELECT $copy$
  {
    "itemId": 13775,
    "title": "Why Council walked away from the waste contract",
    "recordingUrl": "https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4",
    "points": [
      {"seconds": 12323, "title": "Why the mover wanted to close it", "text": "Councillor Dennett said doorstep conversations and emails led her to see citywide household collection as a low priority. She wanted to focus on overflowing public bins instead and had heard support for yard-trimmings options. Those were her reasons, not additional directions in the motion."},
      {"seconds": 12180, "title": "Cost and choice under a longer contract", "text": "Councillor Foxall worried about mandatory costs for households that compost or take their own waste to the depot, less choice, and fewer bidders after a proposed seven-year contract. She cited 57.5% of survey respondents satisfied with their current collection, and 20% neutral. That question was about current service, not a vote on the proposal."},
      {"seconds": 12512, "title": "The case for continuing", "text": "Councillor Harder argued that coordinated collection would help people who cannot drive to the depot and could address illegal dumping, road wear and volatile private prices as Langford grows. She acknowledged that some households would pay more and distinguished satisfaction with the service from satisfaction with its price."},
      {"seconds": 10759, "title": "What staff knew about overflowing public bins", "text": "Staff said the contractor logged most overflows. Both the contractor and City workers found bags of household waste in or beside public bins. The discussion did not establish how much overflow came from households or how much a citywide collection contract would prevent."},
      {"seconds": 11628, "title": "How billing would work, and what wasn’t settled", "text": "Staff said the contractor would bill eligible participating households directly, rather than adding the charge to property taxes. They expected some choice, but less than residents have now. The discussion did not settle final prices, bin sizes or service details for stratas."},
      {"seconds": 12441, "title": "No return date was set", "text": "Harder proposed separating the decisions and bringing collection back for discussion in fall 2027. No one seconded that amendment. Council closed this procurement and asked for a separate repeal bylaw to be brought back, without scheduling another look at the service."}
    ]
  }
  $copy$::jsonb AS payload
), target AS (
  SELECT meeting.id, source.payload
  FROM public.meetings AS meeting
  JOIN public.municipalities AS city ON city.id = meeting.municipality_id
  JOIN public.agenda_items AS item ON item.meeting_id = meeting.id
  JOIN public.matters AS matter ON matter.id = item.matter_id AND matter.municipality_id = city.id
  CROSS JOIN source
  WHERE city.slug = 'langford' AND meeting.id = 991
    AND meeting.slug = '2026-12-08-regular-council' AND meeting.meeting_date = DATE '2026-12-08'
    AND lower(meeting.status) <> 'cancelled'
    AND item.id = 13775 AND item.item_order = '12.1' AND item.title = 'Municipal Waste Management Service'
    AND matter.slug = 'waste-management-contract-scope' AND matter.merged_into IS NULL
    AND nullif(matter.meta->>'hidden', '') IS NULL
), updated_meeting AS (
  UPDATE public.meetings AS meeting
  SET meta = jsonb_set(coalesce(meeting.meta, '{}'::jsonb), '{recording_context}', target.payload)
  FROM target WHERE meeting.id = target.id
    AND (meeting.meta->'recording_context' IS NULL OR meeting.meta->'recording_context' = target.payload)
  RETURNING meeting.id, target.payload
)
UPDATE public.agenda_items AS item
SET meta = jsonb_set(coalesce(item.meta, '{}'::jsonb), '{recording_context}', updated_meeting.payload)
FROM updated_meeting WHERE item.id = 13775 AND item.meeting_id = updated_meeting.id
  AND item.meta->'recording_context' IS NULL;
