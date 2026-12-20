import { Suspense } from "react"
import { createLazyI18n, SUSPENDING_LAZY_I18N } from "@/tests/__tests__/lazyI18n.helper"
import { I18nextProvider } from "react-i18next"
import { LazyMotion, domAnimation } from "framer-motion"
import { cleanup, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import enCommon from "@/i18n/locales/en/common.json"
import enProfile from "@/i18n/locales/en/profile.json"
import type { AchievementItem } from "@/components/profile/profileUtils"
import type { NowPlaying } from "@/types/spotify"
import type { User } from "@/types/User"

const state = vi.hoisted(() => ({
  user: null as User | null,
  nowPlaying: null as NowPlaying | null,
}))

vi.mock("@/contexts/AuthContext", () => ({
  useAuth: () => ({ user: state.user, loading: false, setUser: vi.fn() }),
}))

vi.mock("@/hooks/useNowPlaying", () => ({
  useNowPlaying: () => ({ data: state.nowPlaying }),
}))

vi.mock("../sections", () => ({
  ProfileSection: ({ onEditingChange }: { onEditingChange?: (editing: boolean) => void }) => (
    <section aria-label="Profile editor controls">
      <button type="button" onClick={() => onEditingChange?.(true)}>
        Start editing
      </button>
      <button type="button" onClick={() => onEditingChange?.(false)}>
        Stop editing
      </button>
    </section>
  ),
}))

vi.mock("@/components/profile/AchievementsSection", () => ({
  AchievementsSection: ({
    achievements,
    onAchievementClick,
  }: {
    achievements: AchievementItem[]
    onAchievementClick: (item: AchievementItem) => void
  }) => (
    <section aria-label="Achievements list">
      {achievements.map((achievement) => (
        <button key={achievement.key} type="button" onClick={() => onAchievementClick(achievement)}>
          {achievement.name}
        </button>
      ))}
    </section>
  ),
}))

vi.mock("@/components/profile/NowPlayingCard", () => ({
  NowPlayingCard: ({ data }: { data: NowPlaying }) => <div>{data.track_name}</div>,
}))

import { SettingsAccount } from "../SettingsAccount"

const sampleUser: User = {
  id: "user-1",
  email: "ada@example.test",
  is_active: true,
  full_name: "Ada Lovelace",
  spotify_connected: true,
  profile_detail: {
    achievements: "Award | Royal Society | 2026-04 | https://example.test/award",
  },
}

const sampleNowPlaying: NowPlaying = {
  is_playing: true,
  track_id: "track-1",
  track_name: "Analytical Engine",
  artists: ["Ada"],
}

describe("SettingsAccount edge cases", () => {
  beforeEach(() => {
    state.user = sampleUser
    state.nowPlaying = sampleNowPlaying
  })

  afterEach(() => {
    cleanup()
  })

  it("loads profile and common namespaces lazily, shows achievements until editing starts, and renders organizer label", async () => {
    const userAction = userEvent.setup()
    const failedNamespaces: string[] = []
    const lazyI18n = createLazyI18n(
      {
        profile: enProfile,
        common: enCommon,
      },
      { ...SUSPENDING_LAZY_I18N, failedNamespaces }
    )

    render(
      <I18nextProvider i18n={lazyI18n}>
        <Suspense fallback={<span>Loading translations</span>}>
          <LazyMotion features={domAnimation}>
            <SettingsAccount setSnackbar={vi.fn()} />
          </LazyMotion>
        </Suspense>
      </I18nextProvider>
    )

    const nowPlayingRegion = await screen.findByRole("region", {
      name: enProfile.sections.nowPlaying,
    })
    expect(within(nowPlayingRegion).getByText("Analytical Engine")).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "Achievements list" })).toBeInTheDocument()
    expect(failedNamespaces).toEqual([])

    await userAction.click(screen.getByRole("button", { name: "Award" }))
    const dialog = screen.getByRole("dialog", { name: "Award" })
    expect(within(dialog).getByText(enProfile.fields.organizer)).toBeInTheDocument()
    expect(within(dialog).getByText("Royal Society")).toBeInTheDocument()

    await userAction.click(
      within(dialog).getByRole("button", { name: enProfile.dialog.achievement.close })
    )
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument()

    await userAction.click(screen.getByRole("button", { name: "Start editing" }))
    expect(screen.queryByRole("region", { name: "Achievements list" })).not.toBeInTheDocument()

    await userAction.click(screen.getByRole("button", { name: "Stop editing" }))
    expect(screen.getByRole("region", { name: "Achievements list" })).toBeInTheDocument()
  })
})
