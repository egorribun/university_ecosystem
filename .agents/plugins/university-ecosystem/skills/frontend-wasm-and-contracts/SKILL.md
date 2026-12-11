---
name: frontend-wasm-and-contracts
description: Use when changing React 19 UI, Valibot schemas, OpenAPI/MSW mocks, WASM sanitizer/crypto, CSS tokens, or bundle budgets in frontend/. Enforces frontend/AGENTS.md invariants.
---

# Frontend, WASM & API Contracts Runbook

## 1. Non-Negotiable Frontend Invariants

- **Valibot ONLY**: use `import * as v from "valibot"` for all forms, route search params (using `v.union([v.number(), v.string()])` for numeric/boolean search params), storage, and API validation. **Zod is forbidden** in app/runtime code (only `scripts/react-compiler-zod-compat/` has the ADR-048 dev exception).
- **Route Guards**: client guards (`_auth.tsx`, `_public.tsx`, `_admin.tsx`) read live state from `useAuthStore.getState()` in `beforeLoad`, never stale router context `.auth`. Sanitize redirects with `resolveRedirectPath()`.
- **TanStack Query & React Compiler**:
  - Depend only on `mut.mutate` / `mut.mutateAsync`, never the full `useMutation()` result object.
  - Never read `ref.current` during render.
  - Guard browser-only APIs/portals with the `mounted` state pattern to prevent React #418 hydration errors.
- **Bundle Budget**: main JS chunk MUST remain <= **500 KiB** raw; dynamically import `jspdf` and lazy-load `MapLibreMap`.
- **WCAG 2.2 AA**: 44x44px minimum touch targets, focus traps + `aria-modal="true"` on dialogs, `role="log"` + `aria-live="polite"` on chat messages, `prefers-reduced-motion` via `@/hooks/useMediaQuery`.
- **HTML Sanitization (`SafeHtml`)**: uses `wasm-sanitizer` with plain-text/caller fallback if WASM is not ready — never raw HTML.

## 2. Regenerating API Client, MSW Mocks, Manifests & Tokens

```powershell
# Export OpenAPI from backend and regenerate TypeScript client + MSW mocks
make generate-api

# Check/sync CSS tokens, PWA manifests, i18n parity, and architecture rules
npm --prefix frontend run lint:all
npm --prefix frontend run i18n:check
```

## 3. Focused Verification Commands

```powershell
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend run test:wasm
npm --prefix frontend run test -- --silent=true
npm --prefix frontend run build
```

If you touch `frontend/wasm-sanitizer/` or `frontend/rust-crypto/`, also verify provenance and artifacts with `npm --prefix frontend run test:wasm-artifacts`.
