import os
import shutil
import tempfile
from pathlib import Path
import pytest
import pymupdf

from compiler import generate_pdf_preview_image, _save_synctex_artifacts
from synctex_service import get_project_build_dir


def test_generate_pdf_preview_image(tmp_path):
    # Create a simple PDF using PyMuPDF
    pdf_path = tmp_path / "test.pdf"
    doc = pymupdf.open()
    page = doc.new_page(width=300, height=400)
    page.insert_text((50, 100), "Preview Test Page", fontsize=16)
    doc.save(str(pdf_path))
    doc.close()

    # Generate preview PNG
    png_path = tmp_path / "preview.png"
    ok = generate_pdf_preview_image(pdf_path, png_path)
    assert ok is True
    assert png_path.exists()
    assert png_path.stat().st_size > 0

    # Verify preview PNG can be opened and has correct dimensions
    preview_doc = pymupdf.open(str(png_path))
    assert preview_doc.page_count == 1
    preview_doc.close()


def test_save_synctex_artifacts_generates_preview(tmp_path, monkeypatch):
    monkeypatch.setattr("synctex_service.SYNCTEX_CACHE_DIR", tmp_path / "cache")
    test_proj = "test-preview-proj-123"
    uploads_dir = tmp_path / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("UPLOADS_BASE_DIR", str(uploads_dir))

    # Setup tmpdir with a dummy PDF and main.tex
    workdir = tmp_path / "work"
    workdir.mkdir(parents=True, exist_ok=True)
    pdf_path = workdir / "main.pdf"

    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 100), "OverBranch PaperSheet First Page", fontsize=18)
    doc.save(str(pdf_path))
    doc.close()

    (workdir / "main.tex").write_text(r"\documentclass{article}\begin{document}Hi\end{document}")

    # Run _save_synctex_artifacts
    _save_synctex_artifacts(workdir, test_proj, workdir=workdir, jobname="main")

    # The compiler publishes WebP when available and falls back to PNG.
    cache_dir = get_project_build_dir(test_proj)
    proj_build_dir = uploads_dir / test_proj / ".build"
    previews = [name for name in ("preview.webp", "preview.png") if (cache_dir / name).exists()]
    assert len(previews) == 1
    preview = cache_dir / previews[0]
    assert preview.stat().st_size > 0
    assert (proj_build_dir / preview.name).read_bytes() == preview.read_bytes()
    for directory in (cache_dir, proj_build_dir):
        assert (directory / "main.pdf").read_bytes() == pdf_path.read_bytes()


def test_get_project_preview_endpoint(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from auth import get_current_user_or_guest
    import project_storage

    test_proj = "test-endpoint-proj-456"
    uploads_dir = tmp_path / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("UPLOADS_BASE_DIR", str(uploads_dir))

    # Pre-generate preview.png in .build
    p_build = uploads_dir / test_proj / ".build"
    p_build.mkdir(parents=True, exist_ok=True)
    
    doc = pymupdf.open()
    page = doc.new_page(width=595, height=842)
    page.insert_text((50, 100), "First Page Preview Test", fontsize=20)
    doc.save(str(p_build / "main.pdf"))
    doc.close()

    ok = generate_pdf_preview_image(p_build / "main.pdf", p_build / "preview.png")
    assert ok is True

    app = FastAPI()
    app.include_router(project_storage.router)
    app.dependency_overrides[get_current_user_or_guest] = lambda: {"user_id": "test_user", "is_guest": False}

    client = TestClient(app)
    res = client.get(f"/api/projects/preview?project_id={test_proj}")
    assert res.status_code == 200
    assert res.headers["content-type"] in ("image/webp", "image/png")
    assert len(res.content) > 0


def test_get_project_preview_on_demand_compile(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from auth import get_current_user_or_guest
    import project_storage

    test_proj = "test-ondemand-proj-789"
    uploads_dir = tmp_path / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("UPLOADS_BASE_DIR", str(uploads_dir))

    # Create project directory with only main.tex (no .build, no preview.png, no main.pdf)
    p_dir = uploads_dir / test_proj
    p_dir.mkdir(parents=True, exist_ok=True)
    (p_dir / "main.tex").write_text(r"""\documentclass{article}
\begin{document}
\title{On-Demand Preview Test}
\author{OverBranch Unit Test}
\maketitle
Hello from on-demand compiled preview!
\end{document}
""")

    app = FastAPI()
    app.include_router(project_storage.router)
    app.dependency_overrides[get_current_user_or_guest] = lambda: {"user_id": "test_user", "is_guest": False}

    client = TestClient(app)
    res = client.get(f"/api/projects/preview?project_id={test_proj}")
    assert res.status_code == 200
    assert res.headers["content-type"] in ("image/webp", "image/png")
    assert len(res.content) > 0

    # If served instant fallback, wait for background compile task to complete
    if res.headers.get("x-preview-fallback") == "true":
        import time
        for _ in range(30):
            if (p_dir / ".build" / "preview.webp").exists() or (p_dir / ".build" / "preview.png").exists():
                break
            time.sleep(0.2)

    # Ensure preview was created and persisted in .build
    assert (p_dir / ".build" / "preview.webp").exists() or (p_dir / ".build" / "preview.png").exists()
    assert (p_dir / ".build" / "main.pdf").exists()
