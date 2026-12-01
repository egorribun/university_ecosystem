import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { render, screen } from "@testing-library/react"
import postcss, { type Root } from "postcss"
import type { ReactNode } from "react"
import { useForm } from "react-hook-form"
import { describe, expect, it, vi } from "vitest"

import compiledCss from "@/styles/tailwind.css?inline"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { LoginCredentialForm } from "./LoginCredentialForm"
import { MfaChallengeView } from "./MfaChallengeView"

/**
 * The trust-device and "no MFA methods" callouts once used an undefined
 * `border-warning-border` colour. Tailwind emitted no border-color for it, so
 * the 1px border fell back to currentColor: a near-black outline in light mode.
 */

const compiled = postcss.parse(compiledCss)
const tokenSheet = (path: string) =>
  postcss.parse(readFileSync(resolve(process.cwd(), "src/styles", path), "utf8"))
const primitives = tokenSheet("tokens/primitives.css")
const semantics = tokenSheet("tokens/semantics.css")

/** Every compiled border-color for the element's own (variant-free) utilities. */
function compiledBorderColors(element: HTMLElement): string[] {
  const selectors = new Set(Array.from(element.classList, (name) => `.${CSS.escape(name)}`))
  const values: string[] = []
  compiled.walkRules((rule) => {
    if (!rule.selectors.some((selector) => selectors.has(selector))) return
    rule.walkDecls("border-color", (declaration) => {
      values.push(declaration.value)
    })
  })
  return values
}

function declarations(root: Root, selector: string) {
  const values = new Map<string, string>()
  root.walkRules((rule) => {
    if (rule.parent?.type === "atrule" && rule.parent.name !== "layer") return
    if (!rule.selectors.includes(selector)) return
    rule.walkDecls((declaration) => {
      values.set(declaration.prop, declaration.value)
    })
  })
  return values
}

function resolveHex(value: string, tokens: ReadonlyMap<string, string>): string {
  const reference = /^var\((--[\w-]+)\)$/.exec(value.trim())
  if (!reference) return value.trim()
  const next = tokens.get(reference[1]!)
  if (next === undefined) throw new Error(`Undefined token ${reference[1]}`)
  return resolveHex(next, tokens)
}

function luminance(hex: string): number {
  const channel = (offset: number) => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5)
}

function expectWarningBorder(callout: HTMLElement) {
  expect(callout).toHaveClass("border")
  const colors = compiledBorderColors(callout)
  expect(colors.length, "callout must compile a border-color").toBeGreaterThan(0)
  for (const color of colors) {
    expect(color.toLowerCase()).not.toContain("currentcolor")
    expect(color).toMatch(/var\(--(?:color-)?warning-text\)/)
  }

  for (const theme of ["light", "dark"] as const) {
    const tokens = new Map([
      ...declarations(primitives, ":root"),
      ...declarations(semantics, ":root"),
      ...(theme === "dark" ? declarations(semantics, ".dark") : []),
    ])
    const hex = resolveHex("var(--warning-text)", tokens)
    expect(hex, `${theme} --warning-text`).toMatch(/^#[0-9a-f]{6}$/i)
    // Not near-black: at least 3:1 against black, unlike the slate-900
    // currentColor fallback (1.2:1).
    expect((luminance(hex) + 0.05) / 0.05, theme).toBeGreaterThanOrEqual(3)
  }
}

type FormStub = Parameters<typeof LoginCredentialForm>[0]["form"]

function LoginHarness(): ReactNode {
  const form = useForm<{
    email: string
    password: string
    rememberEmail: boolean
    trustDevice: boolean
  }>({ defaultValues: { email: "", password: "", rememberEmail: false, trustDevice: false } })
  const stub = {
    form,
    caps: false,
    setCaps: vi.fn(),
    showPassword: false,
    setShowPassword: vi.fn(),
    emailSuggestion: null,
    applySuggestion: vi.fn(),
    handleEmailBlur: vi.fn(),
    activeEmail: "",
    submitting: false,
    submitError: undefined,
    onSubmit: vi.fn(),
    pendingMfa: null,
    savedEmail: "",
  } as unknown as FormStub
  return <LoginCredentialForm form={stub} />
}

describe("warning callout borders", () => {
  it("outlines the trust-device callout with the warning colour", async () => {
    await renderWithRouter({
      ui: LoginHarness,
      extraRoutes: [
        { path: "/forgot-password", Component: () => <div>forgot</div> },
        { path: "/register", Component: () => <div>register</div> },
      ],
    })
    const hint = document.getElementById("trust-device-description")
    expect(hint).not.toBeNull()
    expectWarningBorder(hint!.parentElement!)
  })

  it("outlines the no-methods MFA callout with the warning colour", () => {
    render(
      <MfaChallengeView
        activeEmail="user@example.com"
        mfa={{
          loginChallenge: null,
          otpChallenge: undefined,
          emailChallenge: undefined,
          resendSeconds: 0,
          mfaBusy: false,
          mfaError: null,
          mfaErrorSource: null,
          generalMfaError: null,
          setMfaError: vi.fn(),
          setMfaErrorSource: vi.fn(),
          handleOtpVerify: vi.fn(),
          handleEmailOtpVerify: vi.fn(),
          handleResendEmailOtp: vi.fn(),
          showRecoveryInput: false,
          setShowRecoveryInput: vi.fn(),
          handleRecoveryVerify: vi.fn(),
        }}
      />
    )
    const callout = screen.getByText("No verification methods are available for this account.")
    expectWarningBorder(callout)
  })
})
