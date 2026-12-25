// A 58-page multi-pass report with the font stack and package mix of the large
// editor workload. Fixed page breaks make page count regressions visible.
export function reportFixture(title = "Example") {
  const pages = Array.from({ length: 55 }, (_, i) => String.raw`
\section{Experiment ${i + 1}}
${Array.from({ length: 21 }, (_, j) =>
  `Measurement ${j + 1} of sample ${i + 1} gives a value of $${i}+x^2$. `).join("\n")}
See Section~\ref{last} and \cite{example}.
${i === 18 ? String.raw`\begin{figure}[H]
\centering\begin{tikzpicture}
\node[draw,diamond] (a) at (0,0) {Start};
\node[draw] (b) at (4,0) {End};
\draw[-{Stealth}] (a) -- (b);
\end{tikzpicture}\caption{Test diagram}\end{figure}` : ""}
${i === 54 ? "\\label{last}" : ""}
\clearpage`).join("\n");
  return String.raw`\documentclass[12pt]{report}
\usepackage{iftex,newtxtext,newtxmath}
\usepackage[T1]{fontenc}
\usepackage[utf8]{inputenc}
\usepackage{microtype,geometry,graphicx,float,setspace,fancyhdr,titlesec,tocloft}
\usepackage{array,longtable,booktabs,multirow,enumitem,ragged2e,placeins}
\usepackage{hyperref,caption,colortbl,tikz}
\usetikzlibrary{arrows.meta,shapes.geometric}
\begin{document}
\tableofcontents
\chapter{${title}}
${pages}
\begin{thebibliography}{9}
\bibitem{example} Example reference.
\end{thebibliography}
\end{document}`;
}
