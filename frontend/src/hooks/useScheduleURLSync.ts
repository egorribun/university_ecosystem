import { useCallback, useEffect, useRef } from "react"
import type { Lesson } from "@/components/schedule/scheduleUtils"
import { useCampusTimezone } from "@/contexts/CampusTimezoneContext"
import { useURLState } from "@/hooks/useURLState"
import { useScheduleUIStore } from "@/stores/scheduleUIStore"
import { getCampusToday } from "@/utils/campusTimezone"
import { isValidWeekOffset } from "@/utils/scheduleUtils"

const INTEGER_WEEK_PATTERN = /^-?\d+$/

function parseUrlWeek(raw: string, today: Date): number {
  if (!INTEGER_WEEK_PATTERN.test(raw)) return 0
  const parsed = Number(raw)
  return parsed !== 0 && isValidWeekOffset(parsed, today) ? parsed : 0
}

/**
 * Keeps the shareable week offset in the URL and the display store aligned.
 * The URL is authoritative on mount; afterwards only the side that changed
 * drives the other side. This prevents a stale counterpart from undoing a
 * user change while its router update is still pending.
 *
 * `?lesson=` (as the search dialog links it) hands the named lesson to
 * `onLessonRequest` once `lessons` contains it, then leaves the URL. Pass
 * `onLessonMissing` only while `lessons` is the whole, current schedule that
 * would hold the lesson: it is then told that the link leads nowhere.
 *
 * `?group=` names the timetable that holds the lesson. It is selected first;
 * `lessons` is read only once that group is the selected one. The link is
 * applied once: a viewer who then picks another group leaves it behind.
 */
export interface LinkedGroupSelection {
  selected: string | null
  /** Every group there is; empty until they are loaded. */
  groups: readonly { id: string }[]
  select: (groupId: string) => void
  /** The selected group's lessons are whole and current. */
  isSettled: boolean
  onMissing: () => void
}

export function useScheduleURLSync(
  lessons?: readonly Lesson[],
  onLessonRequest?: (lesson: Lesson) => void,
  onLessonMissing?: () => void,
  groupSelection?: LinkedGroupSelection
): void {
  const { params, setParam, setParams } = useURLState<{
    w?: number
    lesson?: string
    group?: string
  }>()
  const timeZone = useCampusTimezone()
  const urlWeek = params.w !== undefined ? String(params.w) : ""

  const weekOffset = useScheduleUIStore((state) => state.weekOffset)
  const setWeekOffset = useScheduleUIStore((state) => state.setWeekOffset)

  const linkedGroup = params.group
  const isGroupSelected = !linkedGroup || linkedGroup === groupSelection?.selected
  const isGroupKnown = groupSelection?.groups.some((group) => group.id === linkedGroup)
  const isGroupUnknown = !isGroupSelected && !isGroupKnown && Boolean(groupSelection?.groups.length)
  const select = groupSelection?.select
  // Both parameters leave together: the group only serves to find the lesson.
  const leaveURL = useCallback(() => {
    if (linkedGroup) setParams({ lesson: undefined, group: undefined })
    else setParam("lesson", undefined)
  }, [linkedGroup, setParam, setParams])

  // The link whose group has been on screen: another group after that is the
  // viewer's own pick, which the link must not undo.
  const shownLinkRef = useRef<string | null>(null)
  const link = linkedGroup ? `${linkedGroup}/${params.lesson}` : null
  useEffect(() => {
    // Without a linked group there is no link, and the group counts as selected.
    if (isGroupSelected) shownLinkRef.current = link
    else if (shownLinkRef.current === link) leaveURL()
    else if (isGroupKnown) select?.(linkedGroup!)
  }, [link, linkedGroup, isGroupSelected, isGroupKnown, select, leaveURL])

  // A link to a group alone is done once the group is shown.
  const isGroupDone = Boolean(linkedGroup) && !params.lesson && (isGroupSelected || isGroupUnknown)
  useEffect(() => {
    if (isGroupDone) setParam("group", undefined)
  }, [isGroupDone, setParam])

  const requestedLesson = isGroupSelected
    ? lessons?.find((lesson) => lesson.id === params.lesson)
    : undefined
  useEffect(() => {
    if (!requestedLesson || !onLessonRequest) return
    onLessonRequest(requestedLesson)
    leaveURL()
  }, [requestedLesson, onLessonRequest, leaveURL])

  let reportMissing = onLessonMissing
  if (linkedGroup) {
    const isAnswered = isGroupUnknown || (isGroupSelected && groupSelection?.isSettled)
    reportMissing = isAnswered ? groupSelection?.onMissing : undefined
  }
  const isLessonMissing = Boolean(params.lesson) && !requestedLesson
  useEffect(() => {
    if (!isLessonMissing || !reportMissing) return
    reportMissing()
    leaveURL()
  }, [isLessonMissing, reportMissing, leaveURL])

  const isInitialSyncRef = useRef(true)
  const lastUrlWeekRef = useRef(urlWeek)
  const lastWeekOffsetRef = useRef(weekOffset)
  const lastTimeZoneRef = useRef(timeZone)

  useEffect(() => {
    if (isInitialSyncRef.current) {
      isInitialSyncRef.current = false
      lastUrlWeekRef.current = urlWeek
      lastWeekOffsetRef.current = weekOffset
      lastTimeZoneRef.current = timeZone

      const initialOffset = parseUrlWeek(urlWeek, getCampusToday(new Date(), timeZone))
      if (initialOffset !== weekOffset) {
        setWeekOffset(initialOffset)
      }
      return
    }

    const urlChanged = urlWeek !== lastUrlWeekRef.current
    const weekOffsetChanged = weekOffset !== lastWeekOffsetRef.current
    const timeZoneChanged = timeZone !== lastTimeZoneRef.current
    lastUrlWeekRef.current = urlWeek
    lastWeekOffsetRef.current = weekOffset
    lastTimeZoneRef.current = timeZone

    if (urlChanged) {
      const next = parseUrlWeek(urlWeek, getCampusToday(new Date(), timeZone))
      if (next !== weekOffset) {
        setWeekOffset(next)
      }
      return
    }

    if (timeZoneChanged && !isValidWeekOffset(weekOffset, getCampusToday(new Date(), timeZone))) {
      setWeekOffset(0)
      return
    }

    if (weekOffsetChanged) {
      const expected: number | "" = weekOffset === 0 ? "" : weekOffset
      const expectedURL = String(expected)
      if (expectedURL !== urlWeek) {
        setParam("w", expected)
      }
    }
  }, [urlWeek, weekOffset, setWeekOffset, setParam, timeZone])
}
