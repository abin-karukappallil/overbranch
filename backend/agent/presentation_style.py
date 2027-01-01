"""Flexible presentation guidance plus a legacy light-style fixture.

The fixture remains available to existing callers and rendering tests. It is
not injected into generation prompts or required for new presentations.
"""

from itertools import cycle
from random import sample

# Preamble only (\documentclass … last \setbeamertemplate), no \begin{document}.
STANDARD_PPT_PREAMBLE = r"""\documentclass[aspectratio=169]{beamer}
\usetheme{default}
\usepackage[T1]{fontenc}
\usepackage[utf8]{inputenc}
\usepackage{lmodern}
\usepackage{tikz}
\usepackage{booktabs}
\usepackage{amsmath,amssymb}
\usetikzlibrary{calc}
% --- OverBranch Standard palette (light) ---
\definecolor{accent}{HTML}{2A5DB0}
\definecolor{accentdark}{HTML}{1C3D73}
\definecolor{ink}{HTML}{1A1A1A}
\definecolor{muted}{HTML}{5C6270}
\definecolor{paper}{HTML}{FFFFFF}
% --- Light background, dark text ---
\setbeamercolor{background canvas}{bg=paper}
\setbeamercolor{normal text}{fg=ink,bg=paper}
\setbeamercolor{frametitle}{fg=accentdark,bg=paper}
\setbeamercolor{title}{fg=accentdark}
\setbeamercolor{itemize item}{fg=accent}
\setbeamercolor{itemize subitem}{fg=muted}
\setbeamercolor{block title}{fg=paper,bg=accent}
\setbeamercolor{block body}{fg=ink,bg=paper}
\setbeamerfont{frametitle}{series=\bfseries,size=\Large}
\setbeamerfont{title}{series=\bfseries,size=\huge}
\setbeamertemplate{navigation symbols}{}
\setbeamertemplate{itemize item}{\textcolor{accent}{\textbf{--}}}
% Slim accent sidebar on every frame (single-pass safe: overlay, no remember picture)
\setbeamertemplate{background}{\begin{tikzpicture}[overlay]\fill[accent] (0,0) rectangle (0.18,-\paperheight);\end{tikzpicture}}
% Frametitle clear of the sidebar, with an accent underline rule
\setbeamertemplate{frametitle}{\vspace{3mm}\hspace{3mm}%
  {\usebeamerfont{frametitle}\usebeamercolor[fg]{frametitle}\insertframetitle}\par
  \hspace{3mm}{\color{accent}\rule{0.25\paperwidth}{1pt}}\vspace{1mm}}
% Muted page number footer
\setbeamertemplate{footline}{\hfill{\color{muted}\scriptsize\insertframenumber/\inserttotalframenumber}\hspace{3mm}\vspace{2mm}}"""

# The light title slide (ordinary flow + minipage; no overlay collision).
STANDARD_PPT_TITLE_SLIDE = r"""\begin{frame}[plain]
  \vspace*{1.4cm}\hspace*{1.1cm}%
  \begin{minipage}{0.84\textwidth}
    {\usebeamercolor[fg]{title}\bfseries\huge PRESENTATION TITLE}\\[3mm]
    {\color{accent}\rule{0.32\textwidth}{1.2pt}}\\[4mm]
    {\color{muted}\large Subtitle / one-line description}\\[6mm]
    {\color{ink}\normalsize Author Name}\\[1mm]
    {\color{muted}\small Affiliation \textbullet\ \today}
  \end{minipage}
\end{frame}"""

# Shared by every presentation creation request; user preferences win.
PRESENTATION_SPEC = (
    "DOCUMENT TARGET: BEAMER PRESENTATION (SLIDES) — ADAPTIVE DESIGN\n"
    "- Choose a fresh modern visual direction for this deck based on its topic, audience and purpose. "
    "Vary palette, typography, title treatment and composition across new decks; do not reuse a fixed house design. "
    "Keep a coherent visual identity within each deck, with varied slide layouts suited to the content.\n"
    "- User preferences take priority: honour requested colours, light/dark mode, branding, layout, aspect ratio, "
    "slide count and structure. If unspecified, use 16:9 and a content-appropriate length (typically 6-12 content slides). "
    "An outline slide is optional; do not impose a fixed sequence or all-bullet layout.\n"
    "- Build custom styling inline or use a suitable library theme. Fetch a template when the user explicitly requests "
    "one by name; ordinary words such as 'basic' or 'minimalist' describe a style unless clearly used as a template name. "
    "Preserve the named template's identity, but apply any user-requested adaptations immediately. "
    "Copy its preamble verbatim only when exact reproduction is requested.\n"
    "- Use readable type, strong foreground/background contrast, generous spacing and slide-fitting content. "
    "Use supported LaTeX packages and fonts; put all slide content inside frames. "
    "Use generate_diagram for diagrams and verify compilation and rendered layout.\n"
)

# Compatibility for callers importing the old guidance name.
STANDARD_PPT_SPEC = PRESENTATION_SPEC

# Rotate once per request, keeping the brief stable across tool calls and repairs.
_DIRECTIONS = (
    "Ivory paper, charcoal serif headlines and brick red accents. Open with a large left-aligned title and use editorial columns with pull quotes.",
    "White canvas, forest green type and sage highlights. Pair a centered title with a simple line drawing of the subject. Use open, unboxed diagrams.",
    "Deep plum canvas, cream type and peach accents. Use a dramatic stacked title, oversized figures and short captions with generous negative space.",
    "Pale lavender background, black sans serif text and violet details. Use an asymmetric title, numbered section dividers and aligned comparison columns.",
    "Warm stone background, dark brown text and ochre accents. Use a narrow title column beside a large subject illustration and horizontal timelines.",
    "White background, black type and cobalt accents. Use a Swiss grid with a bold lower-left title, large section numbers and directly labelled charts.",
    "Charcoal background, white lettering and lime accents. Use a typographic cover, monospaced labels and simple process diagrams with thin connectors.",
    "Blush paper, burgundy headings and graphite body text. Use a centered serif title, fine borders and alternating full-width statements and paired examples.",
)
_rotation = cycle(sample(_DIRECTIONS, len(_DIRECTIONS)))


def design_brief():
    return (
        "No fixed presentation design. For unspecified choices only, follow this deck direction: "
        + next(_rotation)
        + " Adapt visuals to the subject. User instructions, branding and named templates override this direction. "
        "Avoid the navy background, cyan block headers and diagonal cover combination unless requested. "
        "For redesigns change the existing composition as well as colours where permitted. "
        "Only reorder, split or combine frames when the requested structure allows it.\n"
    )
