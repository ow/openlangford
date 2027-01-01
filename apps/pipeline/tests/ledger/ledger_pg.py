"""A disposable PostgreSQL database holding the production tables the ledger reads.

Set LEDGER_TEST_DATABASE_URL to any database on a throwaway server. Each test gets its own database,
built from the baseline migration's own CREATE TABLE statements, and it is dropped afterwards.
"""
import json
import os
import re
from pathlib import Path
from uuid import uuid4

import psycopg2
import pytest

ROOT = Path(__file__).resolve().parents[4]
MIGRATIONS = ROOT / "supabase/migrations"
# Found by name, so giving the file a later timestamp before it merges needs no other change.
LEDGER_MIGRATION = next(MIGRATIONS.glob("*_record_ledger.sql"))
FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/ledger/pre_correction_corpus.json"
TABLES = ("municipalities", "meetings", "agenda_items", "motions", "documents", "document_sections", "matters", "bylaws",
          "properties", "property_links")


def production_ddl() -> str:
    """The real column definitions, with the types a plain Postgres lacks (pgvector, an enum) read as text."""
    baseline = (MIGRATIONS / "20261107000000_baseline.sql").read_text()
    out = []
    for table in TABLES:
        ddl = re.search(rf"^CREATE TABLE public\.{table} \(.*?^\);", baseline, re.S | re.M).group(0)
        ddl = re.sub(r"public\.halfvec\(\d+\)|public\.meeting_type", "text", ddl)
        out.append(ddl + f"\nALTER TABLE public.{table} ADD PRIMARY KEY (id);")
    return "\n".join(out)


@pytest.fixture
def production_database():
    url = os.environ.get("LEDGER_TEST_DATABASE_URL")
    if not url:
        pytest.skip("disposable PostgreSQL not configured")
    name = "ledger_test_" + uuid4().hex
    admin = psycopg2.connect(url)
    admin.autocommit = True
    with admin.cursor() as cursor:
        for role in ("anon", "authenticated", "service_role"):
            cursor.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,))
            if not cursor.fetchone():
                cursor.execute(f"CREATE ROLE {role}")
        cursor.execute(f"CREATE DATABASE {name}")
    connection = psycopg2.connect(re.sub(r"/[^/?]*(\?|$)", f"/{name}\\1", url, count=1))
    try:
        with connection.cursor() as cursor:
            cursor.execute(production_ddl())
        connection.commit()
        yield connection
    finally:
        connection.close()
        with admin.cursor() as cursor:
            cursor.execute(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")
        admin.close()


def seed(connection, corpus):
    with connection.cursor() as c:
        c.execute("INSERT INTO municipalities (id, slug, name, short_name) VALUES (1, 'langford', 'City of Langford', 'Langford')")
        for m in corpus["meetings"]:
            c.execute("INSERT INTO meetings (id, title, meeting_date, slug, municipality_id) VALUES (%s, %s, %s, %s, 1)",
                      (m["id"], m["title"], m["meeting_date"], f"m{m['id']}"))
        for m in corpus["matters"]:
            c.execute("INSERT INTO matters (id, title, identifier, status, first_seen, last_seen, merged_into, meta, slug, municipality_id) "
                      "VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 1)",
                      (m["id"], m["title"], m["identifier"], m["status"], m["first_seen"], m["last_seen"], m["merged_into"],
                       json.dumps({"hidden": True} if m["hidden"] else {}), f"t{m['id']}"))
        for a in corpus["agenda_items"]:
            c.execute("INSERT INTO agenda_items (id, meeting_id, matter_id, item_order, title, slug) VALUES (%s, %s, %s, %s, %s, %s)",
                      (a["id"], a["meeting_id"], a["matter_id"], a["item_order"], a["title"], f"a{a['id']}"))
        for o in corpus["motions"]:
            c.execute("INSERT INTO motions (id, meeting_id, agenda_item_id, text_content, result, disposition, slug) VALUES (%s, %s, %s, %s, %s, %s, %s)",
                      (o["id"], o["meeting_id"], o["agenda_item_id"], o["text_content"], o["result"], o["disposition"], f"o{o['id']}"))
        for document_id, meeting_id in sorted({(s["document_id"], s["meeting_id"]) for s in corpus["sections"]}):
            c.execute("INSERT INTO documents (id, meeting_id, title, category, file_path) VALUES (%s, %s, 'Minutes', 'Minutes', 'x')",
                      (document_id, meeting_id))
        # An agenda package at the same meeting: its text mentions the bylaw but is not minutes and must not be read.
        c.execute("INSERT INTO documents (id, meeting_id, title, category, file_path) VALUES (9999, 248, 'Agenda', 'Agenda', 'x')")
        c.execute("INSERT INTO document_sections (id, document_id, agenda_item_id, section_text, section_order) VALUES "
                  "(99990, 9999, NULL, 'MOVED BY: X SECONDED: Y THAT Council adopt Bylaw No. 2074. Motion CARRIED.', 1)")
        for s in corpus["sections"]:
            c.execute("INSERT INTO document_sections (id, document_id, agenda_item_id, section_text, section_order) VALUES (%s, %s, %s, %s, 1)",
                      (s["id"], s["document_id"], s["agenda_item_id"], s["section_text"]))
        for b in corpus["bylaws"]:
            c.execute("INSERT INTO bylaws (id, title, bylaw_number, full_text, slug) VALUES (%s, %s, %s, %s, %s)",
                      (b["id"], b["title"], b["bylaw_number"], b["full_text"], f"b{b['id']}"))
        for p in corpus["properties"]:
            meta = {"merged_into": p["merged_into"]} if p["merged_into"] else {}
            geo = json.dumps({"lat": p["lat"], "lng": p["lng"]}) if p["lat"] is not None else None
            c.execute("INSERT INTO properties (id, slug, address, civic_number, street, hidden, meta, geo) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)",
                      (p["id"], p["slug"], p["address"], p["civic_number"], p["street"], p["hidden"], json.dumps(meta), geo))
        for index, l in enumerate(corpus["property_links"]):
            c.execute("INSERT INTO property_links (id, property_id, matter_id, agenda_item_id, source, hidden) VALUES (%s, %s, %s, %s, 'matter_title', %s)",
                      (index + 1, l["property_id"], l["matter_id"], l["agenda_item_id"], l["hidden"]))
    connection.commit()


def strip(report):
    return {k: v for k, v in report.items() if k != "inputs"}
