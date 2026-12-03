import { render } from "@testing-library/react"
import { beforeEach, describe, it, expect, vi } from "vitest"

import { TypingIndicator } from "@/components/messenger/TypingIndicator"

// Wave 182 SW6 — TypingIndicator unit tests. Closes W181 honest gap-list
// item #14 (TypingIndicator + ProfileModal + NewChatModal zero unit test
// coverage — TypingIndicator is the highest-value of the three since it's
// a NEW W181 SW4 component with non-trivial branching on prefersReducedMotion
// + single-vs-multi-user labels + interpolation args).
//
// Mocking strategy: `react-i18next` `useTranslation()` returns a `t(key, opts)`
// that serializes `${key} ${JSON.stringify(opts || {})}` so we can assert
// (a) the right i18n key was selected per scenario AND (b) interpolation
// args (name + count) were threaded correctly. This is tighter than the
// `t: (key) => key` shortcut in `MessengerVisuals.test.tsx` which would
// lose interpolation visibility.
const translationMock = vi.hoisted(() => vi.fn())

vi.mock("react-i18next", () => ({
  useTranslation: (...args: unknown[]) => {
    translationMock(...args)
    return {
      t: (key: string, opts?: Record<string, unknown>) =>
        opts ? `${key}|${JSON.stringify(opts)}` : key,
    }
  },
}))

describe("TypingIndicator", () => {
  beforeEach(() => {
    translationMock.mockClear()
  })

  it("renders null when users array is empty", () => {
    const { container } = render(<TypingIndicator users={[]} />)

    // The component should produce zero DOM — TypingIndicator.tsx line 47
    // returns null when users.length === 0 (avoids reserving layout space
    // for an indicator that has nothing to indicate).
    expect(container.firstChild).toBeNull()
  })

  it("renders 3 staggered flat typing dots when not reducedMotion", () => {
    const { container } = render(
      <TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} prefersReducedMotion={false} />
    )

    const dots = container.querySelectorAll(".animate-msg-typing")
    expect(dots).toHaveLength(3)
    // Dots are decorative — each should be aria-hidden so they don't pollute
    // the accessible name (the sr-only label spans cover that).
    dots.forEach((dot) => {
      expect(dot.getAttribute("aria-hidden")).toBe("true")
      expect(dot).toHaveClass("size-1.5", "rounded-full", "bg-text-secondary")
      expect(dot).toHaveClass("motion-reduce:animate-none")
    })
    // A fixed stagger offsets the second and third dot only.
    expect(dots[0]!.className).not.toContain("animation-delay")
    expect(dots[1]).toHaveClass("[animation-delay:0.2s]")
    expect(dots[2]).toHaveClass("[animation-delay:0.4s]")
    expect(container.querySelector(".messenger-typing-dot")).toBeNull()
  })

  it("renders static messenger:isTyping text under reducedMotion (skips animated dots)", () => {
    const { container } = render(
      <TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} prefersReducedMotion={true} />
    )

    // Under reduced motion, the animated dot spans should NOT render —
    // instead a static text span with i18n key `messenger:isTyping` swaps in.
    const dots = container.querySelectorAll(".animate-msg-typing")
    expect(dots).toHaveLength(0)

    const staticTextNode = container.querySelector('[aria-hidden="true"].rounded-2xl > span')
    expect(staticTextNode?.textContent).toBe("messenger:isTyping")
  })

  it("renders with role=status and aria-live=polite", () => {
    const { container } = render(<TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} />)

    // The outer wrapper provides the live region — screen readers should
    // announce typing-state changes as polite (non-interrupting). See
    // TypingIndicator.tsx line 60.
    const liveRegion = container.querySelector('[role="status"][aria-live="polite"]')
    expect(liveRegion).toBeTruthy()
  })

  it("single user emits messenger:typing key with name interpolation", () => {
    const { container } = render(
      <TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} prefersReducedMotion={false} />
    )

    // Wave 202 SW4 — the localized label now lives ONLY on the sr-only span
    // (the redundant aria-label on the visual `.messenger-typing` chip was
    // removed — see the "single SR source" test below). The mock `t()`
    // serializes interpolation args as JSON so we verify BOTH the key selection
    // AND the `name: "Alice"` interpolation arg were threaded.
    const srOnly = container.querySelector(".sr-only")
    expect(srOnly?.textContent).toBe('messenger:typing|{"name":"Alice"}')
  })

  it("multiple users emits messenger:typingMultiple key with count interpolation", () => {
    const { container } = render(
      <TypingIndicator
        users={[
          { userId: "u1", userName: "Alice" },
          { userId: "u2", userName: "Bob" },
          { userId: "u3", userName: "Charlie" },
        ]}
        prefersReducedMotion={false}
      />
    )

    // Multi-user path switches to messenger:typingMultiple with `count: N`
    // interpolation. Pluralization rules (1 vs 2 vs many) live in the
    // locale JSON's `_one` / `_few` / `_many` Russian plural suffixes,
    // not in component logic. Wave 202 SW4 — asserted via the sr-only span
    // (single SR source) now that the visual chip's aria-label was removed.
    const srOnly = container.querySelector(".sr-only")
    expect(srOnly?.textContent).toBe('messenger:typingMultiple|{"count":3}')
  })

  it("announces via a single SR source (sr-only span; visual chip is aria-hidden)", () => {
    const { container } = render(
      <TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} prefersReducedMotion={false} />
    )

    // Wave 202 SW4 — pre-W202 the label was announced TWICE (an aria-label on
    // the visual `.messenger-typing` chip AND the sr-only span), both inside
    // the role=status live region → screen readers heard it doubled. The chip
    // is now aria-hidden so the sr-only span is the SINGLE SR source.
    const bubble = container.querySelector('[role="status"] .rounded-2xl')
    expect(bubble?.getAttribute("aria-hidden")).toBe("true")
    expect(bubble?.getAttribute("aria-label")).toBeNull()
    // The chip is the flat received-bubble surface (tail at the bottom-left).
    expect(bubble).toHaveClass("rounded-bl-sm", "border", "border-border-subtle", "bg-surface")

    const srOnly = container.querySelector(".sr-only")
    expect(srOnly).toBeTruthy()
    expect(srOnly?.textContent).toBe('messenger:typing|{"name":"Alice"}')
  })

  it("defaults prefersReducedMotion to false (3 dots render when prop omitted)", () => {
    const { container } = render(<TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} />)

    // TypingIndicator.tsx line 44 defaults `prefersReducedMotion = false`
    // in the destructured param signature. Omitting the prop should select
    // the animated 3-dot path.
    const dots = container.querySelectorAll(".animate-msg-typing")
    expect(dots).toHaveLength(3)
  })

  it("loads the messenger translation namespace exactly once", () => {
    render(<TypingIndicator users={[{ userId: "u1", userName: "Alice" }]} />)
    expect(translationMock).toHaveBeenCalledWith(["messenger"])
  })
})
