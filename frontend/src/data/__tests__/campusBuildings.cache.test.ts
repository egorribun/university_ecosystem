import { describe, expect, it } from "vitest"

import { getCampusBuildings } from "@/data/campusBuildings"

describe("getCampusBuildings caching", () => {
  it("returns the same building list for repeated calls with one locale", () => {
    expect(getCampusBuildings("ru")).toBe(getCampusBuildings("ru"))
    expect(getCampusBuildings()).toBe(getCampusBuildings())
  })
})
