import { useEffect, useRef } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate, useRouterState } from "@tanstack/react-router"
import "@/styles/tokens/auth.css"
import { AuthLayout, authLinkClassName } from "@/components/auth/AuthLayout"
import { LoginCredentialForm } from "@/components/auth/LoginCredentialForm"
import { MfaChallengeView } from "@/components/auth/MfaChallengeView"
import { useLoginForm, useMfaFlow } from "@/hooks/auth/useLoginFlow"
import { useAuthStore } from "@/stores/useAuthStore"
import { useLogoutNoticeStore } from "@/stores/logoutNoticeStore"
import { useRegistrationNoticeStore } from "@/stores/registrationNoticeStore"
import { cn } from "@/utils/cn"
import { resolveRedirectPath } from "@/utils/redirect"

const Login = () => {
  const form = useLoginForm()
  const mfa = useMfaFlow()

  // If an authenticated user opens /login directly, wait for profile sync
  // before navigating to the validated destination. `replace` keeps /login
  // out of history, and the redirect guard below prevents the fallback target
  // from overriding the requested destination when navigation clears search.
  // Tests that need the login form to remain visible return 401 from /users/me.
  //
  // Honor `search.redirect` (written by _auth.tsx beforeLoad) to preserve the
  // user's intended destination across sign-out deflection and re-authentication
  // instead of always using /dashboard.
  // resolveRedirectPath defaults to /dashboard for missing/malformed/
  // cross-origin redirect param (see frontend/src/utils/redirect.ts).
  //
  // redirectedRef guards against re-fire after the initial redirect:
  // navigate({to: target}) clears location.search → useEffect's `search`
  // dep updates → effect re-fires with redirect: undefined → would fall
  // back to /dashboard, overriding the original navigation. Once
  // redirected, the ref blocks subsequent fires from this Login instance.
  // Production: Login typically unmounts on successful navigate; in fast
  // test environments (jsdom + memory history) the effect can re-fire on
  // the still-mounted instance — ref makes both paths deterministic.
  const user = useAuthStore((s) => s.user)
  const logoutNotice = useLogoutNoticeStore((s) => s.notice)
  const clearLogoutNotice = useLogoutNoticeStore((s) => s.clear)
  const offlineChangesDiscarded = useLogoutNoticeStore((s) => s.offlineChangesDiscarded)
  const clearOfflineChangesDiscarded = useLogoutNoticeStore((s) => s.clearOfflineChangesDiscarded)
  // Any account change clears the registration notice (registrationNoticeStore).
  const registeredEmail = useRegistrationNoticeStore((s) => s.email)
  const { t } = useTranslation("auth")
  const navigate = useNavigate()
  const search = useRouterState({ select: (s) => s.location.search })
  const redirectedRef = useRef(false)
  useEffect(() => {
    if (user) {
      clearLogoutNotice()
      clearOfflineChangesDiscarded()
    }
    if (user && !redirectedRef.current) {
      redirectedRef.current = true
      const target = resolveRedirectPath((search as { redirect?: unknown } | null)?.redirect)
      navigate({ href: target, replace: true })
    }
  }, [clearLogoutNotice, clearOfflineChangesDiscarded, user, navigate, search])

  // MFA challenge screen — shown when backend requires second factor
  if (mfa.loginChallenge) {
    return <MfaChallengeView activeEmail={form.activeEmail} mfa={mfa} />
  }

  return (
    <AuthLayout screen="login" labelledBy="login-heading">
      {logoutNotice === "server-unconfirmed" && !user ? (
        <p
          className="mb-6 rounded-xs border border-warning-text/40 bg-warning-text/10 p-3 text-sm"
          role="alert"
        >
          {t("login.logoutUnconfirmed")}
        </p>
      ) : null}
      {logoutNotice === "session-ended" && !user ? (
        <p
          className="mb-6 rounded-xs border border-warning-text/40 bg-warning-text/10 p-3 text-sm"
          role="alert"
        >
          {t("common:errors.sessionEnded")}
        </p>
      ) : null}
      {offlineChangesDiscarded && !user ? (
        <p
          className="mb-6 rounded-xs border border-warning-text/40 bg-warning-text/10 p-3 text-sm"
          role="status"
        >
          {t("login.logoutOfflineDiscarded")}
        </p>
      ) : null}
      {registeredEmail && !user ? (
        <div
          className="mb-6 rounded-xs border border-success-text/40 bg-success-bg p-3 text-sm"
          role="status"
        >
          <p>{t("login.registered")}</p>
          <p className="mt-1 text-text-secondary">
            {t("login.registeredExisting")}{" "}
            <Link to="/forgot-password" className={cn(authLinkClassName, "px-1")}>
              {t("login.registeredReset")}
            </Link>
          </p>
        </div>
      ) : null}
      <LoginCredentialForm form={form} />
    </AuthLayout>
  )
}

export default Login
