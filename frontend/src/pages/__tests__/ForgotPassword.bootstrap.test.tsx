import { afterEach, describe, expect, it, vi } from "vitest"
import {
  AxiosError,
  AxiosHeaders,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { onlineManager } from "@tanstack/react-query"
import ForgotPassword from "@/pages/ForgotPassword"
import client from "@/api/client"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { expectConsoleWarning } from "@/tests/strictConsole"
import { useAuthBootstrapPending } from "@/contexts/AuthBootstrapContext"
import {
  acceptBrowserSessionGeneration,
  getSessionEpoch,
  invalidateSessionEpoch,
} from "@/stores/sessionEpoch"

// Pure synthetic scheduling, no browser, server, cookies from a real user, or network.
const GENERATION = "ecosystem.session.generation.v1"
const originalAdapter = client.defaults.adapter
const originalFetch = globalThis.fetch

afterEach(() => {
  client.defaults.adapter = originalAdapter
  globalThis.fetch = originalFetch
  localStorage.removeItem(GENERATION)
  document.cookie = "csrf_token=; Max-Age=0; path=/"
  onlineManager.setOnline(true)
  vi.unstubAllEnvs()
})

function ObservedForgot() {
  const pending = useAuthBootstrapPending()
  return (
    <>
      <output data-testid="bootstrap-state">{pending ? "pending" : "settled"}</output>
      <ForgotPassword />
    </>
  )
}

async function arrange(options: { offline?: boolean } = {}) {
  onlineManager.setOnline(!options.offline)
  vi.stubEnv("MODE", "production")
  localStorage.clear()
  localStorage.setItem(GENERATION, JSON.stringify({ nonce: "synthetic-owner", hash: null }))
  acceptBrowserSessionGeneration()
  document.cookie = "csrf_token=; Max-Age=0; path=/"

  let releaseProfile: (() => void) | undefined
  let finishCsrf: (() => void) | undefined
  const csrf = new Promise<Response>((resolve) => {
    finishCsrf = () => resolve({ ok: true } as Response)
  })
  const calls = { profile: 0, forgot: 0 }
  globalThis.fetch = vi.fn((input) => {
    if (input !== "/api/v1/auth/csrf-cookie") throw new Error("unexpected fetch")
    return csrf
  }) as typeof fetch
  client.defaults.adapter = vi.fn((config: InternalAxiosRequestConfig) => {
    if (config.method === "get" && config.url === "/users/me") {
      calls.profile += 1
      return new Promise<AxiosResponse>((_resolve, reject) => {
        releaseProfile = () =>
          reject(
            new AxiosError("synthetic unauthorized", "ERR_BAD_REQUEST", config, undefined, {
              config,
              status: 401,
              statusText: "Unauthorized",
              headers: new AxiosHeaders(),
              data: {},
            })
          )
      })
    }
    if (config.method === "post" && config.url === "/password/forgot") {
      calls.forgot += 1
      return Promise.resolve({
        config,
        status: 200,
        statusText: "OK",
        headers: new AxiosHeaders(),
        data: {},
      })
    }
    throw new Error("unexpected adapter request")
  })
  const view = await renderWithRouter({
    ui: ObservedForgot,
    path: "/forgot-password",
    initialPath: "/forgot-password",
    extraRoutes: [{ path: "/login", Component: () => null }],
  })
  if (!options.offline) await waitFor(() => expect(calls.profile).toBe(1))
  const input = document.getElementById("forgot-email-input") as HTMLInputElement
  const button = document.getElementById("forgot-submit-btn") as HTMLButtonElement
  expect(input).toBeTruthy()
  expect(button).toBeTruthy()
  fireEvent.change(input, { target: { value: "fixture@example.com" } })
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
  expect(input.validity.valid).toBe(true)
  expect(screen.getByTestId("bootstrap-state").textContent).toBe("pending")
  return {
    calls,
    view,
    input,
    button,
    releaseProfile: () => {
      if (!releaseProfile) throw new Error("profile not pending")
      releaseProfile()
    },
    finishCsrf: () => {
      if (!finishCsrf) throw new Error("csrf not pending")
      finishCsrf()
    },
  }
}

describe("forgot password waits for the owning bootstrap", () => {
  it("keeps the address editable while an offline bootstrap is paused, then enables submit after reconnection", async () => {
    const fixture = await arrange({ offline: true })
    expect(fixture.calls.profile).toBe(0)
    expect(fixture.input.disabled).toBe(false)
    expect(fixture.button.disabled).toBe(true)
    expect(fixture.button.getAttribute("aria-busy")).toBe("true")
    expect(fixture.view.container.querySelector('a[href="/login"]')).not.toBeNull()
    expect(globalThis.fetch).not.toHaveBeenCalled()
    await act(async () => {
      onlineManager.setOnline(true)
    })
    await waitFor(() => expect(fixture.calls.profile).toBe(1))
    await expectConsoleWarning(
      (args) =>
        args[0] === "profile_cache.cleared" &&
        (args[1] as { reason?: string } | undefined)?.reason === "parse_error",
      async () => {
        await act(async () => {
          fixture.releaseProfile()
        })
      }
    )
    await waitFor(() => expect(fixture.button.disabled).toBe(false))
    expect(fixture.input.value).toBe("fixture@example.com")
    expect(fixture.calls.forgot).toBe(0)
    fixture.view.unmount()
  })

  it("preserves input and blocks all submissions until the pending profile has settled", async () => {
    const fixture = await arrange()
    expect(fixture.input.disabled).toBe(false)
    expect(fixture.button.disabled).toBe(true)
    expect(fixture.button.getAttribute("aria-busy")).toBe("true")
    fireEvent.click(fixture.button)
    const form = fixture.input.closest("form")
    if (!form) throw new Error("missing form")
    fireEvent.submit(form)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(fixture.calls.forgot).toBe(0)
    const epoch = getSessionEpoch()
    await expectConsoleWarning(
      (args) =>
        args[0] === "profile_cache.cleared" &&
        (args[1] as { reason?: string } | undefined)?.reason === "parse_error",
      async () => {
        await act(async () => {
          fixture.releaseProfile()
        })
        await waitFor(() => expect(getSessionEpoch()).toBeGreaterThan(epoch))
      }
    )
    await waitFor(() => expect(screen.getByTestId("bootstrap-state").textContent).toBe("settled"))
    await waitFor(() => expect(fixture.button.disabled).toBe(false))
    expect(fixture.input.value).toBe("fixture@example.com")
    fireEvent.click(fixture.button)
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce())
    await act(async () => {
      fixture.finishCsrf()
    })
    await waitFor(() => expect(fixture.calls.forgot).toBe(1))
    await waitFor(() => expect(document.getElementById("forgot-back-to-login")).not.toBeNull())
    fixture.view.unmount()
  })

  it("still cancels a submit if the session changes after bootstrap", async () => {
    const fixture = await arrange()
    const epoch = getSessionEpoch()
    await expectConsoleWarning(
      (args) =>
        args[0] === "profile_cache.cleared" &&
        (args[1] as { reason?: string } | undefined)?.reason === "parse_error",
      async () => {
        await act(async () => {
          fixture.releaseProfile()
        })
        await waitFor(() => expect(getSessionEpoch()).toBeGreaterThan(epoch))
      }
    )
    await waitFor(() => expect(fixture.button.disabled).toBe(false))
    fireEvent.click(fixture.button)
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledOnce())
    await act(async () => {
      invalidateSessionEpoch()
      fixture.finishCsrf()
    })
    await screen.findByRole("alert")
    expect(fixture.calls.forgot).toBe(0)
    fixture.view.unmount()
  })
})
