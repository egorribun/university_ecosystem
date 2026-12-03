import { act } from "@testing-library/react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import type { ReactNode } from "react"
import { hydrateRoot, type Root } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AppShellProvider } from "@/contexts/AppShellContext"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

import { ForwardModal } from "@/components/messenger/ForwardModal"
import { NewChatModal } from "@/components/messenger/NewChatModal"

let root: Root | undefined
let container: HTMLElement | undefined

afterEach(() => {
  vi.restoreAllMocks()
  act(() => root?.unmount())
  container?.remove()
  root = undefined
  container = undefined
})

function Providers({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient()
  return (
    <AppShellProvider>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </AppShellProvider>
  )
}

// The server renders nothing for either overlay (MessengerModals.ssr.test.tsx), and both
// start closed. Hydrating that markup must not report a mismatch, and opening afterwards
// must portal the dialog to <body>.
describe("messenger overlay portals during hydration", () => {
  it.each([
    [
      "NewChatModal",
      (open: boolean) => (
        <Providers>
          <NewChatModal open={open} onClose={() => {}} onSelect={() => {}} />
        </Providers>
      ),
    ],
    [
      "ForwardModal",
      (open: boolean) => (
        <Providers>
          <ForwardModal open={open} onClose={() => {}} contacts={[]} onSelect={() => {}} />
        </Providers>
      ),
    ],
  ])("%s hydrates the closed server markup and portals when opened", (_name, tree) => {
    const onRecoverableError = vi.fn()
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {})
    container = document.createElement("div")
    container.innerHTML = ""
    document.body.appendChild(container)

    act(() => {
      root = hydrateRoot(container!, tree(false), { onRecoverableError })
    })
    expect(onRecoverableError).not.toHaveBeenCalled()
    expect(consoleError).not.toHaveBeenCalled()
    expect(document.querySelector("[role='dialog']")).toBeNull()

    act(() => root!.render(tree(true)))
    const dialog = document.querySelector("[role='dialog']")!
    expect(dialog.parentElement?.parentElement).toBe(document.body)
    expect(container.contains(dialog)).toBe(false)
  })
})
