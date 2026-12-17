import { describe, expect, it } from "vitest"

import { ChallengeLockedError } from "../Auth"

describe("ChallengeLockedError", () => {
  it("sets its error name, message, inheritance, and refreshable flag", () => {
    const refreshableError = new ChallengeLockedError("Challenge locked", { refreshable: true })

    expect(refreshableError).toBeInstanceOf(Error)
    expect(refreshableError).toBeInstanceOf(ChallengeLockedError)
    expect(refreshableError.name).toBe("ChallengeLockedError")
    expect(refreshableError.message).toBe("Challenge locked")
    expect(refreshableError.refreshable).toBe(true)

    const defaultError = new ChallengeLockedError("Locked permanently")
    expect(defaultError.name).toBe("ChallengeLockedError")
    expect(defaultError.refreshable).toBe(false)
  })
})
