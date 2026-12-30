import { AxiosError, AxiosHeaders, type InternalAxiosRequestConfig } from "axios"
import { describe, expect, it } from "vitest"

import { editConflictError } from "@/tests/helpers/editConflictError"
import { ifMatch, isEditConflict, rebaseOnto } from "@/utils/editConflict"

describe("ifMatch", () => {
  it("names the version as a strong entity tag", () => {
    expect(ifMatch("abc")).toEqual({ "If-Match": '"abc"' })
  })

  it.each([undefined, null, ""])("sends no precondition for a version of %s", (version) => {
    expect(ifMatch(version)).toEqual({})
  })
})

describe("isEditConflict", () => {
  it("is the server's 412 and nothing else", () => {
    const config: InternalAxiosRequestConfig = { headers: new AxiosHeaders() }
    const otherStatus = new AxiosError("Conflict", "ERR_BAD_REQUEST", config, undefined, {
      data: {},
      status: 409,
      statusText: "Conflict",
      headers: new AxiosHeaders(),
      config,
    })
    expect(isEditConflict(editConflictError())).toBe(true)
    expect(isEditConflict(otherStatus)).toBe(false)
    expect(isEditConflict(new AxiosError("offline"))).toBe(false)
    expect(isEditConflict({ response: { status: 412 } })).toBe(false)
  })
})

describe("rebaseOnto", () => {
  const opened = { title: "Opened", body: "Opened body", room: "1" }

  it("keeps the person's changes and takes every other field from the new version", () => {
    const draft = { ...opened, title: "Mine" }
    const latest = { title: "Theirs", body: "Their body", room: "2" }

    expect(rebaseOnto(draft, opened, latest)).toEqual({
      title: "Mine",
      body: "Their body",
      room: "2",
    })
  })

  it("compares values as the form shows them and keeps what was typed", () => {
    const draft = { ...opened, title: "OPENED", body: "Mine" }
    const latest = { ...opened, title: "Theirs" }
    const lower = (values: typeof opened) => ({ ...values, title: values.title.toLowerCase() })

    expect(rebaseOnto(draft, opened, latest, lower)).toEqual({
      title: "Theirs",
      body: "Mine",
      room: "1",
    })
  })

  it("keeps the raw draft value when a changed field differs after shown", () => {
    const draft = { ...opened, title: "MINE" }
    const latest = { ...opened, title: "Theirs" }
    const lower = (values: typeof opened) => ({ ...values, title: values.title.toLowerCase() })

    expect(rebaseOnto(draft, opened, latest, lower)).toEqual({
      title: "MINE",
      body: "Opened body",
      room: "1",
    })
  })

  it("does not mutate latest when applying draft changes", () => {
    const draft = { ...opened, title: "Mine" }
    const latest = { title: "Theirs", body: "Their body", room: "2" }

    const rebased = rebaseOnto(draft, opened, latest)

    expect(rebased).not.toBe(latest)
    expect(latest).toEqual({
      title: "Theirs",
      body: "Their body",
      room: "2",
    })
  })

  it("applies an optional field added in draft that opened omitted", () => {
    type NoteValues = { title: string; note?: string }
    const base: NoteValues = { title: "Opened" }
    const draft: NoteValues = { title: "Opened", note: "Mine" }
    const latest: NoteValues = { title: "Theirs", note: "Theirs" }

    expect(rebaseOnto(draft, base, latest)).toEqual({
      title: "Theirs",
      note: "Mine",
    })
  })
})
