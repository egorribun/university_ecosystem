import { renderHook } from "@testing-library/react"
import { renderToString } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { useIsClient } from "@/hooks/useIsClient"

function IsClientProbe() {
  const isClient = useIsClient()
  return <span>{String(isClient)}</span>
}

describe("useIsClient", () => {
  it("returns true on the client", () => {
    const { result } = renderHook(() => useIsClient())
    expect(result.current).toBe(true)
  })

  it("renders false during SSR with renderToString", () => {
    expect(renderToString(<IsClientProbe />)).toBe("<span>false</span>")
  })
})
