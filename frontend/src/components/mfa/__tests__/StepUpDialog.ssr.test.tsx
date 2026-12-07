/** @vitest-environment node */

import { renderToString } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

const focusTrapMock = vi.hoisted(() => vi.fn(() => ({ current: null })))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({
    requireMfa: vi.fn(),
    submitMfaChallenge: vi.fn(),
  }),
  ChallengeLockedError: class ChallengeLockedError extends Error {},
}))
vi.mock("@/hooks/useFocusTrap", () => ({ default: focusTrapMock }))
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { StepUpDialog } from "@/components/mfa/StepUpDialog"

describe("StepUpDialog SSR", () => {
  it("renders nothing and keeps focus trapping inactive during server rendering", () => {
    expect(renderToString(<StepUpDialog open onClose={vi.fn()} />)).toBe("")
    expect(focusTrapMock).toHaveBeenCalledWith({
      active: false,
      escapeDeactivates: false,
      returnFocus: true,
    })
  })
})
