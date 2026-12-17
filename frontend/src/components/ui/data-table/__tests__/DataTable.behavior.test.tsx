// Behavioral tests for DataTable empty colSpan and DataTableColumnHeader on-demand i18n namespace.
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useTable, type SortingState } from "@tanstack/react-table"
import { useState, type ReactElement } from "react"
import { I18nextProvider } from "react-i18next"
import { describe, expect, it, vi } from "vitest"

vi.mock("framer-motion", async () =>
  (await import("@/tests/helpers/framerMotionMock")).framerMotionMock()
)

import { DataTable } from "@/components/ui/data-table/DataTable"
import { DataTableColumnHeader } from "@/components/ui/data-table/DataTableColumnHeader"
import {
  dataTableFeatures,
  type DataTableColumnDef,
} from "@/components/ui/data-table/dataTableFeatures"
import enCommon from "@/i18n/locales/en/common.json"
import { createLazyI18n } from "@/tests/__tests__/lazyI18nTestHelper"

type StudentRow = {
  id: string
  name: string
  score: number
  notes: string
}

async function renderWithOnDemandCommonI18n(ui: ReactElement) {
  const loadedNamespaces: string[] = []
  const i18n = await createLazyI18n(
    { common: enCommon },
    {
      defaultNS: "navigation",
      onLoadNamespace: (_language, namespace) => {
        loadedNamespaces.push(namespace)
      },
    }
  )
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return { ...view, loadedNamespaces }
}

const standaloneHeaderColumns: DataTableColumnDef<StudentRow>[] = [
  {
    accessorKey: "score",
    header: ({ column }) => <DataTableColumnHeader column={column} title="Score" />,
  },
]

const standaloneHeaderData: StudentRow[] = [
  { id: "1", name: "Alice", score: 85, notes: "Honors" },
  { id: "2", name: "Bob", score: 92, notes: "Lab lead" },
]

function StandaloneColumnHeaderHarness() {
  const [sorting, setSorting] = useState<SortingState>(Array.of())
  const table = useTable({
    features: dataTableFeatures,
    data: standaloneHeaderData,
    columns: standaloneHeaderColumns,
    state: { sorting },
    onSortingChange: setSorting,
  })
  const scoreColumn = table.getColumn("score")
  if (!scoreColumn) return null
  return <DataTableColumnHeader column={scoreColumn} title="Score" />
}

describe("DataTable and DataTableColumnHeader behavior", () => {
  it("loads the common namespace on demand for DataTableColumnHeader and cycles sort direction", async () => {
    const user = userEvent.setup()
    const view = await renderWithOnDemandCommonI18n(<StandaloneColumnHeaderHarness />)

    expect(view.loadedNamespaces).toContain("common")
    await user.click(await screen.findByRole("button", { name: "Score, not sorted" }))
    expect(screen.getByRole("button", { name: "Score, sorted ascending" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Score, sorted ascending" }))
    expect(screen.getByRole("button", { name: "Score, sorted descending" })).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Score, sorted descending" }))
    expect(screen.getByRole("button", { name: "Score, sorted ascending" })).toBeInTheDocument()
  })

  it("spans all columns on an empty DataTable and falls back to colSpan=1 when columns are empty", async () => {
    const threeColumns: DataTableColumnDef<StudentRow>[] = [
      { accessorKey: "name", header: "Name" },
      { accessorKey: "score", header: "Score" },
      { accessorKey: "notes", header: "Notes" },
    ]

    const firstView = await renderWithOnDemandCommonI18n(
      <DataTable columns={threeColumns} data={[]} />
    )
    const threeColBody = screen.getByRole("table").querySelector("tbody")!
    const threeColCell = within(threeColBody).getByRole("cell")
    expect(threeColCell).toHaveAttribute("colspan", "3")
    await waitFor(() => {
      expect(threeColCell).toHaveTextContent("No results.")
    })
    firstView.unmount()

    await renderWithOnDemandCommonI18n(<DataTable<StudentRow> columns={[]} data={[]} />)
    const zeroColBody = screen.getByRole("table").querySelector("tbody")!
    const zeroColCell = within(zeroColBody).getByRole("cell")
    expect(zeroColCell).toHaveAttribute("colspan", "1")
    await waitFor(() => {
      expect(zeroColCell).toHaveTextContent("No results.")
    })
  })
})
