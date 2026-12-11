# Approved ADR-057 Package 1 (96 PNG) visual baseline

Owner-approved on 2026-12-09 for manual visual comparison of the flat minimalist redesign (ADR-057). The package is bound to the exact live Core-stand capture commit (`b08abf0e8e45e0cb9bf23cd852a7998b3fb59d87`) and verified unchanged across product and UI code through `072d240f483e7100c992eebf2ff3c6a5a62243ab` in `approval.json`.

It contains only the 96 approved PNGs (12 unique routes x 2 locales `ru`/`en` x 2 themes `light`/`dark` x 2 widths `390`/`1440` px) and curated provenance. Private capture sidecars, JWKS/login receipts, review gallery HTML, raw manifests, logs, and machine-local paths are intentionally excluded.

`/profile` redirects to `/settings?tab=account` per ADR-057 and was verified separately on the same live Core stand (`pageerrors: 0`).

Provenance identifies the source with full GitHub commit URLs. Manifest and PNG checksums use `sha256:<lowercase hex>` digests; compare the hexadecimal suffix with the SHA-256 of the original bytes.

This is a manual comparison baseline. Automated Linux Playwright snapshot checks in `frontend/tests/e2e/visual.spec.ts` use their own container-rendered `*-chromium-linux.png` baselines.
