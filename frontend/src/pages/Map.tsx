import { Suspense, lazy } from "react"
import "@/styles/tokens/map.css"
import Layout from "@/components/Layout"
import PageFadeIn from "@/components/motion/PageFadeIn"
import { Skeleton } from "@/components/ui/Skeleton"
import { MapHeader } from "@/components/map/MapHeader"
import { FeatureErrorBoundary } from "@/components/error/FeatureErrorBoundary"

const MapFeature = lazy(() =>
  import("@/features/map/MapFeature").then((m) => ({ default: m.MapFeature }))
)

/**
 * Placeholder with MapFeature's own layout: the real page header, the weather
 * pill row, the search-and-chips row and the bordered map viewport, so the
 * page does not shift when the lazy feature replaces it.
 */
function MapSkeleton() {
  return (
    <div className="map-theme relative w-full py-6 sm:py-8 md:py-10 px-4 sm:px-6 md:px-10 lg:px-14">
      <MapHeader />
      <Skeleton rounded="full" className="mb-4 h-11 w-20 sm:w-28" />
      <div className="mb-4 flex flex-col gap-3 sm:flex-row">
        <Skeleton rounded="xl" className="h-11 w-full sm:w-64 sm:shrink-0 lg:w-72" />
        <Skeleton rounded="full" className="h-11 w-full sm:flex-1" />
      </div>
      <Skeleton
        rounded="xl"
        className="map-viewport box-content w-full border border-transparent"
        data-testid="map-skeleton-viewport"
      />
    </div>
  )
}

export default function MapPage() {
  return (
    <Layout>
      <PageFadeIn>
        {/* Wave 112 — wrap MapLibre GL in FeatureErrorBoundary so a runtime
            error inside the heavy 3D renderer doesn't crash the navbar/layout. */}
        <FeatureErrorBoundary featureName="map">
          <Suspense fallback={<MapSkeleton />}>
            <MapFeature />
          </Suspense>
        </FeatureErrorBoundary>
      </PageFadeIn>
    </Layout>
  )
}
