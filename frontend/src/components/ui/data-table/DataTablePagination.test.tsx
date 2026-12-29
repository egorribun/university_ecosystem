import { describe, expect, it, vi } from "vitest"
import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { DataTablePagination } from "./DataTablePagination"
import type { DataTableInstance } from "./dataTableFeatures"
import { expectBaseUtility } from "@/tests/helpers/expectBaseUtility"

type TestRow = Record<string, never>

function makeTable(): DataTableInstance<TestRow> {
  return {
    getFilteredSelectedRowModel: () => ({ rows: [{}] }),
    getFilteredRowModel: () => ({ rows: [{}, {}, {}, {}] }),
    state: { pagination: { pageIndex: 1, pageSize: 20 } },
    getPageCount: () => 3,
    getCanPreviousPage: () => true,
    getCanNextPage: () => true,
    setPageSize: vi.fn(),
    setPageIndex: vi.fn(),
    previousPage: vi.fn(),
    nextPage: vi.fn(),
  } as unknown as DataTableInstance<TestRow>
}

describe("DataTablePagination", () => {
  it("changes page size and dispatches all navigation actions", async () => {
    const user = userEvent.setup()
    const table = makeTable()
    render(<DataTablePagination table={table} />)

    expect(screen.getByText(/1 of 4 row\(s\) selected/)).toBeInTheDocument()
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument()
    expect(screen.getByText("Page 2 of 3")).toHaveClass("whitespace-nowrap", "min-w-24")

    await user.click(screen.getByRole("combobox"))
    await user.click(screen.getByRole("option", { name: "50" }))

    const buttons = screen.getAllByRole("button")
    expect(buttons).toHaveLength(4)
    for (const button of buttons) await user.click(button)

    expect(table.setPageSize).toHaveBeenCalledWith(50)
    expect(table.setPageIndex).toHaveBeenNthCalledWith(1, 0)
    expect(table.previousPage).toHaveBeenCalledOnce()
    expect(table.nextPage).toHaveBeenCalledOnce()
    expect(table.setPageIndex).toHaveBeenNthCalledWith(2, 2)
  })

  it("keeps navigation at the 44px target and lets the controls wrap on narrow screens", () => {
    const { container } = render(<DataTablePagination table={makeTable()} />)
    for (const button of screen.getAllByRole("button")) {
      expectBaseUtility(button, "width", "calc(var(--spacing) * 11)")
      expectBaseUtility(button, "height", "calc(var(--spacing) * 11)")
    }
    const row = container.firstElementChild as HTMLElement
    expectBaseUtility(row, "flex-wrap", "wrap")
    expectBaseUtility(row.lastElementChild as HTMLElement, "flex-wrap", "wrap")
    // The Select trigger sets its own 48px height; a fixed wrapper height clipped its layout box.
    expect(screen.getByRole("combobox").parentElement).not.toHaveClass("h-8")
  })

  it("renders nothing when the table has zero pages", () => {
    const emptyTable = {
      getFilteredSelectedRowModel: () => ({ rows: [] }),
      getFilteredRowModel: () => ({ rows: [] }),
      state: { pagination: { pageIndex: 0, pageSize: 10 } },
      getPageCount: () => 0,
      getCanPreviousPage: () => false,
      getCanNextPage: () => false,
      setPageSize: vi.fn(),
      setPageIndex: vi.fn(),
      previousPage: vi.fn(),
      nextPage: vi.fn(),
    } as unknown as DataTableInstance<TestRow>

    const { container } = render(<DataTablePagination table={emptyTable} />)

    expect(container.firstChild).toBeNull()
    expect(screen.queryByText(/Page 1 of 0/)).not.toBeInTheDocument()
  })
})

describe("DataTablePagination in Russian", () => {
  it("renders the selection and page summaries without English text", async () => {
    const { default: i18n } = await import("@/i18n/config")
    await i18n.changeLanguage("ru")
    render(<DataTablePagination table={makeTable()} />)

    expect(screen.getByText("Выбрано: 1 из 4")).toBeInTheDocument()
    expect(screen.getByText("Страница 2 из 3")).toBeInTheDocument()
    expect(screen.queryByText(/row\(s\) selected|Page \d/)).not.toBeInTheDocument()
  })
})
