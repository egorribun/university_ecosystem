import { useCallback, useEffect, useRef } from "react"
import {
  adoptSignedOutBrowserSession,
  beginBrowserSessionTransition,
  captureSessionEpoch,
  type BrowserSessionTransitionOperation,
} from "@/stores/sessionEpoch"
import { useTranslation } from "react-i18next"
import { isAxiosError } from "axios"
import type { TFunction } from "i18next"
import { useQueryClient } from "@tanstack/react-query"
import api, { API_UNAUTHORIZED_EVENT, type ApiRequestConfig } from "@/api/client"
import { SPOTIFY_REAUTH_EVENT } from "@/constants/spotify"
import { prefetchDashboardEvents } from "@/hooks/useDashboardEvents"
import { prefetchDashboardStories } from "@/hooks/useDashboardStories"
import type { PendingMfaResponse, MfaVerifyPayload } from "@/types/Mfa"
import type { User } from "@/types/User"
import {
  type PendingMfaState,
  type SubmitMfaChallengePayload,
  type UserState,
  type SetUserArg,
  type LogoutOptions,
  ChallengeLockedError,
} from "@/types/Auth"
import { fetchCurrentUser, type HandleUnauthorizedOptions } from "./useProfileSync"
import i18n from "@/i18n/config"
import {
  hasPushConsent,
  releasePushServerBinding,
  setPushConsent,
  syncPushForConfirmedIdentity,
} from "@/push/subscribe"
import { logWarning } from "@/app/logger"
import {
  clearLogoutNotice,
  clearLogoutStateForSignIn,
  markLogoutUnconfirmed,
  markOfflineChangesDiscarded,
  markSignedOut,
} from "@/stores/logoutNoticeStore"
import { captureOfflineSession, discardOfflineSession } from "@/api/offlineMutationQueue"
import { incrementSessionEpoch } from "@/api/interceptors/etagCache"

/**
 * Starts the identity-gated push sync without awaiting it: the gate resolves
 * only after the auth store publishes the confirmed account, which happens
 * after the current auth operation finishes.
 */
const syncPushAfterAuthentication = (userId: string | number) => {
  syncPushForConfirmedIdentity({ expectedUserId: String(userId) }).catch((error: unknown) => {
    logWarning("Push sync after authentication failed", error)
  })
}

type TokenWithProfileResponse = {
  user?: User
  session?: { signing_key: string } | null
}

export const extractSigningKey = (
  value: TokenWithProfileResponse | undefined | null
): string | null => {
  if (!value) return null
  const key = value.session?.signing_key
  return typeof key === "string" && key.length > 0 ? key : null
}

const isTokenWithProfileResponse = (
  value: unknown
): value is TokenWithProfileResponse & { user: User } => {
  if (!value || typeof value !== "object") {
    return false
  }
  const candidate = value as Record<string, unknown>
  if (!candidate.user || typeof candidate.user !== "object") {
    return false
  }
  return true
}

const formatLockoutDuration = (
  seconds: number | null | undefined,
  t: TFunction<"auth">
): string | null => {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return null
  }

  if (seconds < 60) {
    const value = Math.max(1, Math.ceil(seconds))
    return t("login.duration.seconds", { count: value })
  }

  if (seconds < 3600) {
    const value = Math.max(1, Math.ceil(seconds / 60))
    return t("login.duration.minutes", { count: value })
  }

  const value = Math.max(1, Math.ceil(seconds / 3600))
  return t("login.duration.hours", { count: value })
}

/** What a running sign-out reads when it settles; a caller that joins it may add to it. */
type LogoutRequest = {
  /** Some caller already knows the server revoked the current session. */
  serverRevocationConfirmed: boolean
}

/** The sign-out in flight in this tab; a repeat for the same account joins it. */
type LogoutFlight = {
  account: User["id"] | null
  request: LogoutRequest
  outcome: Promise<boolean>
}

/**
 * This tab leaves its account without touching what the browser session's
 * owner shares: storage, the service worker's caches and the other tabs.
 */
const LOCAL_SIGN_OUT: HandleUnauthorizedOptions = {
  broadcast: false,
  persist: false,
  purgeWorkerCache: false,
}

/** A sign-out chosen here: every tab leaves for the plain login page. */
const EXPLICIT_SIGN_OUT: HandleUnauthorizedOptions = { signedOut: true }

const UNCONFIRMED_SIGN_OUT: HandleUnauthorizedOptions = { signedOut: true, unconfirmed: true }

/** The gateway's problem type for a session that is expired or revoked. */
const SESSION_REVOKED_PROBLEM_TYPE = "https://api.university.edu/probs/session-revoked"

/**
 * The logout request learned that the server holds no session for these
 * credentials: any 401, or a 403 whose problem type says the session is
 * revoked. Anything else, such as a CSRF rejection, a 5xx or a network error,
 * leaves the sign-out unconfirmed.
 */
const isAlreadySignedOutResponse = (error: unknown): boolean => {
  if (!isAxiosError(error) || !error.response) return false
  const { status, data } = error.response
  if (status === 401) return true
  return (
    status === 403 &&
    typeof data === "object" &&
    data !== null &&
    (data as { type?: unknown }).type === SESSION_REVOKED_PROBLEM_TYPE
  )
}

export const useAuthApi = (
  user: UserState,
  setUser: (value: SetUserArg) => void,
  updatePendingMfa: (value: PendingMfaState | null, options?: { broadcast?: boolean }) => void,
  handleUnauthorized: (options?: HandleUnauthorizedOptions) => void,
  updateSessionSigningKey: (value: string | null) => Promise<void> | void,
  authOperation: boolean,
  setAuthOperation: (value: boolean) => void,
  resetEtagCache: () => void,
  pendingMfa: PendingMfaState | null = null
) => {
  const { t } = useTranslation("auth")
  const queryClient = useQueryClient()
  const mounted = useRef(true)
  const authTransitionAttemptRef = useRef(0)
  const authOpIdRef = useRef(0)
  const logoutFlightRef = useRef<LogoutFlight | null>(null)
  // The account on screen now: a logout that loses its browser session to
  // another tab compares it with the account it set out to sign out.
  const shownAccountRef = useRef(user?.id ?? null)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  useEffect(() => {
    shownAccountRef.current = user?.id ?? null
  }, [user])

  const beginAuthTransition = useCallback(
    (operation: BrowserSessionTransitionOperation, options?: { signedOut?: boolean }) => {
      const localAttempt = ++authTransitionAttemptRef.current
      const transition = beginBrowserSessionTransition(operation, options)
      const isLatestLocalAttempt = () =>
        mounted.current && authTransitionAttemptRef.current === localAttempt
      return {
        status: transition.status,
        isCurrent: () => isLatestLocalAttempt() && transition.isCurrent(),
        isCleared: () => isLatestLocalAttempt() && transition.isCleared(),
        confirmSignIn: () => isLatestLocalAttempt() && transition.confirmSignIn(),
      }
    },
    []
  )

  const prefetchDashboardData = useCallback(
    async (profileUser: User) => {
      // Lighthouse builds use a synthetic authenticated user so every route
      // can be audited without a real login.  The dashboard is then loaded
      // directly by each route, making this post-login warm-up redundant for
      // audits. Skip it in LHCI, including its dynamic dashboard-news chunk
      // load; normal production and development login flows retain the eager
      // dashboard warm-up.
      if (import.meta.env.VITE_LHCI === "true") return

      try {
        const activeLanguage = i18n.resolvedLanguage ?? i18n.language ?? "ru"
        const language = activeLanguage === "en" ? "en" : "ru"

        const { prefetchDashboardNews } = await import("@/hooks/useDashboardNews")

        void prefetchDashboardStories(queryClient)
        void prefetchDashboardNews(queryClient, language)
        void prefetchDashboardEvents(queryClient)

        if (profileUser.group_id) {
          // Loaded on demand like the news warm-up: the events hooks are not
          // needed to render the shell or the sign-in screen.
          const { EVENTS_PAGE_SIZE, prefetchEventsListQuery } = await import("@/api/hooks/events")
          void prefetchEventsListQuery(queryClient, {
            language,
            is_active: true,
            limit: EVENTS_PAGE_SIZE,
          })
        }
      } catch (error) {
        if (import.meta.env.DEV) {
          logWarning("Failed to prefetch dashboard data", { error })
        }
      }
    },
    [queryClient]
  )

  const login = useCallback(
    async (
      email: string,
      password: string,
      trustDevice = false
    ): Promise<PendingMfaState | null> => {
      if (authOperation) return null
      // A tab without an account may still be bound to the marker that a
      // confirmed logout removed, here or in another tab; reloading would bind
      // it to that absence too.
      if (user === null) adoptSignedOutBrowserSession()
      const transition = beginAuthTransition("login", { signedOut: user === null })
      if (transition.status === "denied") throw new Error(t("login.sessionChanged"))
      const ownsSession = transition.isCurrent
      const opId = ++authOpIdRef.current
      setAuthOperation(true)
      let result: PendingMfaState | null = null
      try {
        const params = new URLSearchParams()
        params.append("username", email)
        params.append("password", password)
        if (trustDevice) {
          params.append("trust_device", "true")
        }

        const response = await api.post<TokenWithProfileResponse | PendingMfaResponse>(
          "/auth/login",
          params,
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            skipRateLimitQueue: true,
          } as ApiRequestConfig
        )

        if (!ownsSession()) return null
        if (response.status === 202) {
          const mfaResponse = response.data as PendingMfaResponse
          const pendingState: PendingMfaState = {
            ...mfaResponse,
            reason: "login",
          }
          updatePendingMfa(pendingState)
          result = pendingState
        } else {
          const data = response.data as TokenWithProfileResponse
          if (!isTokenWithProfileResponse(data)) {
            throw new Error("Invalid response from server")
          }

          const signingKey = extractSigningKey(data)
          // A failed-rotation latch ends only with a brand-new server session,
          // before the key install moves this transition's epoch.
          if (signingKey !== null) transition.confirmSignIn()
          await Promise.resolve(updateSessionSigningKey(signingKey)).catch(() => undefined)
          // increment epoch AFTER replacing or clearing the session key.
          // Any HMAC computations that started under the previous session see the epoch
          // change and discard their results, preventing cross-session data leakage.
          incrementSessionEpoch()
          clearLogoutStateForSignIn()
          setUser(data.user)
          updatePendingMfa(null)
          if (data.user.spotify_connected) {
            window.dispatchEvent(new Event(SPOTIFY_REAUTH_EVENT))
          }

          syncPushAfterAuthentication(data.user.id)

          void prefetchDashboardData(data.user)
        }
      } catch (error) {
        if (!ownsSession()) return null
        if (isAxiosError(error) && error.response?.status === 423) {
          const retryAfter = error.response.headers["retry-after"]
          const seconds = retryAfter ? parseInt(retryAfter, 10) : null
          const duration = formatLockoutDuration(seconds, t)
          if (duration) {
            throw new Error(`${t("login.locked")} ${t("login.lockedRetry", { duration })}`, {
              cause: error,
            })
          }
          throw new Error(t("login.locked"), { cause: error })
        }
        throw error
      } finally {
        if (mounted.current && authOpIdRef.current === opId) setAuthOperation(false)
      }
      return result
    },
    [
      authOperation,
      beginAuthTransition,
      prefetchDashboardData,
      setAuthOperation,
      setUser,
      t,
      updatePendingMfa,
      updateSessionSigningKey,
      user,
    ]
  )

  // Leaves this tab's account without the server's answer for its own session:
  // storage, the worker's caches and the other tabs stay with their owner.
  const signOutLocally = useCallback(
    (serverConfirmed: boolean) => {
      if (!serverConfirmed) {
        markLogoutUnconfirmed()
        logWarning("Server logout could not be confirmed; local cleanup will continue")
      }
      markSignedOut()
      handleUnauthorized(LOCAL_SIGN_OUT)
    },
    [handleUnauthorized]
  )

  const endSession = useCallback(
    async (request: LogoutRequest): Promise<boolean> => {
      const endingOfflineSession = captureOfflineSession()
      const endingAccount = user?.id ?? null
      const transition = beginAuthTransition("logout")
      if (transition.status === "denied") {
        if (!mounted.current) return false
        // Another tab changed or removed the shared generation, so the browser's
        // cookies may belong to another sign-in: send nothing with them. This tab
        // still leaves its account, without clearing shared storage or other tabs.
        signOutLocally(request.serverRevocationConfirmed)
        return true
      }
      const ownsSession = transition.isCurrent
      // A confirmed logout's Clear-Site-Data removes the generation marker this
      // transition owns, so ownership alone would disown the server's own answer.
      let serverSignedOut = false
      const ownsOutcome = () => ownsSession() || (serverSignedOut && transition.isCleared())
      let requestFailed = false
      try {
        // Owner decision 2026-11-24: sign-out discards the session's unsent offline changes
        // and says so. Do it first: a confirmed logout's Clear-Site-Data wipes them silently.
        if (endingOfflineSession && (await discardOfflineSession(endingOfflineSession))) {
          if (ownsSession()) markOfflineChangesDiscarded()
        }
        if (user) {
          // Keep the browser subscription so it can be recovered on the next
          // login, but detach it from this account on the server while the
          // session is still valid. A failed unbind must not block logout.
          if (hasPushConsent()) {
            setPushConsent(false)
          }
          await releasePushServerBinding().catch(() => {
            logWarning("Failed to release push binding on logout")
          })
          // Do not send an old account's request with a successor's cookies.
          if (ownsSession()) {
            try {
              await api.post("/auth/logout")
            } catch (error) {
              if (!isAlreadySignedOutResponse(error)) throw error
            }
            serverSignedOut = true
          }
        }
      } catch {
        requestFailed = true
      }
      if (!mounted.current) return false

      if (ownsOutcome()) {
        const serverConfirmed = serverSignedOut || request.serverRevocationConfirmed
        if (requestFailed && !request.serverRevocationConfirmed) {
          markLogoutUnconfirmed()
          logWarning("Server logout could not be confirmed; local cleanup will continue")
        } else if (requestFailed) {
          clearLogoutNotice()
          logWarning("Logout request failed after the current session was revoked")
        } else if (serverConfirmed) {
          clearLogoutNotice()
        } else {
          // No account here to send a request for, so the server confirmed nothing.
          markLogoutUnconfirmed()
        }
        markSignedOut()
        // Sibling tabs share the cookies, so a sign-out the server did not
        // confirm leaves them the same doubt.
        handleUnauthorized(serverConfirmed ? EXPLICIT_SIGN_OUT : UNCONFIRMED_SIGN_OUT)
        if (serverSignedOut) adoptSignedOutBrowserSession()
        return true
      }

      // Another tab's sign-in or sign-out replaced this transition's browser
      // session, so its cookies may belong to another account. The account this
      // sign-out set out to end may still be on screen here: it leaves locally.
      const keepsEndingAccount = endingAccount !== null && shownAccountRef.current === endingAccount
      logWarning(
        keepsEndingAccount
          ? "Logout lost its browser session; this tab signs its account out locally"
          : "Logout was superseded by another session change"
      )
      if (!keepsEndingAccount) return false
      signOutLocally(serverSignedOut || request.serverRevocationConfirmed)
      return true
    },
    [beginAuthTransition, handleUnauthorized, signOutLocally, user]
  )

  const logout = useCallback(
    ({ serverRevocationConfirmed = false }: LogoutOptions = {}): Promise<boolean> => {
      const account = user?.id ?? null
      const running = logoutFlightRef.current
      if (running?.account === account) {
        // A second transition would disown the first one's confirmed response
        // and leave this tab signed in, so a repeat sign-out joins this one.
        if (serverRevocationConfirmed) running.request.serverRevocationConfirmed = true
        return running.outcome
      }
      // A successor account on screen ends its own session, not the old one.
      const request: LogoutRequest = { serverRevocationConfirmed }
      const flight: LogoutFlight = {
        account,
        request,
        outcome: endSession(request).finally(() => {
          if (logoutFlightRef.current === flight) logoutFlightRef.current = null
        }),
      }
      logoutFlightRef.current = flight
      return flight.outcome
    },
    [endSession, user]
  )

  const submitMfaChallenge = useCallback(
    async ({ method = "totp", code, challengeToken }: SubmitMfaChallengePayload) => {
      if (authOperation) return false
      // Step-up elevates the existing session. Rotating its lifetime would
      // invalidate the settings action waiting to retry after verification.
      const authenticatedStepUp = user !== null && pendingMfa?.reason !== "login"
      const transition = authenticatedStepUp ? null : beginAuthTransition("unauthenticated-mfa")
      if (transition?.status === "denied") throw new Error(t("login.sessionChanged"))
      const currentSession = authenticatedStepUp ? captureSessionEpoch() : null
      const ownsSession = () =>
        mounted.current && (transition ? transition.isCurrent() : currentSession?.() === true)
      if (!ownsSession()) return false
      const opId = ++authOpIdRef.current
      setAuthOperation(true)
      try {
        const payload: MfaVerifyPayload = {
          method,
          challenge_token: challengeToken || "",
          code,
        }

        const response = await api.post<TokenWithProfileResponse>("/auth/mfa/verify", payload, {
          skipRateLimitQueue: true,
        } as ApiRequestConfig)
        if (!ownsSession()) return false
        const data = response.data

        if (isTokenWithProfileResponse(data)) {
          if (authenticatedStepUp && data.user.id !== user.id) {
            throw new Error("MFA response does not match the current account")
          }
          if (transition !== null) {
            const signingKey = extractSigningKey(data)
            // Only a brand-new server session ends a failed-rotation latch.
            if (signingKey !== null) transition.confirmSignIn()
            await Promise.resolve(updateSessionSigningKey(signingKey)).catch(() => undefined)
            incrementSessionEpoch()
            clearLogoutStateForSignIn()
          }
          setUser(data.user)
          updatePendingMfa(null)
          if (!authenticatedStepUp) {
            if (data.user.spotify_connected) {
              window.dispatchEvent(new Event(SPOTIFY_REAUTH_EVENT))
            }
            syncPushAfterAuthentication(data.user.id)
            void prefetchDashboardData(data.user)
          }
          return true
        }
        return false
      } catch (error) {
        if (!ownsSession()) return false
        if (isAxiosError(error) && error.response?.status === 423) {
          const retryAfter = error.response.headers["retry-after"]
          const seconds = retryAfter ? parseInt(retryAfter, 10) : null
          const duration = formatLockoutDuration(seconds, t)
          const message = duration
            ? `${t("login.locked")} ${t("login.lockedRetry", { duration })}`
            : t("login.locked")
          throw new ChallengeLockedError(message, { refreshable: false })
        }
        throw error
      } finally {
        if (mounted.current && authOpIdRef.current === opId) setAuthOperation(false)
      }
    },
    [
      authOperation,
      beginAuthTransition,
      pendingMfa?.reason,
      user,
      prefetchDashboardData,
      setAuthOperation,
      setUser,
      t,
      updatePendingMfa,
      updateSessionSigningKey,
    ]
  )

  const requireMfa = useCallback(async (): Promise<PendingMfaState | null> => {
    const currentSession = captureSessionEpoch()
    const ownsSession = () => mounted.current && currentSession()
    if (!ownsSession()) return null
    try {
      const response = await api.post<PendingMfaResponse>("/auth/mfa/step-up", null, {
        skipRateLimitQueue: true,
      } as ApiRequestConfig)
      if (!ownsSession()) return null
      if (response.status === 202) {
        const pendingState: PendingMfaState = { ...response.data, reason: "step-up" }
        updatePendingMfa(pendingState)
        return pendingState
      }
      return null
    } catch (error) {
      if (!ownsSession()) return null
      if (isAxiosError(error)) {
        if (error.response?.status === 401) {
          window.dispatchEvent(new Event(API_UNAUTHORIZED_EVENT))
          return null
        }
        if (error.response?.status === 409) {
          // Already fresh
          return null
        }
      }
      throw error
    }
  }, [updatePendingMfa])

  const refresh = useCallback(async () => {
    const currentSession = captureSessionEpoch()
    const ownsSession = () => mounted.current && currentSession()
    if (!ownsSession()) return
    const opId = ++authOpIdRef.current
    resetEtagCache()
    setAuthOperation(true)
    try {
      const profile = (await fetchCurrentUser()) as User
      if (!ownsSession()) return
      clearLogoutNotice()
      setUser(profile)
      syncPushAfterAuthentication(profile.id)
    } catch (error) {
      if (!ownsSession()) return
      if (isAxiosError(error) && error.response?.status === 401) {
        handleUnauthorized()
      }
    } finally {
      if (mounted.current && authOpIdRef.current === opId) setAuthOperation(false)
    }
  }, [handleUnauthorized, resetEtagCache, setAuthOperation, setUser])

  return {
    login,
    logout,
    submitMfaChallenge,
    requireMfa,
    refresh,
  }
}
