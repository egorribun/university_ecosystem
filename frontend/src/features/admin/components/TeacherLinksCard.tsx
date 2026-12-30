import { useEffect, useMemo, useRef, useState } from "react"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useTranslation } from "react-i18next"
import api from "@/api/client"
import type { TeacherLinkCreate, TeacherLinkOut } from "@/api/generated"
import {
  teacherAccountsQueryOptions,
  unlinkedTeachersQueryOptions,
} from "@/api/hooks/teacherSchedule"
import { logError } from "@/app/logger"
import { Alert, SectionCard } from "@/components/settings"
import { Button } from "@/components/ui/Button"
import { useAuth } from "@/contexts/AuthContext"
import { useSessionIdentity } from "@/hooks/useSessionIdentity"
import { captureSessionEpoch } from "@/stores/sessionEpoch"

/**
 * Lessons name their teacher in free text. An administrator maps a name to an
 * account once, for every lesson carrying exactly that name; nothing is matched
 * automatically.
 */
export function TeacherLinksCard() {
  const { t } = useTranslation(["admin", "schedule", "common"])
  const { user } = useAuth()
  const [sessionEpoch, sessionGeneration] = useSessionIdentity()
  const userId = user ? String(user.id) : null
  const ownerScope = `${userId ?? "none"}:${sessionEpoch}:${sessionGeneration}`
  const queryClient = useQueryClient()
  const names = useQuery({ ...unlinkedTeachersQueryOptions(userId), enabled: userId !== null })
  const rows = names.data ?? []
  const accounts = useQuery({
    ...teacherAccountsQueryOptions(userId),
    enabled: rows.length > 0,
  })
  const accountIds = useMemo(
    () => new Set((accounts.data ?? []).map((account) => account.id)),
    [accounts.data]
  )
  const [chosenOwner, setChosenOwner] = useState(ownerScope)
  const [chosen, setChosen] = useState<Record<string, string>>({})
  const [outcome, setOutcome] = useState<
    { kind: "linked"; count: number } | { kind: "error" } | null
  >(null)
  const [pendingScope, setPendingScope] = useState<string | null>(null)
  const ownerScopeRef = useRef(ownerScope)
  useEffect(() => {
    ownerScopeRef.current = ownerScope
  }, [ownerScope])
  if (chosenOwner !== ownerScope) {
    setChosenOwner(ownerScope)
    setChosen({})
    setOutcome(null)
    setPendingScope(null)
  }
  useEffect(() => {
    if (accounts.data === undefined) return
    setChosen((current) => {
      let changed = false
      const next: Record<string, string> = {}
      for (const [teacher, id] of Object.entries(current)) {
        if (id && !accountIds.has(id)) {
          changed = true
        } else {
          next[teacher] = id
        }
      }
      return changed ? next : current
    })
  }, [accounts.data, accountIds])
  const headingRef = useRef<HTMLHeadingElement>(null)
  const isCurrentMutation = (context?: { ownsSession: () => boolean; scope: string }) =>
    Boolean(context?.ownsSession() && ownerScopeRef.current === context.scope)
  const link = useMutation({
    mutationFn: async (body: TeacherLinkCreate) =>
      (await api.post<TeacherLinkOut>("/schedule/teacher-links", body)).data,
    onMutate: () => {
      const ownsSession = captureSessionEpoch()
      setPendingScope(ownerScope)
      setOutcome(null)
      return { ownsSession, scope: ownerScope }
    },
    onSuccess: (_data, _variables, context) => {
      if (!isCurrentMutation(context)) return
      // The pressed button leaves with its row; the heading keeps the place.
      headingRef.current?.focus()
      return queryClient.invalidateQueries({ queryKey: ["schedule"] })
    },
    onError: (error, _variables, context) => {
      if (!isCurrentMutation(context)) return
      setOutcome({ kind: "error" })
      logError("Failed to link a teacher name", error)
    },
    onSettled: (data, _error, _variables, context) => {
      if (!isCurrentMutation(context)) return
      setPendingScope(null)
      if (data) setOutcome({ kind: "linked", count: data.linked })
    },
  })
  const isLinkPending = link.isPending && pendingScope === ownerScope

  if (names.isError) return <Alert severity="error">{t("teacherLinks.loadError")}</Alert>
  // Nothing to map and no linking under way or done: the page stays as it was.
  // The outcome arrives after the refetch, so the card outlives the last row.
  if (rows.length === 0 && !isLinkPending && outcome === null) return null

  return (
    <SectionCard className="mt-6 gap-3">
      <h2 ref={headingRef} tabIndex={-1} className="text-lg font-semibold text-text-primary">
        {t("teacherLinks.title")}
      </h2>
      <p className="text-sm text-text-secondary">{t("teacherLinks.description")}</p>
      {/* Mounted before it has text, so that the text is announced. */}
      <p
        role="status"
        className={outcome?.kind === "linked" ? "text-sm text-text-primary" : "sr-only"}
      >
        {outcome?.kind === "linked" && t("teacherLinks.linked", { count: outcome.count })}
      </p>
      {outcome?.kind === "error" && <Alert severity="error">{t("teacherLinks.error")}</Alert>}
      {accounts.isError && (
        <Alert severity="error">
          <span className="flex flex-wrap items-center justify-between gap-3">
            <span>{t("schedule:form.teacherAccountsError")}</span>
            <Button
              variant="outline"
              size="sm"
              type="button"
              disabled={accounts.isFetching}
              onClick={() => {
                // The alert leaves while the accounts are asked for again.
                headingRef.current?.focus()
                void accounts.refetch()
              }}
            >
              {t("common:statuses.tryAgain")}
            </Button>
          </span>
        </Alert>
      )}
      <ul className="flex flex-col divide-y divide-border-subtle">
        {rows.map((row) => {
          const chosenId = chosen[row.teacher]
          const selectedId = chosenId && accountIds.has(chosenId) ? chosenId : ""
          return (
            <li key={row.teacher} className="flex flex-wrap items-center gap-3 py-3">
              {/* A row of its own on a phone, where the list beside it left no room. */}
              <div className="w-full min-w-0 sm:w-auto sm:flex-1">
                <p className="break-words text-sm font-medium text-text-primary">{row.teacher}</p>
                <p className="break-words text-xs text-text-secondary">
                  {[t("teacherLinks.lessons", { count: row.lessons }), row.groups.join(", ")]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <select
                aria-label={t("teacherLinks.accountFor", { name: row.teacher })}
                value={selectedId}
                onChange={(event) => {
                  const { value } = event.target
                  setChosen((current) => ({ ...current, [row.teacher]: value }))
                }}
                className="min-h-11 max-w-full rounded-lg border border-border-subtle bg-surface px-3 text-sm text-text-primary transition-colors focus:border-border-focus focus:outline-none input-focus-glow"
              >
                <option value="">{t("teacherLinks.choose")}</option>
                {(accounts.data ?? []).map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.full_name ? `${account.full_name} (${account.email})` : account.email}
                  </option>
                ))}
              </select>
              <Button
                variant="outline"
                size="sm"
                type="button"
                aria-label={t("teacherLinks.linkName", { name: row.teacher })}
                disabled={!selectedId || isLinkPending}
                onClick={() => link.mutate({ teacher: row.teacher, teacher_id: selectedId })}
              >
                {t("teacherLinks.link")}
              </Button>
            </li>
          )
        })}
      </ul>
    </SectionCard>
  )
}
