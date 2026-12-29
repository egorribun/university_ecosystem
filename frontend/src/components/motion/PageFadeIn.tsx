import { type ReactNode, useEffect, useState } from "react"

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
    <div data-page-fade data-ready={ready ? "true" : "false"} className="relative min-h-full">
      {children}
    </div>
  )
}
