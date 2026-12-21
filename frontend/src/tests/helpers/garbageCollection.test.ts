import { describe, expect, it } from "vitest"
import { isReleased } from "./garbageCollection"

function weakRefToUnreferencedObject(): WeakRef<object> {
  return new WeakRef({ payload: new Array(1000).fill("x") })
}

describe("isReleased", () => {
  it("reports an object that nothing references any more", async () => {
    expect(await isReleased(weakRefToUnreferencedObject())).toBe(true)
  })

  it("reports an object that something still references", async () => {
    const retained = { payload: new Array(1000).fill("x") }

    expect(await isReleased(new WeakRef(retained), 3)).toBe(false)
    expect(retained.payload).toHaveLength(1000)
  })
})
