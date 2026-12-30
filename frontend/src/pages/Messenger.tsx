import "@/styles/tokens/messenger.css"
import { FeatureErrorBoundary } from "@/components/error/FeatureErrorBoundary"
import { MessengerFeature } from "@/features/messenger"

/**
 * Messenger page — thin wrapper.
 *
 * Mirror of `pages/Activity.tsx` (reference implementation): the page
 * owns FeatureErrorBoundary chrome; the feature (`features/messenger/MessengerFeature`)
 * owns content + state. Does NOT use `<PageLayout>` because chat fills viewport
 * (h-full + overflow-hidden + mobile safe-area paddingBottom semantics inside
 * MessengerFeature) — incompatible with PageLayout's scrolling/max-width variants.
 *
 * Route `routes/_auth/messenger.tsx` lazy-imports this file and child route
 * `routes/_auth/messenger.$chatId.tsx` inherits it (setting only
 * `ssr: "data-only"`); `useMessengerController` reads `chatId` from URL
 * params so the same component renders for both routes.
 */
export default function Messenger() {
  return (
    <FeatureErrorBoundary featureName="messenger">
      <MessengerFeature />
    </FeatureErrorBoundary>
  )
}
