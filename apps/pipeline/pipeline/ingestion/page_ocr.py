"""Offline transcription of one original page. No external model or editable OCR input."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile

import fitz


def recognize_page(page: fitz.Page) -> tuple[str, dict]:
    """Return literal Vision lines and a non-text receipt for replay at prepare/apply."""
    if sys.platform != "darwin":
        raise RuntimeError("Page OCR requires macOS Vision")
    helper = Path(__file__).with_name("native_header_vision.swift")
    scale = min(2.25, 2400 / max(page.rect.width, page.rect.height))
    pixels = page.get_pixmap(matrix=fitz.Matrix(scale, scale), colorspace=fitz.csGRAY, alpha=False)
    image = pixels.tobytes("png")
    with tempfile.TemporaryDirectory(prefix="langford-page-") as directory:
        path = Path(directory) / "page.png"
        path.write_bytes(image)
        try:
            proc = subprocess.run(
                ["/usr/bin/swift", str(helper), str(path)],
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=90,
            )
            data = json.loads(proc.stdout)
            if data["engine"] != "macOS Vision VNRecognizeTextRequest" or data["vision_revision"] != 3:
                raise ValueError("Unexpected OCR engine")
            lines = [line["candidates"][0]["text"] for line in data["lines"]]
            text = "\n".join(lines).strip()
        except (OSError, subprocess.SubprocessError, TypeError, ValueError, KeyError, IndexError):
            raise RuntimeError("Local page recognition failed") from None
    return text, {
        "engine": data["engine"], "revision": data["vision_revision"],
        "helper_sha256": hashlib.sha256(helper.read_bytes()).hexdigest(),
        "render_sha256": hashlib.sha256(image).hexdigest(),
        "text_sha256": hashlib.sha256(text.encode()).hexdigest(),
    }



def enrich_mixed_packet(package) -> set[int]:
    """Read scans the normal text path would otherwise omit. Never pick a provider.

    Keep all original visual review flags. Only supplement an already text-routed
    packet, not standalone images, empty pages or the configured PDF-only route.
    """
    from pipeline.ingestion.letter_privacy import scrub

    if sys.platform != "darwin" or not package.has_usable_text:
        return set()
    candidates = [p for p in package.pages if p.quality.image_count and p.quality.word_count < 12]
    if not candidates:
        return set()
    recovered = set()
    with fitz.open(package.pdf_path) as pdf:
        for p in candidates:
            page = pdf[p.page_number - 1]
            area = page.rect.get_area()
            if not any(fitz.Rect(img["bbox"]).get_area() >= 0.55 * area for img in page.get_image_info()):
                continue
            recognized, _ = recognize_page(page)
            # Do not put a raw signature block in the extraction prompts.
            cleaned = scrub(recognized, address_lines=True)[0].strip()
            if len(cleaned.replace("[redacted]", "").split()) < 12:
                continue
            p.text = cleaned
            p.quality.label = "local_ocr"
            p.quality.flags.append("local_ocr")
            p.quality.word_count = len(cleaned.split())
            p.quality.text_chars = len(cleaned)
            recovered.add(p.page_number)
    return recovered
