type _MockedModuleType1 = typeof import("react")
import { act, render, screen } from "@testing-library/react"
import type { HTMLAttributes, ReactNode } from "react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const reactSubscriptions = vi.hoisted(() => ({
  callbacks: [] as Array<(onStoreChange: () => void) => () => void>,
}))

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<_MockedModuleType1>()
  return {
    ...actual,
    useSyncExternalStore: <Snapshot,>(
      subscribe: (onStoreChange: () => void) => () => void,
      getSnapshot: () => Snapshot,
      getServerSnapshot?: () => Snapshot
    ): Snapshot => {
      reactSubscriptions.callbacks.push(subscribe)
      return actual.useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)
    },
  }
})

const state = vi.hoisted(() => ({ online: true }))
// `resolvedLocation` is undefined until the router has resolved the first
// location of the document, and names the page being left while a route change
// renders the next one. `null` models a render outside any RouterProvider.
type RouterLocation = { pathname: string }
const routerState = vi.hoisted(() => ({
  router: null as {
    state: { location: RouterLocation; resolvedLocation: RouterLocation | undefined }
  } | null,
}))
const routerAt = (pathname: string, resolvedPathname?: string) => ({
  state: {
    location: { pathname },
    resolvedLocation: resolvedPathname === undefined ? undefined : { pathname: resolvedPathname },
  },
})
const media = vi.hoisted(() => ({ reducedMotion: false }))
const translation = vi.hoisted(() => ({
  useTranslation: vi.fn(() => ({ t: (key: string) => key })),
}))

vi.mock("framer-motion", () => {
  const serializeMotionValue = (value: unknown): string | undefined => {
    if (value === undefined) return undefined
    return typeof value === "string" ? value : JSON.stringify(value)
  }

  type MotionDivProps = HTMLAttributes<HTMLDivElement> & {
    children?: ReactNode
    initial?: unknown
    animate?: unknown
    exit?: unknown
    transition?: unknown
    variants?: unknown
  }

  const MotionDiv = ({
    children,
    initial,
    animate,
    exit,
    transition,
    variants: _variants,
    ...props
  }: MotionDivProps) => (
    <div
      {...props}
      data-motion-initial={serializeMotionValue(initial)}
      data-motion-animate={serializeMotionValue(animate)}
      data-motion-exit={serializeMotionValue(exit)}
      data-motion-transition={serializeMotionValue(transition)}
    >
      {children}
    </div>
  )

  return {
    AnimatePresence: ({ children }: { children?: ReactNode }) => <>{children}</>,
    m: { div: MotionDiv },
  }
})
vi.mock("@/hooks/useOnlineStatus", () => ({ useOnlineStatus: () => state.online }))
vi.mock("@tanstack/react-router", () => ({ useRouter: () => routerState.router }))
vi.mock("@/hooks/useMediaQuery", () => ({
  default: (query: string) =>
    query === "(prefers-reduced-motion: reduce)" ? media.reducedMotion : false,
}))
vi.mock("react-i18next", () => ({ useTranslation: translation.useTranslation }))

import Layout from "@/components/Layout"

describe("Layout", () => {
  beforeEach(() => {
    state.online = true
    routerState.router = routerAt("/dashboard")
    media.reducedMotion = false
    reactSubscriptions.callbacks.length = 0
    delete window.__APP_HYDRATED
    translation.useTranslation.mockClear()
  })

  afterEach(() => {
    delete window.__APP_HYDRATED
    vi.unstubAllEnvs()
  })

  it("renders online content without an offline warning", () => {
    const { container } = render(
      <Layout className="custom-layout">
        <span>Page content</span>
      </Layout>
    )

    expect(screen.getByText("Page content")).toBeInTheDocument()
    expect(screen.queryByText("offlineIndicator.offline")).not.toBeInTheDocument()
    expect(container.firstElementChild).toHaveClass("custom-layout")
    expect(translation.useTranslation).toHaveBeenCalledWith("system")
  })

  it("returns a no-op hydration unsubscriber when window is unavailable", () => {
    const { unmount } = render(<Layout>SSR-safe page</Layout>)
    const subscribe = reactSubscriptions.callbacks.at(-1)
    if (!subscribe) throw new Error("Layout did not register its hydration subscription")

    const onStoreChange = vi.fn()
    const addEventListener = vi.spyOn(window, "addEventListener")
    const removeEventListener = vi.spyOn(window, "removeEventListener")
    addEventListener.mockClear()
    removeEventListener.mockClear()

    try {
      // Invoke the captured store subscription without window while ReactDOM
      // remains mounted in jsdom, so only the SSR-safe subscription path runs.
      vi.stubGlobal("window", undefined)
      const unsubscribe = subscribe(onStoreChange)

      expect(unsubscribe).toBeTypeOf("function")
      unsubscribe()
      expect(onStoreChange).not.toHaveBeenCalled()
      expect(addEventListener).not.toHaveBeenCalled()
      expect(removeEventListener).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
      addEventListener.mockRestore()
      removeEventListener.mockRestore()
      unmount()
    }
  })

  it("announces an offline connection", () => {
    state.online = false
    render(<Layout>Offline page</Layout>)

    expect(screen.getByText("offlineIndicator.offline")).toBeInTheDocument()
  })

  it("keeps the server-rendered shell visible in the Lighthouse preview", () => {
    vi.stubEnv("VITE_LHCI", "true")

    render(
      <Layout>
        <span>Audit content</span>
      </Layout>
    )

    expect(screen.getByText("Audit content")).toBeInTheDocument()
  })

  it("uses the composed entrance for client route mounts after hydration", () => {
    window.__APP_HYDRATED = true
    routerState.router = routerAt("/news", "/dashboard")
    const route = (name: string) => <Layout key={name}>{name} content</Layout>
    const { container, rerender } = render(route("News"))

    const firstRouteShell = container.firstElementChild
    expect(firstRouteShell).toHaveAttribute("data-motion-initial", "hidden")
    expect(firstRouteShell).toHaveAttribute("data-motion-animate", "visible")
    expect(firstRouteShell).toHaveAttribute("data-motion-exit", "exit")

    rerender(route("Events"))
    const nextRouteShell = container.firstElementChild
    expect(nextRouteShell).toHaveAttribute("data-motion-initial", "hidden")
    expect(nextRouteShell).toHaveAttribute("data-motion-animate", "visible")
    expect(nextRouteShell).toHaveAttribute("data-motion-exit", "exit")
    expect(nextRouteShell).toHaveClass(
      "box-border",
      "min-h-screen",
      "w-full",
      "bg-page",
      "text-text-primary"
    )
  })

  it("keeps SSR and first hydration visible when the sentinel is already published", async () => {
    window.__APP_HYDRATED = true
    // A server-rendered route is resolved before React hydrates it.
    routerState.router = routerAt("/news", "/news")
    const serverMarkup = renderToString(<Layout>Hydrated route</Layout>)

    expect(serverMarkup).toContain('data-motion-initial="false"')
    expect(serverMarkup).toContain("Hydrated route")

    const container = document.createElement("div")
    container.innerHTML = serverMarkup
    document.body.append(container)
    const recoverableErrors: unknown[] = []
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    let root: ReturnType<typeof hydrateRoot> | undefined

    try {
      await act(async () => {
        root = hydrateRoot(container, <Layout>Hydrated route</Layout>, {
          onRecoverableError: (error) => recoverableErrors.push(error),
        })
      })

      expect(recoverableErrors).toEqual([])
      expect(consoleError).not.toHaveBeenCalled()
      // Publishing hydration re-renders the shell, but the first page of the
      // document still has no entrance to run.
      expect(container.querySelector("[data-scroll-root]")).toHaveAttribute(
        "data-motion-initial",
        "false"
      )
      expect(container.querySelector("[data-scroll-root]")).toHaveAttribute(
        "data-motion-animate",
        "visible"
      )
    } finally {
      if (root) {
        await act(async () => {
          root?.unmount()
        })
      }
      container.remove()
      consoleError.mockRestore()
    }
  })

  it("keeps the first route visible when it mounts on the client after hydration", () => {
    // `ssr: false` and `data-only` routes render their page after hydration,
    // before the router has resolved the first location.
    window.__APP_HYDRATED = true
    routerState.router = routerAt("/activity")
    const { container, rerender } = render(<Layout>Activity</Layout>)
    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")

    // The decision belongs to the mount: a later navigation does not turn the
    // already visible page into an entrance.
    routerState.router = routerAt("/events", "/activity")
    rerender(<Layout>Activity</Layout>)
    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")
    expect(container.firstElementChild).toHaveAttribute("data-motion-animate", "visible")
  })

  it("keeps the first route visible when its page mounts after the location resolved", () => {
    // A page that suspends mounts only after the router has resolved the
    // document's first location; nothing was left behind for it to replace.
    window.__APP_HYDRATED = true
    routerState.router = routerAt("/activity", "/activity")

    const { container } = render(<Layout>Activity</Layout>)

    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")
  })

  it("skips the route entrance when the user prefers reduced motion", () => {
    window.__APP_HYDRATED = true
    routerState.router = routerAt("/events", "/dashboard")
    media.reducedMotion = true

    const { container } = render(<Layout>Events</Layout>)

    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")
  })

  it("treats a shell rendered outside a router as a first mount", () => {
    window.__APP_HYDRATED = true
    routerState.router = null

    const { container } = render(<Layout>Story</Layout>)

    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")
  })

  it("disables the entrance animation for Lighthouse audits", () => {
    vi.stubEnv("VITE_LHCI", "true")
    window.__APP_HYDRATED = true
    routerState.router = routerAt("/events", "/dashboard")
    const { container } = render(<Layout>Audit shell</Layout>)

    expect(container.firstElementChild).toHaveAttribute("data-motion-initial", "false")
  })

  it("announces the complete offline banner motion contract", () => {
    state.online = false
    render(<Layout>Offline content</Layout>)
    const banner = screen.getByTestId("offline-banner")

    expect(banner).toHaveAttribute("data-motion-initial", '{"height":0,"opacity":0}')
    expect(banner).toHaveAttribute("data-motion-animate", '{"height":"auto","opacity":1}')
    expect(banner).toHaveAttribute("data-motion-exit", '{"height":0,"opacity":0}')
    expect(banner).not.toHaveAttribute("data-motion-transition")
  })

  it("disables offline banner entrance and exit motion under prefers-reduced-motion", () => {
    state.online = false
    media.reducedMotion = true
    render(<Layout>Offline reduced motion</Layout>)
    const banner = screen.getByTestId("offline-banner")

    expect(banner).toHaveAttribute("data-motion-initial", "false")
    expect(banner).toHaveAttribute("data-motion-animate", '{"height":"auto","opacity":1}')
    expect(banner).toHaveAttribute("data-motion-exit", '{"opacity":0}')
    expect(banner).toHaveAttribute("data-motion-transition", '{"duration":0}')
  })
})
