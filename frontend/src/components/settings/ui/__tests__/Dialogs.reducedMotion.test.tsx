import { createElement, type ReactNode } from "react"
import { render } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

const motionState = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }))

vi.mock("framer-motion", () => ({
  m: {
    div: (props: Record<string, unknown>) => {
      motionState.calls.push(props)
      const {
        children,
        initial: _initial,
        animate: _animate,
        exit: _exit,
        transition: _transition,
        ...domProps
      } = props
      return createElement("div", domProps, children as ReactNode)
    },
  },
}))
vi.mock("@/hooks/useFocusTrap", () => ({ default: () => ({ current: null }) }))

import { Dialog } from "@/components/settings/ui/Dialogs"
import { mockReducedMotionMatchMedia } from "@/tests/helpers/matchMedia"

/** The backdrop and the panel of the most recent render, in document order. */
function renderedLayers() {
  const [backdrop, panel] = motionState.calls.slice(-2)
  return { backdrop, panel }
}

describe("settings Dialog reduced motion", () => {
  afterEach(() => {
    vi.restoreAllMocks()
    motionState.calls.length = 0
  })

  it("skips the entrance and exit movement when the user prefers reduced motion", () => {
    mockReducedMotionMatchMedia()

    render(
      <Dialog open onClose={vi.fn()}>
        Body
      </Dialog>
    )

    const { backdrop, panel } = renderedLayers()
    for (const layer of [backdrop, panel]) {
      expect(layer.initial).toBe(false)
      expect(layer.exit).toBeUndefined()
      expect(layer.transition).toEqual({ duration: 0 })
    }
  })

  it("animates the entrance and exit when motion is not reduced", () => {
    render(
      <Dialog open onClose={vi.fn()}>
        Body
      </Dialog>
    )

    const { backdrop, panel } = renderedLayers()
    for (const layer of [backdrop, panel]) {
      expect(layer.initial).toMatchObject({ opacity: 0 })
      expect(layer.exit).toMatchObject({ opacity: 0 })
      expect(layer.transition).toBeUndefined()
    }
  })
})
