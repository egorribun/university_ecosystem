import { AppearanceSection } from "./sections"

export function SettingsGeneral() {
  return (
    <div className="flex w-full flex-col gap-8 sm:gap-10 xl:max-w-(--layout-max-page) 2xl:gap-12 animate-fade-in delay-200">
      <AppearanceSection />
    </div>
  )
}
