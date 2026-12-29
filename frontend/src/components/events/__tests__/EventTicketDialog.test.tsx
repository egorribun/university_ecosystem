import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { AxiosError, AxiosHeaders } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"
import type { UserState } from "@/types/Auth"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "ru" } }),
}))
// The global setup renders no QR; expose the encoded value instead.
vi.mock("qrcode.react", () => ({
  QRCodeSVG: ({
    value,
    "aria-hidden": ariaHidden,
    className,
  }: {
    value: string
    "aria-hidden"?: boolean | "true" | "false"
    className?: string
  }) => (
    <svg data-testid="qr-code" data-value={value} aria-hidden={ariaHidden} className={className} />
  ),
}))
const { getTicket } = vi.hoisted(() => ({ getTicket: vi.fn() }))
vi.mock("@/api/generated/sdk.gen", () => ({
  getMyEventTicketApiV1EventsEventIdTicketGet: (...args: unknown[]) => getTicket(...args),
}))

import { EventTicketDialog } from "@/components/events/EventTicketDialog"
import { eventTicketRefreshDelay, isMissingEventTicket } from "@/api/hooks/eventTicket"

const EVENT_ID = "4b1f6a52-0000-4000-8000-000000000001"

const ticket = (overrides: Record<string, unknown> = {}) => ({
  status: 200,
  data: {
    event_id: EVENT_ID,
    qr_token: "ticket-window-one",
    short_code: "7K3QP-M9XW2",
    refresh_at: "2030-01-15T10:05:00Z",
    ...overrides,
  },
})

const httpError = (status: number) => {
  const headers = new AxiosHeaders()
  return new AxiosError("failed", String(status), { headers }, null, {
    status,
    statusText: "",
    headers,
    config: { headers },
    data: { detail: "failed" },
  })
}

const renderDialog = (props: Partial<Parameters<typeof EventTicketDialog>[0]> = {}) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onClose = vi.fn()
  const view = render(
    <QueryClientProvider client={client}>
      <EventTicketDialog
        open
        onClose={onClose}
        eventId={EVENT_ID}
        eventTitle="Open lecture"
        {...props}
      />
    </QueryClientProvider>
  )
  return { ...view, client, onClose }
}

describe("EventTicketDialog", () => {
  beforeEach(() => {
    getTicket.mockReset()
    useAuthStore.setState({ user: { id: "attendee-1" } as UserState, loading: false })
  })

  afterEach(() => {
    cleanup()
    useAuthStore.setState({ user: null, loading: true })
  })

  it("shows the QR code and the manual entry code for the attendee's own ticket", async () => {
    getTicket.mockResolvedValue(ticket())
    const { client } = renderDialog()

    const dialog = screen.getByRole("dialog", { name: "events:ticket.title" })
    expect(dialog).toHaveAccessibleDescription("events:ticket.description")
    expect(screen.getByRole("status")).toHaveTextContent("events:ticket.loading")

    const qr = await screen.findByRole("img", { name: "events:ticket.qrLabel" })
    expect(screen.getByTestId("qr-code")).toHaveAttribute("data-value", "ticket-window-one")
    expect(screen.getByTestId("qr-code")).toHaveAttribute("aria-hidden", "true")
    expect(qr).toContainElement(screen.getByTestId("qr-code"))
    expect(screen.getByText("events:ticket.codeLabel").tagName).toBe("DT")
    const code = screen.getByText("7K3QP-M9XW2")
    expect(code.tagName).toBe("DD")
    expect(code).toHaveAttribute("translate", "no")
    expect(screen.getByText("Open lecture")).toBeInTheDocument()
    expect(screen.getByText("events:ticket.refreshHint")).toBeInTheDocument()

    expect(getTicket).toHaveBeenCalledWith(
      expect.objectContaining({
        path: { event_id: EVENT_ID },
        headers: { "Cache-Control": "no-store" },
        throwOnError: true,
      })
    )
    const [query] = client.getQueryCache().findAll({ queryKey: ["events", "ticket"] })
    // Private, short-lived: never persisted and dropped once unobserved.
    expect(query?.meta).toEqual({ persist: false })
    expect(query?.gcTime).toBe(0)
  })

  it("renders a new QR when the token window rolls over", async () => {
    getTicket
      .mockResolvedValueOnce(ticket())
      .mockResolvedValueOnce(
        ticket({ qr_token: "ticket-window-two", refresh_at: "2030-01-15T10:10:00Z" })
      )
    const { client } = renderDialog()
    await screen.findByRole("img", { name: "events:ticket.qrLabel" })
    expect(screen.getByTestId("qr-code")).toHaveAttribute("data-value", "ticket-window-one")

    await client.refetchQueries({ queryKey: ["events", "ticket"] })

    await waitFor(() =>
      expect(screen.getByTestId("qr-code")).toHaveAttribute("data-value", "ticket-window-two")
    )
    expect(screen.getByText("7K3QP-M9XW2")).toBeInTheDocument()
  })

  it("explains a missing registration without offering a retry", async () => {
    getTicket.mockRejectedValue(httpError(404))
    renderDialog()

    expect(await screen.findByRole("alert")).toHaveTextContent("events:ticket.notRegistered")
    expect(screen.queryByRole("button", { name: "common:statuses.tryAgain" })).toBeNull()
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("lets the attendee retry a failed load", async () => {
    const user = userEvent.setup()
    getTicket.mockRejectedValueOnce(httpError(503)).mockResolvedValueOnce(ticket())
    renderDialog()

    expect(await screen.findByRole("alert")).toHaveTextContent("events:ticket.loadFailed")
    await user.click(screen.getByRole("button", { name: "common:statuses.tryAgain" }))

    expect(await screen.findByText("7K3QP-M9XW2")).toBeInTheDocument()
    expect(getTicket).toHaveBeenCalledTimes(2)
  })

  it.each([
    ["a malformed code", { short_code: "7k3qp-m9xw2" }],
    ["an empty token", { qr_token: "" }],
    ["another event's ticket", { event_id: "4b1f6a52-0000-4000-8000-000000000002" }],
    ["a non-ISO refresh time", { refresh_at: "soon" }],
  ])("rejects %s from the server", async (_name, overrides) => {
    getTicket.mockResolvedValue(ticket(overrides))
    renderDialog()

    expect(await screen.findByRole("alert")).toHaveTextContent("events:ticket.loadFailed")
    expect(screen.queryByRole("img")).not.toBeInTheDocument()
  })

  it("does not request a ticket without a confirmed account or while closed", () => {
    useAuthStore.setState({ user: null, loading: false })
    const signedOut = renderDialog()
    expect(screen.getByRole("status")).toBeInTheDocument()
    signedOut.unmount()

    useAuthStore.setState({ user: { id: "attendee-1" } as UserState, loading: false })
    renderDialog({ open: false })
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()
    expect(getTicket).not.toHaveBeenCalled()
  })

  it("closes from the Done button", async () => {
    const user = userEvent.setup()
    getTicket.mockResolvedValue(ticket())
    const { onClose } = renderDialog()

    await user.click(screen.getByRole("button", { name: "common:buttons.done" }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it("sizes the loading skeleton and QR code to fit narrow dialogs", async () => {
    let resolveTicket!: (value: ReturnType<typeof ticket>) => void
    getTicket.mockReturnValueOnce(
      new Promise<ReturnType<typeof ticket>>((resolve) => {
        resolveTicket = resolve
      })
    )
    renderDialog()

    const status = screen.getByRole("status")
    expect(status).toHaveClass("w-full")
    const skeleton = status.querySelector('[aria-hidden="true"]')
    expect(skeleton).not.toBeNull()
    expect(skeleton).toHaveClass("aspect-square", "w-full", "max-w-64")
    expect(skeleton).not.toHaveClass("w-64")
    expect(skeleton).not.toHaveClass("h-64")

    await act(async () => {
      resolveTicket(ticket())
    })

    const qr = await screen.findByRole("img", { name: "events:ticket.qrLabel" })
    expect(qr).toHaveClass("max-w-full")
    expect(screen.getByTestId("qr-code")).toHaveClass("block", "h-auto", "max-w-full")
  })
})

describe("event ticket refresh timing", () => {
  const now = Date.parse("2030-01-15T10:00:00Z")

  it("refetches just after the server's token window ends", () => {
    expect(eventTicketRefreshDelay("2030-01-15T10:03:00Z", now)).toBe(181_000)
  })

  it("bounds the delay for past, distant and unreadable refresh times", () => {
    expect(eventTicketRefreshDelay("2030-01-15T09:59:00Z", now)).toBe(5_000)
    expect(eventTicketRefreshDelay("2030-01-15T11:00:00Z", now)).toBe(300_000)
    expect(eventTicketRefreshDelay("not a date", now)).toBe(5_000)
    expect(eventTicketRefreshDelay(undefined, now)).toBe(5_000)
  })

  it("treats only a 404 as a missing registration", () => {
    expect(isMissingEventTicket(httpError(404))).toBe(true)
    expect(isMissingEventTicket(httpError(500))).toBe(false)
    expect(isMissingEventTicket(new Error("offline"))).toBe(false)
    // A request that got no answer says nothing about the registration.
    expect(isMissingEventTicket(new AxiosError("Network Error"))).toBe(false)
  })
})
