import { describe, expect, it } from "vitest"

type SsrMode = boolean | "data-only" | undefined
type RouteModule = { Route: { options: object } }

/**
 * How much of each page the server renders. Child routes can only be more
 * restrictive than their layout, so these modes decide which pages paint real
 * content on first load (`true`), ship only their loader data (`"data-only"`),
 * or leave everything to the browser (`false`).
 */
const ssrModes: ReadonlyArray<readonly [string, () => Promise<RouteModule>, SsrMode]> = [
  ["/ (root)", () => import("../__root"), true],
  ["/_auth layout", () => import("../_auth"), true],
  ["/dashboard", () => import("../_auth/dashboard"), true],
  ["/events", () => import("../_auth/events.index"), true],
  ["/events/$id", () => import("../_auth/events.$id"), true],
  ["/news", () => import("../_auth/news.index"), true],
  ["/news/$id", () => import("../_auth/news.$id"), true],
  ["/profile", () => import("../_auth/profile"), true],
  ["/schedule", () => import("../_auth/schedule"), true],
  ["/activity", () => import("../_auth/activity"), "data-only"],
  ["/map", () => import("../_auth/map"), "data-only"],
  ["/messenger", () => import("../_auth/messenger"), "data-only"],
  ["/messenger/$chatId", () => import("../_auth/messenger.$chatId"), "data-only"],
  ["/settings", () => import("../_auth/settings"), "data-only"],
  ["/settings/email-confirm", () => import("../_auth/settings_.email-confirm"), false],
]

describe("route server-rendering modes", () => {
  it.each(ssrModes)("%s", async (_name, load, expected) => {
    const { Route } = await load()

    expect(Reflect.get(Route.options, "ssr")).toBe(expected)
  })
})
