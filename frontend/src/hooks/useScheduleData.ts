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
import {
  type Lesson,
  scheduleQueryKey,
  getTimeStr,
  monthDayNumbers,
} from "@/components/schedule/scheduleUtils"
import { detectConflicts } from "@/utils/scheduleConflicts"
import {
  calendarDateParity,
  calendarWeekStart,
  offsetWeekStart,
  weekStartParity,
} from "@/utils/scheduleUtils"
import { useScheduleConfig } from "./useScheduleConfig"
import { useScheduleTime } from "./useScheduleTime"
import { useScheduleClock } from "./useScheduleClock"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { getCampusClockParts, getCampusToday } from "@/utils/campusTimezone"
import { useWeekOffset } from "@/stores/scheduleUIStore"
import { getConfirmedUserId } from "@/stores/authIdentity"
import { getQueryCacheIdentity } from "@/app/queryClient"
import {
  captureSessionEpoch,
  getSessionEpoch,
  hasStaleBrowserSessionBinding,
  isCurrentBrowserSession,
} from "@/stores/sessionEpoch"
import { useAuthStore } from "@/stores/useAuthStore"

type Parity = "odd" | "even"

/**
 * The person's own parity: chosen by hand for every week (`weekStart` null), or
 * that of a date picked in the mini-calendar, for the week of that date only.
 */
type ParityChoice = { parity: Parity; weekStart: number | null }

const parityInWeek = (choice: ParityChoice | null, weekStart: number) =>
  choice && (choice.weekStart ?? weekStart) === weekStart ? choice.parity : null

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
  const visibleUser = isHydrated && (anonymous || isIdentityUnconfirmed) ? null : user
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
  const weekOffset = useWeekOffset()
  const campusToday = getCampusToday(nowTick, timeZone)
  const realWeekStart = calendarWeekStart(campusToday)
  const shownWeekStart = offsetWeekStart(campusToday, weekOffset)
  const automaticParity = timeZone ? weekStartParity(shownWeekStart) : null
  const [parityChoice, setParityChoice] = useState<ParityChoice | null>(null)
  const currentParity = parityInWeek(parityChoice, shownWeekStart) ?? automaticParity
  // Even choosing the current value is an explicit choice, not automatic mode.
  const setCurrentParity = useCallback<Dispatch<SetStateAction<Parity>>>(
    (next) => {
      setParityChoice((previous) => {
        const effectivePrevious = parityInWeek(previous, shownWeekStart) ?? automaticParity ?? "odd"
        const parity = typeof next === "function" ? next(effectivePrevious) : next
        return { parity, weekStart: null }
      })
    },
    [automaticParity, setParityChoice, shownWeekStart]
  )
  const showDateParity = useCallback(
    (date: Date) => {
      setParityChoice({
        parity: calendarDateParity(date.getFullYear(), date.getMonth(), date.getDate()),
        weekStart: calendarWeekStart(date),
      })
    },
    [setParityChoice]
  )

  // ── Config (i18n weekdays + lesson types) ──────────
  const config = useScheduleConfig()
  const { weekdayBackend, normalizeLessons } = config

  // ── TanStack Query: Groups ─────────────────────────
  // Factory shared with the /schedule SSR loader
  // (frontend/src/api/hooks/schedule.ts). queryKey shape preserved
  // so cache entries hydrate cleanly across SSR → client.
  const groupsOptions = scheduleGroupsQueryOptions(anonymous, translation.language)
  const groupsQueryKey = groupsOptions.queryKey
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
  const scheduleGroupKey = useMemo(
    () =>
      activeGroupId == null
        ? null
        : anonymous
          ? anonymousScheduleQueryKey(activeGroupId)
          : scheduleQueryKey(activeGroupId),
    [activeGroupId, anonymous]
  )
  const scheduleKey = useMemo(
    () => (scheduleGroupKey ? ([...scheduleGroupKey, translation.language] as const) : null),
    [scheduleGroupKey, translation.language]
  )
  const scheduleOptions = pageScheduleQueryOptions(activeGroupId, anonymous, translation.language)
  const scheduleQuery = useQuery({
    ...scheduleOptions,
    queryFn: (context) => runScopedQuery(() => scheduleOptions.queryFn(context)),
    placeholderData: () => {
      if (!scheduleGroupKey) return undefined
      let latestData: Lesson[] | undefined
      let latestUpdatedAt = -Infinity
      for (const query of queryClient.getQueryCache().findAll({ queryKey: scheduleGroupKey })) {
        if (query.state.data !== undefined && query.state.dataUpdatedAt > latestUpdatedAt) {
          latestUpdatedAt = query.state.dataUpdatedAt
          latestData = query.state.data as Lesson[]
        }
      }
      return latestData
    },
  })
  const { isPlaceholderData } = scheduleQuery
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

  // ── Today's real campus state vs shown-week marks (offset 0 only) ──
  const campusClock = getCampusClockParts(nowTick, timeZone)
  const todayIdx = campusClock === null ? -1 : campusClock.weekday - 1
  const hasRealToday = todayIdx >= 0 && todayIdx < weekdayBackend.length
  const shownTodayIdx = weekOffset === 0 ? todayIdx : -1
  const hasToday = weekOffset === 0 && hasRealToday

  const todayLessons = useMemo(() => {
    if (!hasRealToday) return []
    const today = weekdayBackend.at(todayIdx)!
    const todayParity = parityInWeek(parityChoice, realWeekStart) ?? weekStartParity(realWeekStart)
    return groupSchedule
      .filter((l) => l.weekday === today && (l.parity === "both" || l.parity === todayParity))
      .sort((a, b) => getTimeStr(a).localeCompare(getTimeStr(b)))
  }, [groupSchedule, hasRealToday, parityChoice, todayIdx, realWeekStart, weekdayBackend])

  const time = useScheduleTime(todayLessons, hasRealToday, nowTick)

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
      // Backend weekdays start on Monday, `Date#getDay` counts from Sunday.
      const jsDayOfWeekday = new Map(
        weekdayBackend.map((weekday, i): [string, number] => [weekday, (i + 1) % 7])
      )
      if (!timeZone) {
        const lessonJsDays = new Set(
          filteredSchedule.map((lesson) => jsDayOfWeekday.get(lesson.weekday))
        )
        return new Set(
          monthDayNumbers(year, monthIdx).filter((day) =>
            lessonJsDays.has(new Date(year, monthIdx, day).getDay())
          )
        )
      }
      const lessonJsDaysFor = (parity: Parity) =>
        new Set(
          groupSchedule
            .filter((lesson) => lesson.parity === "both" || lesson.parity === parity)
            .map((lesson) => jsDayOfWeekday.get(lesson.weekday))
        )
      const daysByParity = {
        odd: lessonJsDaysFor("odd"),
        even: lessonJsDaysFor("even"),
      }
      return new Set(
        monthDayNumbers(year, monthIdx).filter((day) =>
          daysByParity[calendarDateParity(year, monthIdx, day)].has(
            new Date(year, monthIdx, day).getDay()
          )
        )
      )
    },
    [filteredSchedule, groupSchedule, timeZone, weekdayBackend]
  )

  // ── Optimistic updates ─────────────────────────────
  const captureScheduleReceipt = useCallback(():
    Pick<ScheduleUpdateReceipt, "isCurrent" | "invalidate"> | undefined => {
    if (!scheduleGroupKey || !scheduleKey) return undefined
    if (isHydrated && localEpoch !== getSessionEpoch()) return undefined
    const ownsSession = !isHydrated
      ? () => true
      : anonymous
        ? () => localEpoch === getSessionEpoch()
        : captureSessionEpoch()
    const scope = scheduleQueryScope
    const revision = scope?.revision()
    if (!isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner)) return undefined
    if (scope && revision !== undefined && !scope.isCurrent(revision)) return undefined
    return {
      isCurrent: () =>
        ownsSession() && Boolean(scope && revision !== undefined && scope.isCurrent(revision)),
      invalidate: async () => {
        if (!ownsSession() || !isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner)) {
          return
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: scheduleGroupKey }),
          queryClient.invalidateQueries({ queryKey: OWN_LESSONS_QUERY_KEY }),
        ])
      },
    }
  }, [
    scheduleGroupKey,
    scheduleKey,
    queryClient,
    scheduleQueryScope,
    isHydrated,
    anonymous,
    confirmedOwner,
    localEpoch,
  ])

  const applyScheduleUpdate = useCallback(
    (updater: (prev: Lesson[]) => Lesson[]): ScheduleUpdateReceipt | undefined => {
      // Kept lessons of another language are on screen: this key holds nothing to edit yet.
      if (isPlaceholderData) return undefined
      const receipt = captureScheduleReceipt()
      if (!receipt) return undefined
      const schedule = queryClient.setQueryData<Lesson[]>(scheduleKey!, (prev) => {
        const base = Array.isArray(prev) ? [...prev] : []
        return normalizeLessons(updater(base))
      })
      if (!schedule) return undefined

      return {
        schedule,
        ...receipt,
      }
    },
    [isPlaceholderData, captureScheduleReceipt, scheduleKey, queryClient, normalizeLessons]
  )

  const refresh = useCallback(() => {
    if (
      (isHydrated && localEpoch !== getSessionEpoch()) ||
      !isCurrentScheduleIdentity(isHydrated, anonymous, confirmedOwner) ||
      (scheduleQueryScope && !scheduleQueryScope.isCurrent(scheduleQueryScope.revision()))
    ) {
      return
    }
    queryClient.invalidateQueries({ queryKey: groupsQueryKey })
    if (scheduleGroupKey) {
      queryClient.invalidateQueries({ queryKey: scheduleGroupKey })
      // A teacher finds the same lessons in search, through a query of its own.
      queryClient.invalidateQueries({ queryKey: OWN_LESSONS_QUERY_KEY })
    }
  }, [
    queryClient,
    groupsQueryKey,
    scheduleGroupKey,
    scheduleQueryScope,
    isHydrated,
    anonymous,
    confirmedOwner,
    localEpoch,
  ])

  // True while the schedule on screen is the signed-in student's own group. Any
  // other group (a teacher's or an admin's pick to browse, or the first group a
  // student with no valid group falls back to) says nothing about their day.
  const isOwnGroupSelected =
    visibleUser?.role === "student" &&
    Boolean(visibleUser.group_id) &&
    activeGroupId === visibleUser.group_id

  const isScheduleSettled =
    scheduleQuery.isSuccess && scheduleQuery.fetchStatus === "idle" && !isPlaceholderData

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
    showDateParity,
    schedule: filteredSchedule,
    rawSchedule: groupSchedule,
    isLoading: groupsQuery.isLoading || scheduleQuery.isLoading,
    isIdentityUnconfirmed,
    isPrivateIdentityUnavailable,
    error: groupsQuery.error ?? scheduleQuery.error ?? null,
    refresh,
    applyScheduleUpdate,
    captureScheduleReceipt,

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
    toLessonTypeId: config.toLessonTypeId,

    // Time/State (from useScheduleTime)
    todayIdx: shownTodayIdx,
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
