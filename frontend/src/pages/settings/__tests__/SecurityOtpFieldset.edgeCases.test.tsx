import { Activity, useLayoutEffect, useRef } from "react"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { hydrateRoot } from "react-dom/client"
import { renderToString } from "react-dom/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { SecurityOtpFieldset } from "../SecurityOtpFieldset"

async function flushMicrotasks() {
  await Promise.resolve()
}

describe("SecurityOtpFieldset edge cases", () => {
  beforeEach(() => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true)
  })

  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it("remembers an already-focused input present during hydration and restores it after a pause", async () => {
    const markup = renderToString(
      <SecurityOtpFieldset identityPending={false}>
        <input aria-label="Digit 1" />
      </SecurityOtpFieldset>
    )
    const container = document.createElement("div")
    container.innerHTML = markup
    document.body.appendChild(container)

    const preHydratedInput = within(container).getByRole("textbox", { name: "Digit 1" })
    preHydratedInput.focus()
    expect(preHydratedInput).toHaveFocus()

    let root: ReturnType<typeof hydrateRoot> | null = null
    try {
      act(() => {
        root = hydrateRoot(
          container,
          <SecurityOtpFieldset identityPending={false}>
            <input aria-label="Digit 1" />
          </SecurityOtpFieldset>
        )
      })

      act(() => {
        preHydratedInput.blur()
        root?.render(
          <SecurityOtpFieldset identityPending={true}>
            <input aria-label="Digit 1" />
          </SecurityOtpFieldset>
        )
      })
      await flushMicrotasks()
      expect(document.body).toHaveFocus()

      act(() => {
        root?.render(
          <SecurityOtpFieldset identityPending={false}>
            <input aria-label="Digit 1" />
          </SecurityOtpFieldset>
        )
      })
      expect(preHydratedInput).toHaveFocus()
    } finally {
      act(() => {
        root?.unmount()
      })
      container.remove()
    }
  })

  it("tracks post-mount focus and preserves it across blur microtasks while the fieldset is disabled", async () => {
    const view = (identityPending: boolean) => (
      <SecurityOtpFieldset identityPending={identityPending}>
        <input aria-label="Digit 1" />
        <input aria-label="Digit 2" />
      </SecurityOtpFieldset>
    )
    const { rerender } = render(view(false))
    const digit2 = screen.getByRole("textbox", { name: "Digit 2" })

    act(() => {
      digit2.focus()
    })
    expect(digit2).toHaveFocus()

    act(() => {
      digit2.blur()
      rerender(view(true))
    })
    await flushMicrotasks()
    expect(document.body).toHaveFocus()

    rerender(view(false))
    expect(digit2).toHaveFocus()
  })

  it("keeps the newly focused digit when moving focus between inputs before a pause", async () => {
    const view = (identityPending: boolean) => (
      <SecurityOtpFieldset identityPending={identityPending}>
        <input aria-label="Digit 1" />
        <input aria-label="Digit 2" />
      </SecurityOtpFieldset>
    )
    const { rerender } = render(view(false))
    const digit1 = screen.getByRole("textbox", { name: "Digit 1" })
    const digit2 = screen.getByRole("textbox", { name: "Digit 2" })

    act(() => {
      digit1.focus()
    })
    act(() => {
      digit2.focus()
    })
    await flushMicrotasks()
    expect(digit2).toHaveFocus()

    act(() => {
      digit2.blur()
      rerender(view(true))
    })
    await flushMicrotasks()

    rerender(view(false))
    expect(digit2).toHaveFocus()
  })

  it("forgets the remembered digit when focus enters and leaves another control during a pause", async () => {
    const view = (identityPending: boolean) => (
      <div>
        <button type="button">Outside action</button>
        <SecurityOtpFieldset identityPending={identityPending}>
          <input aria-label="Digit 1" />
        </SecurityOtpFieldset>
      </div>
    )
    const { rerender } = render(view(false))
    const digit1 = screen.getByRole("textbox", { name: "Digit 1" })
    const outside = screen.getByRole("button", { name: "Outside action" })

    act(() => {
      digit1.focus()
    })
    act(() => {
      digit1.blur()
      rerender(view(true))
    })
    await flushMicrotasks()

    act(() => {
      outside.focus()
      outside.blur()
    })
    expect(document.body).toHaveFocus()

    rerender(view(false))
    expect(document.body).toHaveFocus()
  })

  it.each(["focusin", "pointerdown", "keydown"] as const)(
    "cleans up the %s listener after resuming so a later pause still restores focus",
    async (interaction) => {
      const view = (identityPending: boolean) => (
        <SecurityOtpFieldset identityPending={identityPending}>
          <input aria-label="Digit 1" />
          <input aria-label="Digit 2" />
        </SecurityOtpFieldset>
      )
      const { rerender } = render(view(false))
      const digit1 = screen.getByRole("textbox", { name: "Digit 1" })
      const digit2 = screen.getByRole("textbox", { name: "Digit 2" })

      act(() => {
        digit1.focus()
      })
      act(() => {
        digit1.blur()
        rerender(view(true))
      })
      await flushMicrotasks()
      rerender(view(false))
      expect(digit1).toHaveFocus()

      let targetInput = digit1
      if (interaction === "focusin") {
        targetInput = digit2
        act(() => {
          digit2.focus()
        })
        await flushMicrotasks()
      } else if (interaction === "pointerdown") {
        fireEvent.pointerDown(digit1)
      } else {
        fireEvent.keyDown(digit1, { key: "5" })
      }

      act(() => {
        targetInput.blur()
        rerender(view(true))
      })
      await flushMicrotasks()
      expect(document.body).toHaveFocus()

      rerender(view(false))
      expect(targetInput).toHaveFocus()
    }
  )

  it("does not steal focus when another element takes focus during the resume layout phase", async () => {
    function FocusStealingSibling({ identityPending }: { identityPending: boolean }) {
      const buttonRef = useRef<HTMLButtonElement | null>(null)
      const wasPendingRef = useRef(false)
      useLayoutEffect(() => {
        if (identityPending) {
          wasPendingRef.current = true
          return
        }
        if (wasPendingRef.current) {
          wasPendingRef.current = false
          buttonRef.current?.focus()
        }
      }, [identityPending])
      return (
        <button ref={buttonRef} type="button">
          Resume target
        </button>
      )
    }

    const view = (identityPending: boolean) => (
      <div>
        <FocusStealingSibling identityPending={identityPending} />
        <SecurityOtpFieldset identityPending={identityPending}>
          <input aria-label="Digit 1" />
        </SecurityOtpFieldset>
      </div>
    )
    const { rerender } = render(view(false))
    const digit1 = screen.getByRole("textbox", { name: "Digit 1" })
    const resumeTarget = screen.getByRole("button", { name: "Resume target" })

    act(() => {
      digit1.focus()
    })
    act(() => {
      digit1.blur()
      rerender(view(true))
    })
    await flushMicrotasks()

    rerender(view(false))
    expect(resumeTarget).toHaveFocus()
  })

  it("does not restore focus again when revealed by Activity after a prior pause already settled", () => {
    const view = (mode: "visible" | "hidden", identityPending: boolean) => (
      <Activity mode={mode}>
        <SecurityOtpFieldset identityPending={identityPending}>
          <input aria-label="Digit 1" />
        </SecurityOtpFieldset>
      </Activity>
    )
    const { rerender } = render(view("visible", true))
    rerender(view("visible", false))

    const digit1 = screen.getByRole("textbox", { name: "Digit 1" })
    act(() => {
      digit1.focus()
    })
    expect(digit1).toHaveFocus()

    rerender(view("hidden", false))
    expect(digit1).toHaveFocus()

    act(() => {
      digit1.blur()
      rerender(view("visible", false))
    })

    expect(document.body).toHaveFocus()
  })

  it("does not install forget-focus listeners while paused when no input was focused beforehand", async () => {
    const view = (identityPending: boolean) => (
      <SecurityOtpFieldset identityPending={identityPending}>
        <legend>
          <input aria-label="Legend input" />
        </legend>
        <input aria-label="Digit 1" />
      </SecurityOtpFieldset>
    )
    const { rerender } = render(view(true))
    const legendInput = screen.getByRole("textbox", { name: "Legend input" })

    act(() => {
      legendInput.focus()
    })
    expect(legendInput).toHaveFocus()

    act(() => {
      legendInput.blur()
    })
    await flushMicrotasks()
    expect(document.body).toHaveFocus()

    rerender(view(false))
    expect(legendInput).toHaveFocus()
  })

  it("does not steal focus on resume when the browser document does not have focus", async () => {
    const hasFocusSpy = vi.spyOn(document, "hasFocus").mockReturnValue(true)
    const view = (identityPending: boolean) => (
      <SecurityOtpFieldset identityPending={identityPending}>
        <input aria-label="Digit 1" />
      </SecurityOtpFieldset>
    )
    const { rerender } = render(view(false))
    const digit1 = screen.getByRole("textbox", { name: "Digit 1" })

    act(() => {
      digit1.focus()
    })
    act(() => {
      digit1.blur()
      rerender(view(true))
    })
    await flushMicrotasks()
    expect(document.body).toHaveFocus()

    hasFocusSpy.mockReturnValue(false)
    rerender(view(false))
    expect(document.body).toHaveFocus()
  })

  it("does not capture an external focused input outside the fieldset during hydration or resume", async () => {
    const externalInput = document.createElement("input")
    externalInput.setAttribute("aria-label", "Outside password")
    document.body.appendChild(externalInput)

    const view = (identityPending: boolean) => (
      <SecurityOtpFieldset identityPending={identityPending}>
        <input aria-label="Digit 1" />
      </SecurityOtpFieldset>
    )

    try {
      externalInput.focus()
      expect(externalInput).toHaveFocus()

      const { rerender } = render(view(false))

      act(() => {
        externalInput.blur()
        rerender(view(true))
      })
      await flushMicrotasks()
      expect(document.body).toHaveFocus()

      rerender(view(false))
      expect(document.body).toHaveFocus()
    } finally {
      externalInput.remove()
    }
  })
})
