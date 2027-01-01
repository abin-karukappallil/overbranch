"""Editable rows for dense indexes and pages that still overflow after reflow."""
import re

from ..texutil import fmt
from .blocks import _placed
from .emit import _tex


def index_page(page):
    return sum(bool(re.search(r"(?:\.\s*){5,}", line.text)) for line in page.lines) >= 5


def measured_body(page, doc, trims):
    """Keep baseline gaps and horizontal offsets while leaving each line editable."""
    furniture = doc.furniture
    n = page.number
    left = doc.profile.margins["left"]
    previous = doc.profile.margins["top"]
    rows = []
    visible = sorted((line for i, line in enumerate(page.lines)
                      if (n, i) not in furniture.furniture_line_ids and not line.invisible
                      and line.spans and line.text.strip()), key=lambda line: (line.baseline, line.bbox[0]))
    for i, line in enumerate(visible):
        parts = []
        for span in line.spans:
            value = _tex(span.text)
            if span.bold and value.strip():
                value = r"\textbf{" + value + "}"
            if span.italic and value.strip():
                value = r"\textit{" + value + "}"
            if span.color != (0, 0, 0) and value.strip():
                value = r"\textcolor[RGB]{" + ",".join(map(str, span.color)) + "}{" + value + "}"
            parts.append(value)
        text = "".join(parts).strip()
        x, _, right, _ = line.bbox
        if not text or right <= x:
            continue
        size = fmt(max(s.size for s in line.spans))
        font = rf"\fontsize{{{size}bp}}{{{size}bp}}\selectfont "
        height = line.bbox[3] - line.bbox[1]
        width = right - x
        # Cell boxes often include trailing space that overlaps the next cell.
        # Reserve a word gap so the printed values stay separately selectable.
        if i + 1 < len(visible):
            following = visible[i + 1]
            advance = following.bbox[0] - x
            if abs(following.baseline - line.baseline) < 0.5 and advance > 0.8 * width:
                width = min(width, max(0.85 * width, advance - 0.22 * height))
        if height > 2 * width and len(line.text.strip()) > 2:
            # Chart labels run up or down the axis. Their baseline starts at one end.
            angle = 90 if line.spans[0].origin[1] > line.bbox[1] + height / 2 else -90
            label = rf"\resizebox{{{fmt(height)}bp}}{{!}}{{{font}{text}}}"
            rows.append((line.bbox[3], x, rf"\raisebox{{\depth}}{{\rotatebox{{{angle}}}{{{label}}}}}"))
        else:
            rows.append((line.baseline, x, rf"\resizebox{{{fmt(width)}bp}}{{\height}}{{{font}{text}}}"))
    if not rows:
        return ""
    for img in page.images:
        if img in furniture.images_by_page.get(n, []):
            continue
        picture = _placed(img, trims)
        x, y, right, bottom = picture.bbox
        rows.append((bottom, x, rf"\includegraphics[width={fmt(right-x)}bp,height={fmt(bottom-y)}bp]{{{picture.file}}}"))
    if n not in doc.backgrounds:
        for drawing in page.drawings:
            x, y, right, bottom = drawing.rect
            if drawing.complex or (n, round(y)) in furniture.rule_keys:
                continue
            if drawing.kind not in ("hrule", "vrule") and not drawing.fill:
                continue
            color = ",".join(map(str, drawing.fill or drawing.stroke or (0, 0, 0)))
            w, h = max(right-x, drawing.width), max(bottom-y, drawing.width)
            rows.append((bottom, x, rf"\textcolor[RGB]{{{color}}}{{\rule{{{fmt(w)}bp}}{{{fmt(h)}bp}}}}"))
    lines = [r"\par\vbox to \textheight{\offinterlineskip"]
    for y, x, content in sorted(rows):
        lines.append(rf"\kern{fmt(y-previous)}bp\hbox to \linewidth{{\kern{fmt(x-left)}bp\smash{{{content}}}\hss}}")
        previous = y
    lines.append(r"\vss}")
    return "\n".join(lines)


def collapsed_rows(page, furniture, rendered):
    """Find short, separate source rows whose boundaries disappeared in print.

    Match across line wraps, but count only unambiguous boundaries that landed
    inside a single output line. Ignore normal wraps near the right margin.
    """
    import unicodedata

    def key(text):
        return "".join(c for c in unicodedata.normalize("NFKC", text).casefold() if c.isalnum())

    lines = [line for i, line in enumerate(page.lines)
             if (page.number, i) not in furniture.furniture_line_ids
             and not line.invisible and line.text.strip()]
    if len(lines) < 3:
        return False
    width = max(line.bbox[2] for line in lines) - min(line.bbox[0] for line in lines)
    boundaries = []
    for a, b in zip(lines, lines[1:]):
        pitch = b.baseline - a.baseline
        height = a.bbox[3] - a.bbox[1]
        if (0.6 * height <= pitch <= 2.2 * height and abs(a.bbox[0] - b.bbox[0]) <= 2 * height
                and a.bbox[2] - a.bbox[0] < 0.7 * width):
            end, start = key(a.text)[-14:], key(b.text)[:14]
            if min(len(end), len(start)) >= 4:
                boundaries.append((end, start))
    if len(boundaries) < 2:
        return False

    output = []
    for block in rendered.get_text("dict", flags=0)["blocks"]:
        for line in block.get("lines", []):
            output.append(key("".join(span["text"] for span in line["spans"])))
    stream = "".join(output)
    breaks, pos = set(), 0
    for line in output:
        pos += len(line)
        breaks.add(pos)
    lost = set()
    for end, start in boundaries:
        pair = end + start
        i = stream.find(pair)
        if i >= 0 and stream.find(pair, i + 1) < 0 and i + len(end) not in breaks:
            lost.add(i + len(end))
            if len(lost) >= 2:
                return True
    return False


def collapsed_pages(extract, doc, pdf):
    """Use physical source markers when earlier pages have overflowed."""
    import pymupdf

    with pymupdf.open(stream=pdf, filetype="pdf") as output:
        result = set()
        for rendered in output:
            marker = output.xref_get_key(rendered.xref, "OBSource")[1]
            if marker.isdigit():
                n = int(marker)
            elif len(output) == doc.page_count:
                n = rendered.number + 1
            else:
                continue
            if (1 <= n <= len(extract.pages) and n not in doc.scanned and n not in doc.backgrounds
                    and collapsed_rows(extract.pages[n - 1], doc.furniture, rendered)):
                result.add(n)
        return result
