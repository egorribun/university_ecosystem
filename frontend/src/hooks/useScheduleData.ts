/**
 * useScheduleData — Orchestrator hook for the Schedule page.
 * Split into useScheduleConfig (i18n config) + useScheduleTime (ticker).
 *
 * Public API is UNCHANGED — all consumers still import `useScheduleData`
 * and destructure the same fields.
 */
import {
  useState,
  useEffect,
  useEffectEvent,
  useMemo,
  useCallback,
  type Dispatch,
  type SetStateAction,
} from "react"
import { CancelledError, useQuery, useQueryClient } from "@tanstack/react-query"
import { useHydrated } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { OWN_LESSONS_QUERY_KEY } from "@/api/hooks/teacherSchedule"
import {
  anonymousScheduleQueryKey,
  pageScheduleQueryOptions,
  scheduleGroupsQueryOptions,
} from "@/api/hooks/schedule"
import { useAuth } from "@/contexts/AuthContext"
import { useAnonymousReadMode } from "@/api/hooks/news"
import { type Lesson, scheduleQueryKey, getTimeStr } from "@/components/schedule/scheduleUtils"
import { detectConflicts } from "@/utils/scheduleConflicts"
import { nowParity } from "@/utils/scheduleUtils"
import { getDatabaseLazily, type ScheduleDoc } from "@/db/lazy"
import { useScheduleConfig } from "./useScheduleConfig"
import { useScheduleTime } from "./useScheduleTime"
import { useScheduleClock } from "./useScheduleClock"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusClockParts } from "@/utils/campusTimezone"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { getQueryCacheIdentity } from "@/app/queryClient"
import {
  captureSessionEpoch,
  getSessionEpoch,
  hasStaleBrowserSessionBinding,
  isCurrentBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

export type ScheduleUpdateReceipt = {
  schedule: Lesson[]
  isCurrent: () => boolean
  invalidate: () => Promise<void>
}

type ScheduleQueryScope = {
  queryHash: string
  revision: () => number
  activate: () => void
  deactivate: () => void
  recordAuthoritativeUpdate: () => void
  isCurrent: (revision: number) => boolean
}

function isCurrentAnonymousScheduleIdentity(): boolean {
  const state = useAuthStore.getState()
  return hasStaleBrowserSessionBinding() || (!state.loading && getConfirmedUserId(state) === null)
}

function isCurrentScheduleIdentity(
  isHydrated: boolean,
  anonymous: boolean,
  owner: string | null
): boolean {
  return (
    !isHydrated ||
    (anonymous
      ? isCurrentAnonymousScheduleIdentity()
      : owner !== null && isCurrentBrowserSession() && getQueryCacheIdentity() === owner)
  )
}

export function useScheduleData() {
  const { user, loading: authLoading } = useAuth()
  const { anonymous } = useAnonymousReadMode()
  const isHydrated = useHydrated()
  const { i18n: translation } = useTranslation()
  const queryClient = useQueryClient()
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null)
  const [initialGroupSelected, setInitialGroupSelected] = useState(false)
  const confirmedOwner = getConfirmedUserId({ user, loading: Boolean(authLoading) })
  // Router hydration and anonymous-mode hydration have separate snapshots.
  // Retire the old selection as soon as a signed-out identity has settled.
  const selectionIdentity =
    anonymous || (isHydrated && !authLoading && user === null)
      ? "anonymous"
      : confirmedOwner === null
        ? null
        : `owner:${confirmedOwner}`
  const [selectionScope, setSelectionScope] = useState(selectionIdentity)
  if (selectionIdentity !== null && selectionIdentity !== selectionScope) {
    setSelectionScope(selectionIdentity)
    setSelectedGroup(null)
    setInitialGroupSelected(false)
  }
  const isIdentityUnconfirmed =
    isHydrated &&
    !anonymous &&
    ((confirmedOwner === null && (Boolean(authLoading) || user !== null)) ||
      (confirmedOwner !== null && getQueryCacheIdentity() !== confirmedOwner))
  const isPrivateIdentityUnavailable =
    isHydrated && user !== null && (anonymous || confirmedOwner === null)
  const visibleUser =
    isHydrated && (anonymous || confirmedOwner === null || isIdentityUnconfirmed) ? null : user
  const localEpoch = getSessionEpoch()
  const runScopedQuery = async <T>(fetchData: () => Promise<T>): Promise<T> => {
    if (!isHydrated) return fetchData()
    const ownsSession = anonymous ? () => localEpoch === getSessionEpoch() : captureSessionEpoch()
    const isCurrent = () =>
      ownsSession() && isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner)
    if (!isCurrent()) throw new CancelledError({ silent: true })
    const data = await fetchData()
    if (!isCurrent()) throw new CancelledError({ silent: true })
    return data
  }
  const nowTick = useScheduleClock()
  const timeZone = useCampusTimezone()
  const automaticParity = timeZone ? nowParity(nowTick, timeZone) : null
  const [parityOverride, setParityOverride] = useState<"odd" | "even" | null>(null)
  const currentParity = parityOverride ?? automaticParity
  // Even choosing the current value is an explicit choice, not automatic mode.
  const setCurrentParity = useCallback<Dispatch<SetStateAction<"odd" | "even">>>(
    (next) => {
      setParityOverride((previous) => {
        const effectivePrevious = previous ?? automaticParity ?? "odd"
        return typeof next === "function" ? next(effectivePrevious) : next
      })
    },
    [automaticParity]
  )

  // ── Config (i18n weekdays + lesson types) ──────────
  const config = useScheduleConfig()
  const { weekdayBackend, normalizeLessons } = config

  // ── TanStack Query: Groups ─────────────────────────
  // Factory shared with the /schedule SSR loader
  // (frontend/src/api/hooks/schedule.ts). queryKey shape preserved
  // so cache entries hydrate cleanly across SSR → client.
  const groupsOptions = scheduleGroupsQueryOptions(anonymous, translation.language)
  const groupsQuery = useQuery({
    ...groupsOptions,
    queryFn: (context) => runScopedQuery(() => groupsOptions.queryFn(context)),
    enabled: !isIdentityUnconfirmed,
  })
  const groups = useMemo(
    () => (isIdentityUnconfirmed ? [] : (groupsQuery.data ?? [])),
    [groupsQuery.data, isIdentityUnconfirmed]
  )
  const defaultGroup = useMemo(() => {
    if (groups.length === 0) return null
    if (!visibleUser) return anonymous && user !== null ? groups[0]!.id : null
    const userGroupId = visibleUser.role === "student" ? visibleUser.group_id : null
    return userGroupId && groups.some((group) => group.id === userGroupId)
      ? userGroupId
      : groups[0]!.id
  }, [anonymous, user, visibleUser, groups])

  if (
    isHydrated &&
    !isIdentityUnconfirmed &&
    groupsQuery.isSuccess &&
    selectedGroup !== null &&
    !groups.some((group) => group.id === selectedGroup)
  ) {
    setSelectedGroup(null)
    setInitialGroupSelected(false)
  }

  // During SSR and its first hydration render, keep the same unselected tree:
  // request-local schedule data is deliberately not dehydrated to the browser.
  // Once hydrated, select before committing an apparently ready uncached view.
  if (isHydrated && !initialGroupSelected && defaultGroup !== null) {
    setInitialGroupSelected(true)
    setSelectedGroup((previous) => previous ?? defaultGroup)
  }

  // ── TanStack Query: Schedule ───────────────────────
  const activeGroupId = isIdentityUnconfirmed ? null : selectedGroup
  const scheduleKey = useMemo(
    () =>
      activeGroupId == null
        ? null
        : anonymous
          ? anonymousScheduleQueryKey(activeGroupId)
          : scheduleQueryKey(activeGroupId),
    [activeGroupId, anonymous]
  )
  const scheduleOptions = pageScheduleQueryOptions(activeGroupId, anonymous, translation.language)
  const scheduleQuery = useQuery({
    ...scheduleOptions,
    queryFn: (context) => runScopedQuery(() => scheduleOptions.queryFn(context)),
  })
  const scheduleQueryScope = useMemo<ScheduleQueryScope | null>(() => {
    if (!scheduleKey) return null

    const queryHash = queryClient
      .getQueryCache()
      .find({ queryKey: scheduleKey, exact: true })?.queryHash
    if (!queryHash) return null

    let revision = 0
    let active = false
    return {
      queryHash,
      revision: () => revision,
      activate: () => {
        active = true
      },
      deactivate: () => {
        active = false
      },
      recordAuthoritativeUpdate: () => {
        revision += 1
      },
      isCurrent: (expectedRevision: number) =>
        active &&
        revision === expectedRevision &&
        isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner),
    }
  }, [anonymous, confirmedOwner, isHydrated, queryClient, scheduleKey])

  useEffect(() => {
    if (!scheduleQueryScope) return

    scheduleQueryScope.activate()
    const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
      if (
        event.type === "updated" &&
        event.query.queryHash === scheduleQueryScope.queryHash &&
        event.action.type === "success" &&
        !event.action.manual
      ) {
        scheduleQueryScope.recordAuthoritativeUpdate()
      }
    })

    return () => {
      scheduleQueryScope.deactivate()
      unsubscribe()
    }
  }, [queryClient, scheduleQueryScope])

  const groupScheduleRaw = useMemo(
    () => (isIdentityUnconfirmed ? [] : (scheduleQuery.data ?? [])),
    [isIdentityUnconfirmed, scheduleQuery.data]
  )
  const groupSchedule = useMemo(
    () => normalizeLessons(groupScheduleRaw),
    [groupScheduleRaw, normalizeLessons]
  )

  // ── Persist Schedule to RxDB for Offline Access ─────
  useEffect(() => {
    if (!anonymous && activeGroupId && groupScheduleRaw.length > 0) {
      let active = true
      const ownsSession = captureSessionEpoch()
      const scope = scheduleQueryScope
      const revision = scope?.revision()
      getDatabaseLazily()
        .then((db) => {
          if (
            !active ||
            !ownsSession() ||
            !isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner) ||
            (scope && revision !== undefined && !scope.isCurrent(revision))
          )
            return
          const docs: ScheduleDoc[] = groupScheduleRaw.map((lesson: Record<string, unknown>) => ({
            id: String(lesson.id ?? ""),
            group_id: activeGroupId,
            subject:
              typeof lesson.subject === "string"
                ? lesson.subject
                : lesson.subject && typeof lesson.subject === "object" && "name" in lesson.subject
                  ? String((lesson.subject as { name?: unknown }).name ?? "")
                  : String(lesson.subject ?? ""),
            teacher:
              typeof lesson.teacher === "string"
                ? lesson.teacher
                : lesson.teacher && typeof lesson.teacher === "object" && "name" in lesson.teacher
                  ? String((lesson.teacher as { name?: unknown }).name ?? "")
                  : String(lesson.teacher ?? ""),
            room: typeof lesson.room === "string" ? lesson.room : String(lesson.room ?? ""),
            building:
              typeof lesson.building === "string" ? lesson.building : String(lesson.building ?? ""),
            weekday: String(lesson.weekday ?? ""),
            start_time: String(lesson.start_time ?? ""),
            end_time: String(lesson.end_time ?? ""),
            parity: String(lesson.parity ?? "both"),
            lesson_type: String(lesson.lesson_type ?? "lecture"),
            updated_at: new Date().toISOString(),
          }))
          db.schedule.bulkUpsert(docs).catch(() => {})
        })
        .catch(() => {})
      return () => {
        active = false
      }
    }
  }, [activeGroupId, anonymous, confirmedOwner, groupScheduleRaw, isHydrated, scheduleQueryScope])

  // ── Auto-select group based on user role ───────────
  // Dispatch only for an empty selection: a no-op update stays queued and can
  // re-apply the previous account's group after an identity reset.
  const selectDefaultGroup = useEffectEvent((group: string) => {
    if (selectedGroup === null) setSelectedGroup((previous) => previous ?? group)
  })

  useEffect(() => {
    if (isHydrated && defaultGroup !== null) selectDefaultGroup(defaultGroup)
  }, [isHydrated, user, groups, defaultGroup])

  // ── Parity filter ──────────────────────────────────
  // Without the campus zone, automatic parity is unknown; show all weeks until
  // the authoritative zone arrives. An explicit user selection still filters.
  const filteredSchedule = useMemo(
    () =>
      currentParity === null
        ? groupSchedule
        : groupSchedule.filter((l) => l.parity === "both" || l.parity === currentParity),
    [groupSchedule, currentParity]
  )

  // ── Today + time calculations (no-day sentinel -1 when campus zone is unavailable) ─
  const clock = getCampusClockParts(nowTick, timeZone)
  const todayIdx = clock === null ? -1 : clock.weekday - 1
  const hasToday = clock !== null && todayIdx >= 0 && todayIdx < weekdayBackend.length

  const todayLessons = useMemo(() => {
    if (!hasToday) return []
    const today = weekdayBackend.at(todayIdx)!
    return filteredSchedule
      .filter((l) => l.weekday === today)
      .sort((a, b) => getTimeStr(a).localeCompare(getTimeStr(b)))
  }, [filteredSchedule, hasToday, todayIdx, weekdayBackend])

  const time = useScheduleTime(todayLessons, hasToday, nowTick)

  // ── Conflict detection ─────────────────────────────
  const conflictedIds = useMemo(() => {
    if (currentParity !== null) return detectConflicts(filteredSchedule)

    // Rows from different parity weeks do not overlap in the same occurrence.
    const conflicted = new Set<string>()
    for (const parity of ["odd", "even"] as const) {
      const weekRows = groupSchedule.filter(
        (lesson) => lesson.parity === "both" || lesson.parity === parity
      )
      for (const id of detectConflicts(weekRows)) conflicted.add(id)
    }
    return conflicted
  }, [currentParity, filteredSchedule, groupSchedule])

  // ── Lesson days for MiniCalendar ───────────────────
  // The mini-calendar can show any month, so the caller passes the month it displays.
  const lessonDaysForMonth = useCallback(
    (month: Date) => {
      const year = month.getFullYear()
      const monthIdx = month.getMonth()
      const days = new Set<number>()
      const firstDay = new Date(year, monthIdx, 1).getDay()
      const weekdayToOffset = new Map<string, number>()
      for (let i = 0; i < weekdayBackend.length; i++) {
        weekdayToOffset.set(weekdayBackend[i]!, i)
      }
      const daysInMonth = new Date(year, monthIdx + 1, 0).getDate()
      for (const lesson of filteredSchedule) {
        const offset = weekdayToOffset.get(lesson.weekday)
        if (offset === undefined) continue
        const jsDay = (offset + 1) % 7
        const firstOccurrence = 1 + ((jsDay - firstDay + 7) % 7)
        for (let d = firstOccurrence; d <= daysInMonth; d += 7) {
          days.add(d)
        }
      }
      return days
    },
    [filteredSchedule, weekdayBackend]
  )

  // ── Optimistic updates ─────────────────────────────
  const applyScheduleUpdate = useCallback(
    (updater: (prev: Lesson[]) => Lesson[]): ScheduleUpdateReceipt | undefined => {
      if (!scheduleKey || activeGroupId == null) return undefined
      const scope = scheduleQueryScope
      const revision = scope?.revision()
      if (!isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner)) return undefined
      if (scope && revision !== undefined && !scope.isCurrent(revision)) return undefined
      const schedule = queryClient.setQueryData<Lesson[]>(scheduleKey, (prev) => {
        const base = Array.isArray(prev) ? [...prev] : []
        return normalizeLessons(updater(base))
      })
      if (!schedule) return undefined

      return {
        schedule,
        isCurrent: () => Boolean(scope && revision !== undefined && scope.isCurrent(revision)),
        invalidate: () => queryClient.invalidateQueries({ queryKey: scheduleKey, exact: true }),
      }
    },
    [
      scheduleKey,
      activeGroupId,
      queryClient,
      normalizeLessons,
      scheduleQueryScope,
      isHydrated,
      anonymous,
      confirmedOwner,
    ]
  )

  const refresh = useCallback(() => {
    if (
      scheduleKey &&
      isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner) &&
      (!scheduleQueryScope || scheduleQueryScope.isCurrent(scheduleQueryScope.revision()))
    ) {
      queryClient.invalidateQueries({ queryKey: scheduleKey })
      // A teacher finds the same lessons in search, through a query of its own.
      queryClient.invalidateQueries({ queryKey: OWN_LESSONS_QUERY_KEY })
    }
  }, [queryClient, scheduleKey, scheduleQueryScope, isHydrated, anonymous, confirmedOwner])

  // True while the schedule on screen is the signed-in student's own group. Any
  // other group (a teacher's or an admin's pick to browse, or the first group a
  // student with no valid group falls back to) says nothing about their day.
  const isOwnGroupSelected =
    visibleUser?.role === "student" &&
    Boolean(visibleUser.group_id) &&
    activeGroupId === visibleUser.group_id

  const isScheduleSettled = scheduleQuery.isSuccess && scheduleQuery.fetchStatus === "idle"

  // ── Public API (unchanged from pre-refactor) ───────
  return {
    user: visibleUser,
    groups,
    selectedGroup: activeGroupId,
    isOwnGroupSelected,
    // The schedule on screen is the student's own as the server last answered
    // it: only then is a lesson that is not in it really gone.
    isOwnScheduleSettled: isOwnGroupSelected && isScheduleSettled,
    isScheduleSettled,
    setSelectedGroup,
    currentParity,
    setCurrentParity,
    schedule: filteredSchedule,
    rawSchedule: groupSchedule,
    isLoading: groupsQuery.isLoading || scheduleQuery.isLoading,
    isIdentityUnconfirmed,
    isPrivateIdentityUnavailable,
    error: groupsQuery.error ?? scheduleQuery.error ?? null,
    refresh,
    applyScheduleUpdate,

    // Config (from useScheduleConfig)
    weekdayConfigs: config.weekdayConfigs,
    weekdayBackend: config.weekdayBackend,
    weekdayLabels: config.weekdayLabels,
    weekdayShort: config.weekdayShort,
    getDayLabel: config.getDayLabel,
    lessonTypeConfigs: config.lessonTypeConfigs,
    lessonTypeOptions: config.lessonTypeOptions,
    lessonTypeLabels: config.lessonTypeLabels,
    defaultLessonType: config.defaultLessonType,
    getLessonTypeColor: config.getLessonTypeColor,
    toBackendLessonType: config.toBackendLessonType,

    // Time/State (from useScheduleTime)
    todayIdx,
    hasToday,
    nowTick: time.nowTick,
    todayLessons,
    currentLesson: time.currentLesson,
    nextLesson: time.nextLesson,
    conflictedIds,
    lessonDaysForMonth,
    timeLeftText: time.timeLeftText,
    timeLeftShort: time.timeLeftShort,
    currentProgress: time.currentProgress,
  }
}
