import json
import sys
from pathlib import Path
from types import SimpleNamespace

import fitz
import pytest

from pipeline.ingestion import page_ocr


def test_private_render_and_failure_cleanup(monkeypatch):
    seen = []
    def fake(args, **kw):
        path = Path(args[-1])
        seen.append(path)
        assert path.parent.stat().st_mode & 0o077 == 0
        assert max(fitz.Pixmap(str(path)).width,fitz.Pixmap(str(path)).height) <= 2400
        return SimpleNamespace(stdout=json.dumps({
            "engine":"macOS Vision VNRecognizeTextRequest", "vision_revision":3,
            "lines":[{"candidates":[{"text":"Public report"}]}],
        }).encode())
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(page_ocr.subprocess,"run",fake)
    with fitz.open() as pdf:
        page = pdf.new_page(width=2500, height=2500)
        text, receipt = page_ocr.recognize_page(page)
        assert text == "Public report" and "Public report" not in json.dumps(receipt)
        assert not seen[0].exists()
        monkeypatch.setattr(page_ocr.subprocess,"run",lambda *a,**kw: SimpleNamespace(stdout=b"not json"))
        with pytest.raises(RuntimeError, match="recognition failed"):
            page_ocr.recognize_page(page)

@pytest.mark.parametrize("failure", [False, True])
def test_mixed_packet_scan_reaches_the_extractor_or_aborts(tmp_path, monkeypatch, failure):
    from pipeline.ingestion import document_extractor, local_context_extractor, image_extractor, pdf_store
    from pipeline.ingestion.local_pdf_package import range_text, package_for_prompt

    path = tmp_path / "mixed.pdf"
    with fitz.open() as packet, fitz.open() as picture:
        packet.new_page().insert_text((20, 30), "Native body line with enough context.\n" * 12)
        picture.new_page().insert_text((20, 30), "The first page of the next report")
        packet.new_page().insert_image(picture[0].rect, stream=picture[0].get_pixmap().tobytes())
        packet.save(path)

    def ocr(pg):
        assert pg.number == 1
        if failure:
            raise RuntimeError("OCR failed")
        return ("A public hearing for the engineering proposal will take place on Monday morning.\n"
                "reader@example.test\n99 Imaginary Street", {})

    def detect(pkg):
        assert "local_ocr" in package_for_prompt(pkg)
        assert "Native body" in range_text(pkg, 1, 1)
        return [dict(page_start=1, page_end=2, type="staff_report", title="Report")]

    def content(pkg, start, end, title, images):
        text = range_text(pkg, start, end)
        assert "engineering proposal" in text and "Imaginary" not in text and "example.test" not in text
        assert not images
        return text

    published = []
    monkeypatch.setattr(page_ocr.sys, "platform", "darwin")
    monkeypatch.setattr(page_ocr, "recognize_page", ocr)
    monkeypatch.setattr(pdf_store, "already_extracted", lambda *args: False)
    monkeypatch.setattr(pdf_store, "publish", lambda src, plans: published.append(plans) or True)
    monkeypatch.setattr(local_context_extractor, "detect_boundaries_from_package", detect)
    monkeypatch.setattr(local_context_extractor, "extract_content_from_package", content)
    monkeypatch.setattr(image_extractor, "extract_images", lambda *a: [{"page":2}])
    if failure:
        with pytest.raises(RuntimeError, match="OCR failed"):
            document_extractor.extract_and_store_documents(str(path), 8, 15, None)
        assert not published
    else:
        result = document_extractor.extract_and_store_documents(str(path), 8, 15, None)
        assert published and result["images_extracted"] == 0 and result["visual_review_pages"]
        assert any("engineering proposal" in s["section_text"] for s in published[0][0]["sections"])
