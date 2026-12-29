import { type FormEvent } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { HttpResponse, http } from "msw"
import { I18nextProvider } from "react-i18next"
import { afterEach, describe, expect, it, vi } from "vitest"

type NotificationsApiModule = typeof import("@/api/notifications")

vi.mock("@/api/notifications", async () => {
  const actual = await vi.importActual<NotificationsApiModule>("@/api/notifications")
  return { ...actual, announcePlatformRelease: vi.fn(actual.announcePlatformRelease) }
})

import { announcePlatformRelease } from "@/api/notifications"
import enAdmin from "@/i18n/locales/en/admin.json"
import { createLazyI18n } from "@/tests/helpers/lazyI18n"
import { server } from "@/tests/mocks/server"
import { ReleaseAnnouncementCard } from "../ReleaseAnnouncementCard"

const RELEASES_ENDPOINT = "*/api/v1/push/admin/releases"

function createAxiosErrorWithDetail(status: number, data: unknown): AxiosError {
  const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
  return new AxiosError("Request failed", "ERR_BAD_REQUEST", config, undefined, {
    data,
    status,
    statusText: "Error",
    headers: {},
    config,
  })
}

const activeClients: QueryClient[] = []

afterEach(() => {
  vi.mocked(announcePlatformRelease).mockClear()
  for (const client of activeClients.splice(0)) {
    client.clear()
  }
})

function renderCard(onWrapperSubmit?: (event: FormEvent<HTMLDivElement>) => void) {
  const instance = createLazyI18n({ admin: enAdmin })
  const client = new QueryClient()
  activeClients.push(client)
  render(
    <I18nextProvider i18n={instance}>
      <QueryClientProvider client={client}>
        <div onSubmit={onWrapperSubmit}>
          <ReleaseAnnouncementCard />
        </div>
      </QueryClientProvider>
    </I18nextProvider>
  )
  return { user: userEvent.setup() }
}

describe("ReleaseAnnouncementCard edge behavior", () => {
  it("loads the admin namespace lazily and renders the release heading, form label, and description", () => {
    renderCard()

    expect(
      screen.getByRole("heading", { level: 2, name: enAdmin.notifications.release.title })
    ).toBeInTheDocument()
    expect(
      screen.getByRole("form", { name: enAdmin.notifications.release.title })
    ).toBeInTheDocument()
    expect(screen.getByText(enAdmin.notifications.release.description)).toBeInTheDocument()
  })

  it("prevents native browser form submission on both invalid and valid submissions", async () => {
    server.use(
      http.post(RELEASES_ENDPOINT, () =>
        HttpResponse.json({ version: "1.5.0", created: 4, already_announced: false })
      )
    )
    const preventedStates: boolean[] = []
    const { user } = renderCard((event) => {
      preventedStates.push(event.defaultPrevented)
    })

    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))
    expect(preventedStates).toEqual([true])
    expect(screen.getByText(enAdmin.notifications.release.invalidVersion)).toBeInTheDocument()

    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.5.0")
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Version 1.5.0 announced to 4 users."
    )
    expect(preventedStates).toEqual([true, true])
  })

  it("clears previous submission feedback when Russian release notes are edited", async () => {
    server.use(
      http.post(RELEASES_ENDPOINT, () =>
        HttpResponse.json({ version: "1.6.0", created: 8, already_announced: false })
      )
    )
    const { user } = renderCard()

    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.6.0")
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Version 1.6.0 announced to 8 users."
    )

    await user.type(
      screen.getByLabelText(enAdmin.notifications.release.notesRuLabel),
      "Обновления безопасности"
    )
    expect(screen.queryByRole("status")).not.toBeInTheDocument()
  })

  it("clears previous submission feedback when English release notes are edited", async () => {
    server.use(
      http.post(RELEASES_ENDPOINT, () =>
        HttpResponse.json(
          { detail: { error: "forbidden", message: "Admins only" } },
          { status: 403 }
        )
      )
    )
    const { user } = renderCard()

    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.6.1")
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Admins only")

    await user.type(
      screen.getByLabelText(enAdmin.notifications.release.notesEnLabel),
      "Security fixes"
    )
    expect(screen.queryByRole("alert")).not.toBeInTheDocument()
  })

  it("falls back to the generic error when an Axios error has a null detail field", async () => {
    vi.mocked(announcePlatformRelease).mockRejectedValueOnce(
      createAxiosErrorWithDetail(500, { detail: null })
    )
    const { user } = renderCard()

    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.7.0")
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))

    expect(await screen.findByRole("alert")).toHaveTextContent(enAdmin.notifications.release.error)
  })

  it("ignores non-object callable detail values even when they expose a message property", async () => {
    const callableDetail = Object.assign(() => undefined, {
      message: "Internal callable detail message",
    })
    vi.mocked(announcePlatformRelease).mockRejectedValueOnce(
      createAxiosErrorWithDetail(400, { detail: callableDetail })
    )
    const { user } = renderCard()

    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.7.1")
    await user.click(screen.getByRole("button", { name: enAdmin.notifications.release.submit }))

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent(enAdmin.notifications.release.error)
    expect(alert).not.toHaveTextContent("Internal callable detail message")
  })

  it("disables submission while a release broadcast is in flight and falls back when error detail is an empty string", async () => {
    let resolveRelease!: (value: {
      version: string
      created: number
      already_announced: boolean
    }) => void
    vi.mocked(announcePlatformRelease)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRelease = resolve
          })
      )
      .mockRejectedValueOnce(createAxiosErrorWithDetail(400, { detail: "" }))

    const { user } = renderCard()
    const versionInput = screen.getByLabelText(enAdmin.notifications.release.versionLabel)
    const submitButton = screen.getByRole("button", {
      name: enAdmin.notifications.release.submit,
    })

    await user.type(versionInput, "1.8.0")
    await user.click(submitButton)

    expect(submitButton).toBeDisabled()
    expect(announcePlatformRelease).toHaveBeenCalledTimes(1)
    await user.click(submitButton)
    expect(announcePlatformRelease).toHaveBeenCalledTimes(1)

    resolveRelease({ version: "1.8.0", created: 10, already_announced: false })
    expect(await screen.findByRole("status")).toHaveTextContent(
      "Version 1.8.0 announced to 10 users."
    )
    expect(submitButton).toBeEnabled()

    await user.clear(versionInput)
    await user.type(versionInput, "1.8.1")
    await user.click(submitButton)
    expect(await screen.findByRole("alert")).toHaveTextContent(enAdmin.notifications.release.error)
  })

  it("ignores a duplicate synchronous form submit before React flushes pending state", async () => {
    let resolveResponse!: () => void
    const responsePending = new Promise<void>((resolve) => {
      resolveResponse = resolve
    })
    server.use(
      http.post(RELEASES_ENDPOINT, async () => {
        await responsePending
        return HttpResponse.json({ version: "1.9.0", created: 6, already_announced: false })
      })
    )

    const { user } = renderCard()
    await user.type(screen.getByLabelText(enAdmin.notifications.release.versionLabel), "1.9.0")

    const form = screen.getByRole("form", { name: enAdmin.notifications.release.title })
    act(() => {
      fireEvent.submit(form)
      fireEvent.submit(form)
    })

    try {
      await waitFor(() => {
        expect(announcePlatformRelease).toHaveBeenCalled()
      })
      expect(announcePlatformRelease).toHaveBeenCalledTimes(1)
    } finally {
      resolveResponse()
    }

    expect(await screen.findByRole("status")).toHaveTextContent(
      "Version 1.9.0 announced to 6 users."
    )
  })
})
