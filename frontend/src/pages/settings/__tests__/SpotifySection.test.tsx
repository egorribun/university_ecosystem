import { describe, expect, it, vi } from "vitest"
import { render, screen, fireEvent } from "@testing-library/react"
import { SpotifySection } from "../sections/SpotifySection"

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

vi.mock("@/components/settings", () => ({
  SectionCard: ({ children, component: Component = "div", ...props }: any) => (
    <Component data-testid="section-card" {...props}>
      {children}
    </Component>
  ),
  SectionTitle: ({ children, id }: any) => <h2 id={id}>{children}</h2>,
  Chip: ({ label }: any) => <span>{label}</span>,
  Button: ({ children, onClick, disabled }: any) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
}))

describe("SpotifySection component", () => {
  it("renders disconnected state", () => {
    const onConnect = vi.fn()
    const onDisconnect = vi.fn()

    render(
      <SpotifySection
        connected={false}
        displayName=""
        identityPending={false}
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        setSnackbar={vi.fn()}
      />
    )

    expect(
      screen.getByText("settings:integrations.spotify.status.disconnected")
    ).toBeInTheDocument()
    expect(
      screen.queryByText("settings:integrations.spotify.status.connected")
    ).not.toBeInTheDocument()

    const connectBtn = screen.getByText("settings:integrations.spotify.connect")
    fireEvent.click(connectBtn)
    expect(onConnect).toHaveBeenCalled()
  })

  it("sits in the same section card as the other Settings tabs", () => {
    render(
      <SpotifySection
        connected={false}
        displayName=""
        identityPending={false}
        onConnect={vi.fn()}
        onDisconnect={vi.fn()}
        setSnackbar={vi.fn()}
      />
    )

    const card = screen.getByRole("region", { name: "settings:integrations.spotify.title" })
    expect(card).toBe(screen.getByTestId("section-card"))
    expect(card.tagName).toBe("SECTION")
    expect(card).toContainElement(screen.getByText("settings:integrations.spotify.connect"))
  })

  it("renders connected state with display name", () => {
    const onConnect = vi.fn()
    const onDisconnect = vi.fn()

    render(
      <SpotifySection
        connected={true}
        displayName="SpotifyUser123"
        identityPending={false}
        onConnect={onConnect}
        onDisconnect={onDisconnect}
        setSnackbar={vi.fn()}
      />
    )

    expect(screen.getByText("settings:integrations.spotify.status.connected")).toBeInTheDocument()
    expect(screen.getByText("SpotifyUser123")).toBeInTheDocument()

    const disconnectBtn = screen.getByText("settings:integrations.spotify.disconnect")
    fireEvent.click(disconnectBtn)
    expect(onDisconnect).toHaveBeenCalled()
  })
})
