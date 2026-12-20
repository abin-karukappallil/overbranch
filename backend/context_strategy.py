"""
context_strategy.py — Smart Context Strategy Engine
====================================================
Decides how to present document context to the LLM based on:
  - Document size vs. model context window
  - Scope classification (targeted edit, full rewrite, expansion)
  - User request specificity

Strategies:
  TARGETED       — Send only the relevant section + surrounding context
  WHOLE_FILE     — Send entire document (fits comfortably in context window)
  SUMMARY_FIRST  — Send structural summary + targeted sections
  PLAN_EXECUTE   — First create transformation plan, then execute section-by-section

Also provides:
  - Model context window lookup
  - Token budget allocation per step
  - Targeted error context extraction for compile failures
"""

from __future__ import annotations

import logging
import os
import re
from dataclasses import dataclass, field
from enum import Enum
from typing import Any, Dict, List, Optional, Tuple

from document_analyzer import DocumentAnalysis

logger = logging.getLogger("context_strategy")


# ============================================================================
# Model Context Window Registry
# ============================================================================

# Conservative default for arbitrary OpenAI-compatible models. Deployments should
# set LLM_CONTEXT_WINDOW to the smaller supported window of their two endpoints.
DEFAULT_CONTEXT_WINDOW = 120_000

# Reserve this fraction of the context window for output generation
OUTPUT_RESERVE_FRACTION = 0.25

# Threshold: if document tokens < this fraction of available context, use WHOLE_FILE
WHOLE_FILE_THRESHOLD_FRACTION = 0.6


def get_model_context_window(model: str) -> int:
    """Return the shared input budget without guessing from vendor model names."""
    try:
        value = int(os.getenv("LLM_CONTEXT_WINDOW", str(DEFAULT_CONTEXT_WINDOW)))
        return value if value > 0 else DEFAULT_CONTEXT_WINDOW
    except ValueError:
        return DEFAULT_CONTEXT_WINDOW


def get_agent_max_tokens(model: str) -> int:
    """Shared reasoning + answer budget for every authoring turn, including continuations."""
    try:
        configured = int(os.getenv("LLM_AGENT_MAX_TOKENS", "32768"))
    except ValueError:
        configured = 32768
    # Smaller context windows must also fit the instructions and document.
    return min(configured if configured > 0 else 32768, max(1, get_model_context_window(model) // 2))


def get_available_input_tokens(model: str) -> int:
    """Returns the number of input tokens available after reserving space for output."""
    total = get_model_context_window(model)
    return int(total * (1 - OUTPUT_RESERVE_FRACTION))


# ============================================================================
# Context Strategy Types
# ============================================================================

class ContextStrategy(str, Enum):
    """How the agent should present document context to the LLM."""
    TARGETED = "TARGETED"               # Only relevant region(s)
    WHOLE_FILE = "WHOLE_FILE"           # Entire document in context
    SUMMARY_FIRST = "SUMMARY_FIRST"     # Summary + targeted sections
    PLAN_EXECUTE = "PLAN_EXECUTE"       # Plan first, then execute per-section


@dataclass
class ContextDecision:
    """The resolved context strategy with metadata."""
    strategy: ContextStrategy
    reason: str
    model: str = ""
    available_tokens: int = 0
    document_tokens: int = 0
    fits_in_context: bool = True

    # For TARGETED strategy
    target_sections: List[str] = field(default_factory=list)
    context_lines_before: int = 20
    context_lines_after: int = 20

    # For PLAN_EXECUTE strategy
    plan_sections: List[str] = field(default_factory=list)

    # Token allocation
    step_max_tokens: int = 0       # Reasoning and final output combined
    initial_context_budget: int = 0  # Max input tokens for initial context


# ============================================================================
# Strategy Resolver
# ============================================================================

def resolve_context_strategy(
    analysis: DocumentAnalysis,
    scope: str,
    model: str,
    user_instruction: str,
    is_creation: bool = False,
) -> ContextDecision:
    """
    Determines the optimal context strategy for a given document + request.

    Decision logic (priority order):
    1. Empty/tiny documents → WHOLE_FILE if they fit
    2. Creation requests → WHOLE_FILE or SUMMARY_FIRST for oversized templates
    3. Targeted edits on small docs → WHOLE_FILE
    4. Targeted edits on large docs → TARGETED (send only relevant section)
    5. Full rewrites where doc fits in context → WHOLE_FILE
    6. Full rewrites where doc exceeds context → PLAN_EXECUTE
    7. Expansions where doc fits → WHOLE_FILE
    8. Expansions where doc exceeds → SUMMARY_FIRST

    Args:
        analysis: DocumentAnalysis from document_analyzer.
        scope: Scope classification string.
        model: LLM model identifier.
        user_instruction: Raw user prompt.
        is_creation: Whether this is a document creation request.

    Returns:
        ContextDecision with the resolved strategy and parameters.
    """
    output = get_agent_max_tokens(model)
    available = min(get_available_input_tokens(model), get_model_context_window(model) - output)
    doc_tokens = analysis.estimated_tokens
    fits = doc_tokens < int(available * WHOLE_FILE_THRESHOLD_FRACTION)
    is_targeted = scope in ("TARGETED_EDIT", "targeted_edit")
    is_rewrite = scope in ("FULL_DOCUMENT_REWRITE", "full_document_rewrite")
    is_expansion = scope in ("FULL_DOCUMENT_EXPANSION", "full_document_expansion")

    base = ContextDecision(
        strategy=ContextStrategy.WHOLE_FILE,
        reason="",
        model=model,
        available_tokens=available,
        step_max_tokens=output,
        document_tokens=doc_tokens,
        fits_in_context=fits,
    )

    # Line counts alone miss large documents with long paragraphs on one line.
    if fits and (analysis.total_lines <= 50 or not analysis.total_chars):
        base.reason = "Document is small enough to send entirely"
        base.initial_context_budget = available
        return base

    if is_creation:
        if fits:
            base.reason = "Creation request with full template context"
            base.initial_context_budget = available
        else:
            base.strategy = ContextStrategy.SUMMARY_FIRST
            base.reason = "Large template — start from the outline and read sections as needed"
            base.initial_context_budget = min(available, 40000)
        return base

    if is_targeted:
        if fits:
            base.reason = "Targeted edit on document that fits in context"
            base.initial_context_budget = available
        else:
            base.strategy = ContextStrategy.TARGETED
            base.reason = "Targeted edit on large document — sending only relevant sections"
            base.target_sections = _identify_target_sections(user_instruction, analysis)
            base.initial_context_budget = min(available, 30000)
        return base

    # 4. Full rewrites
    if is_rewrite:
        if fits:
            base.strategy = ContextStrategy.WHOLE_FILE
            base.reason = "Full rewrite — document fits in model context window"
            base.initial_context_budget = available
        else:
            base.strategy = ContextStrategy.PLAN_EXECUTE
            base.reason = "Full rewrite on document exceeding context window — plan first, then execute"
            base.plan_sections = [s.title for s in analysis.sections]
            base.initial_context_budget = min(available, 50000)
        return base

    # 5. Expansions
    if is_expansion:
        if fits:
            base.strategy = ContextStrategy.WHOLE_FILE
            base.reason = "Full expansion — document fits in model context"
            base.initial_context_budget = available
        else:
            base.strategy = ContextStrategy.SUMMARY_FIRST
            base.reason = "Full expansion on large document — summary + section-by-section"
            base.initial_context_budget = min(available, 40000)
        return base

    # Default fallback
    if fits:
        base.strategy = ContextStrategy.WHOLE_FILE
        base.reason = "Document fits in context window"
        base.initial_context_budget = available
    else:
        base.strategy = ContextStrategy.SUMMARY_FIRST
        base.reason = "Large document — using summary + targeted context"
        base.initial_context_budget = min(available, 40000)

    return base


def _identify_target_sections(
    user_instruction: str,
    analysis: DocumentAnalysis,
) -> List[str]:
    """
    Identifies which sections are referenced in the user instruction.
    Falls back to empty list if no specific sections are detected.
    """
    from document_analyzer import _find_mentioned_sections
    mentioned = _find_mentioned_sections(user_instruction.lower(), analysis)
    return mentioned


# ============================================================================
# Targeted Error Context Extraction
# ============================================================================

def extract_error_context(
    latex_code: str,
    errors: List[Dict[str, Any]],
    context_radius: int = 10,
) -> str:
    """
    Extracts focused context around compilation errors instead of sending
    the full error log + full document.

    For each error with a known line number, extracts ±context_radius lines
    from the document. This minimizes the context needed for the LLM to fix
    compilation errors.

    Args:
        latex_code: The current LaTeX buffer.
        errors: List of error dicts with optional 'line' key.
        context_radius: Number of lines above/below the error to include.

    Returns:
        A formatted string with error context blocks.
    """
    if not errors:
        return ""

    lines = latex_code.splitlines(keepends=False)
    total = len(lines)
    parts: List[str] = ["COMPILATION ERRORS WITH CONTEXT:"]

    seen_regions: List[Tuple[int, int]] = []

    for err in errors[:5]:  # Cap at 5 errors
        err_msg = err.get("error", "Unknown error")
        err_line = err.get("line")
        err_context = err.get("context", "")

        if err_line and isinstance(err_line, int) and 1 <= err_line <= total:
            start = max(1, err_line - context_radius)
            end = min(total, err_line + context_radius)

            # Skip if this region overlaps with a previously extracted one
            overlaps = False
            for s, e in seen_regions:
                if start <= e and end >= s:
                    overlaps = True
                    break

            if not overlaps:
                seen_regions.append((start, end))
                parts.append(f"\n--- Error: {err_msg} (Line {err_line}) ---")
                for i in range(start - 1, end):
                    marker = " >>> " if (i + 1) == err_line else "     "
                    parts.append(f"{marker}{i + 1}: {lines[i]}")
        else:
            # No line number available — just include the error message
            parts.append(f"\n--- Error: {err_msg} ---")
            if err_context:
                parts.append(f"  Context: {err_context}")

    return "\n".join(parts)


# ============================================================================
# Initial Context Builder
# ============================================================================

def build_initial_context(
    decision: ContextDecision,
    analysis: DocumentAnalysis,
    workspace: Any,
    user_instruction: str,
    doc_outline: str,
) -> str:
    """
    Builds the initial document context to include in the first LLM message,
    based on the resolved context strategy.

    Args:
        decision: The ContextDecision from resolve_context_strategy.
        analysis: DocumentAnalysis from document_analyzer.
        workspace: The ShadowWorkspace instance.
        user_instruction: The raw user prompt.
        doc_outline: The document outline from _build_document_outline.

    Returns:
        A string to use as the document context portion of the initial user message.
    """
    from document_analyzer import generate_compact_summary

    total_lines = workspace.get_line_count()

    if decision.strategy == ContextStrategy.WHOLE_FILE:
        # Send the full document — it fits comfortably
        full_content = workspace.read_lines(1, total_lines)
        return (
            f"FULL DOCUMENT CONTENT ({total_lines} lines, ~{analysis.estimated_tokens} tokens):\n"
            f"{doc_outline}\n\n"
            f"{full_content}"
        )

    elif decision.strategy == ContextStrategy.TARGETED:
        # Send only outline + targeted sections
        parts = [
            f"DOCUMENT OVERVIEW ({total_lines} lines total — showing targeted context only):\n",
            doc_outline,
            "",
        ]

        # If we identified target sections, read those regions
        if decision.target_sections and analysis.sections:
            for sec in analysis.sections:
                if sec.title in decision.target_sections:
                    ctx_start = max(1, sec.start_line - decision.context_lines_before)
                    ctx_end = min(total_lines, sec.end_line + decision.context_lines_after)
                    region = workspace.read_lines(ctx_start, ctx_end)
                    parts.append(f"\n--- TARGETED SECTION: {sec.title} (Lines {ctx_start}–{ctx_end}) ---")
                    parts.append(region)
        else:
            # Fallback: show first 100 lines + outline
            preview = workspace.read_lines(1, min(100, total_lines))
            parts.append(f"\nFILE PREVIEW (first 100 lines):\n{preview}")
            parts.append("\nUse `read_file_range` and `grep_search` to inspect specific sections before editing.")

        return "\n".join(parts)

    elif decision.strategy == ContextStrategy.SUMMARY_FIRST:
        # Send compact summary + outline
        summary = generate_compact_summary(analysis)
        return (
            f"DOCUMENT SUMMARY (file is {total_lines} lines — too large to send fully):\n\n"
            f"{summary}\n\n"
            f"{doc_outline}\n\n"
            "Use `read_file_range` to inspect specific sections as needed.\n"
            "Do NOT request the entire file — work section-by-section using chunk IDs."
        )

    elif decision.strategy == ContextStrategy.PLAN_EXECUTE:
        # Send compact summary for planning phase
        summary = generate_compact_summary(analysis)
        return (
            f"DOCUMENT SUMMARY (file is {total_lines} lines — plan-then-execute mode):\n\n"
            f"{summary}\n\n"
            f"{doc_outline}\n\n"
            "PLANNING MODE: Before making edits, first analyze the document structure and create\n"
            "a transformation plan. Use `read_file_range` to inspect key sections as needed.\n"
            "Then execute the plan section-by-section using `rewrite_chunk` or `str_replace`."
        )

    # Fallback
    return doc_outline
