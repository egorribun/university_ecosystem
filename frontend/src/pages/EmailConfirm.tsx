import { useCallback, useEffect, useRef, useState } from "react"
import { Link, useNavigate, useRouterState } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Mail, MailCheck, MailX } from "lucide-react"

import api from "@/api/client"
import { isAlreadySignedOutResponse } from "@/api/signedOutResponse"
import { PageLayout } from "@/components/layout/PageLayout"
import { EmptyState } from "@/components/ui/EmptyState"
import { PageHeader } from "@/components/ui/PageHeader"
import { Spinner } from "@/components/ui/Spinner"
import { useAuth } from "@/contexts/AuthContext"
import { useConfirmedIdentityPending } from "@/hooks/useConfirmedIdentityPending"
import { useProfileSessionGuard } from "@/hooks/useProfileSessionGuard"
import { useSessionProfileRefresh } from "@/pages/settings/hooks/useSessionProfileRefresh"
import { EMAIL_CONFIRM_PATH } from "@/routes/guards"
import type { User } from "@/types/User"
import { cn } from "@/utils/cn"
import { extractApiError } from "@/utils/error"

const CONFIRM_URL = "/users/me/email/confirm"
const linkClassName =
  "inline-flex min-h-11 items-center justify-center rounded-lg bg-brand-solid px-4 py-2 text-sm font-medium text-on-brand transition-colors hover:bg-brand-solid-hover focus-visible:ring-2 focus-visible:ring-brand"
const buttonClassName = cn(linkClassName, "cursor-pointer")
const secondaryLinkClassName =
  "inline-flex min-h-11 items-center justify-center rounded-lg px-4 py-2 text-sm font-medium text-text-secondary transition-colors hover:bg-surface-hover hover:text-text-primary focus-visible:ring-2 focus-visible:ring-brand"

type ConfirmState =
  | { status: "confirming" }
  | { status: "success"; email: string | null }
  | { status: "rejected"; message: string | null }
  | { status: "failed" }

/** The mailed link carries the token as `#token=`; earlier mails used `?token=`. */
const readToken = (hash: string, searchStr: string): string =>
  (new URLSearchParams(hash).get("token") ?? new URLSearchParams(searchStr).get("token"))?.trim() ??
  ""

// Memory only: keeps the token for the trip through sign-in, out of every URL.
let heldToken = ""
const holdToken = (token: string) => {
  heldToken = token
}

export default function EmailConfirm() {
  const { t } = useTranslation(["settings", "common", "auth"])
  const navigate = useNavigate()
  const captureOperation = useProfileSessionGuard()
  const refreshUser = useSessionProfileRefresh()
  const { user, loading, endExpiredSession } = useAuth()
  const signedOut = !loading && !user
  // A server-rendered or restored user is not yet the account that may confirm.
  const identityPending = useConfirmedIdentityPending()
  const searchStr = useRouterState({ select: (state) => state.location.searchStr })
  const hash = useRouterState({ select: (state) => state.location.hash })
  // The token is captured and removed from the address bar below, so it does
  // not stay in the history, a bookmark or a screenshot. A second link can
  // reach the open page: the newest one wins.
  const arriving = readToken(hash, searchStr)
  const [token, setToken] = useState(() => arriving || heldToken)
  const [state, setState] = useState<ConfirmState>(
    token ? { status: "confirming" } : { status: "rejected", message: null }
  )
  if (arriving && arriving !== token) {
    setToken(arriving)
    setState({ status: "confirming" })
  }
  // What the address held when it was last cleared; null before the first time.
  const strippedRef = useRef<string | null>(null)
  // The token is single-use: a repeated effect run must not spend it twice.
  const submittedRef = useRef<string | null>(null)

  const confirm = useCallback(async () => {
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    // Held until it is really sent.
    holdToken("")
    setState({ status: "confirming" })
    try {
      const { data } = await api.post<User>(CONFIRM_URL, { token })
      if (!isCurrent() || submittedRef.current !== token) return
      setState({ status: "success", email: data.email || null })
      // The profile everywhere else in the app now carries the new address. The
      // address is already confirmed, so a failed refresh changes nothing here.
      await refreshUser(isCurrent).catch(() => {})
    } catch (error) {
      const apiError = extractApiError(error)
      const signedOutByServer = isAlreadySignedOutResponse(error)
      // A missing session is answered before the token is looked at: keep it for
      // the trip through sign-in that follows.
      if (signedOutByServer && submittedRef.current === token) holdToken(token)
      if (!isCurrent() || submittedRef.current !== token) return
      // The server holds no session: end it here too, which leads to sign-in.
      if (signedOutByServer) return endExpiredSession()
      setState(
        apiError.status === 400
          ? { status: "rejected", message: apiError.message }
          : { status: "failed" }
      )
    }
  }, [captureOperation, endExpiredSession, refreshUser, token])

  useEffect(() => {
    const previous = strippedRef.current
    if (previous === arriving) return
    strippedRef.current = arriving
    if (previous !== null && !arriving) return
    if (submittedRef.current !== token) heldToken = token
    void navigate({ to: ".", search: {}, hash: "", replace: true, viewTransition: false })
  }, [arriving, navigate, token])

  useEffect(() => {
    if (!signedOut) return
    // After a confirmation nothing is held, and the next sign-in starts afresh.
    const search = heldToken ? { redirect: EMAIL_CONFIRM_PATH } : {}
    void navigate({ to: "/login", search, replace: true })
  }, [navigate, signedOut])

  useEffect(() => {
    if (identityPending || submittedRef.current === token) return
    submittedRef.current = token
    // Sent after the effects have settled: Strict Mode runs them twice at mount,
    // and a send started by the first run would have its answer dropped.
    if (token) queueMicrotask(() => void confirm())
  }, [confirm, identityPending, token])

  const securityLink = (className: string) => (
    <Link to="/settings" search={{ tab: "security" }} className={className}>
      {t("settings:emailConfirm.toSecurity")}
    </Link>
  )
  const settingsLink = securityLink(linkClassName)
  // The server has signed every device out: ending the session here too leads to
  // the sign-in page, which the still remembered user would otherwise be sent from.
  const signInActions = (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <button type="button" className={buttonClassName} onClick={() => endExpiredSession()}>
        {t("auth:actions.signIn")}
      </button>
      {securityLink(secondaryLinkClassName)}
    </div>
  )

  return (
    <PageLayout variant="narrow" className="pb-12">
      <PageHeader icon={Mail} title={t("settings:emailConfirm.title")} className="mb-8" />
      <div className="flex justify-center">
        {state.status === "confirming" ? (
          <div role="status" className="flex flex-col items-center gap-4 py-14 text-center">
            <Spinner />
            <p className="text-sm text-text-secondary">{t("settings:emailConfirm.confirming")}</p>
          </div>
        ) : null}
        {state.status === "success" ? (
          <div role="status" className="flex w-full justify-center">
            <EmptyState
              icon={<MailCheck size={28} aria-hidden="true" />}
              title={t("settings:emailConfirm.success.title")}
              description={
                state.email
                  ? t("settings:emailConfirm.success.body", { email: state.email })
                  : undefined
              }
              action={signInActions}
            />
          </div>
        ) : null}
        {state.status === "rejected" ? (
          <div role="alert" className="flex w-full justify-center">
            <EmptyState
              icon={<MailX size={28} aria-hidden="true" />}
              title={t("settings:emailConfirm.rejected.title")}
              description={
                state.message === null
                  ? t("settings:emailConfirm.rejected.missing")
                  : `${state.message} ${t("settings:emailConfirm.rejected.hint")}`
              }
              action={settingsLink}
            />
          </div>
        ) : null}
        {state.status === "failed" ? (
          <div role="alert" className="flex w-full justify-center">
            <EmptyState
              icon={<MailX size={28} aria-hidden="true" />}
              title={t("settings:emailConfirm.failed.title")}
              description={t("settings:emailConfirm.failed.body")}
              action={
                <button type="button" className={buttonClassName} onClick={() => void confirm()}>
                  {t("common:statuses.tryAgain")}
                </button>
              }
            />
          </div>
        ) : null}
      </div>
    </PageLayout>
  )
}
