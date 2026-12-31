"""Check the local browser TeX mount against Compose's resolved build args."""
import json
import sys
from pathlib import Path

args = json.load(sys.stdin)["services"]["overbranch"]["build"]["args"]
if args.get("NEXT_PUBLIC_BROWSER_TEX_ENABLED") != "true":
    sys.exit(0)
if args.get("NEXT_PUBLIC_BROWSER_TEX_MANIFEST_URL") not in (
    None, "", "/browser-tex/runtime/manifest.json"
):
    sys.exit(0)

root = Path("public/browser-tex/runtime")
try:
    catalog = json.loads((root / "manifest.json").read_text())
    files = [root / catalog["sdk"] / name for name in ("web.mjs", "unkernel.wasm")]
    if catalog.get("pdftex"):
        files.extend(root / "pdftex" / name for name in ("busytex.js", *catalog["pdftex"]))
    for path in files:
        if not path.is_file() or not path.stat().st_size:
            raise ValueError(f"Missing or empty {path}")
    if not catalog["images"]:
        raise ValueError("No TeX images")
    for image in catalog["images"]:
        path = root / image["file"]
        if path.stat().st_size != image["size"]:
            raise ValueError(f"Incomplete image {path}")
except (OSError, KeyError, ValueError, TypeError) as error:
    sys.exit(f"[Deploy] Browser TeX runtime unavailable ({error}). "
             "Upload the generated runtime to EC2 as described in docker/browser-tex/README.md.")
