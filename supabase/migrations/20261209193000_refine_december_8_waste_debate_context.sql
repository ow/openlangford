-- Refine the December 8 recording recap with documented local history.
WITH source AS (
  SELECT $copy$
{
  "itemId": 13775,
  "title": "Why Langford dropped its curbside collection plan",
  "intro": "The bids were already in when Council stopped the project. Jennifer Dunnett wanted to focus on public bins instead. Closing the tender left the City without a final price to compare against what residents pay now. Mayor Stew Young stepped aside after disclosing a family connection to the waste industry.",
  "recordingUrl": "https://video.isilive.ca/langford/lite_encoder_CM_2026-12-08-05-31.mp4",
  "points": [
    {
      "seconds": 5538,
      "title": "Mayor Young stepped aside",
      "text": "Before public comment on the waste item, Mayor Stew Young said he had a family member in the garbage industry and that he had retired seven years earlier. He left the item to the rest of Council. Acting Mayor Wendy Hobbs chaired the debate."
    },
    {
      "seconds": 12323,
      "title": "Why Dunnett moved to end the procurement",
      "text": "Councillor Jennifer Dunnett said doorstep conversations and emails persuaded her that citywide collection was not a priority. She wanted to tackle overflowing public bins first and said residents had asked for better ways to dispose of yard trimmings."
    },
    {
      "seconds": 12180,
      "title": "Cost and choice under a longer contract",
      "text": "Councillor Lisa Foxall said a mandatory service could cost more for people who compost or take their own waste to the depot, and worried about losing competition after a proposed seven-year contract. In the City’s spring survey, 248 of 430 respondents said they were satisfied or very satisfied with their existing subscription. On a separate question, 166 of 420 flagged high fees as a frustration."
    },
    {
      "seconds": 12512,
      "title": "The case for continuing",
      "text": "Councillor Colby Harder said coordinated collection would give people who cannot drive to the depot a dependable option. She argued that the current system leaves taxpayers paying for dumping and road wear while households face unpredictable private price increases. She acknowledged some households could pay more under the proposal."
    },
    {
      "seconds": 10759,
      "title": "What staff knew about overflowing public bins",
      "text": "Staff said the contractor logged most overflows. Both the contractor and City workers found bags of household waste in or beside public bins. The discussion did not establish how much overflow came from households or how much a citywide collection contract would prevent."
    },
    {
      "seconds": 11628,
      "title": "How billing would work, and what wasn’t settled",
      "text": "Staff said the contractor would bill eligible participating households directly, rather than adding the charge to property taxes. They expected some choice, but less than residents have now. The discussion did not settle final prices, bin sizes or service details for stratas."
    },
    {
      "seconds": 12441,
      "title": "No return date was set",
      "text": "Harder tried to split the decision and bring collection back for discussion in fall 2027. No councillor seconded her amendment, so Council voted on closing the procurement and preparing a repeal bylaw together. Council set no date to revisit household collection."
    }
  ],
  "background": [
    {
      "title": "How far the City had got",
      "text": "Langford began looking at collection in July 2025. A consultant tested three service models, the joint request for proposals closed Sept. 3, and Langford adopted its collection bylaw in October. Colwood stopped its own work Nov. 23. Langford could still have tried to negotiate on its own and brought terms back to Council; ending the procurement meant there would be no final price to compare against what households pay now.",
      "sources": [
        {
          "label": "June consultant and survey report",
          "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527"
        },
        {
          "label": "Bid deadline",
          "href": "https://langford.ca/wp-content/uploads/2026/07/Addendum-No.-1.pdf#page=2"
        },
        {
          "label": "Bylaw timeline",
          "href": "https://openlangford.ca/matters/residential-garbage-and-organics-collection"
        },
        {
          "label": "Colwood’s decision",
          "href": "https://www.colwood.ca/news/council-meeting-highlights-november-23-2026"
        }
      ]
    },
    {
      "title": "What the City expected to spend",
      "text": "Staff estimated $85,000 for the feasibility study, request for proposals and contract award. The City completed the study and went to market, but stopped before awarding a contract. The staff estimate does not tell us what the City actually paid for work completed, what remains unspent, or how much of the work it could reuse. The consultant’s $240–$284 range was a model for annual household bills, not a price offered by a bidder.",
      "sources": [
        {
          "label": "Staff’s $85,000 estimate",
          "href": "https://pub-langford.escribemeetings.com/filestream.ashx?DocumentId=16002#page=15"
        },
        {
          "label": "Consultant’s three scenarios",
          "href": "https://openlangford.ca/meetings/2026-06-15-special-council/documents/527"
        }
      ]
    },
    {
      "title": "The Young family’s connection to waste collection",
      "text": "GFL acquired Alpine Group’s Vancouver Island solid-waste business in 2019 and still serves Langford households. Stewart Young Jr. continued in the industry after the sale: Metro Vancouver’s 2024 committee materials list him as a GFL regional vice-president. No preferred bidder was named in the public debate.",
      "sources": [
        {
          "label": "GFL’s acquisition announcement",
          "href": "https://investors.gflenv.com/English/news/news-details/2019/GFL-Announces-Acquisition-of-Alpine-Groups-Vancouver-Island-Solid-Waste-Business/default.aspx"
        },
        {
          "label": "Metro Vancouver’s committee record",
          "href": "https://metrovancouver.org/services/solid-waste/SWRecyclingIndustryAdvisoryCommittee/Stewart%20Young%20-%20Existing%20or%20Potential%20Conflict%20Statement%202024.pdf#page=2"
        },
        {
          "label": "Langford’s hauler list",
          "href": "https://langford.ca/residents/resident-resources/garbage-recycling/"
        }
      ]
    }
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
    AND (meeting.meta->'recording_context'->>'title' = 'Why Council walked away from the waste contract' OR meeting.meta->'recording_context' = target.payload)
  RETURNING meeting.id, target.payload
)
UPDATE public.agenda_items AS item
SET meta = jsonb_set(coalesce(item.meta, '{}'::jsonb), '{recording_context}', updated_meeting.payload)
FROM updated_meeting WHERE item.id = 13775 AND item.meeting_id = updated_meeting.id
  AND (item.meta->'recording_context'->>'title' = 'Why Council walked away from the waste contract' OR item.meta->'recording_context' = updated_meeting.payload);
