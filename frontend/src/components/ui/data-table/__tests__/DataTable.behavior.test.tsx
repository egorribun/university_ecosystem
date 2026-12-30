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
import { createLazyI18n } from "@/tests/helpers/lazyI18n"

type StudentRow = {
  id: string
  name: string
  score: number
  notes: string
}

function renderWithOnDemandCommonI18n(ui: ReactElement) {
  const loadedNamespaces: string[] = []
  const i18n = createLazyI18n(
    { common: enCommon },
    { defaultNS: "navigation", requestedNamespaces: loadedNamespaces }
  )
  const view = render(<I18nextProvider i18n={i18n}>{ui}</I18nextProvider>)
  return { ...view, i18n, loadedNamespaces }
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
    const view = renderWithOnDemandCommonI18n(<StandaloneColumnHeaderHarness />)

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

    const firstView = renderWithOnDemandCommonI18n(<DataTable columns={threeColumns} data={[]} />)
    const threeColBody = screen.getByRole("table").querySelector("tbody")!
    const threeColCell = within(threeColBody).getByRole("cell")
    expect(threeColCell).toHaveAttribute("colspan", "3")
    await waitFor(() => {
      expect(threeColCell).toHaveTextContent("No results.")
    })
    firstView.unmount()

    renderWithOnDemandCommonI18n(<DataTable<StudentRow> columns={[]} data={[]} />)
    const zeroColBody = screen.getByRole("table").querySelector("tbody")!
    const zeroColCell = within(zeroColBody).getByRole("cell")
    expect(zeroColCell).toHaveAttribute("colspan", "1")
    await waitFor(() => {
      expect(zeroColCell).toHaveTextContent("No results.")
    })
  })

  it("resets pagination to page 1 when sorting changes with autoResetPageIndex disabled", async () => {
    const user = userEvent.setup()
    const sortableColumns: DataTableColumnDef<StudentRow>[] = [
      { accessorKey: "name", header: "Name" },
      {
        accessorKey: "score",
        header: ({ column }) => <DataTableColumnHeader column={column} title="Score" />,
      },
    ]
    const sortableData: StudentRow[] = Array.from({ length: 25 }, (_, index) => ({
      id: `${index + 1}`,
      name: `Student ${String(25 - index).padStart(2, "0")}`,
      score: ((index * 7 + 10) % 25) + 1,
      notes: `Note ${index + 1}`,
    }))

    renderWithOnDemandCommonI18n(
      <DataTable columns={sortableColumns} data={sortableData} autoResetPageIndex={false} />
    )

    expect(await screen.findByText("Page 1 of 3")).toBeInTheDocument()
    const body = screen.getByRole("table").querySelector("tbody")!
    expect(within(body).getAllByRole("row")[0]!).toHaveTextContent("Student 25")

    await user.click(screen.getByRole("button", { name: "Go to next page" }))
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument()
    const pageTwoRows = within(body).getAllByRole("row")
    expect(pageTwoRows).toHaveLength(10)
    expect(pageTwoRows[0]!).toHaveTextContent("Student 15")
    expect(within(body).queryByText("Student 05")).not.toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Score, not sorted" }))
    expect(screen.getByRole("button", { name: "Score, sorted ascending" })).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText("Page 1 of 3")).toBeInTheDocument()
    })
    const sortedRows = within(body).getAllByRole("row")
    expect(sortedRows).toHaveLength(10)
    const firstSortedCells = within(sortedRows[0]!).getAllByRole("cell")
    expect(firstSortedCells.map((cell) => cell.textContent)).toEqual(["Student 05", "1"])
  })

  it("resets pagination to page 1 when data empties with autoResetPageIndex disabled", async () => {
    const user = userEvent.setup()
    const columns: DataTableColumnDef<StudentRow>[] = [
      { accessorKey: "name", header: "Name" },
      { accessorKey: "score", header: "Score" },
    ]
    const rows: StudentRow[] = Array.from({ length: 15 }, (_, index) => ({
      id: `${index + 1}`,
      name: `Student ${String(index + 1).padStart(2, "0")}`,
      score: index + 1,
      notes: `Note ${index + 1}`,
    }))

    const view = renderWithOnDemandCommonI18n(
      <DataTable columns={columns} data={rows} autoResetPageIndex={false} />
    )

    expect(await screen.findByText("Page 1 of 2")).toBeInTheDocument()
    const initialBody = screen.getByRole("table").querySelector("tbody")!
    expect(within(initialBody).getAllByRole("row")[0]!).toHaveTextContent("Student 01")

    await user.click(screen.getByRole("button", { name: "Go to next page" }))
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument()
    const pageTwoRows = within(initialBody).getAllByRole("row")
    expect(pageTwoRows).toHaveLength(5)
    expect(pageTwoRows[0]!).toHaveTextContent("Student 11")

    view.rerender(
      <I18nextProvider i18n={view.i18n}>
        <DataTable columns={columns} data={[]} autoResetPageIndex={false} />
      </I18nextProvider>
    )
    expect(await screen.findByText("No results.")).toBeInTheDocument()
    expect(screen.queryByText(/Page \d+ of \d+/)).not.toBeInTheDocument()

    view.rerender(
      <I18nextProvider i18n={view.i18n}>
        <DataTable columns={columns} data={rows} autoResetPageIndex={false} />
      </I18nextProvider>
    )
    await waitFor(() => {
      expect(screen.getByText("Page 1 of 2")).toBeInTheDocument()
    })
    const restoredBody = screen.getByRole("table").querySelector("tbody")!
    const restoredRows = within(restoredBody).getAllByRole("row")
    expect(restoredRows).toHaveLength(10)
    expect(restoredRows[0]!).toHaveTextContent("Student 01")
  })
})
