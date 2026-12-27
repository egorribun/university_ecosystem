import { type CSSProperties, type ReactNode, useEffect, useState } from "react"
import { motion as motionTokens } from "@/theme/tokens"

type PageFadeInProps = {
  children: ReactNode
}

export default function PageFadeIn({ children }: PageFadeInProps) {
  const isTestEnvironment = import.meta.env.MODE === "test"

  const [ready, setReady] = useState(() => isTestEnvironment)

  useEffect(() => {
    if (isTestEnvironment || ready) return

    const markReady = () => setReady(true)

    if (typeof window.requestAnimationFrame === "function") {
      const frame = window.requestAnimationFrame(markReady)
      return () => window.cancelAnimationFrame(frame)
    }

    const timeout = window.setTimeout(markReady, 16)
    return () => window.clearTimeout(timeout)
  }, [ready, isTestEnvironment])

  return (
    <div
      data-page-fade
      data-ready={ready ? "true" : "false"}
      style={
        {
          "--page-fade-delay": `${motionTokens.delayShort * 1000}ms`,
        } as CSSProperties
      }
      className="page-fade relative min-h-full"
    >
      {children}
    </div>
  )
}
