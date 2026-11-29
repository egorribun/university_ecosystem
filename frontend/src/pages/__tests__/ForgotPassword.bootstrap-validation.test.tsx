import { useLayoutEffect, useRef, useState } from "react"
import { afterEach, expect, it, vi } from "vitest"
import { AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import type * as ValibotResolvers from "@hookform/resolvers/valibot"
import { act, fireEvent, waitFor } from "@testing-library/react"
import {
  AuthBootstrapContext,
  CommittedAuthBootstrapContext,
} from "@/contexts/AuthBootstrapContext"
import { renderWithRouter } from "@/tests/helpers/renderWithRouter"
import { useAuthStore } from "@/stores/useAuthStore"
import { testUser } from "@/tests/mocks/handlers"
import ForgotPassword from "@/pages/ForgotPassword"
import client from "@/api/client"

const validation = vi.hoisted(() => ({ wait: null as Promise<void> | null, started: false }))
vi.mock("@hookform/resolvers/valibot", async (importOriginal) => {
  const original = (await importOriginal()) as typeof ValibotResolvers
  return {
    ...original,
    valibotResolver: (...args: Parameters<typeof original.valibotResolver>) => {
      const resolver = original.valibotResolver(...args)
      return async (...call: Parameters<typeof resolver>) => {
        if (validation.wait) {
          validation.started = true
          await validation.wait
        }
        return resolver(...call)
      }
    },
  }
})

const originalAdapter = client.defaults.adapter
const originalFetch = globalThis.fetch
let changePending: (value: boolean) => void = () => {
  throw new Error("not mounted")
}
function ControlledBootstrap() {
  const [pending, setPending] = useState(false)
  const committed = useRef({ pending: false, active: true })
  useLayoutEffect(() => {
    const current = committed.current
    current.pending = pending
    current.active = true
    changePending = setPending
    return () => {
      current.active = false
    }
  }, [pending])
  return (
    <AuthBootstrapContext.Provider value={pending}>
      <CommittedAuthBootstrapContext.Provider value={committed}>
        <ForgotPassword />
      </CommittedAuthBootstrapContext.Provider>
    </AuthBootstrapContext.Provider>
  )
}

afterEach(() => {
  client.defaults.adapter = originalAdapter
  globalThis.fetch = originalFetch
  validation.wait = null
  validation.started = false
  useAuthStore.setState({ user: null })
  vi.unstubAllEnvs()
})

async function beginValidation() {
  vi.stubEnv("MODE", "production")
  useAuthStore.setState({ user: null, loading: false, pendingMfa: null, authOperation: false })
  localStorage.clear()
  document.cookie = "csrf_token=; Max-Age=0; path=/"
  globalThis.fetch = vi.fn(async () => ({ ok: true }) as Response) as typeof fetch
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => {
    if (config.url !== "/password/forgot") throw new Error("unexpected adapter request")
    return { config, status: 200, statusText: "OK", headers: new AxiosHeaders(), data: {} }
  })
  client.defaults.adapter = adapter
  const view = await renderWithRouter({
    ui: ControlledBootstrap,
    path: "/forgot-password",
    initialPath: "/forgot-password",
    authProvider: false,
  })
  const input = document.getElementById("forgot-email-input") as HTMLInputElement
  const button = document.getElementById("forgot-submit-btn") as HTMLButtonElement
  fireEvent.change(input, { target: { value: "fixture@example.com" } })
  await waitFor(() => expect(button.disabled).toBe(false))
  let release: () => void = () => {
    throw new Error("no gate")
  }
  validation.wait = new Promise<void>((resolve) => {
    release = resolve
  })
  fireEvent.click(button)
  await waitFor(() => expect(validation.started).toBe(true))
  return { view, button, release, adapter }
}

async function finishValidation(release: () => void) {
  await act(async () => {
    release()
    await Promise.resolve()
    await Promise.resolve()
  })
}

it("does not dispatch when a committed bootstrap starts during async validation", async () => {
  const fixture = await beginValidation()
  await act(async () => {
    changePending(true)
  })
  expect(fixture.button.disabled).toBe(true)
  await finishValidation(fixture.release)
  await waitFor(() => expect(fixture.button.getAttribute("aria-busy")).toBe("true"))
  expect(fixture.adapter).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
  fixture.view.unmount()
})

it("does not dispatch when a different authenticated owner commits during async validation", async () => {
  const fixture = await beginValidation()
  await act(async () => {
    useAuthStore.setState({ user: testUser })
  })
  await finishValidation(fixture.release)
  expect(fixture.adapter).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
  fixture.view.unmount()
})

it("does not dispatch after its owning bootstrap provider unmounts during async validation", async () => {
  const fixture = await beginValidation()
  fixture.view.unmount()
  await finishValidation(fixture.release)
  expect(fixture.adapter).not.toHaveBeenCalled()
  expect(globalThis.fetch).not.toHaveBeenCalled()
})
