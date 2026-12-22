import { act } from "@testing-library/react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, describe, expect, it, vi } from "vitest"

import { useAuthStore } from "@/stores/useAuthStore"
import { useAnonymousReadMode } from "../news"

function ReadModeProbe() {
  const { anonymous } = useAnonymousReadMode()
  return <output>{anonymous ? "anonymous" : "request-scoped"}</output>
}

afterEach(() => {
  useAuthStore.setState(useAuthStore.getInitialState(), true)
  document.body.replaceChildren()
})

describe("anonymous read mode across server rendering and hydration", () => {
  it("stays request-scoped until hydrated, even when auth settled signed out before", async () => {
    useAuthStore.setState({ user: null, loading: false })
    const container = document.createElement("div")
    container.innerHTML = renderToString(<ReadModeProbe />)
    document.body.append(container)
    expect(container).toHaveTextContent("request-scoped")

    const onRecoverableError = vi.fn()
    const root = await act(async () =>
      hydrateRoot(container, <ReadModeProbe />, { onRecoverableError })
    )

    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(container).toHaveTextContent("anonymous")
    act(() => root.unmount())
  })
})
