import type {
  MfaFactorStatusOut,
  MfaMethodChallengeOut,
  MfaTotpEnrollmentOut,
  MfaVerifyIn,
  PendingMfaResponse,
  TotpEnrollmentConfirmIn,
  TotpEnrollmentStartIn,
  TotpEnrollmentStartOut,
} from "@/api/generated"

export type { PendingMfaResponse }

export type MfaMethod = "totp" | "email_otp" | "recovery_code"

export type MfaTotpEnrollment = MfaTotpEnrollmentOut

export type TotpEnrollmentStart = TotpEnrollmentStartOut

export type TotpEnrollmentStartPayload = TotpEnrollmentStartIn

export type TotpEnrollmentConfirmPayload = TotpEnrollmentConfirmIn

export type MfaVerifyPayload = MfaVerifyIn

export type MfaFactorStatus = MfaFactorStatusOut

export type MfaMethodChallenge = MfaMethodChallengeOut
