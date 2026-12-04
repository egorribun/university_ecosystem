#!/usr/bin/env python3
"""Build a deterministic static Onest 400 TTF from the locked Fontsource subsets."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import tempfile
from datetime import UTC, datetime
from pathlib import Path

import brotli
from fontTools import __version__ as FONTTOOLS_VERSION
from fontTools.merge import Merger
from fontTools.ttLib import TTFont

FONTTOOLS_REQUIRED = "4.66.1"
BROTLI_REQUIRED = "1.2.0"
CSS_SHA256 = "08f721ce2fa9c24985eca9062ba7d13612b2f230f391f66f488225dd3078e477"
INPUTS = {
    "onest-latin-400-normal.woff2": "93dfb945d217bb541c46e5cdef85bb86095009522fcede783215827e7ca14439",
    "onest-latin-ext-400-normal.woff2": "f16900be5007dc33d6b0acbd45c4338522445dd0ff10367be4f8ca3299c6c210",
    "onest-vietnamese-400-normal.woff2": "a88043ba6f065597c8038f69aec64aa2694ad09237d8f488972b9fbbd67227c4",
    "onest-cyrillic-400-normal.woff2": "51adb4c8c5dc00b8a1974b32754665e5cc7522de621fdd3cb233e6834d98b480",
    "onest-cyrillic-ext-400-normal.woff2": "8b11cd62dffe13e5220df8889fd50b0247150302617b1b0f73dee25f061eea8d",
}
LOCKED_ONEST_VERSION = "5.3.1"
LOCKED_ONEST_INTEGRITY = "sha512-2uA9HUzQHBB8H7T2R6inmrnqPofB6+svATHM/huIG640duJr4rm+uanmAIheTTlbZvRC0ujMtf2T4U4RX51oEQ=="
SUBSET_NAME_PARTS = ("latin", "vietnamese", "cyrillic")
WEIGHT = 400


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require_locked_onest(frontend_root: Path) -> None:
    lock_path = frontend_root / "package-lock.json"
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    package = lock.get("packages", {}).get("node_modules/@fontsource/onest")
    if not isinstance(package, dict):
        raise RuntimeError("Locked @fontsource/onest package entry is missing")
    if package.get("version") != LOCKED_ONEST_VERSION:
        raise RuntimeError(
            "Onest package version does not match the source-hash manifest"
        )
    if package.get("integrity") != LOCKED_ONEST_INTEGRITY:
        raise RuntimeError(
            "Onest package integrity does not match the source-hash manifest"
        )
    if package.get("license") != "OFL-1.1":
        raise RuntimeError("Onest package license is not OFL-1.1")


def require_subset_sources(source_dir: Path) -> list[Path]:
    css_path = source_dir.parent / f"{WEIGHT}.css"
    if sha256(css_path) != CSS_SHA256:
        raise RuntimeError("Onest weight stylesheet SHA-256 mismatch")
    css = css_path.read_text(encoding="utf-8")
    css_sources = set(re.findall(r"url\(\./files/([^\)]+\.woff2)\)", css))
    expected_sources = {
        filename
        for filename in css_sources
        if any(part in filename for part in SUBSET_NAME_PARTS)
    }
    if expected_sources != set(INPUTS):
        raise RuntimeError(
            "Onest Latin/Cyrillic source subsets changed: "
            f"expected {sorted(INPUTS)}, found {sorted(expected_sources)}"
        )

    paths = []
    for filename, expected_hash in INPUTS.items():
        path = source_dir / filename
        if not path.is_file():
            raise RuntimeError(f"Required locked Onest subset is missing: {filename}")
        actual_hash = sha256(path)
        if actual_hash != expected_hash:
            raise RuntimeError(f"Onest subset SHA-256 mismatch: {filename}")
        paths.append(path)
    return paths


def unicode_map(font: TTFont) -> dict[int, str]:
    best = font.getBestCmap()
    if best is None:
        raise RuntimeError("Input font has no Unicode cmap")
    return best


def generate(
    source_dir: Path, output_path: Path, frontend_root: Path
) -> dict[str, object]:
    if FONTTOOLS_VERSION != FONTTOOLS_REQUIRED:
        raise RuntimeError(
            f"fontTools {FONTTOOLS_REQUIRED} is required; found {FONTTOOLS_VERSION}"
        )
    if getattr(brotli, "__version__", None) != BROTLI_REQUIRED:
        raise RuntimeError(f"Brotli {BROTLI_REQUIRED} is required")
    require_locked_onest(frontend_root)
    input_paths = require_subset_sources(source_dir)
    expected_cmap: dict[int, str] = {}
    source_units_per_em: int | None = None

    with tempfile.TemporaryDirectory(prefix="activity-onest-static-") as temp_name:
        temp_dir = Path(temp_name)
        static_paths: list[str] = []
        for index, input_path in enumerate(input_paths):
            static = TTFont(input_path, recalcBBoxes=False, recalcTimestamp=False)
            if "fvar" in static:
                raise RuntimeError(f"Onest subset is not static: {input_path.name}")
            if static["OS/2"].usWeightClass != WEIGHT:
                raise RuntimeError(
                    f"Onest subset is not weight {WEIGHT}: {input_path.name}"
                )
            if source_units_per_em is None:
                source_units_per_em = static["head"].unitsPerEm
            elif static["head"].unitsPerEm != source_units_per_em:
                raise RuntimeError("Onest subsets disagree on unitsPerEm")
            expected_cmap.update(unicode_map(static))
            static.flavor = None
            static_path = temp_dir / f"subset-{index}.ttf"
            static.save(static_path)
            static_paths.append(str(static_path))

        merged = Merger().merge(static_paths)
        merged_cmap = unicode_map(merged)
        if set(merged_cmap) != set(expected_cmap):
            missing = sorted(set(expected_cmap) - set(merged_cmap))
            extra = sorted(set(merged_cmap) - set(expected_cmap))
            raise RuntimeError(
                f"Merged Onest cmap changed (missing={missing[:8]}, extra={extra[:8]})"
            )

        # A fixed OpenType timestamp makes reruns byte-for-byte reproducible.
        stable_timestamp = int(
            (
                datetime(2025, 1, 1, tzinfo=UTC) - datetime(1904, 1, 1, tzinfo=UTC)
            ).total_seconds()
        )
        merged["head"].created = stable_timestamp
        merged["head"].modified = stable_timestamp
        merged["head"].checkSumAdjustment = 0
        merged.flavor = None
        merged.recalcTimestamp = False
        output_path.parent.mkdir(parents=True, exist_ok=True)
        merged.save(output_path)

    result = TTFont(output_path, recalcBBoxes=False, recalcTimestamp=False)
    if any(
        table in result for table in ("fvar", "gvar", "HVAR", "MVAR", "avar", "STAT")
    ):
        raise RuntimeError("Generated PDF font still contains variable-font tables")
    output_cmap = unicode_map(result)
    if set(output_cmap) != set(expected_cmap):
        raise RuntimeError(
            "Generated static font does not preserve every source subset codepoint"
        )
    if result["head"].unitsPerEm != source_units_per_em:
        raise RuntimeError("Generated font changed unitsPerEm")
    if result["OS/2"].usWeightClass != WEIGHT:
        raise RuntimeError(f"Generated font is not weight {WEIGHT}")
    if "glyf" not in result or "hmtx" not in result or "name" not in result:
        raise RuntimeError("Generated font is missing jsPDF TrueType tables")

    return {
        "fonttools_version": FONTTOOLS_VERSION,
        "weight": WEIGHT,
        "source_subset_sha256": INPUTS,
        "unicode_codepoints": len(output_cmap),
        "glyphs": result["maxp"].numGlyphs,
        "output_sha256": sha256(output_path),
        "output_bytes": output_path.stat().st_size,
        "output": output_path.name,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--font-source-dir",
        type=Path,
        help="Fontsource package files directory (defaults to this frontend's locked node_modules)",
    )
    parser.add_argument(
        "--output",
        type=Path,
        help="Output TTF path (defaults to src/assets/fonts/onest-latin-cyrillic-400.ttf)",
    )
    args = parser.parse_args()
    frontend_root = Path(__file__).resolve().parents[1]
    source_dir = args.font_source_dir or (
        frontend_root / "node_modules" / "@fontsource" / "onest" / "files"
    )
    output_path = args.output or (
        frontend_root / "src" / "assets" / "fonts" / "onest-latin-cyrillic-400.ttf"
    )
    result = generate(source_dir.resolve(), output_path.resolve(), frontend_root)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
