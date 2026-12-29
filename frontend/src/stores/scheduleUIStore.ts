/**
 * Schedule UI Store
 *
 * Manages schedule display preferences and UI state.
 * Persists view preferences to localStorage.
 */

import { create } from "zustand"
import { devtools, persist } from "zustand/middleware"
import { useShallow } from "zustand/react/shallow"
import { isValidWeekOffset } from "@/utils/scheduleUtils"

interface ScheduleUIState {
  /** Current week offset from today (0 = current week) */
  weekOffset: number

  /** Hidden weekday indices (0 = Monday, 5 = Saturday) */
  hiddenWeekdays: number[]

  /** Whether to show past lessons */
  showPastLessons: boolean

  /** Whether to use compact card layout */
  compactMode: boolean

  /** Set week offset */
  setWeekOffset: (offset: number) => void

  /** Navigate to next week */
  nextWeek: () => void

  /** Navigate to previous week */
  previousWeek: () => void

  /** Reset to current week */
  goToCurrentWeek: () => void

  /** Toggle weekday visibility */
  toggleWeekday: (day: number) => void

  /** Toggle past lessons visibility */
  togglePastLessons: () => void

  /** Toggle compact mode */
  toggleCompactMode: () => void

  /** Reset all preferences to defaults */
  resetPreferences: () => void
}

const DEFAULT_STATE = {
  weekOffset: 0,
  hiddenWeekdays: [] as number[],
  showPastLessons: true,
  compactMode: false,
}

export const useScheduleUIStore = create<ScheduleUIState>()(
  devtools(
    persist(
      (set, get) => ({
        ...DEFAULT_STATE,

        setWeekOffset: (offset) => {
          if (!isValidWeekOffset(offset)) return
          set({ weekOffset: offset }, false, "setWeekOffset")
        },

        nextWeek: () => {
          const next = get().weekOffset + 1
          if (!isValidWeekOffset(next)) return
          set({ weekOffset: next }, false, "nextWeek")
        },

        previousWeek: () => {
          const next = get().weekOffset - 1
          if (!isValidWeekOffset(next)) return
          set({ weekOffset: next }, false, "previousWeek")
        },

        goToCurrentWeek: () => set({ weekOffset: 0 }, false, "goToCurrentWeek"),

        toggleWeekday: (day) =>
          set(
            (state) => ({
              hiddenWeekdays: state.hiddenWeekdays.includes(day)
                ? state.hiddenWeekdays.filter((d) => d !== day)
                : [...state.hiddenWeekdays, day],
            }),
            false,
            "toggleWeekday"
          ),

        togglePastLessons: () =>
          set((state) => ({ showPastLessons: !state.showPastLessons }), false, "togglePastLessons"),

        toggleCompactMode: () =>
          set((state) => ({ compactMode: !state.compactMode }), false, "toggleCompactMode"),

        resetPreferences: () => set({ ...DEFAULT_STATE }, false, "resetPreferences"),
      }),
      {
        name: "schedule-ui-preferences",
        partialize: (state) => ({
          hiddenWeekdays: state.hiddenWeekdays,
          showPastLessons: state.showPastLessons,
          compactMode: state.compactMode,
        }),
      }
    ),
    { name: "ScheduleUIStore" }
  )
)

/** Selector hooks for optimized re-renders */
export const useWeekOffset = () => useScheduleUIStore((state) => state.weekOffset)

export const useHiddenWeekdays = () => useScheduleUIStore((state) => state.hiddenWeekdays)

export const useScheduleDisplayPreferences = () =>
  useScheduleUIStore(
    useShallow((state) => ({
      showPastLessons: state.showPastLessons,
      compactMode: state.compactMode,
    }))
  )

// PERF: extract selector to module scope — inline closures cause useShallow identity issues
const actionsSelector = (state: ScheduleUIState) => ({
  setWeekOffset: state.setWeekOffset,
  nextWeek: state.nextWeek,
  previousWeek: state.previousWeek,
  goToCurrentWeek: state.goToCurrentWeek,
  toggleWeekday: state.toggleWeekday,
  togglePastLessons: state.togglePastLessons,
  toggleCompactMode: state.toggleCompactMode,
  resetPreferences: state.resetPreferences,
})

export const useScheduleUIActions = () => useScheduleUIStore(useShallow(actionsSelector))
