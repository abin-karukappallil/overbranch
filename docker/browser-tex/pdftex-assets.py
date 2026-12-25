"""Extract a compact pdfTeX tree from verified BusyTeX Emscripten packages."""
import ctypes
import ctypes.util
import gzip
import json
import os
import sys
import subprocess
from pathlib import Path

source, destination = map(Path, sys.argv[1:])
lz4 = ctypes.CDLL(ctypes.util.find_library("lz4"))
files = {}
fonts = {"cm", "amsfonts", "newtx", "lm", "psnfss", "symbol", "times", "helvetic", "courier", "latex-fonts", "ec", "standard", "mathptmx", "knuth-lib"}
packages = set("""amsmath base bigintcalc bitset booktabs caption carlisle colortbl enumitem epstopdf-pkg etoolbox fancyhdr figureversions float fontaxes geometry gettitlestring graphics graphics-cfg graphics-def hycolor hyperref iftex infwarerr intcalc kastrup kvdefinekeys kvoptions kvsetkeys l3backend l3kernel l3packages latexconfig ltxcmds microtype multirow mweights newtx oberdiek pdfescape pdftexcmds pgf placeins ragged2e refcount rerunfilecheck setspace stringenc titlesec tocloft tools uniquecounter url xcolor xkeyval xpatch xstring subfig parskip etexcmds adjustbox collectbox lastpage appendix makecell chngcntr framed csquotes tabularx footmisc needspace""".split())

def include(path, tier):
    if path.endswith(("/ls-R", ".log")):
        return False
    if "/texmf-var/" in path:
        return path.endswith(("/pdflatex.fmt", "/pdftex.map"))
    if "/fonts/" in path:
        return "/enc/" in path or "/map/fontname/" in path or (
            any(x in path for x in ("/type1/", "/tfm/", "/vf/")) and any(x in fonts for x in path.split("/")))
    if "/tex/" in path:
        return any(part in path for part in ("/tex/latex/", "/tex/generic/", "/tex/plain/")) and (tier != "extra" or any(x in packages for x in path.split("/")))
    return "/web2c/" in path or path.startswith(("/etc/", "/bin/")) or path.endswith(("texmf.cnf","LICENSE.TL","LICENSE.CTAN"))

for tier in ("basic", "recommended", "extra"):
    prefix = source / ("texlive-" + tier)
    script = prefix.with_suffix(".js").read_text()
    info = json.JSONDecoder().raw_decode(script.split("var compressedData = ")[1])[0]
    entries = json.JSONDecoder().raw_decode(script.split('loadPackage({"files":')[1].lstrip())[0]
    data = prefix.with_suffix(".data").read_bytes()
    buf = ctypes.create_string_buffer(2048)
    def chunk(i):
        start, size = info["offsets"][i], info["sizes"][i]
        raw = data[start:start + size]
        if not info["successes"][i]:
            return raw
        count = lz4.LZ4_decompress_safe(raw, buf, size, 2048)
        if count < 0:
            raise ValueError("Invalid LZ4 block")
        return buf.raw[:count]
    for entry in entries:
        name, start, end = entry["filename"], entry["start"], entry["end"]
        if include(name, tier) and name not in files:
            raw = b"".join(chunk(i) for i in range(start // 2048, (end+2047)//2048))
            files[name] = raw[start%2048:start%2048+end-start]
            assert len(files[name]) == end-start
    print(tier, len(files), sum(map(len,files.values())))

# The BusyTeX distribution omits the NewTX package. Use the same TeX Live
# tree as the Docker compiler, including its Type 1 fonts and font map.
root = Path(os.environ.get("PDFTEX_TREE") or subprocess.check_output(["kpsewhich", "-var-value=TEXMFDIST"], text=True).strip())
for folder in ["tex/generic/kastrup", "tex/context/base/mkii/supp-pdf.mkii", "fonts/map/fontname", "tex/latex/newtx", "fonts/enc/dvips/newtx", "fonts/tfm/public/newtx",
               "fonts/type1/public/newtx", "fonts/vf/public/newtx", "fonts/map/dvips/newtx"]:
    for path in [root / folder] if (root / folder).is_file() else sorted((root / folder).rglob("*")):
        if path.is_file():
            files["/texlive/texmf-dist/" + str(path.relative_to(root))] = path.read_bytes()
fontmap = "/texlive/texmf-dist/texmf-var/fonts/map/pdftex/updmap/pdftex.map"
if b"ntx-Regular-tlf-t1 " not in files[fontmap]:
    files[fontmap] += b"\n" + files["/texlive/texmf-dist/fonts/map/dvips/newtx/newtx.map"]

with gzip.GzipFile(str(destination), "wb", compresslevel=5, mtime=0) as stream:
    stream.write(json.dumps([(path,len(data)) for path,data in files.items()]).encode()+b"\n")
    for data in files.values():
        stream.write(data)
