import { useCallback, useEffect, useRef, useState } from "react"
import { Link, useNavigate, useRouterState } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Mail, MailCheck, MailX } from "lucide-react"

import api from "@/api/client"
import { PageLayout } from "@/components/layout/PageLayout"
import { EmptyState } from "@/components/ui/EmptyState"
import { PageHeader } from "@/components/ui/PageHeader"
import { Spinner } from "@/components/ui/Spinner"
import { useAuth } from "@/contexts/AuthContext"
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

export default function EmailConfirm() {
  const { t } = useTranslation(["settings", "common"])
  const navigate = useNavigate()
  const captureOperation = useProfileSessionGuard()
  const refreshUser = useSessionProfileRefresh()
  const { user, loading } = useAuth()
  const signedOut = !loading && !user
  const searchStr = useRouterState({ select: (state) => state.location.searchStr })
  const hash = useRouterState({ select: (state) => state.location.hash })
  // The token is captured once and removed from the address bar below, so it
  // does not stay in the history, a bookmark or a screenshot.
  const [token] = useState(() => readToken(hash, searchStr) || heldToken)
  const [state, setState] = useState<ConfirmState>(
    token ? { status: "confirming" } : { status: "rejected", message: null }
  )
  const strippedRef = useRef(false)
  // The token is single-use: a repeated effect run must not spend it twice.
  const submittedRef = useRef(false)

  const confirm = useCallback(async () => {
    const isCurrent = captureOperation()
    if (!isCurrent()) return
    setState({ status: "confirming" })
    try {
      const { data } = await api.post<User>(CONFIRM_URL, { token })
      if (!isCurrent()) return
      setState({ status: "success", email: data.email || null })
      // The profile everywhere else in the app now carries the new address. The
      // address is already confirmed, so a failed refresh changes nothing here.
      await refreshUser(isCurrent).catch(() => {})
    } catch (error) {
      if (!isCurrent()) return
      const apiError = extractApiError(error)
      setState(
        apiError.status === 400
          ? { status: "rejected", message: apiError.message }
          : { status: "failed" }
      )
    }
  }, [captureOperation, refreshUser, token])

  useEffect(() => {
    if (strippedRef.current) return
    strippedRef.current = true
    heldToken = token
    void navigate({ to: ".", search: {}, hash: "", replace: true, viewTransition: false })
  }, [navigate, token])

  useEffect(() => {
    if (!signedOut) return
    // After a confirmation nothing is held, and the next sign-in starts afresh.
    const search = heldToken ? { redirect: EMAIL_CONFIRM_PATH } : {}
    void navigate({ to: "/login", search, replace: true })
  }, [navigate, signedOut])

  useEffect(() => {
    if (loading || !user || submittedRef.current) return
    submittedRef.current = true
    heldToken = ""
    if (token) void confirm()
  }, [confirm, loading, token, user])

  const settingsLink = (
    <Link to="/settings" search={{ tab: "security" }} className={linkClassName}>
      {t("settings:emailConfirm.toSecurity")}
    </Link>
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
              action={settingsLink}
            />
          </div>
        ) : null}
        {state.status === "rejected" ? (
          <div role="alert" className="flex w-full justify-center">
            <EmptyState
              icon={<MailX size={28} aria-hidden="true" />}
              title={t("settings:emailConfirm.rejected.title")}
              description={`${state.message ?? t("settings:emailConfirm.rejected.missing")} ${t("settings:emailConfirm.rejected.hint")}`}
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
