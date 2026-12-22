import { describe, expect, it } from "vitest"

import { PushSubscribeTimeoutError } from "../pushConnect"

describe("PushSubscribeTimeoutError", () => {
  it("is an Error that names itself and says why the registration failed", () => {
    const error = new PushSubscribeTimeoutError()

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe("PushSubscribeTimeoutError")
    expect(error.message).toBe(
      "The browser did not finish registering with its push service in time"
    )
  })
})
