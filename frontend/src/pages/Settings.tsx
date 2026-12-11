import { useState, useCallback, useEffect, useId } from "react"
import { useSearch, useNavigate } from "@tanstack/react-router"
import { useTranslation } from "react-i18next"
import { Settings as SettingsIcon } from "lucide-react"

import { PageLayout } from "@/components/layout/PageLayout"
import { PageHeader } from "@/components/ui/PageHeader"
import { Tabs, Tab, Snackbar } from "@/components/settings"
import { StepUpDialog } from "@/components/mfa/StepUpDialog"
import {
  DEFAULT_SETTINGS_TAB,
  SETTINGS_TAB,
  SETTINGS_TABS,
  isEditRequested,
  resolveSettingsTab,
  type SettingsTab,
} from "@/features/settings/schema"

import { SettingsAccount } from "./settings/SettingsAccount"
import { SettingsGeneral } from "./settings/SettingsGeneral"
import { SettingsSecurity } from "./settings/SettingsSecurity"
import { SettingsNotifications } from "./settings/SettingsNotifications"
import { SettingsSessions } from "./settings/SettingsSessions"
import { SettingsIntegrations } from "./settings/SettingsIntegrations"
import { useStepUpAction } from "./settings/hooks/useStepUpAction"

export default function Settings() {
  const { t } = useTranslation(["settings", "common"])
  // The active tab lives in the URL (?tab=security) so external links can
  // open a specific tab; routes/_auth/settings.tsx validates it and omits
  // the default Account tab. strict: false lets component tests mount the
  // page without a resolved route match, so the raw value is resolved here
  // as well.
  const search = useSearch({ strict: false }) as {
    tab?: unknown
    edit?: unknown
    spotify?: string
  }
  const navigate = useNavigate()
  const tab = resolveSettingsTab(search.tab ?? DEFAULT_SETTINGS_TAB)
  const tabIndex = SETTINGS_TABS.indexOf(tab)
  const editRequested = isEditRequested(search.edit)
  // Stable panel id passed to Tabs + tabpanel wrapper so each Tab gets
  // aria-controls={panelId} and the tabpanel has matching id +
  // aria-labelledby={tabId of active tab} per ARIA APG.
  const panelBaseId = useId()
  const settingsPanelId = `${panelBaseId}-tabpanel`
  const activeTabId = `${settingsPanelId}-tab-${tabIndex}`

  // Shared Snackbar State
  const [snackbar, setSnackbar] = useState<{
    text: string
    severity?: "success" | "info" | "warning" | "error"
  } | null>(null)

  // StepUp State (Shared across tabs, mostly for Security)
  const { dialogId, openStepUpFor, closeStepUp, completeStepUp } = useStepUpAction()

  useEffect(() => {
    const spotifyStatus = search.spotify
    if (spotifyStatus) {
      if (spotifyStatus === "connected")
        setSnackbar({
          text: t("settings:integrations.spotify.snackbar.connected"),
          severity: "success",
        })
      if (spotifyStatus === "error")
        setSnackbar({
          text: t("settings:integrations.spotify.snackbar.connectFailed"),
          severity: "error",
        })

      // Clean up the URL param without refreshing
      void navigate({
        to: ".",
        search: (prev: Record<string, unknown>) => {
          const next = { ...prev }
          delete next.spotify
          return next
        },
        replace: true,
        viewTransition: false,
      })
    }
  }, [search, navigate, t])

  // A tab change navigates to /settings?tab=<id>. `replace: true` keeps
  // intermediate tabs out of the history and `viewTransition: false`
  // prevents a view-transition flash on tab change. The edit request only
  // belongs to the Account tab, so it is dropped on every tab change.
  const setTab = useCallback(
    (next: SettingsTab) => {
      void navigate({
        to: ".",
        search: (prev: Record<string, unknown>) => {
          const out: Record<string, unknown> = { ...prev }
          delete out.edit
          // The default tab is omitted from the URL.
          if (next === DEFAULT_SETTINGS_TAB) {
            delete out.tab
          } else {
            out.tab = next
          }
          return out
        },
        replace: true,
        viewTransition: false,
      })
    },
    [navigate]
  )

  // Leaving edit mode removes `edit=1`, so a reload shows the saved profile.
  const clearEditRequest = useCallback(() => {
    void navigate({
      to: ".",
      search: (prev: Record<string, unknown>) => {
        const out: Record<string, unknown> = { ...prev }
        delete out.edit
        return out
      },
      replace: true,
      viewTransition: false,
    })
  }, [navigate])

  // The shared wide page container uses the header's own inline padding
  // (`px-fluid-x`) and the standard page rhythm (`py-(--fluid-py)`), so the
  // title and cards line up with the logo; `pb-12` keeps the last card clear
  // of the footer.
  return (
    <PageLayout variant="wide" className="pb-12">
      <div
        data-testid="settings-root"
        className="flex min-h-full w-full flex-col bg-page text-text-primary"
      >
        <div className="w-full">
          <PageHeader icon={SettingsIcon} title={t("settings:page.title")} className="mb-4" />

          <div className="mb-6">
            {/* Below `md` the strip bleeds to the screen edges (the page
                gutter becomes its inner padding), so a partly visible next
                tab at the edge shows that the row scrolls. Tabs reports only
                the index of one of its children, and the children mirror
                SETTINGS_TABS, so the id lookup in onChange is always defined. */}
            <Tabs
              value={tabIndex}
              onChange={(_, value) => setTab(SETTINGS_TABS[value]!)}
              variant="scrollable"
              scrollButtons="auto"
              panelId={settingsPanelId}
              ariaLabel={t("settings:tabs.ariaLabel")}
              className="max-md:-mx-fluid-x max-md:px-fluid-x max-md:scroll-px-fluid-x"
            >
              {/* Same order as SETTINGS_TABS: the tab index maps to its id. */}
              <Tab label={t("settings:tabs.account")} />
              <Tab label={t("settings:tabs.general")} />
              <Tab label={t("settings:tabs.security")} />
              <Tab label={t("settings:tabs.notifications")} />
              <Tab label={t("settings:tabs.sessions")} />
              <Tab label={t("settings:tabs.integrations")} />
            </Tabs>
          </div>

          {/* Single stable tabpanel: aria-labelledby points at the active tab
              button id; aria-controls on every Tab points at this section. */}
          <section
            id={settingsPanelId}
            role="tabpanel"
            aria-labelledby={activeTabId}
            tabIndex={0}
            className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2 focus-visible:ring-offset-page"
          >
            {tab === SETTINGS_TAB.ACCOUNT && (
              <SettingsAccount
                setSnackbar={setSnackbar}
                editRequested={editRequested}
                onEditEnd={clearEditRequest}
              />
            )}
            {tab === SETTINGS_TAB.GENERAL && <SettingsGeneral setSnackbar={setSnackbar} />}
            {tab === SETTINGS_TAB.SECURITY && (
              <SettingsSecurity setSnackbar={setSnackbar} openStepUpFor={openStepUpFor} />
            )}
            {tab === SETTINGS_TAB.NOTIFICATIONS && (
              <SettingsNotifications setSnackbar={setSnackbar} />
            )}
            {tab === SETTINGS_TAB.SESSIONS && (
              <SettingsSessions
                setSnackbar={setSnackbar}
                openStepUpFor={openStepUpFor}
                isActive={tab === SETTINGS_TAB.SESSIONS}
              />
            )}
            {tab === SETTINGS_TAB.INTEGRATIONS && (
              <SettingsIntegrations setSnackbar={setSnackbar} />
            )}
          </section>

          {/* StepUp Dialog */}
          {dialogId !== null && (
            <StepUpDialog
              key={dialogId}
              open
              onClose={() => closeStepUp(dialogId)}
              onCompleted={() => completeStepUp(dialogId)}
            />
          )}

          {/* Global Snackbar for Settings Page */}
          <Snackbar
            open={Boolean(snackbar)}
            message={snackbar?.text ?? ""}
            severity={snackbar?.severity}
            onClose={() => setSnackbar(null)}
            autoHideDuration={6000}
            anchorOrigin={{ vertical: "bottom", horizontal: "right" }}
          >
            {snackbar ? (
              <div
                role={snackbar.severity === "error" ? "alert" : "status"}
                // The Snackbar's region announces a status, so the toast is not live itself.
                aria-live={snackbar.severity === "error" ? undefined : "off"}
                className={`rounded-lg border px-4 py-3 text-sm font-medium ${
                  snackbar.severity === "error"
                    ? "bg-error-bg text-error-text border-error-text/[calc(var(--opacity-dim)*100%)]"
                    : snackbar.severity === "success"
                      ? "bg-success-bg text-success-text border-success-text/[calc(var(--opacity-dim)*100%)]"
                      : "bg-surface-raised text-text-primary border-border-subtle"
                }`}
              >
                {snackbar.text}
              </div>
            ) : null}
          </Snackbar>
        </div>
      </div>
    </PageLayout>
  )
}
