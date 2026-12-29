import {
  createContext,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react"
import { fetchCampusTimezone } from "@/api/hooks/campusConfig"

const CampusTimezoneContext = createContext<string | null>(null)

export function CampusTimezoneProvider({
  children,
  timeZone,
}: {
  children: ReactNode
  timeZone: string | null
}) {
  // The zone fetched on the client while the loader supplied none. It is cleared
  // whenever the loader value changes, so a zone from an earlier period never
  // shows once the loader's value goes away again.
  const [refreshedTimeZone, setRefreshedTimeZone] = useState<string | null>(null)

  const effectiveTimeZone = timeZone ?? refreshedTimeZone

  useEffect(() => {
    setRefreshedTimeZone(null)
    if (timeZone !== null) return

    let active = true

    // A failed refresh leaves the zone unset, which is the state the effect just set.
    void fetchCampusTimezone()
      .then((refreshedValue) => {
        if (active) setRefreshedTimeZone(refreshedValue)
      })
      .catch(() => undefined)

    return () => {
      active = false
    }
  }, [timeZone])

  return (
    <CampusTimezoneContext.Provider value={effectiveTimeZone}>
      {children}
    </CampusTimezoneContext.Provider>
  )
}

/** Returns the server-configured campus zone, or null while it is unavailable. */
export function useCampusTimezone(): string | null {
  return useContext(CampusTimezoneContext)
}

// The browser zone is read per render; there is no change event to subscribe to.
const subscribeToBrowserTimezone = () => () => undefined
const getBrowserTimezone = (): string | null => {
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone
  return !timeZone || timeZone === "Etc/Unknown" ? null : timeZone
}
const getServerBrowserTimezone = (): string | null => null

/**
 * The zone absolute dates and times are displayed in: the campus zone, or,
 * while it is unavailable, the browser's own zone. The server and the
 * hydrating render cannot know the browser zone, so they get null (callers
 * render no date) instead of the host zone, and the first browser render after
 * hydration switches to the browser zone.
 */
export function useCampusDisplayTimezone(): string | null {
  const campusTimeZone = useCampusTimezone()
  const browserTimeZone = useSyncExternalStore(
    subscribeToBrowserTimezone,
    getBrowserTimezone,
    getServerBrowserTimezone
  )
  return campusTimeZone ?? browserTimeZone
}
