import { createFileRoute } from "@tanstack/react-router"
import { lazy } from "react"
import * as v from "valibot"
import { mapSearchSchema } from "@/features/map/schema"
import { loadMapLibre } from "@/features/map/loadMapLibre"

const MapPage = lazy(() => import("@/pages/Map"))

export const Route = createFileRoute("/_auth/map")({
  beforeLoad: ({ cause }) =>
    cause === "preload"
      ? loadMapLibre().then(
          () => undefined,
          () => undefined
        )
      : undefined,
  // Explicit 'data-only' override under parent `_auth.tsx` (`ssr: true`):
  // /map mounts maplibre-gl-js (WebGL/canvas) + WeatherParticles canvas, which
  // are browser-only. Loader and beforeLoad run server-side while the page
  // component mounts on the client.
  ssr: "data-only",
  validateSearch: (search: Record<string, unknown>) => v.parse(mapSearchSchema, search),
  component: MapPage,
})
