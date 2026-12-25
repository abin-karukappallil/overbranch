"""Create a range-download catalog and give each disk a content-based URL."""

import hashlib
import json
import sys
from pathlib import Path

BLOCK_SIZE = 1024 * 1024


def build_catalog(directory: Path, sdk: str):
    images = []
    for profile in ("core", "full"):
        path = directory / f"{profile}.erofs"
        if profile == "full" and not path.exists():
            continue
        size = path.stat().st_size
        if size == 0 or size % 512:
            raise ValueError(f"Invalid disk image: {path}")
        digest = hashlib.sha256()
        blocks = []
        with path.open("rb") as source:
            while block := source.read(BLOCK_SIZE):
                digest.update(block)
                blocks.append(hashlib.sha256(block).hexdigest())
        sha256 = digest.hexdigest()
        file = f"texlive-{profile}-{sha256}.erofs"
        path.rename(directory / file)
        images.append({"profile": profile, "file": file, "size": size, "sha256": sha256, "blocks": blocks})
    catalog = {"format": 1, "sdk": f"sdk-{sdk}", "blockSize": BLOCK_SIZE, "images": images}
    kernel = directory / catalog["sdk"] / "unkernel.wasm"
    if kernel.is_file():
        with kernel.open("rb") as source:
            catalog["kernelHash"] = hashlib.file_digest(source, "sha256").hexdigest()
    memory64_kernel = directory / catalog["sdk"] / "unkernel-memory64.wasm"
    if memory64_kernel.is_file():
        with memory64_kernel.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        name = f"unkernel-memory64-{digest}.wasm"
        memory64_kernel.rename(memory64_kernel.with_name(name))
        catalog["memory64Kernel"] = name
    return catalog


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    catalog = build_catalog(directory, sys.argv[2])
    (directory / "manifest.json").write_text(json.dumps(catalog, separators=(",", ":")) + "\n")
