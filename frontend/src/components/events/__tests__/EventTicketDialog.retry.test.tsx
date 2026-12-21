import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { AxiosError, AxiosHeaders } from "axios"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

const { getTicket } = vi.hoisted(() => ({ getTicket: vi.fn() }))
vi.mock("@/api/generated/sdk.gen", () => ({
  getMyEventTicketApiV1EventsEventIdTicketGet: (...args: unknown[]) => getTicket(...args),
}))

import { EventTicketDialog } from "@/components/events/EventTicketDialog"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"

const EVENT_ID = "4b1f6a52-0000-4000-8000-000000000001"

const ticketResponse = {
  status: 200,
  data: {
    event_id: EVENT_ID,
    qr_token: "ticket-window-one",
    short_code: "7K3QP-M9XW2",
    refresh_at: "2030-01-15T10:05:00Z",
  },
}

function createServiceUnavailableError(): AxiosError {
  const headers = new AxiosHeaders()
  return new AxiosError("Service Unavailable", "503", { headers }, null, {
    status: 503,
    statusText: "Service Unavailable",
    headers,
    config: { headers },
    data: { detail: "Service unavailable" },
  })
}

describe("EventTicketDialog manual retry", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    getTicket.mockReset()
    useAuthStore.setState({
      user: { ...testUser, id: "attendee-1", full_name: "Attendee Example" },
      loading: false,
    })
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
    useAuthStore.setState({ user: null, loading: true })
  })

  it("refetches the ticket immediately on clicking Try again without waiting for polling", async () => {
    getTicket
      .mockRejectedValueOnce(createServiceUnavailableError())
      .mockResolvedValueOnce(ticketResponse)

    const client = new QueryClient()
    render(
      <QueryClientProvider client={client}>
        <EventTicketDialog open onClose={vi.fn()} eventId={EVENT_ID} eventTitle="Open lecture" />
      </QueryClientProvider>
    )

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load your ticket.")
    expect(getTicket).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole("button", { name: "Try again" }))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(0)
    })

    expect(getTicket).toHaveBeenCalledTimes(2)
    expect(screen.getByText("7K3QP-M9XW2")).toBeInTheDocument()
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })
})
