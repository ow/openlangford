"""Synthetic source pages + real disposable PostgreSQL, no public/private records."""
from copy import deepcopy
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

import fitz
import psycopg2
import pytest

from pipeline.backfill.document_coverage import sha
from pipeline.backfill.historical_pdf_recovery import (
    apply, audit, digest, new_private_stage, private_json,
    prepare, release_text, review_template, rollback, suggest_boundaries, verify,
)
from pipeline.backfill.history_coverage import query


def paragraph(label):
    return "\n".join(f"{label} source line {n}: retain the official recommendation and scope of proposed works." for n in range(6))


@pytest.fixture
def db():
    url=os.environ.get("HISTORY_TEST_DATABASE_URL")
    ci_server = "postgresql://postgres@127.0.0.1:54329/postgres"
    if not url and os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("LEDGER_TEST_DATABASE_URL") == ci_server:
        url = ci_server  # CI's disposable server; the fixture rolls back its private schema.
    if not url:
        pytest.skip("Requires disposable localhost PostgreSQL")
    if urlsplit(url).hostname not in ("localhost","127.0.0.1"):
        pytest.fail("Only disposable localhost PostgreSQL permitted")
    conn=psycopg2.connect(url)
    query(conn,"CREATE SCHEMA pdf_recovery_test")
    query(conn,"SET LOCAL search_path=pdf_recovery_test")
    query(conn,"""CREATE TABLE meetings(id int PRIMARY KEY,municipality_id int,archive_path text,
        meeting_date date,meta jsonb)""")
    query(conn,"""CREATE TABLE agenda_items(id int PRIMARY KEY,meeting_id int REFERENCES meetings(id),title text)""")
    query(conn,"""CREATE TABLE documents(id int PRIMARY KEY,meeting_id int REFERENCES meetings(id),
        title text,category text,source_url text,file_path text,file_hash text,full_text text,page_count int,
        municipality_id int,embedding text,manual_note text)""")
    query(conn,"""CREATE TABLE extracted_documents(id serial PRIMARY KEY,document_id int REFERENCES documents(id),
        agenda_item_id int REFERENCES agenda_items(id),title text,document_type text,page_start int,page_end int,
        summary text,key_facts jsonb,municipality_id int)""")
    query(conn,"""CREATE TABLE document_sections(id serial PRIMARY KEY,document_id int REFERENCES documents(id),
        extracted_document_id int REFERENCES extracted_documents(id) ON DELETE CASCADE,
        agenda_item_id int REFERENCES agenda_items(id),section_title text,section_text text,
        section_order int,page_start int,page_end int,token_count int,municipality_id int,
        embedding text,text_search tsvector GENERATED ALWAYS AS(to_tsvector('english',section_text)) STORED)""")
    query(conn,"""CREATE TABLE matter_evidence(id serial PRIMARY KEY,
        document_section_id int REFERENCES document_sections(id) ON DELETE CASCADE)""")
    query(conn,"""CREATE TABLE document_images(id serial PRIMARY KEY,
        extracted_document_id int REFERENCES extracted_documents(id) ON DELETE CASCADE,
        document_section_id int REFERENCES document_sections(id) ON DELETE SET NULL)""")
    query(conn,"INSERT INTO meetings VALUES(1,1,'archive/langford/case','2021-01-01','{\"owner_note\":\"preserve\"}'),(2,1,'archive/langford/other','2021-01-02',NULL)")
    query(conn,"INSERT INTO agenda_items VALUES(10,1,'Different official agenda wording'),(11,2,'Unrelated Report')")
    yield conn
    conn.rollback();conn.close()


@pytest.fixture
def source(db,tmp_path):
    archive=tmp_path/"archive"
    folder=archive/"langford/case";folder.mkdir(parents=True)
    path=folder/"Agenda.pdf"
    original=paragraph("Existing page")
    second=("Engineering Test Report\n" + paragraph("Unique useful fact")
        + "\nprivate@example.invalid\nReturn address: 88 Imaginary Lane; private detail to remove.")
    with fitz.open() as pdf:
        for body in (original,second):
            pdf.new_page().insert_text((25,40),body,fontsize=9)
        # A raster page has visual content but no searchable text.
        with fitz.open() as scan:
            p=scan.new_page()
            p.insert_text((30,40),"Synthetic image content")
            pdf.new_page().insert_image(p.rect,stream=p.get_pixmap().tobytes("png"))
        pdf.new_page().insert_text((25,40),original,fontsize=9)
        page=pdf.new_page()
        for n in range(50):
            page.draw_line((10+n,100),(20+n,200))
        page.insert_text((25,40),"Map legend")
        pdf.new_page().insert_text((25,40),paragraph("A second independent test"),fontsize=9)
        pdf.new_page()
        pdf.save(path)
    query(db,"""INSERT INTO documents VALUES(5,1,'Agenda','Agenda',
        'https://pub-langford.escribemeetings.com/FileStream.ashx?DocumentId=1','Agenda.pdf',%s,
        'previously preserved full text',7,1,'existing vector','manual note')""",(sha(path.read_bytes()),))
    query(db,"""INSERT INTO extracted_documents(id,document_id,title,document_type,page_start,page_end,municipality_id)
        VALUES(100,5,'Old document','other',1,1,1)""")
    with fitz.open(path) as pdf:
        existing=pdf[0].get_text("text",sort=True).strip()
    query(db,"""INSERT INTO document_sections(id,document_id,extracted_document_id,section_title,section_text,
        section_order,page_start,page_end,token_count,municipality_id,embedding)
        VALUES(100,5,100,'Existing section',%s,1,1,1,20,1,'old vector')""",(existing,))
    return archive,path


def snapshot(db,source,stage=None,retain=False):
    return audit(db,[5],source[0],"test-project",1,stage,retain_text=retain)


def approved_review(inventory,bodies):
    review=review_template(inventory)
    spec=review["ranges"][0]
    # Review a contiguous source window, excluding visual and exact duplicate
    # pages. Explicitly allow any native page not part of the reviewed report.
    spec.update(privacy_reviewed=True,allow_unbound_source=True)
    text=bodies[5][2]
    # Synthetic private mailing line deliberately isn't caught by address-only
    # redaction: reviewer MUST remove it, without changing the original.
    lo=text.index("Return address:")
    spec["extra_redactions"]={"2":[[lo,len(text)]]}
    review["boundaries"]=[{"document_id":5,"first":2,"last":3,"title":"Engineering Test Report",
                           "document_type":"staff_report","agenda_item_id":10,"boundary_reviewed":True,
                           "agenda_link_review":{"reviewed":True,"rationale":"Reviewed same-meeting original report reference",
                              "page":2,"start":0,"end":len("Engineering Test Report"),
                              "quote_sha256":sha(b"Engineering Test Report")}}]
    return review


def test_exact_gaps_and_page_types_stage_with_no_text_in_metadata(db,source,tmp_path):
    stage=tmp_path/"staged";new_private_stage(stage)
    inv,_,bodies=snapshot(db,source,stage,True)
    d=inv["documents"][0]
    assert d["status"]=="audited" and d["missing_ranges"]==[[2,7]]
    assert d["source_sha256"]==sha(source[1].read_bytes())
    pages={p["page"]:p for p in d["pages"]}
    assert pages[2]["kind"]=="native_text" and pages[2]["privacy_spans"]
    assert pages[3]["kind"]=="scanned_or_image"
    assert pages[4]["exact_native_text_already_in_section"]
    assert pages[5]["kind"]=="visual_or_map_review"
    assert pages[7]["kind"]=="blank"
    assert len(bodies[5])==6 and (stage.stat().st_mode & 0o777)==0o700
    assert (stage/"doc-5/page-0002.txt").read_text()==bodies[5][2]
    assert (stage/"doc-5/page-0002.txt").stat().st_mode & 0o777==0o600
    metadata=json.dumps(inv)
    assert "private@example.invalid" not in metadata and "Imaginary Lane" not in metadata
    assert review_template(inv)["ranges"][0]["exclude_pages"]==[3,4,5,7]
    assert review_template(inv)["ranges"][0]["privacy_reviewed"] is False
    assert query(db,"SELECT count(*) AS n FROM document_sections")==[{"n":1}]


def test_prepare_apply_verify_and_surgical_rollback(db,source):
    inv,_,texts=snapshot(db,source,retain=True)
    review=approved_review(inv,texts)
    manifest=prepare(db,inv,review,source[0],"test-project",1)
    assert "Imaginary Lane" not in json.dumps(manifest)
    assert manifest["documents"][0]["unbound_pages"]==[6]
    assert manifest["documents"][0]["still_uncovered_ranges"]==[[3,5],[7,7]]
    before=query(db,"SELECT * FROM documents")
    assert verify(db,manifest)["status"]=="not_applied"
    result=apply(db,manifest,source[0],"test-project",1)
    assert result["status"]=="applied" and result["sections"]==2 and result["extracted"]==1
    assert apply(db,manifest,source[0],"test-project",1)==result
    assert query(db,"SELECT * FROM documents")==before
    data=query(db,"SELECT id,page_start,page_end,agenda_item_id,extracted_document_id,section_text,embedding FROM document_sections ORDER BY page_start")
    assert [(r["page_start"],r["page_end"]) for r in data]==[(1,1),(2,2),(6,6)]
    assert data[0]["id"]==100 and data[0]["embedding"]=="old vector"
    assert data[1]["agenda_item_id"]==10 and data[1]["extracted_document_id"] is not None
    assert data[2]["agenda_item_id"] is None and data[2]["extracted_document_id"] is None
    assert "private@example.invalid" not in data[1]["section_text"] and "Imaginary Lane" not in data[1]["section_text"]
    assert "[redacted]" in data[1]["section_text"] and "Engineering Test Report" in data[1]["section_text"]
    assert query(db,"SELECT id FROM document_sections WHERE text_search @@ websearch_to_tsquery('unique useful fact')")==[{"id":data[1]["id"]}]
    query(db,"INSERT INTO matter_evidence(document_section_id) VALUES(%s)",(data[1]["id"],))
    with pytest.raises(ValueError,match="now referenced"):
        rollback(db,manifest)
    query(db,"DELETE FROM matter_evidence")
    # Embeddings may legitimately be populated after release; exact text and
    # source/ID checks remain, but the generated embedding does not block it.
    query(db,"UPDATE document_sections SET embedding='new vector' WHERE id=%s",(data[1]["id"],))
    assert rollback(db,manifest)["status"]=="rolled_back"
    assert apply(db,manifest,source[0],"test-project",1)["status"]=="rolled_back"
    assert query(db,"SELECT * FROM documents")==before
    assert query(db,"SELECT id FROM document_sections")==[{"id":100}]
    assert query(db,"SELECT id FROM extracted_documents")==[{"id":100}]
    assert query(db,"SELECT meta->>'owner_note' AS owner FROM meetings WHERE id=1")==[{"owner":"preserve"}]


@pytest.mark.parametrize("case",["source","database","wrong_link","overlapping","raw_duplicate","unreviewed","redaction",
                                  "link_without_proof","wrong_quote","unbound_without_permission"])
def test_drift_and_unapproved_releases_held(db,source,case):
    inv,_,texts=snapshot(db,source,retain=True)
    review=approved_review(inv,texts)
    if case in ("source","database"):
        manifest=prepare(db,inv,review,source[0],"test-project",1)
        if case=="source":
            with source[1].open("ab") as stream:stream.write(b"\n")
        else:
            query(db,"UPDATE document_sections SET section_text='concurrent edit' WHERE id=100")
        with pytest.raises(ValueError):
            apply(db,manifest,source[0],"test-project",1)
    else:
        if case=="wrong_link":
            review["boundaries"][0]["agenda_item_id"]=11
        elif case=="overlapping":
            review["ranges"].append(deepcopy(review["ranges"][0]))
        elif case=="raw_duplicate":
            review["ranges"][0]["exclude_pages"].remove(4)
        elif case=="unreviewed":
            review["ranges"][0]["privacy_reviewed"]=False
        elif case=="redaction":
            review["ranges"][0]["extra_redactions"]={"2":[[-1,99]]}
        elif case=="link_without_proof":
            review["boundaries"][0].pop("agenda_link_review")
        elif case=="wrong_quote":
            review["boundaries"][0]["agenda_link_review"]["quote_sha256"]="0"*64
        elif case=="unbound_without_permission":
            review["ranges"][0]["allow_unbound_source"]=False
        with pytest.raises(ValueError):
            prepare(db,inv,review,source[0],"test-project",1)
    assert query(db,"SELECT id FROM document_sections")==[{"id":100}]
    assert query(db,"SELECT id FROM extracted_documents")==[{"id":100}]


def test_wrong_page_numbers_and_source_alias_block(db,source):
    query(db,"UPDATE document_sections SET page_end=99")
    inv,_,_=snapshot(db,source)
    d=inv["documents"][0]
    assert d["status"]=="held" and d["invalid_section_ranges"]==[[1,99]]
    query(db,"UPDATE document_sections SET page_end=1")
    query(db,"""INSERT INTO documents SELECT 6,meeting_id,title,category,source_url,'Other.pdf',file_hash,
    full_text,page_count,municipality_id,embedding,manual_note FROM documents WHERE id=5""")
    inv,_,_=snapshot(db,source)
    assert inv["documents"][0]["status"]=="held"
    assert inv["documents"][0]["same_meeting_source_alias_ids"]==[6]


def test_release_only_redacts_not_rewrites():
    text="Public subject property. Private test contact: person@example.invalid. Return address inline."
    start=text.index("Return address")
    clean=release_text(text,[[start,len(text)]])
    assert clean=="Public subject property. Private test contact: [redacted]. [redacted]"

def test_reprint_in_other_meeting_and_unrelated_changes_do_not_block_review(db,source):
    inv,_,texts=snapshot(db,source,retain=True)
    review=approved_review(inv,texts)
    manifest=prepare(db,inv,review,source[0],"test-project",1)
    # Same file bytes in another meeting are distinct source attribution and
    # must not block recovery. An unrelated agenda edit isn't a target change.
    query(db,"""INSERT INTO documents SELECT 6,2,title,category,source_url,'Reprinted.pdf',file_hash,
        full_text,page_count,municipality_id,embedding,manual_note FROM documents WHERE id=5""")
    query(db,"UPDATE agenda_items SET title='Changed unrelated item' WHERE id=11")
    query(db,"UPDATE meetings SET meta=%s::jsonb WHERE id=2",('{"unrelated":true}',))
    assert prepare(db,inv,review,source[0],"test-project",1)==manifest
    assert apply(db,manifest,source[0],"test-project",1)["sections"]==2
    assert query(db,"SELECT count(*) AS n FROM document_sections WHERE document_id=6")==[{"n":0}]


def test_missing_source_identity_distinct_from_mismatch(db,source):
    query(db,"UPDATE documents SET file_hash=NULL,source_url=NULL WHERE id=5")
    inv,_,_=snapshot(db,source)
    assert inv["documents"][0]["reason"]=="Catalog source SHA-256 absent; official source URL absent"
    assert inv["documents"][0]["source_sha256"]==sha(source[1].read_bytes())


def test_suggestions_are_local_only_drafts_and_preserve_physical_numbers(db,source,tmp_path,monkeypatch):
    from pipeline import ai
    from pipeline.ai.config import StageConfig
    from pipeline.ai.providers.glimmer import MODEL
    from pipeline.ingestion.pdf_extractor import DocumentBoundaries
    stage=tmp_path/"model-stage";new_private_stage(stage)
    inventory,_,_=snapshot(db,source,stage)
    private_json(stage/"inventory.json",inventory)
    def forbidden(*args,**kwargs):
        pytest.fail("Unexpected model request")
    monkeypatch.setattr(ai,"json",forbidden)
    monkeypatch.setattr(ai,"resolve",lambda stage:StageConfig(stage,"openai","paid",30))
    with pytest.raises(ValueError,match="local Glimmer"):
        suggest_boundaries(stage,5,2,6)
    monkeypatch.setattr(ai,"resolve",lambda stage:StageConfig(stage,"ollama",MODEL,30))
    def local_response(prompt,*,stage,schema):
        assert stage=="review" and schema is DocumentBoundaries
        assert "Original physical PDF page 2" in prompt and "Original physical PDF page 6" in prompt
        assert "private@example.invalid" not in prompt and "A second independent test" in prompt
        return DocumentBoundaries.model_validate({"documents":[
            {"title":"Engineering Test Report","type":"staff_report","page_start":2,"page_end":3,
             "agenda_item":"guessed","summary":"Draft only","key_facts":[]},
            {"title":"Outside","type":"other","page_start":7,"page_end":8,
             "agenda_item":None,"summary":"","key_facts":[]}]})
    monkeypatch.setattr(ai,"json",local_response)
    suggestion=suggest_boundaries(stage,5,2,6)
    assert suggestion["status"]=="draft_only" and suggestion["unassigned_ranges"]==[[4,6]]
    assert suggestion["unresolved_model_ranges"]==[[7,8]]
    assert suggestion["boundaries"]==[{"document_id":5,"first":2,"last":3,"title":"Engineering Test Report",
                                      "document_type":"staff_report","boundary_reviewed":False,"agenda_item_id":None}]
    (stage/"doc-5/page-0002.txt").write_text("Changed")
    with pytest.raises(ValueError,match="Staged source page changed"):
        suggest_boundaries(stage,5,2,6)


def test_public_subject_address_needs_exact_review_but_private_address_stays_redacted():
    from pipeline.backfill.historical_pdf_recovery import privacy_spans
    text="Staff report subject:\n123 Example Road\nResident's return address:\n456 Imaginary Lane\nname@example.invalid"
    begin=text.index("123 Example Road")
    end=begin+len("123 Example Road")
    assert "123 Example Road" not in release_text(text,[])
    exemption={"start":begin,"end":end,"reviewed":True,"public_subject_rationale":"Official report subject address"}
    clean=release_text(text,[],[exemption])
    assert "123 Example Road" in clean and "456 Imaginary Lane" not in clean and "name@example.invalid" not in clean
    with pytest.raises(ValueError,match="exact public subject"):
        release_text(text,[],[{**exemption,"end":end-1}])


def test_recorded_page_range_not_proof_of_text_coverage(db,source):
    query(db,"UPDATE document_sections SET page_end=6,section_text='Old short summary of preceding council record'")
    inv,_,bodies=snapshot(db,source,retain=True)
    doc=inv["documents"][0]
    assert doc["missing_ranges"]==[[7,7]]
    assert any(lo<=2<=hi for lo,hi in doc["covered_text_unconfirmed_ranges"])
    page=next(p for p in doc["pages"] if p["page"]==2)
    from pipeline.backfill.historical_pdf_recovery import page_digest
    spec={"document_id":5,"first":2,"last":2,"privacy_reviewed":True,
          "pages_sha256":page_digest([page]),"allow_unbound_source":True,
          "extra_redactions":{"2":[[bodies[5][2].index("Return address:"),len(bodies[5][2])]]}}
    review={"inventory_sha256":digest(inv),"ranges":[spec],"boundaries":[]}
    with pytest.raises(ValueError,match="requires explicit review"):
        prepare(db,inv,review,source[0],"test-project",1)
    spec["include_covered_text"]=True
    manifest=prepare(db,inv,review,source[0],"test-project",1)
    assert manifest["documents"][0]["still_uncovered_ranges"]==[[7,7]]
    assert apply(db,manifest,source[0],"test-project",1)["sections"]==1
    assert query(db,"SELECT page_start,page_end,section_text FROM document_sections WHERE id=100")==[
        {"page_start":1,"page_end":6,"section_text":"Old short summary of preceding council record"}]


def test_receipt_blocks_retry_after_source_identity_changed(db,source):
    inv,_,texts=snapshot(db,source,retain=True)
    manifest=prepare(db,inv,approved_review(inv,texts),source[0],"test-project",1)
    assert apply(db,manifest,source[0],"test-project",1)["status"]=="applied"
    query(db,"UPDATE documents SET file_hash='changed' WHERE id=5")
    with pytest.raises(ValueError,match="source identity changed"):
        verify(db,manifest)
    with pytest.raises(ValueError,match="source identity changed"):
        apply(db,manifest,source[0],"test-project",1)
    assert query(db,"SELECT count(*) AS n FROM document_sections")==[{"n":3}]


def test_reviewed_scan_replayed_searchable_and_reversible(db, source, tmp_path, monkeypatch):
    from pipeline.ingestion import page_ocr

    def recognition(page):
        assert page.number == 2
        text = paragraph("Scanned engineering evidence") + "\nprivate@example.invalid"
        return text, {"text_sha256": sha(text.encode()), "render_sha256": "a" * 64}

    monkeypatch.setattr(page_ocr, "recognize_page", recognition)
    stage = tmp_path / "ocr"
    new_private_stage(stage)
    inv, _, texts = audit(db, [5], source[0], "test-project", 1, stage, retain_text=True, ocr_pages=[(5, 3)])
    page = next(p for p in inv["documents"][0]["pages"] if p["page"] == 3)
    assert page["native_sha256"] == sha(b"")
    assert (stage / "doc-5/page-0003.txt").read_text() == ""
    assert (stage / "doc-5/page-0003.ocr.txt").read_text() == texts[5][3]
    assert "Scanned engineering" not in json.dumps(inv)
    review = approved_review(inv, texts)
    selected = review["ranges"][0]
    assert 3 in selected["exclude_pages"]
    selected["exclude_pages"].remove(3)
    selected["include_visual_text"] = True
    with pytest.raises(ValueError, match="transcription hash"):
        prepare(db, inv, review, source[0], "test-project", 1)
    selected["reviewed_ocr"] = {"3":page["ocr"]["text_sha256"]}
    manifest = prepare(db, inv, review, source[0], "test-project", 1)
    assert "private@example.invalid" not in json.dumps(manifest)
    assert "Scanned engineering" not in json.dumps(manifest)
    with monkeypatch.context() as patch:
        def drift(pg):
            text, receipt = recognition(pg)
            return text, dict(receipt, render_sha256="b" * 64)
        patch.setattr(page_ocr, "recognize_page", drift)
        with pytest.raises(ValueError, match="original page hashes"):
            apply(db, manifest, source[0], "test-project", 1)
    assert verify(db, manifest)["status"] == "not_applied"
    result = apply(db, manifest, source[0], "test-project", 1)
    assert result["sections"] == 3 and apply(db, manifest, source[0], "test-project", 1) == result
    rows = query(db, """SELECT section_title, section_text FROM document_sections
        WHERE page_start=3 AND page_end=3 AND text_search @@ websearch_to_tsquery('scanned engineering')""")
    assert len(rows) == 1 and "(OCR)" in rows[0]["section_title"]
    assert "private@example.invalid" not in rows[0]["section_text"]
    assert "[redacted]" in rows[0]["section_text"]
    rollback(db, manifest)
    assert query(db,"SELECT count(*) AS n FROM document_sections") == [{"n":1}]


@pytest.mark.parametrize("page",[1,2,7,8])
def test_ocr_never_overwrites_native_or_missing_sources(db,source,page):
    inv,_,_ = audit(db, [5], source[0], "test-project", 1, ocr_pages=[(5,page)])
    assert inv["documents"][0]["status"]=="held"
