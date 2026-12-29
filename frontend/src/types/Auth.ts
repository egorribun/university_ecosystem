import type { PendingMfaResponse } from "@/api/generated"
import type { User } from "@/types/User"
import type { Dispatch, SetStateAction } from "react"

export type UserState = User | null
export type SetUserArg = SetStateAction<UserState>

export type LogoutOptions = {
  serverRevocationConfirmed?: boolean
}

export type PendingMfaState = PendingMfaResponse & { reason: "login" | "step-up" }

export type SubmitMfaChallengePayload = {
  method?: "totp" | "email_otp" | "recovery_code"
  code?: string
  challengeToken?: string
}

/**
 * How a password sign-in ended: a challenge still to answer, "signed-in", or
 * null when the call signed nobody in (one is running, or another tab took over).
 * The user reaches the auth store only after React has rendered it.
 */
export type LoginOutcome = PendingMfaState | "signed-in" | null

export type AuthContextType = {
  isAuth: boolean
  login: (email: string, password: string, trustDevice?: boolean) => Promise<LoginOutcome>
  /** Resolves `true` when this tab signed its account out. */
  logout: (options?: LogoutOptions) => Promise<boolean>
  user: UserState
  loading: boolean
  authOperation: boolean
  setUser: Dispatch<SetUserArg>
  refresh: () => Promise<void>
  pendingMfa: PendingMfaState | null
  submitMfaChallenge: (payload: SubmitMfaChallengePayload) => Promise<boolean>
  requireMfa: () => Promise<PendingMfaState | null>
  /** Signs this browser out after the server answered that the session has ended. */
  endExpiredSession: () => void
  resetEtagCache: () => void
}

export class ChallengeLockedError extends Error {
  refreshable: boolean

  constructor(message: string, options?: { refreshable?: boolean }) {
    super(message)
    this.name = "ChallengeLockedError"
    this.refreshable = Boolean(options?.refreshable)
    Object.setPrototypeOf(this, ChallengeLockedError.prototype)
  }
}
