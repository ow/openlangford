"""Transaction and retry proof. Only run in an explicit, empty disposable local PostgreSQL."""
import os
import re
from types import SimpleNamespace
from unittest.mock import MagicMock
from urllib.parse import urlsplit

import fitz
import psycopg2
import pytest
from psycopg2 import sql

from pipeline import ai
from pipeline.ingestion import local_context_extractor as local, pdf_store
from pipeline.ingestion.pdf_validation import IncompletePDF
from pipeline.ingestion.ingester import MeetingIngester


@pytest.fixture
def local_db(monkeypatch):
    url = os.getenv("PDF_TEST_DATABASE_URL")
    ci_server = "postgresql://postgres@127.0.0.1:54329/postgres"
    if not url and os.getenv("GITHUB_ACTIONS") == "true" and os.getenv("LEDGER_TEST_DATABASE_URL") == ci_server:
        url = ci_server  # CI's explicitly disposable server; create our own empty database.
    if not url:
        pytest.skip("PDF_TEST_DATABASE_URL not configured")
    target = urlsplit(url)
    if target.hostname != "127.0.0.1" or (target.path != "/pdf_coverage_disposable" and url != ci_server) or target.query:
        pytest.fail("Only a disposable local pdf_coverage_disposable instance is permitted")
    monkeypatch.setenv("DATABASE_URL", url)
    conn = psycopg2.connect(url)
    conn.autocommit = True
    cur = conn.cursor()
    # No DROP, TRUNCATE or external sources; create a fresh test DB and let
    # the disposable server's lifecycle clean it up.
    from uuid import uuid4
    name = "pdf_test_" + uuid4().hex
    cur.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name)))
    conn.close()
    test_url = url.rsplit("/",1)[0] + "/" + name
    monkeypatch.setenv("DATABASE_URL", test_url)
    conn = psycopg2.connect(test_url)
    conn.autocommit = True
    cur = conn.cursor()
    cur.execute("""
        CREATE TABLE documents(id bigint PRIMARY KEY, meeting_id bigint, municipality_id bigint,
                               file_hash text, page_count int, file_path text);
        CREATE TABLE agenda_items(id bigint PRIMARY KEY, meeting_id bigint);
        CREATE TABLE extracted_documents(id bigserial PRIMARY KEY, document_id bigint REFERENCES documents,
            agenda_item_id bigint, title text, document_type text, page_start int, page_end int, summary text,
            key_facts jsonb, municipality_id bigint);
        CREATE TABLE document_sections(id bigserial PRIMARY KEY, document_id bigint REFERENCES documents,
            extracted_document_id bigint REFERENCES extracted_documents, agenda_item_id bigint,
            section_title text, section_text text, section_order int, page_start int, page_end int,
            token_count int, municipality_id bigint);
        CREATE TABLE document_images(id bigserial PRIMARY KEY, extracted_document_id bigint REFERENCES extracted_documents,
            r2_key text,page int,width int,height int,format text,file_size int,description text,
            document_section_id bigint REFERENCES document_sections,municipality_id bigint);
        INSERT INTO documents VALUES(136,9,1,NULL,NULL,'Agenda/Test.pdf');
    """)
    yield cur
    conn.close()


@pytest.fixture
def meeting(tmp_path, monkeypatch):
    (tmp_path / "Agenda").mkdir()
    path = tmp_path / "Agenda" / "Test.pdf"
    with fitz.open() as pdf:
        for i in range(1, 7):
            pdf.new_page().insert_text((40, 40), f"Page {i}\n" + "Public staff report on land use with evidence.\n"*9)
        pdf.save(path)
    client = MagicMock(supabase_url="http://127.0.0.1:54321")
    client.table.return_value.select.return_value.eq.return_value.order.return_value.range.return_value.execute.return_value.data = [
        {"id":136, "file_path":"Agenda/Test.pdf"}]
    owner = SimpleNamespace(supabase=client, municipality_id=1)
    windows = []
    monkeypatch.setattr(local, "pages_fitting", lambda package,start,**kw: min(start+1, package.page_count))
    monkeypatch.setattr(ai, "pdf", lambda *a,**k: pytest.fail("no PDF fallback"))
    monkeypatch.setattr(ai, "text", lambda *a,**k: "## Report\n\nPublic text\nsender@example.net")

    def boundaries(prompt, *, stage, schema):
        pages = [int(p) for p in re.findall(r"--- PAGE (\d+) ", prompt)]
        windows.append(tuple(pages))
        if len(windows) == 2:
            raise ai.AIError("second window failed")
        return schema.model_validate({"documents":[dict(
            title="Test", type="staff_report", page_start=min(pages), page_end=max(pages),
            agenda_item=None, summary="Public report", key_facts=[]
        )]})
    monkeypatch.setattr(ai, "json", boundaries)

    def ingest():
        MeetingIngester._ingest_document_sections(owner, 9, str(tmp_path))
    return ingest, windows, path


def test_eventual_retry_and_stable_ids(local_db, meeting):
    cur = local_db
    ingest, windows, path = meeting
    with pytest.raises(IncompletePDF, match="3-4"):
        ingest()
    assert windows == [(1, 2), (3, 4)]
    cur.execute("SELECT count(*) FROM extracted_documents")
    assert cur.fetchone() == (0,)
    # A late database failure also rolls back the source hash and all prior children.
    cur.execute("ALTER TABLE document_sections ADD CONSTRAINT fail_late CHECK (page_end < 6)")
    with pytest.raises(IncompletePDF, match="fail_late"):
        ingest()
    cur.execute("SELECT file_hash,page_count,(SELECT count(*) FROM extracted_documents),"
                "(SELECT count(*) FROM document_sections) FROM documents")
    assert cur.fetchone() == (None,None,0,0)
    cur.execute("ALTER TABLE document_sections DROP CONSTRAINT fail_late")
    ingest()
    assert windows[-3:] == [(1, 2), (3, 4), (5, 6)]
    def snapshot():
        cur.execute("SELECT id,extracted_document_id,page_start,page_end,section_text FROM document_sections ORDER BY id")
        return cur.fetchall()
    before = snapshot()
    assert [(r[2],r[3]) for r in before] == windows[-3:]
    assert not any("@" in r[4] for r in before)
    ingest()
    assert len(windows) == 8 and snapshot() == before
    # Same page count, different bytes must not inherit the old citations.
    with path.open("ab") as f:
        f.write(b"\n")
    with pytest.raises(IncompletePDF, match="changed source"):
        ingest()
    assert len(windows) == 8 and snapshot() == before


@pytest.mark.parametrize("orphan", [False,True])
def test_partial_or_recovered_history_is_preserved(local_db, meeting, orphan):
    cur = local_db
    ingest, windows, _ = meeting
    cur.execute("INSERT INTO extracted_documents (id,document_id,page_start,page_end) VALUES (401,136,1,6)")
    cur.execute("INSERT INTO document_sections (document_id,extracted_document_id,page_start,page_end,section_text) "
                "VALUES (136,401,1,2,'Prior evidence')")
    if orphan:
        cur.execute("INSERT INTO document_sections (document_id,page_start,page_end,section_text) "
                    "VALUES (136,3,6,'Recovered native text')")
    with pytest.raises(IncompletePDF, match="semantic review" if orphan else r"section gaps .*3, 6"):
        ingest()
    assert not windows
    cur.execute("SELECT id FROM extracted_documents")
    assert cur.fetchall() == [(401,)]
    cur.execute("SELECT section_text FROM document_sections ORDER BY id")
    assert cur.fetchall() == [("Prior evidence",)] + ([("Recovered native text",)] if orphan else [])


def test_no_cross_project_writes(monkeypatch):
    monkeypatch.setenv("DATABASE_URL", "postgresql://postgres.another@pool.pooler.supabase.com/db")
    with pytest.raises(IncompletePDF):
        pdf_store.check_database(SimpleNamespace(supabase_url="https://other.supabase.co"))


def test_summary_only_child_and_overlap_both_require_review(local_db, meeting):
    cur = local_db
    ingest, windows, _ = meeting
    cur.execute("INSERT INTO extracted_documents (id,document_id,page_start,page_end,summary) "
                "VALUES (1,136,1,6,'Short summary')")
    cur.execute("INSERT INTO document_sections (document_id,extracted_document_id,page_start,page_end,section_text) "
                "VALUES (136,1,1,6,'Short summary')")
    with pytest.raises(IncompletePDF, match="section gaps"):
        ingest()
    cur.execute("UPDATE document_sections SET section_text='Report content'")
    cur.execute("INSERT INTO extracted_documents (id,document_id,page_start,page_end) VALUES (2,136,4,6)")
    cur.execute("INSERT INTO document_sections (document_id,extracted_document_id,page_start,page_end,section_text) "
                "VALUES (136,2,4,6,'Report content')")
    with pytest.raises(IncompletePDF, match="overlapping"):
        ingest()
    assert not windows


def test_concurrent_publisher_preserves_first_writer(local_db, meeting):
    from concurrent.futures import ThreadPoolExecutor
    cur = local_db
    _, _, path = meeting
    src = pdf_store.Source.read(136, 9, 1, path)
    plan = [dict(item=None, boundary=dict(page_start=1, page_end=6, title="Test", type="agenda"),
                 sections=[dict(section_order=1, section_title="Report", section_text="Public record", token_count=2)],
                 images=[dict(page=2, width=5, height=5, format="png", file_size=1, r2_key="stub", section_id=1)])]
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(lambda _: pdf_store.publish(src, plan), [1,2])) == [False, True]
    cur.execute("SELECT count(*) FROM document_images i JOIN document_sections s ON i.document_section_id=s.id "
                "JOIN extracted_documents e ON e.id=i.extracted_document_id AND e.id=s.extracted_document_id")
    assert cur.fetchone() == (1,)
