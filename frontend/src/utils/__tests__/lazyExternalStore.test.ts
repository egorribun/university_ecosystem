import { describe, expect, it, vi } from "vitest"
import { createRefCountedSubscription } from "@/utils/lazyExternalStore"

describe("createRefCountedSubscription", () => {
  it("calls start once on first subscriber and does not call it again on second subscriber", () => {
    const cleanup = vi.fn()
    const start = vi.fn<() => (() => void) | null>(() => cleanup)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(1)

    const unsub2 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(1)

    unsub1()
    unsub2()
  })

  it("invokes all active listeners on notify and skips unsubscribed ones", () => {
    const start = vi.fn<() => (() => void) | null>(() => vi.fn())
    const { subscribe, notify } = createRefCountedSubscription(start)

    const listener1 = vi.fn()
    const listener2 = vi.fn()
    const unsub1 = subscribe(listener1)
    const unsub2 = subscribe(listener2)

    notify()
    expect(listener1).toHaveBeenCalledTimes(1)
    expect(listener2).toHaveBeenCalledTimes(1)

    unsub1()
    notify()
    expect(listener1).toHaveBeenCalledTimes(1)
    expect(listener2).toHaveBeenCalledTimes(2)

    unsub2()
    notify()
    expect(listener1).toHaveBeenCalledTimes(1)
    expect(listener2).toHaveBeenCalledTimes(2)
  })

  it("calls cleanup only when the last subscriber unsubscribes", () => {
    const cleanup = vi.fn()
    const start = vi.fn<() => (() => void) | null>(() => cleanup)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    const unsub2 = subscribe(vi.fn())

    unsub1()
    expect(cleanup).not.toHaveBeenCalled()

    unsub2()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it("treats calling unsubscribe twice as a safe no-op", () => {
    const cleanup = vi.fn()
    const start = vi.fn<() => (() => void) | null>(() => cleanup)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    const unsub2 = subscribe(vi.fn())

    unsub1()
    unsub1()
    expect(cleanup).not.toHaveBeenCalled()

    unsub2()
    expect(cleanup).toHaveBeenCalledTimes(1)

    unsub2()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it("restarts on a later subscribe after all subscribers unsubscribed", () => {
    const cleanup1 = vi.fn()
    const cleanup2 = vi.fn()
    const start = vi
      .fn<() => (() => void) | null>()
      .mockReturnValueOnce(cleanup1)
      .mockReturnValueOnce(cleanup2)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    unsub1()
    expect(cleanup1).toHaveBeenCalledTimes(1)

    const unsub2 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(2)

    unsub2()
    expect(cleanup1).toHaveBeenCalledTimes(1)
    expect(cleanup2).toHaveBeenCalledTimes(1)
  })

  it("keeps cleanup null when start returns null and retries start on a later subscribe", () => {
    const cleanup = vi.fn()
    const start = vi
      .fn<() => (() => void) | null>()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(cleanup)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(1)

    expect(() => unsub1()).not.toThrow()

    const unsub2 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(2)

    unsub2()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })

  it("retries start on another subscribe while active if previous start returned null", () => {
    const cleanup = vi.fn()
    const start = vi
      .fn<() => (() => void) | null>()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(cleanup)
    const { subscribe } = createRefCountedSubscription(start)

    const unsub1 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(1)

    const unsub2 = subscribe(vi.fn())
    expect(start).toHaveBeenCalledTimes(2)

    unsub1()
    expect(cleanup).not.toHaveBeenCalled()

    unsub2()
    expect(cleanup).toHaveBeenCalledTimes(1)
  })
})
