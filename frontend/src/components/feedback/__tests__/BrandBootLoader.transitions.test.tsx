import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { APP_HYDRATED_EVENT } from "@/app/hydration"
import { BrandBootLoader } from "../BrandBootLoader"

describe("BrandBootLoader exit transitions", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    delete window.__APP_HYDRATED
    window.__UE_SELECTED_LANG__ = "en"
  })

  afterEach(() => {
    delete window.__APP_HYDRATED
    delete window.__UE_SELECTED_LANG__
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("keeps the exiting loader mounted when a descendant fires an opacity transition end", () => {
    render(<BrandBootLoader />)

    const loader = screen.getByRole("status", { name: "Loading" })
    const statusText = screen.getByText("Loading")

    act(() => {
      window.dispatchEvent(new Event(APP_HYDRATED_EVENT))
    })

    expect(loader).toBeInTheDocument()
    expect(loader).toHaveAttribute("data-state", "exiting")

    fireEvent.transitionEnd(statusText, { propertyName: "opacity" })

    expect(loader).toBeInTheDocument()
    expect(loader).toHaveAttribute("data-state", "exiting")
  })

  it("unmounts only when the loader itself completes an opacity transition", () => {
    render(<BrandBootLoader />)

    const loader = screen.getByRole("status", { name: "Loading" })

    act(() => {
      window.dispatchEvent(new Event(APP_HYDRATED_EVENT))
    })

    fireEvent.transitionEnd(loader, { propertyName: "transform" })

    expect(loader).toBeInTheDocument()
    expect(loader).toHaveAttribute("data-state", "exiting")

    fireEvent.transitionEnd(loader, { propertyName: "opacity" })

    expect(loader).not.toBeInTheDocument()
  })
})
