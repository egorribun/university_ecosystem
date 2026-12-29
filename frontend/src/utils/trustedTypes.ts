import type {
  TrustedScriptURL,
  TrustedTypePolicy,
  TrustedTypePolicyFactory,
} from "trusted-types/lib"

import { sanitize_rich_text } from "wasm-sanitizer"

const APP_POLICY_NAME = "app"

// Wasm handles everything internally. No dompurify RETURN_TRUSTED_TYPE flag required.

type TrustedTypesWindow = Window & {
  trustedTypes?: TrustedTypePolicyFactory
  __ttAppPolicy?: TrustedTypePolicy | false
}

const getAllowedScriptOrigins = (base: Location): Set<string> => {
  const origins = new Set<string>()
  try {
    origins.add(new URL(base.href).origin)
  } catch {
    // ignore
  }
  // An unset backend origin resolves to the page origin, already allowed above.
  try {
    origins.add(new URL(import.meta.env.VITE_BACKEND_ORIGIN ?? base.href, base.href).origin)
  } catch {
    // ignore
  }
  return origins
}

const ensureAppPolicy = (win: TrustedTypesWindow): TrustedTypePolicy | null => {
  if (!win.trustedTypes) return null
  if (win.__ttAppPolicy === false) return null
  if (win.__ttAppPolicy) return win.__ttAppPolicy
  const location = win.location
  const allowed = getAllowedScriptOrigins(location)
  try {
    const policy = win.trustedTypes.createPolicy(APP_POLICY_NAME, {
      createScriptURL: (value: string) => {
        const resolved = new URL(value, location.href)
        if (!allowed.has(resolved.origin)) {
          throw new TypeError(`Blocked script origin: ${resolved.origin}`)
        }
        return resolved.toString()
      },
      createHTML: (value: string) => {
        return sanitize_rich_text(value)
      },
    }) as TrustedTypePolicy
    win.__ttAppPolicy = policy
  } catch (err) {
    // Log to console.error so Sentry captures it.
    // A browser extension or CSP misconfiguration that blocks policy creation
    // would silently degrade script URL enforcement without any visibility.
    // Sanitization and script URL creation share this CSP-approved policy.
    console.error(
      "[TrustedTypes] Failed to create app policy — script URL enforcement may be degraded:",
      err
    )
    win.__ttAppPolicy = false
  }
  return win.__ttAppPolicy || null
}

export const ensureTrustedTypesPolicies = async (): Promise<void> => {
  if (typeof window === "undefined") return
  ensureAppPolicy(window as TrustedTypesWindow)
}

/**
 * Synchronous accessor for the CSP-approved `app` policy. Returns the existing
 * policy (creating it through the same helper on first use) or null when
 * Trusted Types is unavailable, the browser is server-side, or creation failed.
 */
export const getAppTrustedTypesPolicy = (): TrustedTypePolicy | null => {
  if (typeof window === "undefined") return null
  return ensureAppPolicy(window as TrustedTypesWindow)
}

export const createTrustedScriptURL = (value: string): string | TrustedScriptURL => {
  if (typeof window === "undefined") return value
  const win = window as TrustedTypesWindow
  const policy = ensureAppPolicy(win)
  if (!policy) return value
  // Let TypeError propagate — loading a blocked script
  // MUST fail. The previous catch block silently returned the raw untrusted
  // URL, bypassing the entire Trusted Types protection.
  // Callers that need graceful degradation should catch at the call site.
  return policy.createScriptURL(value)
}
