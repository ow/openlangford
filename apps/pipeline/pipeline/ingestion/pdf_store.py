"""Commit exactly one PDF at a time, after model, file and R2 work has finished."""

from dataclasses import dataclass
from hashlib import file_digest
import os
from pathlib import Path
from urllib.parse import urlparse

import fitz
from psycopg2.extras import Json

from pipeline import db
from pipeline.ingestion.document_coverage import assess_coverage
from pipeline.ingestion.pdf_validation import IncompletePDF


def check_database(client):
    """The direct transaction must run against the same project as PostgREST."""
    host = urlparse(str(client.supabase_url)).hostname or ""
    target = urlparse(os.getenv("DATABASE_URL", ""))
    ref = host.split(".")[0]
    if host in ("localhost", "127.0.0.1") and target.hostname in ("localhost", "127.0.0.1"):
        return
    if ref and host == f"{ref}.supabase.co":
        if target.hostname == f"db.{ref}.supabase.co" or (
            (target.hostname or "").endswith(".pooler.supabase.com") and target.username == f"postgres.{ref}"
        ):
            return
        if not os.getenv("DATABASE_URL") and urlparse(os.getenv("SUPABASE_URL", "")).hostname == host:
            return  # db.connect derives its connection from that same URL
    raise IncompletePDF("Cannot confirm the PDF transaction targets the Supabase project")


def sha256(path):
    with open(path, "rb") as f:
        return file_digest(f, "sha256").hexdigest()


@dataclass(frozen=True)
class Source:
    document_id: int
    meeting_id: int
    municipality_id: int
    path: str
    digest: str
    pages: int

    @classmethod
    def read(cls, document_id, meeting_id, municipality_id, path):
        digest = sha256(path)
        with fitz.open(path) as pdf:
            if not pdf.is_pdf or pdf.needs_pass or not len(pdf):
                raise IncompletePDF(f"Unreadable PDF {document_id}")
            return cls(document_id, meeting_id, municipality_id, path, digest, len(pdf))


def _inspect(cur, src, *, lock=False):
    """Return True only for existing, structurally covered and parented sections."""
    cur.execute(
        """SELECT file_hash,page_count,file_path FROM public.documents
           WHERE id=%s AND meeting_id=%s AND municipality_id=%s""" + (" FOR UPDATE" if lock else ""),
        (src.document_id, src.meeting_id, src.municipality_id),
    )
    row = cur.fetchone()
    if not row or not row[2] or Path(src.path).parts[-len(Path(row[2]).parts):] != Path(row[2]).parts:
        raise IncompletePDF(f"PDF {src.document_id}: registered source mismatch")
    if (row[0] and row[0] != src.digest) or (row[1] is not None and row[1] != src.pages):
        raise IncompletePDF(f"PDF {src.document_id}: changed source; preserve old citations for review")

    cur.execute(
        """SELECT e.id, e.page_start, e.page_end, s.page_start, s.page_end,
                  coalesce(s.section_text ~ '[^[:space:]]' AND s.section_text IS DISTINCT FROM e.summary,false)
             FROM (SELECT * FROM public.extracted_documents WHERE document_id=%s) e
             FULL JOIN (SELECT * FROM public.document_sections WHERE document_id=%s) s
               ON e.id=s.extracted_document_id""",
        (src.document_id, src.document_id),
    )
    rows = cur.fetchall()
    if not rows:
        return False
    ranges = {}
    for child, start, end, lo, hi, text in rows:
        if child is None:
            raise IncompletePDF(f"PDF {src.document_id}: unparented source sections need semantic review")
        ranges.setdefault((child, start, end), [])
        if text:
            ranges[(child, start, end)].append((lo, hi))
    children = assess_coverage(src.pages, ((lo, hi) for _, lo, hi in ranges))
    sections = assess_coverage(src.pages, (r for rs in ranges.values() for r in rs))
    if not children.complete or not sections.complete:
        raise IncompletePDF(f"PDF {src.document_id}: existing extraction needs repair: "
                            f"child gaps {children.missing_ranges}, section gaps {sections.missing_ranges}, "
                            f"invalid {children.invalid_ranges + sections.invalid_ranges}")
    previous = 0
    for (child, start, end), spans in sorted(ranges.items(), key=lambda row: row[0][1]):
        if start <= previous:
            raise IncompletePDF(f"PDF {src.document_id}: overlapping child {child} needs review")
        previous = end
        relative = ((a - start + 1, b - start + 1) for a, b in spans)
        if not assess_coverage(end - start + 1, relative).complete:
            raise IncompletePDF(f"PDF {src.document_id}: child {child} section mismatch")
    return True


def already_extracted(client, src):
    check_database(client)
    conn = db.connect()
    try:
        with conn.cursor() as cur:
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
            return _inspect(cur, src)
    finally:
        conn.rollback()
        conn.close()


def publish(src, planned):
    """Race-safe insert. R2 keys are staged before this transaction, never deleted."""
    if sha256(src.path) != src.digest:
        raise IncompletePDF(f"PDF {src.document_id}: file changed during extraction")

    def write(cur):
        if _inspect(cur, src, lock=True):
            return False
        # Lock/check all nominated item IDs against this meeting before attaching.
        items = {p["item"] for p in planned if p["item"] is not None}
        if items:
            cur.execute("SELECT id FROM public.agenda_items WHERE meeting_id=%s AND id=ANY(%s) FOR SHARE",
                        (src.meeting_id, list(items)))
            if {r[0] for r in cur.fetchall()} != items:
                raise IncompletePDF(f"PDF {src.document_id}: stale agenda item")
        cur.execute("UPDATE public.documents SET page_count=%s, file_hash=%s WHERE id=%s",
                    (src.pages, src.digest, src.document_id))
        for plan in planned:
            b = plan["boundary"]
            item, lo, hi = plan["item"], b["page_start"], b["page_end"]
            cur.execute("""INSERT INTO public.extracted_documents
                (document_id,agenda_item_id,title,document_type,page_start,page_end,summary,key_facts,municipality_id)
                VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                (src.document_id, item, b["title"], b["type"], lo, hi, b.get("summary"),
                 Json(b["key_facts"]) if b.get("key_facts") is not None else None, src.municipality_id))
            child = cur.fetchone()[0]
            ids = {None: None}
            for s in plan["sections"]:
                cur.execute("""INSERT INTO public.document_sections
                    (document_id,extracted_document_id,agenda_item_id,section_title,section_text,
                     section_order,page_start,page_end,token_count,municipality_id)
                    VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s) RETURNING id""",
                    (src.document_id, child, item, s["section_title"], s["section_text"],
                     s["section_order"], lo, hi, s["token_count"], src.municipality_id))
                ids[s["section_order"]] = cur.fetchone()[0]
            for img in plan["images"]:
                cur.execute("""INSERT INTO public.document_images
                    (extracted_document_id,r2_key,page,width,height,format,file_size,description,
                     document_section_id,municipality_id) VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
                    (child, img["r2_key"], img["page"], img["width"], img["height"], img["format"],
                     img["file_size"], img.get("description"), ids[img.get("section_id")], src.municipality_id))
        if not _inspect(cur, src):
            raise IncompletePDF(f"PDF {src.document_id}: missing staged rows")
        return True

    return db.run_write(write)


def link_unassigned(doc_id, meeting_id, item_id):
    """Keep eSCRIBE's exact-link repair atomic. Never reparent a conflicting record."""
    def write(cur):
        cur.execute("""SELECT d.id FROM public.documents d
                          JOIN public.agenda_items a ON a.meeting_id=d.meeting_id
                        WHERE d.id=%s AND d.meeting_id=%s AND a.id=%s FOR UPDATE OF d""",
                    (doc_id, meeting_id, item_id))
        if not cur.fetchone():
            raise IncompletePDF(f"PDF {doc_id}: stale attachment or item")
        for table in ("extracted_documents", "document_sections"):
            cur.execute(f"SELECT id FROM public.{table} WHERE document_id=%s AND agenda_item_id <> %s LIMIT 1",
                        (doc_id, item_id))
            if cur.fetchone():
                raise IncompletePDF(f"PDF {doc_id}: conflicting agenda links need review")
            cur.execute(f"UPDATE public.{table} SET agenda_item_id=%s WHERE document_id=%s AND agenda_item_id IS NULL",
                        (item_id, doc_id))
    db.run_write(write)
