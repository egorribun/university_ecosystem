import type { RowData } from "@tanstack/react-table"
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from "lucide-react"

import { Button } from "@/components/ui/Button"
import { Select } from "@/components/ui/Select"
import { useTranslation } from "react-i18next"
import type { DataTableInstance } from "./dataTableFeatures"

interface DataTablePaginationProps<TData extends RowData> {
  table: DataTableInstance<TData>
}

export function DataTablePagination<TData extends RowData>({
  table,
}: DataTablePaginationProps<TData>) {
  const { t } = useTranslation(["common"])
  const pageCount = table.getPageCount()
  if (pageCount === 0) return null
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-2">
      <div className="flex-1 text-sm text-text-secondary">
        {t("common:pagination.selected", {
          selected: table.getFilteredSelectedRowModel().rows.length,
          total: table.getFilteredRowModel().rows.length,
        })}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 lg:gap-x-8">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium" id="data-table-pagination-pagesize-label">
            {t("common:pagination.rowsPerPage")}
          </p>
          <Select
            value={`${table.state.pagination.pageSize}`}
            onValueChange={(value) => {
              table.setPageSize(Number(value))
            }}
            options={[10, 20, 30, 40, 50].map((pageSize) => ({
              label: `${pageSize}`,
              value: `${pageSize}`,
            }))}
            className="w-20"
            // connect the visible label via aria-labelledby
            // so the combobox button has an accessible name (axe `button-name`
            // failed on /admin/users without this).
            aria-labelledby="data-table-pagination-pagesize-label"
          />
        </div>
        {/* One line: "Страница 1 из 1" is wider than the column it used to get. */}
        <div className="flex min-w-24 items-center justify-center whitespace-nowrap text-sm font-medium">
          {t("common:pagination.pageOf", {
            current: table.state.pagination.pageIndex + 1,
            total: pageCount,
          })}
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            className="hidden size-11 p-0 lg:flex"
            onClick={() => table.setPageIndex(0)}
            disabled={!table.getCanPreviousPage()}
          >
            <span className="sr-only">{t("common:pagination.firstPage")}</span>
            <ChevronsLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            variant="outline"
            className="size-11 p-0"
            onClick={() => table.previousPage()}
            disabled={!table.getCanPreviousPage()}
          >
            <span className="sr-only">{t("common:pagination.prevPage")}</span>
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            variant="outline"
            className="size-11 p-0"
            onClick={() => table.nextPage()}
            disabled={!table.getCanNextPage()}
          >
            <span className="sr-only">{t("common:pagination.nextPage")}</span>
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button
            variant="outline"
            className="hidden size-11 p-0 lg:flex"
            onClick={() => table.setPageIndex(pageCount - 1)}
            disabled={!table.getCanNextPage()}
          >
            <span className="sr-only">{t("common:pagination.lastPage")}</span>
            <ChevronsRight className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </div>
  )
}
