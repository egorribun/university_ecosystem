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
import { EVENTS_PAGE_SIZE, prefetchEventsListQuery } from "@/api/hooks/events"
import { SPOTIFY_REAUTH_EVENT } from "@/hooks/useNowPlaying"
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
import { fetchCurrentUser } from "./useProfileSync"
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

export const useAuthApi = (
  user: UserState,
  setUser: (value: SetUserArg) => void,
  updatePendingMfa: (value: PendingMfaState | null, options?: { broadcast?: boolean }) => void,
  handleUnauthorized: (options?: { broadcast?: boolean; persist?: boolean }) => void,
  updateSessionSigningKey: (value: string | null) => void,
  authOperation: boolean,
  setAuthOperation: (value: boolean) => void,
  resetEtagCache: () => void,
  pendingMfa: PendingMfaState | null = null
) => {
  const { t } = useTranslation("auth")
  const queryClient = useQueryClient()
  const mounted = useRef(true)
  const authTransitionAttemptRef = useRef(0)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const beginAuthTransition = useCallback((operation: BrowserSessionTransitionOperation) => {
    const localAttempt = ++authTransitionAttemptRef.current
    const transition = beginBrowserSessionTransition(operation)
    const isLatestLocalAttempt = () =>
      mounted.current && authTransitionAttemptRef.current === localAttempt
    return {
      status: transition.status,
      isCurrent: () => isLatestLocalAttempt() && transition.isCurrent(),
      isCleared: () => isLatestLocalAttempt() && transition.isCleared(),
    }
  }, [])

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
      const transition = beginAuthTransition("login")
      if (transition.status === "denied") throw new Error(t("login.sessionChanged"))
      const ownsSession = transition.isCurrent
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

          updateSessionSigningKey(extractSigningKey(data))
          // RED-02 (audit Wave 11): increment epoch AFTER replacing or clearing the session key.
          // Any HMAC computations that started under the previous session see the epoch
          // change and discard their results, preventing cross-session data leakage.
          incrementSessionEpoch()
          clearLogoutNotice()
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
        setAuthOperation(false)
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
      }
      setAuthOperation(false)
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

  const logout = useCallback(
    async ({ serverRevocationConfirmed = false }: LogoutOptions = {}): Promise<boolean> => {
      const endingOfflineSession = captureOfflineSession()
      const transition = beginAuthTransition("logout")
      if (transition.status === "denied") {
        if (!mounted.current) return false
        // Another tab changed or removed the shared generation, so the browser's
        // cookies may belong to another sign-in: send nothing with them. This tab
        // still leaves its account, without clearing shared storage or other tabs.
        if (!serverRevocationConfirmed) {
          markLogoutUnconfirmed()
          logWarning("Server logout could not be confirmed; local cleanup will continue")
        }
        markSignedOut()
        handleUnauthorized({ broadcast: false, persist: false })
        return true
      }
      const ownsSession = transition.isCurrent
      // A confirmed logout's Clear-Site-Data removes the generation marker this
      // transition owns, so ownership alone would disown the server's own answer.
      let serverSignedOut = false
      const ownsOutcome = () => ownsSession() || (serverSignedOut && transition.isCleared())
      let signedOut = false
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
          if (!ownsSession()) return false
          try {
            await api.post("/auth/logout")
          } catch (error) {
            // A 401 means the server already treats this session as signed out.
            if (!isAxiosError(error) || error.response?.status !== 401) throw error
          }
          serverSignedOut = true
          if (ownsOutcome()) clearLogoutNotice()
        } else if (serverRevocationConfirmed && ownsSession()) {
          clearLogoutNotice()
        }
      } catch {
        if (ownsSession()) {
          if (serverRevocationConfirmed) {
            clearLogoutNotice()
            logWarning("Logout request failed after the current session was revoked")
          } else {
            markLogoutUnconfirmed()
            logWarning("Server logout could not be confirmed; local cleanup will continue")
          }
        }
      } finally {
        if (mounted.current && ownsOutcome()) {
          markSignedOut()
          handleUnauthorized()
          if (serverSignedOut) adoptSignedOutBrowserSession()
          signedOut = true
        }
      }
      return signedOut
    },
    [beginAuthTransition, handleUnauthorized, user]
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
      let accepted = false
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
          accepted = true
          if (!authenticatedStepUp) {
            updateSessionSigningKey(extractSigningKey(data))
            incrementSessionEpoch() // RED-02 Wave 11: bump after replacing or clearing the session key
            clearLogoutNotice()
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
        if (accepted || ownsSession()) setAuthOperation(false)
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
    let accepted = false
    resetEtagCache()
    setAuthOperation(true)
    try {
      const profile = (await fetchCurrentUser()) as User
      if (!ownsSession()) return
      accepted = true
      clearLogoutNotice()
      setUser(profile)
      syncPushAfterAuthentication(profile.id)
    } catch (error) {
      if (!ownsSession()) return
      if (isAxiosError(error) && error.response?.status === 401) {
        handleUnauthorized()
      }
    } finally {
      if (accepted || ownsSession()) setAuthOperation(false)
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
