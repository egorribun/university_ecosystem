import { useId, useMemo, useState } from "react"
import { useTranslation } from "react-i18next"

import { useAuth } from "@/contexts/AuthContext"
import { useNowPlaying } from "@/hooks/useNowPlaying"
import { AchievementsSection } from "@/components/profile/AchievementsSection"
import { NowPlayingCard } from "@/components/profile/NowPlayingCard"
import {
  formatAchievementDate,
  parseAchievements,
  type AchievementItem,
} from "@/components/profile/profileUtils"
import { useCampusDisplayTimezone } from "@/contexts/CampusTimezoneContext"
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  SectionCard,
  SectionTitle,
} from "@/components/settings"

import { ProfileSection } from "./sections"
import type { SetSnackbar } from "./types"

interface SettingsAccountProps {
  setSnackbar: SetSnackbar
  /** `?edit=1` opens the profile editor. */
  editRequested?: boolean
  /** Edit mode ended, so the edit request can leave the URL. */
  onEditEnd?: () => void
}

/**
 * The Account tab (former profile page): the profile card with inline
 * editing, then compact Achievements and "Now playing" sections.
 */
export function SettingsAccount({ setSnackbar, editRequested, onEditEnd }: SettingsAccountProps) {
  const { t, i18n } = useTranslation(["profile", "common"])
  const { user } = useAuth()
  const [achievementOpen, setAchievementOpen] = useState<AchievementItem | null>(null)
  // The inline editor edits the achievements itself, so the read-only list
  // below it would only repeat them.
  const [editing, setEditing] = useState(false)
  const achievementTitleId = useId()
  const achievementDescId = useId()
  const nowPlayingTitleId = useId()

  const spotifyConnected = Boolean(user?.spotify_connected || user?.spotify_is_connected)
  const nowPlaying = useNowPlaying(spotifyConnected).data ?? null
  const showNowPlaying = Boolean(
    spotifyConnected &&
    nowPlaying &&
    (nowPlaying.track_id || nowPlaying.track_name || nowPlaying.artists.length > 0)
  )
  const rawAchievements = user?.profile_detail?.achievements
  const achievements = useMemo(() => parseAchievements(rawAchievements), [rawAchievements])
  const displayTimeZone = useCampusDisplayTimezone()
  const achievementDate = formatAchievementDate(
    achievementOpen?.date,
    i18n.language,
    displayTimeZone
  )

  return (
    <div
      data-testid="profile-root"
      className="flex w-full flex-col gap-6 xl:max-w-(--layout-max-page)"
    >
      <ProfileSection
        setSnackbar={setSnackbar}
        editRequested={editRequested}
        onEditEnd={onEditEnd}
        onEditingChange={setEditing}
      />

      {editing ? null : (
        <AchievementsSection achievements={achievements} onAchievementClick={setAchievementOpen} />
      )}

      {showNowPlaying && nowPlaying ? (
        <SectionCard component="section" aria-labelledby={nowPlayingTitleId}>
          <SectionTitle id={nowPlayingTitleId}>{t("profile:sections.nowPlaying")}</SectionTitle>
          <NowPlayingCard data={nowPlaying} />
        </SectionCard>
      ) : null}

      <Dialog
        open={!!achievementOpen}
        onClose={() => setAchievementOpen(null)}
        maxWidth="xs"
        fullWidth
        ariaLabelledBy={achievementTitleId}
        ariaDescribedBy={achievementDescId}
      >
        <DialogTitle id={achievementTitleId}>{achievementOpen?.name}</DialogTitle>
        <DialogContent id={achievementDescId} className="flex flex-col gap-4">
          {achievementOpen?.issuer && (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-text-secondary">
                {t("profile:fields.organizer")}
              </span>
              <p className="m-0 text-sm text-text-primary">{achievementOpen.issuer}</p>
            </div>
          )}
          {achievementDate && (
            <div className="flex flex-col gap-0.5">
              <span className="text-xs font-medium text-text-secondary">
                {t("profile:form.achievementDate")}
              </span>
              <p className="m-0 text-sm text-text-primary">{achievementDate}</p>
            </div>
          )}
          {achievementOpen?.url && (
            <Button
              as="a"
              href={achievementOpen.url}
              target="_blank"
              rel="noopener noreferrer"
              variant="outline"
              size="sm"
              fullWidth
            >
              {t("profile:dialog.achievement.openLink")}
            </Button>
          )}
        </DialogContent>
        <DialogActions>
          <Button variant="ghost" size="sm" onClick={() => setAchievementOpen(null)}>
            {t("profile:dialog.achievement.close")}
          </Button>
        </DialogActions>
      </Dialog>
    </div>
  )
}
