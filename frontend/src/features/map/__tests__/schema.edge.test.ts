import { describe, expect, it } from "vitest"
import * as v from "valibot"
import { CAMPUS_AREA_BOUNDS } from "@/constants/campus"
import { mapSearchSchema } from "@/features/map/schema"

describe("mapSearchSchema public boundary and finite validation", () => {
  it("drops values below configured minimum bounds to undefined", () => {
    const parsed = v.parse(mapSearchSchema, {
      z: 7.9,
      lat: CAMPUS_AREA_BOUNDS.south - 0.01,
      lng: CAMPUS_AREA_BOUNDS.west - 0.01,
      p: -1,
      b: -1,
    })

    expect(parsed).toEqual({
      z: undefined,
      lat: undefined,
      lng: undefined,
      p: undefined,
      b: undefined,
    })
  })

  it("drops values above configured maximum bounds to undefined", () => {
    const parsed = v.parse(mapSearchSchema, {
      z: 20.1,
      lat: CAMPUS_AREA_BOUNDS.north + 0.01,
      lng: CAMPUS_AREA_BOUNDS.east + 0.01,
      p: 70.1,
      b: 360.1,
    })

    expect(parsed).toEqual({
      z: undefined,
      lat: undefined,
      lng: undefined,
      p: undefined,
      b: undefined,
    })
  })

  it("preserves exact inclusive boundary values for both numbers and numeric strings", () => {
    expect(
      v.parse(mapSearchSchema, {
        z: 8,
        lat: CAMPUS_AREA_BOUNDS.south,
        lng: CAMPUS_AREA_BOUNDS.west,
        p: 0,
        b: 0,
      })
    ).toEqual({
      z: 8,
      lat: CAMPUS_AREA_BOUNDS.south,
      lng: CAMPUS_AREA_BOUNDS.west,
      p: 0,
      b: 0,
    })

    expect(
      v.parse(mapSearchSchema, {
        z: "20",
        lat: String(CAMPUS_AREA_BOUNDS.north),
        lng: String(CAMPUS_AREA_BOUNDS.east),
        p: "70",
        b: "360",
      })
    ).toEqual({
      z: 20,
      lat: CAMPUS_AREA_BOUNDS.north,
      lng: CAMPUS_AREA_BOUNDS.east,
      p: 70,
      b: 360,
    })
  })

  it("degrades non-finite values to undefined at the top-level search schema", () => {
    const parsed = v.parse(mapSearchSchema, {
      z: Number.POSITIVE_INFINITY,
      lat: Number.NEGATIVE_INFINITY,
      lng: "Infinity",
      p: "-Infinity",
      b: Number.POSITIVE_INFINITY,
    })

    expect(parsed).toEqual({
      z: undefined,
      lat: undefined,
      lng: undefined,
      p: undefined,
      b: undefined,
    })
  })
})
