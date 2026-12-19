import type { MotionProps } from "framer-motion"
import { describe, expect, it } from "vitest"
import {
  omitWhenReducedMotion,
  reducedMotionChoice,
  reducedMotionExit,
  reducedMotionInitial,
  reducedMotionTransition,
} from "../reducedMotion"

// The reduced-motion decision of every motion prop lives in these helpers (ADR-040
// amendment 2026-12-19), so this file is the mutation test of that decision: each
// reduced value is pinned exactly and each full-motion setting must pass through
// untouched, by reference.

describe("reducedMotionInitial", () => {
  it("renders the animate values at once under reduced motion", () => {
    expect(reducedMotionInitial(true, { opacity: 0, y: 8 })).toBe(false)
    expect(reducedMotionInitial(true, undefined)).toBe(false)
    expect(reducedMotionInitial(true, "hidden")).toBe(false)
  })

  it("passes the full-motion setting through otherwise", () => {
    const full = { opacity: 0, y: 8 }
    expect(reducedMotionInitial(false, full)).toBe(full)
    expect(reducedMotionInitial(false, "hidden")).toBe("hidden")
    expect(reducedMotionInitial(false, false)).toBe(false)
    expect(reducedMotionInitial(false, undefined)).toBeUndefined()
  })
})

describe("reducedMotionExit", () => {
  it("only fades under reduced motion, whatever the full exit moves", () => {
    expect(reducedMotionExit(true, { opacity: 0, y: -4, scale: 0.9 })).toStrictEqual({
      opacity: 0,
    })
    expect(reducedMotionExit(true, undefined)).toStrictEqual({ opacity: 0 })
  })

  it("returns a fresh object each time, as an inline literal would", () => {
    expect(reducedMotionExit(true, undefined)).not.toBe(reducedMotionExit(true, undefined))
  })

  it("passes the full-motion setting through otherwise", () => {
    const full = { opacity: 0, y: -4 }
    expect(reducedMotionExit(false, full)).toBe(full)
    expect(reducedMotionExit(false, undefined)).toBeUndefined()
    expect(reducedMotionExit(false, "gone")).toBe("gone")
  })
})

describe("reducedMotionTransition", () => {
  it("completes at once under reduced motion", () => {
    expect(reducedMotionTransition(true, { duration: 0.2, delay: 0.1 })).toStrictEqual({
      duration: 0,
    })
    expect(reducedMotionTransition(true, undefined)).toStrictEqual({ duration: 0 })
  })

  it("returns a fresh object each time, as an inline literal would", () => {
    expect(reducedMotionTransition(true, undefined)).not.toBe(
      reducedMotionTransition(true, undefined)
    )
  })

  it("passes the full-motion setting through otherwise", () => {
    const full = { type: "spring", stiffness: 300, damping: 25 } as const
    expect(reducedMotionTransition(false, full)).toBe(full)
    expect(reducedMotionTransition(false, undefined)).toBeUndefined()
  })
})

describe("omitWhenReducedMotion", () => {
  it("drops the setting under reduced motion", () => {
    expect(omitWhenReducedMotion(true, { scale: 1.05 })).toBeUndefined()
    expect(omitWhenReducedMotion(true, 0)).toBeUndefined()
    expect(omitWhenReducedMotion(true, "")).toBeUndefined()
    expect(omitWhenReducedMotion(true, false)).toBeUndefined()
  })

  it("keeps every value otherwise, falsy ones included", () => {
    const full = { scale: 1.05 }
    expect(omitWhenReducedMotion(false, full)).toBe(full)
    expect(omitWhenReducedMotion(false, 0)).toBe(0)
    expect(omitWhenReducedMotion(false, "")).toBe("")
    expect(omitWhenReducedMotion(false, false)).toBe(false)
    expect(omitWhenReducedMotion(false, undefined)).toBeUndefined()
  })
})

describe("reducedMotionChoice", () => {
  it("returns the reduced value under reduced motion", () => {
    const whenReduced = { width: 10 }
    expect(reducedMotionChoice(true, whenReduced, { width: 0 })).toBe(whenReduced)
    expect(reducedMotionChoice(true, 0, 0.08)).toBe(0)
    expect(reducedMotionChoice(true, undefined, "full")).toBeUndefined()
  })

  it("returns the full-motion value otherwise", () => {
    const full = { width: 0 }
    expect(reducedMotionChoice(false, { width: 10 }, full)).toBe(full)
    expect(reducedMotionChoice(false, 0, 0.08)).toBe(0.08)
    expect(reducedMotionChoice(false, "reduced", undefined)).toBeUndefined()
  })
})

describe("motion prop types", () => {
  it("produces values the framer-motion props accept", () => {
    const props = {
      initial: reducedMotionInitial(false, { opacity: 0, y: 8 }),
      exit: reducedMotionExit(false, { opacity: 0, y: -4 }),
      transition: reducedMotionTransition(false, { type: "spring", stiffness: 300 }),
      whileHover: omitWhenReducedMotion(false, { scale: 1.02 }),
      whileTap: reducedMotionChoice(false, {}, { scale: 0.98 }),
    } satisfies MotionProps
    expect(Object.keys(props)).toStrictEqual([
      "initial",
      "exit",
      "transition",
      "whileHover",
      "whileTap",
    ])
  })
})
