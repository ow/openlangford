"""Source-first motion identities and non-destructive refresh planning.

AI proposals enrich exact formal source motions. They cannot introduce a motion,
change its operative words, or erase a previously persisted record. Unresolved
legacy identities block new inserts rather than manufacture duplicates.
"""
from collections import Counter, defaultdict
from copy import deepcopy
from datetime import date
import hashlib
import json
import re

from .native_transcriptions import bound_transcription
from .source_claims import build_claim_inventory, valid_inventory
from .vote_evidence import normalize_text, outcome_family, _OCR_MOVED_START
from .agenda_identity import existing_agenda_item  # noqa: F401  (re-exported)
from .ballot_reconstruction import validate_roster_entries
from .source_occurrences import text_occurrence_unique, own_formal_envelopes, matching_formal_envelopes, unparsed_formal_envelopes, matching_envelopes_all_parsed


def source_identity(meeting_id, source, block):
    identity = {'meeting_id': meeting_id, 'source_sha256': source['source_sha256'],
                'source_offset': block['source_offset'], 'source_order': block['source_order']}
    return {**identity, 'key': hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest(),
            'source_file': source['source_file'], 'source_url': source.get('source_url'),
            'source_format': source['source_format'], 'raw_motion_text': block['motion_text'],
            'source_block': block['source_block'], 'outcome_quote': block['outcome_quote'],
            'formal_source_kind': block.get('formal_source_kind', 'moved_motion')}


def operative_view(source, block):
    """A supplementary body never replaces its raw occurrence witness."""
    key = f"{block['source_offset']}:{block['source_order']}"
    view = source.get('operative_views', {}).get(key)
    if not view or view.get('source_sha256') != source.get('source_sha256') or view.get('raw_block') != block:
        return None
    return view


def source_motion_match_keys(source, block):
    keys = {normalize_text(block['motion_text'])}
    view = operative_view(source, block)
    if view and view['status'] == 'explicit_operative':
        keys.update(normalize_text(text) for text in [view['operative_body'], *view.get('match_aliases', [])])
    return keys - {''}


def source_motion_candidates(source, text):
    """Text fallback needs one original formal envelope, not merely one parsed body.

    Current occurrence identities are resolved separately by bound_source_motion.
    """
    key = normalize_text(text)
    return [block for block in source.get('blocks', []) if key in source_motion_match_keys(source, block) and text_occurrence_unique(source, block)]


def source_motion_ownership_issues(source, text):
    key = normalize_text(text)
    return [{'source_offset': block['source_offset'], 'source_order': block['source_order'],
             'matching_formal_envelopes': len(matching_formal_envelopes(source, block)),
             'own_formal_envelopes': len(own_formal_envelopes(source, block))}
            for block in source.get('blocks', [])
            if key in source_motion_match_keys(source, block) and not text_occurrence_unique(source, block)]


def operative_proof(source, block):
    view = operative_view(source, block)
    return {key: value for key, value in view.items() if key != 'raw_block'} if view else None


def bound_source_motion(motion, source, meeting_id, claim_inventory=None):
    """Resolve only a current, recomputed documentary occurrence identity.

    Repeated words alone cannot distinguish two ballots. Historical keys are
    continuity evidence, never permission to choose a different occurrence.
    """
    identity = (motion.get('meta') or {}).get('canonical_source_motion') or {}
    if motion.get('meeting_id') != meeting_id or identity.get('meeting_id') != meeting_id:
        return None
    if not source.get('source_sha256') or identity.get('source_sha256') != source['source_sha256']:
        return None
    matches = []
    for block in source.get('blocks', []):
        if identity.get('source_offset') != block['source_offset'] or identity.get('source_order') != block['source_order']:
            continue
        body = normalize_text(block['motion_text'])
        if not body or normalize_text(identity.get('raw_motion_text')) != body:
            continue
        payload = {'meeting_id': meeting_id, 'source_sha256': source['source_sha256'],
                   'source_offset': block['source_offset'], 'source_order': block['source_order']}
        key = hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()
        if (identity.get('key') == key and len(own_formal_envelopes(source, block)) == 1
                and (normalize_text(motion.get('text_content')) in source_motion_match_keys(source, block)
                     or bound_transcription(motion, source, block, claim_inventory))):
            matches.append(block)
    return matches[0] if len(matches) == 1 else None


def _title_core(title):
    """An agenda item's own words: "REPORTS — Affordable Housing Policy - Staff Report (File No. 0340-50)" ->
    "affordable housing policy"."""
    first = (title or '').split('\n')[0]
    core = first.rsplit(' — ', 1)[-1]
    core = re.sub(r'\((?:File|Files)\b[^)]*\)?', ' ', core, flags=re.I)
    core = re.sub(r'\s+[-–]\s+(?:Staff Report|Report|Memo|Letter|Presentation)\b.*$', '', core, flags=re.I)
    return normalize_text(core)


def _word_overlap(old, new):
    """Share of the earlier text's words (3+ letters) that appear in the recorded motion."""
    words = lambda text: {w for w in normalize_text(text).split() if len(w) >= 3}
    earlier = words(old)
    return len(earlier & words(new)) / len(earlier) if earlier else 0.0


def _order_key(value):
    return re.sub(r'[^0-9a-z]+', '.', str(value or '').casefold()).strip('.')


def heading_item(source, block, items):
    """The agenda item whose heading sits directly above a motion in the minutes, or (None, None).

    Exact and conservative: only the lines between the previous recorded outcome and this motion are read; a
    heading names an item when it contains the item's own title words (or its title is the whole heading), and
    a heading that fits several items needs their printed number ("13.5") to tell them apart. No proximity,
    address or model guess decides it.
    """
    text = source.get('text', '')
    start = block['source_offset']
    floor = 0
    for other in source.get('blocks', []):
        if other['source_offset'] < start:
            at = text.find(other['outcome_quote'], other['source_offset'])
            if at >= 0:
                floor = max(floor, at + len(other['outcome_quote']))
    lines = [re.sub(r'^[#>*\s]+', '', line).strip() for line in text[floor:start].split('\n')]
    lines = [line for line in lines if line and len(line) <= 300][-4:]
    candidates = [(item, _title_core(item.get('title'))) for item in items
                  if item.get('item_order') != 'official-recorded-motions']
    candidates = [(item, core) for item, core in candidates if core]
    def distinctive(text):
        return {w for w in normalize_text(text).split() if (w.isdigit() and len(w) >= 3) or len(w) >= 5} - {'bylaw', 'council', 'report', 'langford'}
    for line in reversed(lines):
        # Printed asides aren't part of the title: "(File No. 3900-1212)", "(Background report attached)".
        line = re.sub(r'\((?:File|Files)\b[^)]*\)?|\([^)]*\battached\)', ' ', line, flags=re.I).strip()
        heading = normalize_text(line)
        number = re.match(r'^(\d+(?:\.\d+)*|[a-z])[.)]?\s', line, re.I)
        stripped = normalize_text(re.sub(r'^(?:\d+(?:\.\d+)*|[a-z])[.)]?\s+', '', line, flags=re.I))
        # A one-word title ("ADJOURNMENT") must be the whole heading; a heading fragment inside a longer title must
        # carry something specific (a number, or six words) so a bare stage phrase can't pick an item.
        hits = [item for item, core in candidates
                if (core == stripped) or (len(core.split()) >= 2 and core[:80] in heading)
                or (len(stripped.split()) >= 4 and stripped in core and (re.search(r'\d', stripped) or len(stripped.split()) >= 6))]
        if len(hits) > 1 and number:
            hits = [item for item in hits if _order_key(item.get('item_order')).endswith(_order_key(number.group(1)))]
        if len(hits) == 1:
            return hits[0], {'method': 'minutes_heading_title', 'heading_quote': line[:200],
                             'item_order': hits[0].get('item_order')}
        if hits:
            return None, None  # several items fit this heading: no guess
        # A heading printed with the agenda's own full number ("10.3 BYLAW NO. 2009") names the item with exactly
        # that number, when the two share an identifying word or number.
        full = re.match(r'^(\d+(?:\.\d+)+|\d+)\.?\s', line)
        if full:
            numbered = [item for item, core in candidates if _order_key(item.get('item_order')) == _order_key(full.group(1))]
            if len(numbered) == 1 and distinctive(line) & distinctive(numbered[0].get('title')):
                return numbered[0], {'method': 'minutes_heading_number', 'heading_quote': line[:200],
                                     'item_order': numbered[0].get('item_order')}
            if numbered:
                return None, None
    return None, None


def committee_header_names(title, header):
    """Whether a minutes header names this committee: every word of its name ("Parks, Recreation, Culture &
    Beautification Committee") appears in the header, with "&" read as "and"."""
    words = normalize_text((title or '').replace('&', ' and ')).split()
    text = set(normalize_text((header or '').replace('&', ' and ')).split())
    return len(words) >= 2 and 'committee' in words and all(word in text for word in words)


def catalog_cac_candidate(meeting):
    """Known Langford generic catalog labels still require the native CAC title."""
    title = normalize_text(meeting.get('title'))
    path = meeting.get('archive_path', '').replace('\\', '/')
    named = bool(re.search(r'community\s+advisory\s+committee', meeting.get('title', '')+' '+path, re.I))
    generic = title in {'advisory committee', 'joint advisory committee'} or bool(re.search(r'(?:^|/)(?:Joint|Community) Advisory Committee(?:/|$)', path, re.I))
    return named or (meeting.get('classification') in ('Committee', 'Advisory Committee') and generic)


# A numbered Bylaws child in the minutes may have no agenda counterpart.
# Require the heading's exact bylaw number in the formal motion itself,
# and the printed parent heading, rather than interpreting numbered clauses.
_BYLAW_SECTION = re.compile(r'(?im)^\s*(?:#\s*)?(\d+)\.\s+BYLAWS\s*$')
_BYLAW_CHILD = re.compile(r'(?im)^[ \t]*(?:#+[ \t]*)?(\d+)\.(\d+)[ \t]+(BYLAW|BYlJ\^W)[ \t]+(?:NO\.?[ \t]*)?(\d{2,5})\b[^\r\n]*$')


def minutes_bylaw_heading(source, block):
    """A narrowly proved minutes-only item identity, not a guessed agenda number."""
    text = source.get('text', '')
    start = block['source_offset']
    headings = list(_BYLAW_CHILD.finditer(text, 0, start))
    if not headings:
        return None
    heading = headings[-1]
    # Do not reach past a previous motion/outcome; another item's number may
    # otherwise accidentally identify this decision.
    for other in source.get('blocks', []):
        if heading.end() < other['source_offset'] < start:
            return None
    sections = [h for h in _BYLAW_SECTION.finditer(text, 0, heading.start()) if h[1] == heading[1]]
    if not sections or heading.end() < start - 800:
        return None
    number = heading[4]
    # The exact number cross-check also allows the known OCR heading
    # BYlJ^W, while retaining the raw printed quote as source evidence.
    if not re.search(rf'\bBylaw\s+(?:No\.?\s*)?{number}\b', block['motion_text'], re.I):
        return None
    name = f'Bylaw No. {number}'
    return {
        'item_order': f'{heading[1]}.{heading[2]}', 'title': name, 'category': 'Bylaw',
        'matter_identifier': f'Bylaw {number}',
        '_minutes_bylaw_heading': {'heading_quote': heading[0].strip(), 'source_offset': heading.start(),
                                   'source_sha256': source['source_sha256']},
        '_unverified_motion_proposals': [], 'motions': [], '_new_minutes_bylaw_item': True,
    }


def canonical_motion_plan(items, context, existing_motions):
    """Plan unique exact legacy bindings; leave uncertain history untouched.

    Source revisions can reuse an old ID only through an exact unique body or
    an exact previously recorded source key. No source-order-only or fuzzy
    association is safe when an official document has been replaced.
    """
    items = deepcopy(items)
    for item in items:
        item['_unverified_motion_proposals'] = item.pop('motions', [])
        item['motions'] = []
    source = context.get('source') or {}
    if context.get('status') != 'available' or source.get('error'):
        return items, {'status': source.get('error') or context.get('status'), 'held': [], 'source_motions': 0}
    # Ballot eligibility may be held separately, but source/document binding is
    # still required before its formal words can become a canonical motion.
    meeting = context['meeting']
    claim_inventory = context.get('meeting_claim_inventory')
    if claim_inventory is not None and claim_inventory.get('status') == 'complete':
        current_claims = build_claim_inventory(existing_motions, meeting_id=meeting['id'], expected_count=len(existing_motions))
        if not valid_inventory(claim_inventory, meeting['id']) or current_claims != claim_inventory:
            return items, {'status': 'meeting_claim_inventory_changed', 'held': [], 'source_motions': 0}
    if not source.get('local_date') or abs((date.fromisoformat(source['local_date']) - date.fromisoformat(meeting['meeting_date'])).days) > 1:
        return items, {'status': 'source_date_not_bound', 'held': [], 'source_motions': 0}
    body_old = defaultdict(list)
    key_old = defaultdict(list)
    for row in existing_motions:
        body_old[normalize_text(row.get('text_content'))].append(row)
        identity = (row.get('meta') or {}).get('canonical_source_motion') or {}
        for key in [identity.get('key'), *identity.get('previous_keys', [])]:
            if key:
                key_old[key].append(row)
    catalog_cotw = bool(re.search(r'committee\s+of\s+the\s+whole|\bCOTW\b', meeting.get('title', '')+' '+meeting.get('archive_path', ''), re.I))
    catalog_cac = catalog_cac_candidate(meeting)
    native_cac = bool(re.search(r'community\s+advisory\s+committee', source.get('source_header', ''), re.I))
    if context.get('allow_reviewed_source_header') and source.get('source_review_evidence') and source.get('reviewed_committee_scope',{}).get('scope')=='Community Advisory Committee':
        native_cac=True
    # History catch-up only (allow_committee_motions): a committee's own minutes, whose header names that same
    # committee, are its record of motions and outcomes. Who voted is a separate question (committee rosters).
    named_committee = bool(context.get('allow_committee_motions') and meeting.get('classification') == 'Committee'
                           and committee_header_names(meeting.get('title'), source.get('source_header')))
    expected_body = 'Committee' if (catalog_cac and native_cac) or named_committee else 'Committee of the Whole' if catalog_cotw else meeting.get('classification')
    allowed_bodies = ('Council', 'Committee of the Whole', 'Committee') if (catalog_cac and native_cac) or named_committee else ('Council', 'Committee of the Whole')
    if source.get('source_classification') not in allowed_bodies or source.get('source_classification') != expected_body:
        return items, {'status': 'source_voting_body_not_bound', 'held': [], 'source_motions': 0}
    blocks = source.get('blocks', [])
    body_counts = Counter(key for block in blocks for key in source_motion_match_keys(source, block))
    bindings = []
    for block in blocks:
        identity = source_identity(meeting['id'], source, block)
        compatible = [row for row in existing_motions if normalize_text(row.get('text_content')) in source_motion_match_keys(source, block)]
        choices = key_old.get(identity['key']) or compatible
        choices = [row for row in choices if bound_source_motion(row, source, meeting['id'], claim_inventory) is block
                   or (len(source_motion_candidates(source, row['text_content'])) == 1
                       and normalize_text(row['text_content']) in source_motion_match_keys(source, block))]
        bindings.append((block, identity, choices))
    placements = {}
    for block in blocks:
        child = minutes_bylaw_heading(source, block)
        if child:
            order = _order_key(child['item_order'])
            # Exact order only: an earlier consideration of the same bylaw
            # is not this later reading/adoption. Do not overwrite conflicting
            # printed numbers or duplicate persisted rows.
            candidates = [item for item in items if _order_key(item.get('item_order')) == order]
            persisted = [item for item in context.get('agenda_items', []) if _order_key(item.get('item_order')) == order]
            matching = [row for row in candidates if re.search(rf"\b{re.escape(child['matter_identifier'].split()[-1])}\b", row.get('title', ''))]
            if len(candidates) == len(matching) == 1 and len(persisted) <= 1 and (
                    not persisted or re.search(rf"\b{re.escape(child['matter_identifier'].split()[-1])}\b", persisted[0].get('title', ''))):
                matching[0]['_minutes_bylaw_heading'] = child['_minutes_bylaw_heading']
                placements[id(block)] = (matching[0], {'method': 'minutes_bylaw_heading', **child['_minutes_bylaw_heading'], 'item_order': child['item_order']})
                continue
            if not candidates and not persisted:
                items.append(child)
                placements[id(block)] = (child, {'method': 'minutes_bylaw_heading', **child['_minutes_bylaw_heading'], 'item_order': child['item_order']})
                continue
            # A persisted item omitted by the model is still an actual item.
            if not candidates and len(persisted) == 1 and re.search(rf"\b{re.escape(child['matter_identifier'].split()[-1])}\b", persisted[0].get('title', '')):
                items.append({**persisted[0], 'motions': [], '_unverified_motion_proposals': [], '_minutes_bylaw_heading': child['_minutes_bylaw_heading']})
                placements[id(block)] = (items[-1], {'method': 'minutes_bylaw_heading', **child['_minutes_bylaw_heading'], 'item_order': child['item_order']})
                continue
            placements[id(block)] = (None, None)
            continue
        placements[id(block)] = heading_item(source, block, items)

    reservations = {}
    documentary_preservations = {}
    supplemental_preservations = {}
    closing_conflicts = {}
    # This source-bound, repo-enrolled manual review reserves an abbreviated
    # legacy occurrence only in explicit deterministic catch-up. It cannot
    # authorize an ordinary rewrite, outcome update or ballot inference.
    if context.get('allow_reviewed_legacy_reservations'):
        from pipeline.backfill.legacy_occurrence_reviews import load_review, validate_review, validate_documentary_preservations
        try:
            review = load_review(meeting['id'])
            if review:
                reservations = validate_review(review, source=source, inventory=claim_inventory,
                    meeting_id=meeting['id'], project_ref=context.get('project_ref'),
                    municipality_id=context.get('municipality_id'), archive_root=context['archive_root'])
                documentary_preservations = validate_documentary_preservations(review, source=source, inventory=claim_inventory,
                    current_rows=existing_motions, meeting=meeting, project_ref=context.get('project_ref'),
                    municipality_id=context.get('municipality_id'), archive_root=context['archive_root'])
                from pipeline.backfill.blank_time_preservation import validate_blank_time_preservations
                blank_time = validate_blank_time_preservations(review,source=source,inventory=claim_inventory,
                    current_rows=existing_motions,meeting=meeting,project_ref=context.get('project_ref'),
                    municipality_id=context.get('municipality_id'),archive_root=context['archive_root'],
                    linked_vote_counts=context.get('closing_linked_vote_counts'))
                if set(blank_time) & set(documentary_preservations):
                    raise ValueError('Legacy row has competing documentary preservation types')
                documentary_preservations.update(blank_time)
                if set(reservations) & set(documentary_preservations):
                    raise ValueError('Legacy row cannot own both formal and documentary reservations')
                from pipeline.backfill.supplemental_preservation import validate_supplemental_preservations
                supplemental_preservations = validate_supplemental_preservations(review,source=source,inventory=claim_inventory,
                    current_rows=existing_motions,meeting=meeting,project_ref=context.get('project_ref'),
                    municipality_id=context.get('municipality_id'),archive_root=context['archive_root'])
                if set(supplemental_preservations) & (set(reservations)|set(documentary_preservations)):
                    raise ValueError('Legacy row cannot own primary and supplemental reservations')
                from pipeline.backfill.closing_conflicts import validate_closing_conflicts
                closing_conflicts = validate_closing_conflicts(review, source=source, inventory=claim_inventory,
                    current_rows=existing_motions, meeting=meeting, project_ref=context.get('project_ref'),
                    municipality_id=context.get('municipality_id'), archive_root=context['archive_root'],
                    linked_vote_counts=context.get('closing_linked_vote_counts'))
                if set(closing_conflicts) & (set(reservations)|set(documentary_preservations)|set(supplemental_preservations)):
                    raise ValueError('Disputed closing cannot be a bound reservation')
        except (ValueError, OSError, KeyError) as error:
            return items, {'status': 'reviewed_legacy_occurrence_review_stale',
                           'held': [{'reason': 'reviewed_legacy_occurrence_review_stale', 'detail': str(error)}],
                           'source_motions': len(blocks)}
        from pipeline.backfill.scaffold_coverage import exact_scaffold_reservations
        reservations.update(exact_scaffold_reservations(source,claim_inventory,meeting,reservations))
        if set(supplemental_preservations) & set(reservations):
            return items, {'status':'reviewed_legacy_occurrence_review_stale',
                'held':[{'reason':'supplemental_primary_ownership_conflict'}], 'source_motions':len(blocks)}
    bound_ids = {choices[0]['id'] for block, identity, choices in bindings if len(choices) == 1} | set(reservations) | set(documentary_preservations) | set(supplemental_preservations)
    unresolved = [row['id'] for row in existing_motions if row['id'] not in bound_ids]
    # Deterministic catch-up only (context['allow_legacy_rebind']): an earlier AI-read row that matches no recorded
    # motion word for word is paired with the one recorded motion under the same agenda item with the same outcome,
    # when that pairing is unique both ways; the record's words replace the paraphrase (the old text is kept on the
    # row). A row that still matches nothing holds back only new motions on its own item, not the whole meeting.
    rebound = {}
    item_of_row = {}
    if context.get('allow_legacy_rebind'):
        order_of = {row['id']: _order_key(row.get('item_order')) for row in context.get('agenda_items') or []}
        item_of_row = {row['id']: order_of.get(row.get('agenda_item_id')) for row in existing_motions}
        by_id = {row['id']: row for row in existing_motions}
        def placed_order(block):
            item, _ = placements.get(id(block)) or (None, None)
            return _order_key(item.get('item_order')) if item else None
        open_blocks = [(index, block) for index, (block, identity, choices) in enumerate(bindings)
                       if not choices and text_occurrence_unique(source, block) and placed_order(block)]
        pairs = defaultdict(list)
        for claim_id in unresolved:
            row = by_id[claim_id]
            if (row.get('meta') or {}).get('canonical_source_motion') or not item_of_row.get(claim_id):
                continue
            for index, block in open_blocks:
                # An outcome the earlier read left blank is no conflict; a different recorded outcome is. At least half
                # the earlier row's words must be in the recorded motion, so a different motion on the item never pairs.
                if (placed_order(block) == item_of_row[claim_id]
                        and (not row.get('result') or outcome_family(block['result']) == outcome_family(row.get('result')))
                        and _word_overlap(row.get('text_content'), block['motion_text']) >= 0.5):
                    pairs[claim_id].append(index)
        claimed = Counter(index for indexes in pairs.values() for index in indexes)
        for claim_id, indexes in pairs.items():
            if len(indexes) == 1 and claimed[indexes[0]] == 1:
                block, identity, _ = bindings[indexes[0]]
                bindings[indexes[0]] = (block, identity, [by_id[claim_id]])
                rebound[claim_id] = {'source_key': identity['key'], 'item_order': item_of_row[claim_id],
                                     'previous_text': by_id[claim_id].get('text_content'), 'result': block['result']}
        unresolved = [claim_id for claim_id in unresolved if claim_id not in rebound]
    all_current_bound = all(row['id'] in reservations or row['id'] in documentary_preservations or row['id'] in supplemental_preservations or bound_source_motion(row, source, meeting['id'], claim_inventory) is not None for row in existing_motions)
    held = [{'reason': ('reviewed_blank_time_adjournment_preserved_time_unknown_no_rewrite'
                       if entry['type']=='reviewed_blank_time_adjournment_presence'
                       else 'reviewed_adjournment_narration_preserved_no_rewrite'
                       if entry['type']=='reviewed_adjournment_narration_preservation'
                       else 'reviewed_documentary_claim_preserved_no_rewrite'), 'legacy_ids': [claim_id],
             'authority': 'documentary_preservation_only', 'review_sha256': entry['review_sha256']}
            for claim_id, entry in documentary_preservations.items()]
    held.extend({'reason':'reviewed_supplemental_formal_claim_preserved_no_rewrite','legacy_ids':[claim_id],
        'authority':'supplemental_occurrence_accounting_only',**entry} for claim_id,entry in supplemental_preservations.items())
    held.extend({'reason':'existing_closing_outcome_unresolved_no_rewrite', 'legacy_ids':[claim_id],
        'authority':'duplicate_screening_only_no_fact_certification', 'review_sha256':entry['review_sha256']}
        for claim_id,entry in closing_conflicts.items())
    for block, identity, choices in bindings:
        reservation = next((entry for entry in reservations.values() if entry['block'] is block), None)
        if reservation:
            derived='evidence_sha256' in reservation
            held.append({'source_key': identity['key'],
                         'reason': 'exact_scaffold_occurrence_reserved_no_rewrite' if derived else 'reviewed_legacy_occurrence_reserved_no_rewrite',
                         'legacy_ids': [reservation['review']['motion_id']],
                         **({'evidence_sha256':reservation['evidence_sha256']} if derived else {'review_sha256': reservation['review_sha256']})})
            continue
        key = normalize_text(block['motion_text'])
        view = operative_view(source, block)
        if view and view['status'] == 'documentary_event_only_held':
            held.append({'source_key': identity['key'], 'reason': 'source_documentary_event_not_resolution'})
            continue
        new_current_occurrence = not choices and not unresolved and all_current_bound
        proved_current_retry = (new_current_occurrence and len(own_formal_envelopes(source, block)) == 1
                                and matching_envelopes_all_parsed(source, block))
        if not text_occurrence_unique(source, block) and not proved_current_retry and not (len(choices) == 1 and bound_source_motion(choices[0], source, meeting['id'], claim_inventory) is block):
            held.append({'source_key': identity['key'], 'reason': 'original_formal_occurrence_not_unique'})
            continue
        if len(choices) > 1 or (body_counts[key] != 1 and not new_current_occurrence and (len(choices) != 1 or bound_source_motion(choices[0], source, meeting['id'], claim_inventory) is not block)):
            held.append({'source_key': identity['key'], 'reason': 'ambiguous_legacy_or_source_body'})
            continue
        # Disputed closings remain unresolved: never enable the all-bound
        # uniqueness fallback. Only each explicitly reviewed disjoint key may pass.
        reviewed_disjoint = (bool(unresolved) and set(unresolved) <= set(closing_conflicts)
            and all(identity['key'] in closing_conflicts[claim_id]['allowed_new_keys'] for claim_id in unresolved)
            and text_occurrence_unique(source, block) and body_counts[key] == 1)
        if not choices and unresolved and not reviewed_disjoint:
            placed_item, _ = placements.get(id(block)) or (None, None)
            local = context.get('allow_legacy_rebind') and placed_item is not None
            blocking = ([claim_id for claim_id in unresolved
                         if item_of_row.get(claim_id) in (None, _order_key(placed_item.get('item_order')))]
                        if local else unresolved)
            if blocking:
                held.append({'source_key': identity['key'], 'reason': 'unmapped_legacy_records', 'legacy_ids': blocking})
                continue
        old = choices[0] if choices else None
        transcription = bound_transcription(old, source, block, claim_inventory) if old else None
        if old and normalize_text(old['text_content']) not in source_motion_match_keys(source, block) and not transcription and old['id'] not in rebound:
            held.append({'source_key': identity['key'], 'reason': 'source_key_body_conflict', 'legacy_ids': [old['id']]})
            continue
        enrichments = [(item, proposal) for item in items for proposal in item['_unverified_motion_proposals'] if normalize_text(proposal.get('motion_text')) in source_motion_match_keys(source, block) and len(source_motion_candidates(source, proposal.get('motion_text'))) == 1]
        placed_item, placed_by = placements.get(id(block)) or (None, None)
        if old and old['id'] in rebound:
            enrichments = []
        if old and placed_item is not None and placed_item.get('_new_minutes_bylaw_item'):
            placed_item, placed_by = None, None
        if placed_by and placed_by.get('method') == 'minutes_bylaw_heading' and not old:
            item = placed_item
            proposal = enrichments[0][1] if len(enrichments) == 1 and enrichments[0][0] is item else {}
        elif len(enrichments) == 1:
            item, proposal = enrichments[0]
        elif placed_item is not None:
            item, proposal = placed_item, {}
        else:
            # An explicit source container avoids guessing an agenda number from
            # addresses, numbered conditions, or a model's renumbered headings.
            item = next((item for item in items if item.get('item_order') == 'official-recorded-motions'), None)
            if item is None:
                item = {'item_order': 'official-recorded-motions', 'title': 'Official recorded motions', 'category': 'procedural', 'motions': [], '_unverified_motion_proposals': []}
                items.append(item)
            proposal = {}
        source_header = block['source_block'].split(block['motion_text'], 1)[0]
        recovered_header = bool(_OCR_MOVED_START.match(source_header))
        def actor(role):
            prefix = r'(?:Amendment[ \t]*:[ \t]*|\.[ \t]*)?' if role == 'MOVED' else ''
            label = r'IV[IL]OVED' if role == 'MOVED' and recovered_header else role
            match = re.search(r'(?im)^\s*'+prefix+label+r'(?:[ \t]*BY)?\s*:\s*([^\n]+)', source_header)
            # Older minutes print both on one line: "MOVED BY: COUNCILLOR X SECONDED: COUNCILLOR Y".
            inline = re.search(r'(?im)^\s*MOVED[ \t]+BY\s*:?\s*(.+?)\s+SE[CG]ONDED(?:[ \t]+BY)?\s*:?\s*([^\n]+)', source_header)
            if inline and (role == 'SECONDED' or (match and re.search(r'\bSE[CG]ONDED\b', match[1]))):
                return inline[1 if role == 'MOVED' else 2].strip()
            return match[1].strip() if match else None
        actor_ids = {}
        actor_names = {}
        for field, role in (('mover', 'MOVED'), ('seconder', 'SECONDED')):
            raw_actor = actor(role)
            resolved, ambiguous = validate_roster_entries(raw_actor or '', source.get('present', []))
            person = resolved[0] if len(resolved) == 1 and not ambiguous else None
            actor_ids[field] = person['id'] if person else None
            actor_names[field] = person['name'] if person else raw_actor
        # Recovering a clerk's label does not repair OCR in a person's name.
        # An ordinary refresh must not erase an actor already stored on the row.
        if recovered_header and old and any(old.get(field+'_id') is not None and actor_ids[field] is None for field in actor_ids):
            held.append({'source_key': identity['key'], 'reason': 'recovered_formal_header_actor_identity_unresolved', 'legacy_ids': [old['id']]})
            continue
        display_body = (old['text_content'] if old else view['operative_body']) if view and view['status'] == 'explicit_operative' else block['motion_text']
        if transcription:
            display_body = old['text_content']
        motion = {**proposal, 'motion_text': display_body, '_operative_motion_text': display_body if view and view['status'] == 'explicit_operative' else None, 'result': block['result'],
                  **actor_names, '_canonical_actor_ids': actor_ids,
                  '_canonical_source_motion': identity, '_existing_motion': old,
                  '_source_motion': {**block, 'anchor_method': 'canonical_native_formal_motion', 'match_score': 1.0}}
        if placed_by and (len(enrichments) != 1 or placed_by.get('method') == 'minutes_bylaw_heading') and not (old and old['id'] in rebound):
            motion['_placed_by'] = placed_by
        if old and old['id'] in rebound:
            motion['_legacy_rebind'] = rebound[old['id']]
        if transcription:
            motion['_full_transcription_validation'] = transcription
        if view:
            motion['_operative_motion_body'] = operative_proof(source, block)
        if old:
            old_identity = (old.get('meta') or {}).get('canonical_source_motion') or {}
            previous = list(old_identity.get('previous_keys', []))
            if old_identity.get('key') and old_identity['key'] != identity['key']:
                previous.append(old_identity['key'])
            identity['previous_keys'] = sorted(set(previous))
            history = list(old_identity.get('previous_sources', []))
            if old_identity.get('key') and old_identity['key'] != identity['key']:
                history.append({field: old_identity.get(field) for field in ('key', 'source_sha256', 'source_file', 'source_url', 'source_format', 'source_offset', 'source_order', 'raw_motion_text', 'source_block', 'outcome_quote')})
            identity['previous_sources'] = history[-8:]
        if item.get('_minutes_bylaw_heading') and not old:
            motion['disposition'] = 'Substantive'
        item['motions'].append(motion)
    items = [item for item in items if not item.get('_new_minutes_bylaw_item') or any(not motion.get('_existing_motion') for motion in item['motions'])]
    # Count unbound native outcome markers as source-coverage leads. A clerk's
    # hearing-closure vote or an unfamiliar formal delimiter is not permission
    # to manufacture a motion, but it must not disappear from the audit either.
    bound_outcomes = []
    text = source.get('text', '')
    for block in blocks:
        start = text.find(block['source_block'], block['source_offset'])
        if start >= 0:
            outcome_start = text.find(block['outcome_quote'], start, start+len(block['source_block']))
            if outcome_start >= 0:
                bound_outcomes.append((outcome_start, outcome_start+len(block['outcome_quote'])))
    unbound_outcomes = []
    for marker in re.finditer(r'(?im)^[ \t]*(?:Motion[ \t]+)?(?:NOT CARRIED|CARRIED(?:[ \t]+UNANIMOUSLY)?|DEFEATED|WITHDRAWN|TABLED)\b[^\n]*', text):
        if not any(marker.start() < stop and start < marker.end() for start, stop in bound_outcomes):
            unbound_outcomes.append({'source_offset':marker.start(), 'source_quote':marker[0].strip()})
    unparsed_formal = unparsed_formal_envelopes(source)
    return items, {'status': 'source_authoritative',
                   'formal_source_coverage': 'partial_unparsed_formal_occurrences' if unparsed_formal else 'all_formal_envelopes_accounted_for',
                   'unparsed_formal_occurrence_leads': unparsed_formal, 'source_motions': len(blocks), 'held': held, 'unmapped_legacy_ids': unresolved,
                   'unbound_outcome_leads': unbound_outcomes,
                   'unresolved_closing_conflict_ids': sorted(closing_conflicts),
                   'documentary_preserved_legacy_ids': sorted(documentary_preservations),
                   'blank_time_documentary_preserved_legacy_ids': sorted(claim_id for claim_id,entry in documentary_preservations.items()
                       if entry['type']=='reviewed_blank_time_adjournment_presence'),
                   'supplemental_preserved_legacy_ids': sorted(supplemental_preservations),
                   'adjournment_narration_preserved_legacy_ids': sorted(claim_id for claim_id, entry in documentary_preservations.items()
                       if entry['type']=='reviewed_adjournment_narration_preservation'),
                   'rebound_legacy': [{'motion_id': claim_id, **entry} for claim_id, entry in rebound.items()],
                   'mapped_motions': sum(len(item['motions']) for item in items)}


def _receipt_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), default=str).encode()).hexdigest()


def source_candidate_inventory(root, archive_path):
    """Fingerprint every selector input, including unchosen sources and URL sidecars."""
    from pathlib import Path
    folder = Path(root) / archive_path / 'Minutes'
    return [{'name': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
            for path in sorted(folder.iterdir()) if path.is_file() and path.suffix.lower() in ('.pdf', '.html', '.url')] if folder.is_dir() else []


def loaded_ballot_guard_digest():
    """Hash executable objects in this worker, never newer Python files on disk.

    A worker must restart to adopt new imported code. Swift is read by the OCR
    subprocess at execution time, so its current asset bytes are an input too.
    Reviewed roster receipts are discovered at execution time; fingerprint the
    complete store so additions, removals and changes invalidate old holds.
    """
    import importlib
    import inspect
    import types
    from pathlib import Path
    modules = ('canonical_motions', 'vote_evidence', 'ballot_reconstruction', 'official_ballots',
               'meeting_ballots', 'committee_ballots', 'vote_policy', 'native_header_ocr', 'operative_motion_body', 'roster_ocr', 'header_attendance', 'source_occurrences', 'historical_references', 'native_transcriptions', 'source_claims', 'documentary_presence')
    guards = {}
    def constant(value):
        if isinstance(value, types.CodeType):
            return {"bytecode": value.co_code.hex(), "constants": constant(value.co_consts),
                    "names": value.co_names, "locals": value.co_varnames, "freevars": value.co_freevars,
                    "cellvars": value.co_cellvars, "argcount": value.co_argcount,
                    "posonly": value.co_posonlyargcount, "kwonly": value.co_kwonlyargcount,
                    "flags": value.co_flags, "exceptions": value.co_exceptiontable.hex()}
        if isinstance(value, bytes):
            return {"bytes": value.hex()}
        if value is Ellipsis:
            return {"ellipsis": True}
        if isinstance(value, re.Pattern):
            return {'pattern': value.pattern, 'flags': value.flags}
        if isinstance(value, (str, int, float, bool, type(None))):
            return value
        if isinstance(value, (tuple, list)):
            return [constant(item) for item in value]
        if isinstance(value, (set, frozenset)):
            return sorted((constant(item) for item in value), key=str)
        if isinstance(value, dict):
            return {str(key): constant(item) for key, item in value.items()}
        raise TypeError
    for name in modules:
        module = importlib.import_module(f'{__package__}.{name}')
        values = {}
        for key, value in vars(module).items():
            if inspect.isfunction(value) and value.__module__ == module.__name__:
                values[key] = {'code': constant(value.__code__), 'defaults': constant(value.__defaults__), 'kwdefaults': constant(value.__kwdefaults__)}
            elif isinstance(value, re.Pattern) or key.isupper():
                try:
                    values[key] = constant(value)
                except TypeError:
                    pass
        guards[name] = values
    guards['native_header_vision.swift'] = hashlib.sha256((Path(__file__).parent / 'native_header_vision.swift').read_bytes()).hexdigest()
    roster_store = importlib.import_module(f'{__package__}.roster_ocr').STORE
    guards['roster_ocr_receipts'] = [
        {'name': path.name, 'sha256': hashlib.sha256(path.read_bytes()).hexdigest()}
        for path in sorted(roster_store.glob('*.json')) if path.is_file()
    ]
    transcription_module = importlib.import_module(f'{__package__}.native_transcriptions')
    guards['native_transcription_store'] = transcription_module.store_inventory()
    guards['native_transcription_renderer'] = transcription_module.renderer_dependency_inventory()
    # Compile without executing imports. Light ballot workers and ingestion
    # workers must name the same orchestration contract; an already imported
    # stale class must fail rather than hash newer source as loaded behavior.
    orchestration_path = Path(__file__).parent / 'ingester.py'
    compiled = compile(orchestration_path.read_bytes(), str(orchestration_path), 'exec')
    def find_code(code, name):
        for child in code.co_consts:
            if isinstance(child, types.CodeType):
                if child.co_name == name:
                    return child
                found = find_code(child, name)
                if found is not None:
                    return found
        return None
    intended = find_code(compiled, 'process_meeting')
    import sys
    ingester = sys.modules.get(f'{__package__}.ingester')
    if ingester is not None and constant(ingester.MeetingIngester.process_meeting.__code__) != constant(intended):
        raise RuntimeError('Stale ingestion worker; restart required')
    guards['process_meeting'] = constant(intended)
    return _receipt_digest(guards)


def source_validation_inputs(context, inventory):
    """Stable semantic evidence: daily policy checks and avatars cannot bust caches."""
    day = str(context.get('source', {}).get('local_date') or context.get('meeting', {}).get('meeting_date') or '')[:10]
    def policy_evidence(value):
        if isinstance(value, dict):
            result = {key: policy_evidence(item) for key, item in value.items()
                      if key not in ('validated_as_of', 'checked_as_of', 'checked_date', 'enabled_through', 'identity_document_sha256')}
            if 'enabled_through' in value:
                result['covers_meeting_date'] = bool(day and value.get('enabled_from', '') <= day <= value['enabled_through'])
            return result
        if isinstance(value, list):
            return [policy_evidence(item) for item in value]
        return value
    people = [{key: row.get(key) for key in ('id', 'name')} for row in context.get('people', [])]
    memberships = [{key: row.get(key) for key in ('person_id', 'name', 'role', 'start_date', 'end_date', 'classification', 'organization_id')} for row in context.get('memberships', [])]
    semantic = {'context_status': context.get('status'), 'error_type': context.get('error_type'),
                'meeting': {key: context.get('meeting', {}).get(key) for key in ('id', 'meeting_date', 'archive_path', 'classification', 'title', 'type', 'organization_id', 'minutes_url', 'municipality_slug')},
                'people': sorted(people, key=lambda row: str(row['id'])),
                'memberships': sorted(memberships, key=lambda row: json.dumps(row, sort_keys=True, default=str)),
                'policy': policy_evidence(context.get('policy', {}))}
    source = context.get('source', {})
    # Extraction environments and OCR cache availability can change the facts
    # produced by the same PDF and loaded code. Bind the actual derived facts.
    date_evidence = {key: value for key, value in (source.get('source_date_evidence') or {}).items()
                     if key not in ('render_file', 'ocr_receipt')}
    semantic['source'] = {key: source.get(key) for key in ('source_file', 'source_sha256', 'source_url', 'source_format',
        'source_classification', 'local_date', 'stored_date', 'error', 'error_type', 'roster_quote', 'roster_unknown', 'ambiguous_names')}
    semantic['source']['present'] = [{key: person.get(key) for key in ('id', 'name')} for person in source.get('present', [])]
    semantic['source']['text_sha256'] = hashlib.sha256(source.get('text', '').encode()).hexdigest()
    semantic['source']['date_evidence'] = date_evidence
    semantic['source']['operative_views'] = source.get('operative_views', {})
    semantic['source']['header_attendance'] = source.get('header_attendance')
    semantic['source']['formal_occurrence_inventory'] = source.get('formal_occurrence_inventory')
    semantic['source']['historical_chronology_references'] = source.get('historical_chronology_references')
    if 'reviewed_transcriptions' in source:
        semantic['source']['reviewed_transcriptions'] = source['reviewed_transcriptions']
    result = {'version': 3, 'guard_sha256': loaded_ballot_guard_digest(),
            'candidate_inventory_sha256': _receipt_digest(inventory), 'evidence_sha256': _receipt_digest(semantic)}
    if context.get('meeting_claim_inventory') is not None:
        result['claim_inventory_sha256'] = context['meeting_claim_inventory']['fingerprint'] if valid_inventory(context['meeting_claim_inventory'], context.get('meeting', {}).get('id')) else 'incomplete'
    return result


def source_receipt_current(root, metadata, validation_inputs=None):
    """Only a finished receipt for this source AND these validation inputs can skip."""
    from pathlib import Path
    receipt = (metadata or {}).get('motion_source_ingestion') or {}
    if not validation_inputs or validation_inputs.get('claim_inventory_sha256') == 'incomplete' or receipt.get('validation_inputs') != validation_inputs:
        return False
    if receipt.get('status') != 'source_authoritative' or not receipt.get('source_file'):
        return False
    path = (Path(root) / receipt['source_file']).resolve()
    if not path.is_relative_to(Path(root).resolve()) or not path.is_file():
        return False
    return hashlib.sha256(path.read_bytes()).hexdigest() == receipt.get('source_sha256')


def write_source_receipt(supabase, meeting_id, report, source):
    """Preserve unrelated metadata and expose retryable partial writes honestly."""
    current = supabase.table('meetings').select('meta,updated_at').eq('id', meeting_id).single().execute().data
    if isinstance(current, list):
        current = current[0]
    metadata = {**(current.get('meta') or {}), 'motion_source_ingestion': {
        **report, 'source_sha256': source['source_sha256'], 'source_file': source['source_file'],
    }}
    query = supabase.table('meetings').update({'meta': metadata}).eq('id', meeting_id)
    if current.get('updated_at'):
        query = query.eq('updated_at', current['updated_at'])
    if not query.execute().data:
        raise RuntimeError('Meeting changed concurrently; retry source audit metadata')
