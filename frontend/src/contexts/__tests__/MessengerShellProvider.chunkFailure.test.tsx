import { act, render, screen } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { expectConsoleWarning } from "@/tests/strictConsole"

const mocks = vi.hoisted(() => ({
  useAuth: vi.fn(),
  getChats: vi.fn(),
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: mocks.useAuth,
}))

vi.mock("@/api/chat", () => ({
  chatApi: {
    getChats: mocks.getChats,
  },
}))

// A deploy that removed the old chunk, or an offline browser, rejects the
// dynamic import of the optional badge component.
vi.mock("../MessengerUnreadProjection", () => {
  throw new Error("Failed to fetch dynamically imported module")
})

import { MessengerShellProvider } from "../MessengerShellProvider"
import { useMessenger } from "../MessengerContextCore"

const Probe = () => {
  const { unreadCount } = useMessenger()
  return <output data-testid="messenger-shell-state" data-unread={String(unreadCount)} />
}

beforeEach(() => {
  vi.useFakeTimers()
  Reflect.deleteProperty(window, "requestIdleCallback")
  Reflect.deleteProperty(window, "cancelIdleCallback")
  mocks.useAuth.mockReturnValue({ isAuth: true })
  mocks.getChats.mockResolvedValue({
    items: [{ unread_count: 2 }],
    has_more: false,
    next_cursor: null,
  })
})

afterEach(() => {
  vi.useRealTimers()
  vi.clearAllMocks()
})

describe("MessengerShellProvider when the badge chunk cannot load", () => {
  it("hides the badge and keeps the application mounted", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      await expectConsoleWarning(/WidgetErrorBoundary/, async () => {
        render(
          <QueryClientProvider
            client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
          >
            <MessengerShellProvider>
              <Probe />
            </MessengerShellProvider>
          </QueryClientProvider>
        )

        await act(async () => {
          await vi.advanceTimersByTimeAsync(1_500)
        })
        await act(async () => {
          await vi.dynamicImportSettled()
          await vi.runAllTimersAsync()
        })
      })

      expect(screen.getByTestId("messenger-shell-state")).toHaveAttribute("data-unread", "0")
    } finally {
      consoleError.mockRestore()
    }
  })
})
