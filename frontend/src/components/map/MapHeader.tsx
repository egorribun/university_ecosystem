import { Map as MapIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { PageHeader } from "@/components/ui/PageHeader"

/**
 * MapHeader — the shared page header (ADR-057 "Page header") with the map's
 * navigation icon and its "Interactive" label pill. The search and category
 * row follows 16px below.
 */
export function MapHeader() {
  const { t } = useTranslation("map")

  return (
    <PageHeader icon={MapIcon} title={t("page.title")} badge={t("page.badge")} className="mb-4" />
  )
}
