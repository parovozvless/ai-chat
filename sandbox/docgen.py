"""Small document builder for the chat's Python sandbox.

The model should not hand-craft a DOCX every time.  This module gives it a
short, predictable API, counts the text, inserts real page breaks and refuses
to call a document finished when it is shorter than the requested number of
pages.

The DOCX writer uses only the standard library (``zipfile`` + XML), so it works
identically in Pyodide (browser) and in the server sandbox.  PDF is produced
only when ``fpdf2`` and a Unicode font are available; the real PDF page count
is then used for verification.

Quick start::

    from docgen import Report

    doc = Report("Название", subtitle="Доклад", author="Имя",
                 target_pages=3, path="doklad.docx")
    doc.cover()
    doc.set_page("Введение", "Первый абзац.\\n\\nВторой абзац.")
    doc.set_page("Основная часть", "Текст...")
    doc.set_page("Заключение", "Вывод...", bullets=["Первый", "Второй"])
    doc.save()

The report keeps its state in a hidden ``.docgen-<name>.json`` file next to the
document.  A second ``run_python`` call can therefore continue the same report:

    doc = Report("Название", target_pages=3, path="doklad.docx")
    doc.set_page("Источники", "...")
    doc.save()
"""
from __future__ import annotations

import json
import os
import re
import zipfile
from datetime import date
from xml.sax.saxutils import escape as _xml

# A full A4 page at 14 pt / 1.5 spacing with 2 cm margins holds roughly this
# much Russian text.  Pages are measured against a real LibreOffice render:
# 1600 characters plus a heading and a couple of bullet points still fit, while
# 1800 + bullets already spill a line onto the next page.
CHARS_PER_PAGE = 1500
MIN_CHARS_PER_PAGE = 1100
MAX_CHARS_PER_PAGE = 1650

STATE_RE = re.compile(r"^\.docgen-[A-Za-z0-9_.-]+\.json$")
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"


def _text(value) -> str:
    return re.sub(r"\s+", " ", str(value or "")).strip()


def _state_path(path: str) -> str:
    folder = os.path.dirname(path) or "."
    stem = os.path.splitext(os.path.basename(path))[0]
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "-", stem).strip("-")[:60] or "doc"
    return os.path.join(folder, ".docgen-%s.json" % safe)


def _paragraphs(body: str):
    """Split a body into paragraphs, keeping simple bullet lists."""
    raw = str(body or "").replace("\r\n", "\n").replace("\r", "\n").strip()
    if not raw:
        return []
    out = []
    for chunk in re.split(r"\n\s*\n", raw):
        lines = [line.strip() for line in chunk.split("\n") if line.strip()]
        if not lines:
            continue
        if len(lines) > 1 and all(re.match(r"^([-*•]|\d+[.)])\s+", line) for line in lines):
            out.append(("bullets", [re.sub(r"^([-*•]|\d+[.)])\s+", "", line) for line in lines]))
        else:
            out.append(("p", " ".join(lines)))
    return out


class Report:
    """A tiny, forgiving DOCX/PDF builder with page-count checks."""

    def __init__(
        self,
        title: str,
        subtitle: str = "",
        author: str = "",
        target_pages: int = 0,
        min_chars_per_page: int = MIN_CHARS_PER_PAGE,
        font: str = "Times New Roman",
        size: int = 14,
        line_spacing: float = 1.5,
        path: str = "",
    ) -> None:
        self.title = _text(title) or "Документ"
        self.subtitle = _text(subtitle)
        self.author = _text(author)
        self.target_pages = max(0, int(target_pages or 0))
        self.min_chars_per_page = max(0, int(min_chars_per_page or 0))
        self.font = font
        self.size = int(size)
        self.line_spacing = float(line_spacing)
        self.path = str(path or "")
        self.pages = []          # [{"title": str, "blocks": [(kind, value)]}]
        self._cover = False
        self._current = None
        self._load_state()

    # ------------------------------------------------------------------ API
    def cover(self) -> "Report":
        """Add a title page.  It is not counted toward ``target_pages``."""
        self._cover = True
        return self

    def page(self, title: str, body: str = "", bullets=None, table=None) -> "Report":
        """Start a new content page.

        ``body`` may contain several paragraphs separated by blank lines.
        ``bullets`` is a list of strings.  ``table`` is ``(headers, rows)``.
        """
        blocks = _paragraphs(body)
        if bullets:
            blocks.append(("bullets", [_text(x) for x in bullets if _text(x)]))
        if table:
            blocks.append(("table", table))
        self.pages.append({"title": _text(title), "blocks": blocks})
        self._current = self.pages[-1]
        return self

    def set_page(self, title: str, body: str = "", bullets=None, table=None) -> "Report":
        """Add a page or replace a page with the same title.

        This makes multi-call generation safe: repeating a section rewrites it
        instead of duplicating it.
        """
        name = _text(title)
        for index, page in enumerate(self.pages):
            if page.get("title") == name:
                self.pages.pop(index)
                self._current = self.pages[-1] if self.pages else None
                break
        return self.page(name, body, bullets, table)

    def append(self, title: str, body: str = "", bullets=None) -> "Report":
        """Add text to a section that is already on the page.

        ``set_page`` replaces a section, which is wrong when the existing text
        is good but too short.  ``append`` grows it until it fills the page.
        """
        name = _text(title)
        page = None
        for candidate in self.pages:
            if candidate.get("title") == name:
                page = candidate
                break
        if page is None:
            return self.page(name, body, bullets)
        if body:
            page["blocks"].extend(_paragraphs(body))
        if bullets:
            page["blocks"].append(("bullets", [_text(x) for x in bullets if _text(x)]))
        self._current = page
        return self

    def short_pages(self):
        """Return ``(number, title, chars, missing)`` for thin sections."""
        out = []
        limit = self.min_chars_per_page
        for index, page in enumerate(self.pages):
            if self.target_pages and index >= self.target_pages:
                break
            chars = self._page_chars(page)
            if chars < limit:
                out.append((index + 1, page.get("title") or "Раздел", chars, limit - chars))
        return out

    def h1(self, title: str) -> "Report":
        """Start a new page with a heading (free-form mode)."""
        return self.page(title)

    def h2(self, text: str) -> "Report":
        self._ensure_page()
        self._current["blocks"].append(("h2", _text(text)))
        return self

    def p(self, text: str) -> "Report":
        self._ensure_page()
        for kind, value in _paragraphs(text):
            self._current["blocks"].append((kind, value))
        return self

    def bullets(self, items) -> "Report":
        self._ensure_page()
        self._current["blocks"].append(("bullets", [_text(x) for x in items if _text(x)]))
        return self

    def table(self, headers, rows) -> "Report":
        self._ensure_page()
        self._current["blocks"].append(("table", (headers, rows)))
        return self

    def page_break(self) -> "Report":
        """Start the next page.  The title of the new page is empty."""
        return self.page("")

    def stats(self) -> dict:
        chars = [self._page_chars(page) for page in self.pages]
        # Every page()/set_page() starts a new physical page, so the number of
        # sections is the page count (a section that is too long is rejected).
        return {
            "pages": len(self.pages),
            "estimated_pages": len(self.pages),
            "capacity": MAX_CHARS_PER_PAGE,
            "target_pages": self.target_pages,
            "chars": sum(chars),
            "page_chars": chars,
        }

    # -------------------------------------------------------------- writing
    def draft(self, path: str = "") -> int:
        """Write what already exists, without the page-count checks.

        Long reports are built in several sandbox calls.  After every section
        the file must exist and be downloadable, even if the model stops or
        the next call fails, so intermediate steps use ``draft()`` and only
        the final step uses ``save()``.
        """
        pages = self.save(path, pdf=False, require_pages=False)
        total = self.target_pages or len(self.pages)
        done = min(len(self.pages), total)
        print(
            "[docgen] черновик: готово %d из %d разделов, %d знаков"
            % (done, total, self.stats()["chars"])
        )
        return pages

    def save(self, path: str = "", pdf: bool = True, require_pages: bool = True) -> int:
        """Write the document and return the real/estimated page count.

        Raises ``ValueError`` when the result is shorter than ``target_pages``
        or when a page is too thin.  The file is still written so the model can
        inspect it and append more text.
        """
        if not self.pages:
            raise ValueError("Нет ни одной страницы. Вызови page(...) или set_page(...) перед save().")

        self.path = str(path or self.path or "document.docx")
        if not self.path.lower().endswith(".docx"):
            self.path += ".docx"

        stats = self.stats()
        docx_pages = self._write_docx(self.path)
        pdf_pages = None
        pdf_path = None
        if pdf:
            candidate = os.path.splitext(self.path)[0] + ".pdf"
            pdf_pages = self._write_pdf(candidate)
            if pdf_pages:
                pdf_path = candidate

        real_pages = pdf_pages or docx_pages
        # Only the pages that are needed to reach the target must be full.
        # Extra pages (for example a short source list) may be sparse.
        checked = min(self.target_pages, len(stats["page_chars"])) if self.target_pages else 0
        thin = [
            (i + 1, n)
            for i, n in enumerate(stats["page_chars"][:checked])
            if n < self.min_chars_per_page
        ]
        overflow = [
            (i + 1, n)
            for i, n in enumerate(stats["page_chars"])
            if n > MAX_CHARS_PER_PAGE and self.target_pages
        ]
        short = bool(self.target_pages) and real_pages < self.target_pages
        self._save_state()

        print(
            "[docgen] %s: страниц %s, знаков %s%s"
            % (
                os.path.basename(self.path),
                real_pages,
                stats["chars"],
                ("; PDF: " + os.path.basename(pdf_path)) if pdf_path else "",
            )
        )
        if require_pages and (short or thin or overflow):
            details = []
            if short:
                details.append("нужно %d страниц, получилось %d" % (self.target_pages, real_pages))
            if thin:
                titles = {i: (self.pages[i - 1].get("title") or "Без названия") for i, _ in thin}
                details.append(
                    "мало текста: "
                    + ", ".join("«%s» — %d из %d" % (titles[i], n, self.min_chars_per_page) for i, n in thin)
                )
            if overflow:
                details.append(
                    "слишком длинные разделы: "
                    + ", ".join("№%d (%d знаков)" % (i, n) for i, n in overflow)
                )
            hint = ""
            thin_pages = self.short_pages()
            if thin_pages:
                example = thin_pages[0]
                hint = (
                    "\nСледующий вызов run_python — допиши короткие разделы и снова сохрани:\n"
                    'doc = Report("%s", target_pages=%d, path="%s")\n'
                    'doc.append("%s", "ещё %d–%d знаков связного текста")\n'
                    "doc.save()"
                    % (
                        self.title,
                        self.target_pages,
                        os.path.basename(self.path),
                        example[1],
                        max(400, example[3]),
                        max(650, example[3] + 250),
                    )
                )
            raise ValueError(
                "Документ ещё не готов: "
                + "; ".join(details)
                + ". На страницу нужно %d–%d знаков: короткие разделы дополни через "
                "append(), слишком длинные разбей через set_page()."
                % (self.min_chars_per_page, MAX_CHARS_PER_PAGE)
                + hint
            )
        return real_pages

    def _ensure_page(self) -> None:
        if self._current is None:
            self.pages.append({"title": "", "blocks": []})
            self._current = self.pages[-1]

    @staticmethod
    def _page_chars(page) -> int:
        chunks = [page.get("title", "")]
        for kind, value in page.get("blocks", []):
            if kind == "table":
                headers, rows = value
                chunks.extend(str(x) for x in headers)
                for row in rows:
                    chunks.extend(str(x) for x in row)
            elif kind == "bullets":
                chunks.extend(str(x) for x in value)
            else:
                chunks.append(str(value))
        return len(_text(" ".join(chunks)))

    # ------------------------------------------------------------ state file
    def _load_state(self) -> None:
        if not self.path:
            return
        state = _state_path(self.path)
        try:
            with open(state, "r", encoding="utf-8") as fh:
                data = json.load(fh)
        except (OSError, ValueError):
            return
        if not isinstance(data, dict) or not isinstance(data.get("pages"), list):
            return
        self.title = _text(data.get("title")) or self.title
        self.subtitle = _text(data.get("subtitle"))
        self.author = _text(data.get("author"))
        self.target_pages = max(self.target_pages, int(data.get("target_pages") or 0))
        self._cover = bool(data.get("cover"))
        self.pages = [
            {"title": _text(p.get("title")), "blocks": p.get("blocks") or []}
            for p in data["pages"]
            if isinstance(p, dict)
        ]
        self._current = self.pages[-1] if self.pages else None

    def _save_state(self) -> None:
        if not self.path:
            return
        data = {
            "title": self.title,
            "subtitle": self.subtitle,
            "author": self.author,
            "target_pages": self.target_pages,
            "cover": self._cover,
            "pages": self.pages,
        }
        try:
            with open(_state_path(self.path), "w", encoding="utf-8") as fh:
                json.dump(data, fh, ensure_ascii=False, separators=(",", ":"))
        except OSError:
            pass

    # ---------------------------------------------------------------- DOCX
    def _run(self, text, bold=False, size=None) -> str:
        size = int(round((size or self.size) * 2))
        font = _xml(self.font, {'"': "&quot;"})
        rpr = (
            '<w:rPr><w:rFonts w:ascii="%(f)s" w:hAnsi="%(f)s" w:eastAsia="%(f)s" w:cs="%(f)s"/>'
            "%(b)s<w:sz w:val=\"%(s)d\"/><w:szCs w:val=\"%(s)d\"/></w:rPr>"
        ) % {"f": font, "b": "<w:b/>" if bold else "", "s": size}
        body = _xml(str(text)).replace("\t", " ")
        return '<w:r>%s<w:t xml:space="preserve">%s</w:t></w:r>' % (rpr, body)

    def _para(
        self,
        text,
        bold=False,
        size=None,
        align=None,
        indent=True,
        before=0,
        after=120,
        line=None,
        page_break=False,
        keep=False,
        hanging=0,
    ) -> str:
        line = int(round(240 * self.line_spacing)) if line is None else line
        ppr = ["<w:pPr>"]
        # OOXML requires this exact order inside w:pPr.
        if keep:
            ppr.append("<w:keepNext/>")
        if page_break:
            ppr.append("<w:pageBreakBefore/>")
        ppr.append('<w:spacing w:before="%d" w:after="%d" w:line="%d" w:lineRule="auto"/>' % (before, after, line))
        if hanging:
            ppr.append('<w:ind w:left="709" w:hanging="%d"/>' % hanging)
        elif indent:
            ppr.append('<w:ind w:firstLine="709"/>')
        else:
            ppr.append('<w:ind w:firstLine="0" w:left="0"/>')
        if align:
            ppr.append('<w:jc w:val="%s"/>' % align)
        ppr.append("</w:pPr>")
        run = self._run(text, bold=bold, size=size) if str(text or "") else ""
        return "<w:p>%s%s</w:p>" % ("".join(ppr), run)

    def _table_xml(self, headers, rows, page_break=False) -> str:
        headers = list(headers or [])
        rows = list(rows or [])
        if not headers:
            return ""
        cols = len(headers)
        width = 9638 // cols
        border = "".join(
            '<w:%s w:val="single" w:sz="4" w:space="0" w:color="808080"/>' % side
            for side in ("top", "left", "bottom", "right", "insideH", "insideV")
        )
        out = []
        if page_break:
            out.append('<w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>')
        out.append('<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders>%s</w:tblBorders></w:tblPr>' % border)
        out.append("<w:tblGrid>%s</w:tblGrid>" % ('<w:gridCol w:w="%d"/>' % width) * cols)
        for index, row in enumerate([headers] + rows):
            cells = []
            for value in list(row)[:cols]:
                cells.append(
                    '<w:tc><w:tcPr><w:tcW w:w="%d" w:type="dxa"/></w:tcPr>%s</w:tc>'
                    % (width, self._para(value, bold=(index == 0), size=self.size - 2, indent=False, after=0, line=240))
                )
            out.append("<w:tr>%s</w:tr>" % "".join(cells))
        out.append("</w:tbl>")
        out.append(self._para("", after=0, line=120))
        return "".join(out)

    def _cover_xml(self) -> list:
        # Explicit spacing instead of empty paragraphs: the title lands at
        # roughly one third of the page in both Word and LibreOffice.
        parts = [
            self._para(self.title, bold=True, size=24, align="center", indent=False,
                       before=3600, after=240, line=480)
        ]
        if self.subtitle:
            parts.append(self._para(self.subtitle, size=16, align="center", indent=False, after=240))
        if self.author:
            parts.append(self._para(self.author, align="center", indent=False, before=4400, after=120))
        else:
            parts.append(self._para("", after=0, before=4400))
        parts.append(self._para(date.today().strftime("%d.%m.%Y"), align="center", indent=False))
        return parts

    def _docx_xml(self) -> str:
        body = self._cover_xml() if self._cover else []
        for index, page in enumerate(self.pages):
            first = (index > 0) or self._cover
            title = page.get("title") or ""
            blocks = page.get("blocks") or []
            if title:
                body.append(
                    self._para(title, bold=True, size=self.size + 2, indent=False,
                               after=200, keep=True, page_break=first)
                )
                first = False
            for kind, value in blocks:
                if kind == "h2":
                    body.append(
                        self._para(value, bold=True, size=self.size + 1, indent=False,
                                   before=120, after=60, keep=True, page_break=first)
                    )
                elif kind == "bullets":
                    for item in value:
                        body.append(self._para("• " + str(item), hanging=360, after=60, page_break=first))
                        first = False
                    continue
                elif kind == "table":
                    body.append(self._table_xml(value[0], value[1], page_break=first))
                else:
                    body.append(self._para(value, align="both", page_break=first))
                first = False
            if first:
                body.append(self._para("", page_break=True))
        sect = (
            '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>'
            '<w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" '
            'w:header="708" w:footer="708" w:gutter="0"/>'
            '<w:cols w:space="708"/><w:docGrid w:linePitch="360"/></w:sectPr>'
        )
        return (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:document xmlns:w="%s"><w:body>%s%s</w:body></w:document>'
            % (W_NS, "".join(body), sect)
        )

    def _write_docx(self, path: str) -> int:
        content_types = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
            '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
            '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>'
            "</Types>"
        )
        rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
            '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>'
            "</Relationships>"
        )
        document_rels = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
            '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
            "</Relationships>"
        )
        styles = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<w:styles xmlns:w="%s">'
            "<w:docDefaults><w:rPrDefault><w:rPr>"
            '<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/>'
            '<w:sz w:val="28"/><w:szCs w:val="28"/>'
            '<w:lang w:val="ru-RU" w:eastAsia="ru-RU" w:bidi="ar-SA"/>'
            "</w:rPr></w:rPrDefault><w:pPrDefault><w:pPr>"
            '<w:spacing w:after="120" w:line="360" w:lineRule="auto"/>'
            "</w:pPr></w:pPrDefault></w:docDefaults>"
            '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>'
            '<w:rPr><w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="Times New Roman" w:cs="Times New Roman"/>'
            '<w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>'
            "</w:styles>"
        ) % W_NS
        stamp = date.today().isoformat() + "T00:00:00Z"
        core = (
            '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
            '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
            'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
            'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            "<dc:title>%s</dc:title><dc:creator>%s</dc:creator><cp:lastModifiedBy>%s</cp:lastModifiedBy>"
            '<dcterms:created xsi:type="dcterms:W3CDTF">%s</dcterms:created>'
            '<dcterms:modified xsi:type="dcterms:W3CDTF">%s</dcterms:modified>'
            "</cp:coreProperties>"
            % (_xml(self.title), _xml(self.author or "ai-chat"), _xml(self.author or "ai-chat"), stamp, stamp)
        )
        stats = self.stats()
        with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("[Content_Types].xml", content_types)
            zf.writestr("_rels/.rels", rels)
            zf.writestr("word/document.xml", self._docx_xml())
            zf.writestr("word/_rels/document.xml.rels", document_rels)
            zf.writestr("word/styles.xml", styles)
            zf.writestr("docProps/core.xml", core)
        return stats["estimated_pages"]

    # ----------------------------------------------------------------- PDF
    def _write_pdf(self, path: str):
        """Return the real PDF page count, or ``None`` when PDF is unavailable."""
        try:
            from fpdf import FPDF
        except Exception:
            return None
        font_path = _find_font()
        if not font_path:
            return None
        try:
            pdf = FPDF(format="A4", unit="mm")
            pdf.set_auto_page_break(auto=True, margin=20)
            pdf.set_margins(20, 20, 20)
            pdf.add_font("Doc", "", font_path)
            pdf.set_font("Doc", size=self.size)
            pdf.set_text_color(0, 0, 0)
            line = 6.8 * (self.line_spacing / 1.5)

            def write(text, height, align="L"):
                # multi_cell() leaves the cursor at the right margin, so reset
                # x or the next call gets a negative width.
                pdf.set_x(pdf.l_margin)
                pdf.multi_cell(0, height, str(text), align=align)

            if self._cover:
                pdf.add_page()
                pdf.ln(62)
                pdf.set_font("Doc", size=24)
                write(self.title, 12, "C")
                if self.subtitle:
                    pdf.set_font("Doc", size=16)
                    pdf.ln(4)
                    write(self.subtitle, 9, "C")
                pdf.ln(72)
                pdf.set_font("Doc", size=self.size)
                if self.author:
                    write(self.author, 8, "C")
                write(date.today().strftime("%d.%m.%Y"), 8, "C")

            for page in self.pages:
                pdf.add_page()
                pdf.set_font("Doc", size=self.size)
                if page["title"]:
                    pdf.set_font("Doc", size=self.size + 2)
                    write(page["title"], line + 1)
                    pdf.ln(2)
                    pdf.set_font("Doc", size=self.size)
                for kind, value in page["blocks"]:
                    if kind == "h2":
                        pdf.set_font("Doc", size=self.size + 1)
                        write(value, line + 0.5)
                        pdf.ln(1)
                        pdf.set_font("Doc", size=self.size)
                    elif kind == "bullets":
                        for item in value:
                            write("• " + str(item), line)
                    elif kind == "table":
                        headers, rows = value
                        for row in [headers] + list(rows):
                            write(" | ".join(str(x) for x in row), line - 0.5)
                    else:
                        write(value, line)
                        pdf.ln(1.2)
            pdf.output(path)
            pages = int(pdf.page_no()) - (1 if self._cover else 0)
            return max(pages, 1)
        except Exception:
            try:
                if os.path.exists(path):
                    os.remove(path)
            except OSError:
                pass
            return None


def _find_font():
    candidates = [
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
        "/usr/share/fonts/dejavu/DejaVuSerif.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf",
        "/usr/share/fonts/liberation/LiberationSerif-Regular.ttf",
        "/usr/share/fonts/TTF/DejaVuSerif.ttf",
    ]
    for path in candidates:
        if os.path.exists(path):
            return path
    try:
        import matplotlib

        base = os.path.join(matplotlib.get_data_path(), "fonts", "ttf")
        for name in ("DejaVuSerif.ttf", "DejaVuSans.ttf"):
            path = os.path.join(base, name)
            if os.path.exists(path):
                return path
    except Exception:
        pass
    return None


def help() -> None:
    print(__doc__)


if __name__ == "__main__":
    doc = Report("Пример", subtitle="Доклад", target_pages=1, path="example.docx")
    doc.set_page("Введение", "Это пример. " * 200)
    doc.save()
