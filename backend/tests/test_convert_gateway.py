import asyncio
import pytest

from pdf2latex.rebuild.settings import editable_engine
from providers.config import get_provider_configs


def test_server_gateway_selects_engine(monkeypatch):
    monkeypatch.delenv("PDF2LATEX_EDITABLE_ENGINE", raising=False)
    monkeypatch.delenv("LLM_FALLBACK_API_KEY", raising=False)
    monkeypatch.delenv("LLM_API_KEY", raising=False)
    assert editable_engine() == "deterministic"
    monkeypatch.setenv("LLM_BASE_URL", "https://example.invalid/v1")
    monkeypatch.setenv("LLM_API_KEY", "test")
    monkeypatch.setenv("LLM_MODEL", "GPT-6-Luna")
    monkeypatch.setenv("LLM_REASONING_EFFORT", "high")
    assert editable_engine() == "rebuild"
    primary = get_provider_configs()[0]
    assert primary.model == "GPT-6-Luna" and primary.reasoning_effort == "high"
    assert editable_engine({}) == "deterministic"
    monkeypatch.setenv("PDF2LATEX_EDITABLE_ENGINE", "deterministic")
    assert editable_engine() == "deterministic"


def test_local_recovery_escapes_text_and_preserves_cells():
    from pdf2latex.rebuild.model import PageLayout
    from pdf2latex.rebuild.refine import _local_body
    page = PageLayout(1, 600, 800, blocks=[{"role": "heading", "text": "A & B"}],
                      tables=[{"rows": [["Name", "Share"], ["A", "80%"]]}])
    body = _local_body(page)
    assert r"\textbf{A \& B}" in body
    assert r"\begin{tabular}{ll}" in body and r"A & 80\%" in body
    assert not _local_body(None)


def test_sparse_document_with_long_preamble(monkeypatch, tmp_path):
    import compiler
    monkeypatch.setattr(compiler, "_pdf_extractable_chars", lambda _: 34)
    monkeypatch.setattr(compiler, "_pdf_page_count", lambda _: 1)
    source = r"\usepackage{somepackage}" * 100 + r"\begin{document}A short report"
    assert not compiler._looks_blank(tmp_path, source)
    assert compiler._looks_blank(tmp_path, source + "missing text " * 150)


def test_mapped_preview_and_package_ownership(monkeypatch, tmp_path):
    from fastapi import HTTPException
    from routes import pdf_convert as api
    state = {"owner": "owner", "result": {"page_map": {"1": [2, 3]}, "has_package": True}}
    monkeypatch.setattr(api.jobs, "load_job", lambda _: state)
    monkeypatch.setattr(api.jobs, "job_dir", lambda _: tmp_path)
    monkeypatch.setattr(api, "_render_preview", lambda jd, src, which, out: bytes([src, out]))
    auth = {"user_id": "owner"}
    (tmp_path / "package.zip").write_bytes(b"zip")
    response = asyncio.run(api.preview_page("job", 1, "diff", 3, auth))
    assert response.body == bytes([1, 3])
    response = asyncio.run(api.preview_page("job", 1, "converted", None, auth))
    assert response.body == bytes([1, 2])
    with pytest.raises(HTTPException) as invalid:
        asyncio.run(api.preview_page("job", 1, "converted", 4, auth))
    assert invalid.value.status_code == 422
    assert asyncio.run(api.download_package("job", auth)).path == tmp_path / "package.zip"
    with pytest.raises(HTTPException) as forbidden:
        asyncio.run(api.download_package("job", {"user_id": "other"}))
    assert forbidden.value.status_code == 403


def test_merged_text_uses_one_based_output_pages(tmp_path, monkeypatch):
    import pymupdf
    from pdf2latex.rebuild import package
    path = tmp_path / "output.pdf"
    with pymupdf.open() as doc:
        for text in ("alpha alpha", "beta", "gamma"):
            doc.new_page().insert_text((72, 72), text)
        doc.save(path)
    monkeypatch.setattr(package.refine, "source_tokens", lambda ctx, n:
                        ["alpha", "alpha"] if n == 1 else ["beta", "gamma", "missing"])
    counts = {}
    coverage = package._measure_output(None, path, {"1": [1], "2": [2, 3]}, counts)
    assert counts == {1: (2, 2), 2: (3, 2)}
    assert coverage == {1: 1, 2: pytest.approx(2 / 3)}


def test_local_coverage_detects_words_on_the_wrong_page(monkeypatch):
    from pdf2latex.editable import measure
    monkeypatch.setattr(measure, "source_body_tokens", lambda *_: {1: ["alpha"], 2: ["beta"]})
    monkeypatch.setattr(measure, "output_tokens", lambda *_: {1: ["beta"], 2: ["alpha"]})
    result = measure.coverage_and_order(None, None, b"")
    assert result["coverage"] == 1
    assert result["page_coverage"] == {1: 0, 2: 0}
    assert result["word_counts"] == {1: (1, 1), 2: (1, 1)}
