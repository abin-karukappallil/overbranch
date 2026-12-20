"""PDFs and images for the attachment tests, generated with PyMuPDF (no files on disk, no TeX)."""

import pymupdf


def png_bytes(width: int = 120, height: int = 80, grey: int = 90) -> bytes:
    pix = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, width, height))
    pix.clear_with(grey)
    return pix.tobytes("png")


def paper_pdf() -> bytes:
    """
    One two-column page shaped like a paper:

    * Fig. 1 — a raster image in the left column, with body text of the right
      column running beside it across a 14 pt gutter;
    * Figure 2 — a vector block diagram whose labels are text;
    * Fig. 3 — a vector chart whose tick labels and axis title sit outside the axes;
    * a small logo, a ruled table and an in-text "Fig. 1 shows …" — none of them figures.
    """
    doc = pymupdf.open()
    page = doc.new_page(width=612, height=792)
    page.insert_text((60, 50), "A Paper About Systems", fontsize=16)

    logo = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 40, 40))
    logo.clear_with(180)
    page.insert_image(pymupdf.Rect(540, 20, 570, 50), pixmap=logo)

    big = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 400, 240))
    big.clear_with(90)
    page.insert_image(pymupdf.Rect(60, 100, 290, 240), pixmap=big)
    page.insert_textbox(pymupdf.Rect(60, 246, 290, 280),
                        "Fig. 1. Training loss over epochs for the baseline.", fontsize=8)
    page.insert_textbox(pymupdf.Rect(60, 290, 290, 420),
                        "Fig. 1 shows that the loss decreases steadily during training. " * 5, fontsize=9)
    page.insert_textbox(pymupdf.Rect(304, 60, 552, 112),
                        "Body text of the right column that runs beside the figure. " * 3 + "End.", fontsize=9)

    sh = page.new_shape()
    for i, name in enumerate(["Client", "Gateway", "Worker"]):
        r = pymupdf.Rect(330 + i * 80, 130, 390 + i * 80, 170)
        sh.draw_rect(r)
        page.insert_text((r.x0 + 6, r.y0 + 24), name, fontsize=9)
        if i < 2:
            sh.draw_line((r.x1, 150), (r.x1 + 20, 150))
    sh.draw_bezier((360, 170), (360, 205), (520, 205), (520, 170))
    sh.finish(color=(0, 0, 0), width=1)
    sh.commit()
    page.insert_textbox(pymupdf.Rect(320, 212, 560, 240),
                        "Figure 2: System architecture of the proposed pipeline.", fontsize=8)

    sh = page.new_shape()
    sh.draw_line((350, 300), (350, 400))
    sh.draw_line((350, 400), (540, 400))
    sh.draw_bezier((350, 390), (400, 300), (480, 380), (540, 310))
    sh.finish(color=(0, 0, 1), width=1)
    sh.commit()
    for k, y in enumerate((400, 350, 300)):
        page.insert_text((332, y + 3), str(k * 50), fontsize=7)
    for k, x in enumerate((350, 445, 540)):
        page.insert_text((x - 4, 411), str(k * 10), fontsize=7)
    page.insert_text((420, 422), "Epoch", fontsize=7)
    page.insert_textbox(pymupdf.Rect(320, 428, 560, 450), "Fig. 3. Accuracy versus epoch.", fontsize=8)

    sh = page.new_shape()
    for y in (520, 540, 620):
        sh.draw_line((60, y), (290, y))
    sh.finish(color=(0, 0, 0), width=0.6)
    sh.commit()
    page.insert_text((60, 512), "TABLE I. Results", fontsize=8)
    return doc.tobytes()


def text_pdf(pages: int = 3) -> bytes:
    """A plain multi-page PDF with distinct text on every page."""
    doc = pymupdf.open()
    topics = ["Introduction to graph networks", "Methodology and training setup",
              "Results and discussion of accuracy", "Conclusion and future work"]
    for i in range(pages):
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 90), topics[i % len(topics)], fontsize=18)
        page.insert_textbox(pymupdf.Rect(72, 120, 540, 400),
                            f"This is the body of page {i + 1}. " + ("Filler sentence. " * 20), fontsize=11)
    return doc.tobytes()
