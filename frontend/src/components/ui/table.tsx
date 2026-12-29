import * as React from "react"
import { cn } from "@/utils/cn"

function TableImpl(
  props: Omit<React.HTMLAttributes<HTMLTableElement>, "className">,
  ref: React.ForwardedRef<HTMLTableElement>
) {
  return (
    <div className="relative w-full overflow-auto">
      <table ref={ref} {...props} className="w-full caption-bottom text-sm" />
    </div>
  )
}
const Table = React.forwardRef<
  HTMLTableElement,
  Omit<React.HTMLAttributes<HTMLTableElement>, "className">
>(TableImpl)

function TableHeaderImpl(
  props: Omit<React.HTMLAttributes<HTMLTableSectionElement>, "className">,
  ref: React.ForwardedRef<HTMLTableSectionElement>
) {
  return <thead ref={ref} {...props} className="[&_tr]:border-b" />
}
const TableHeader = React.forwardRef<
  HTMLTableSectionElement,
  Omit<React.HTMLAttributes<HTMLTableSectionElement>, "className">
>(TableHeaderImpl)

function TableBodyImpl(
  props: Omit<React.HTMLAttributes<HTMLTableSectionElement>, "className">,
  ref: React.ForwardedRef<HTMLTableSectionElement>
) {
  return <tbody ref={ref} {...props} className="[&_tr:last-child]:border-0" />
}
const TableBody = React.forwardRef<
  HTMLTableSectionElement,
  Omit<React.HTMLAttributes<HTMLTableSectionElement>, "className">
>(TableBodyImpl)

function TableRowImpl(
  props: Omit<React.HTMLAttributes<HTMLTableRowElement>, "className">,
  ref: React.ForwardedRef<HTMLTableRowElement>
) {
  return (
    <tr
      ref={ref}
      {...props}
      // The divider takes the global default border colour (--border-subtle).
      className="border-b transition-colors hover:bg-surface-hover/50 data-[state=selected]:bg-brand-subtle"
    />
  )
}
const TableRow = React.forwardRef<
  HTMLTableRowElement,
  Omit<React.HTMLAttributes<HTMLTableRowElement>, "className">
>(TableRowImpl)

function TableHeadImpl(
  props: Omit<React.ThHTMLAttributes<HTMLTableCellElement>, "className">,
  ref: React.ForwardedRef<HTMLTableCellElement>
) {
  return (
    <th
      ref={ref}
      {...props}
      className="h-10 px-2 text-left align-middle font-medium text-text-secondary [&:has([role=checkbox])]:pr-0"
    />
  )
}
const TableHead = React.forwardRef<
  HTMLTableCellElement,
  Omit<React.ThHTMLAttributes<HTMLTableCellElement>, "className">
>(TableHeadImpl)

function TableCellImpl(
  { className, ...props }: React.TdHTMLAttributes<HTMLTableCellElement>,
  ref: React.ForwardedRef<HTMLTableCellElement>
) {
  return (
    <td
      ref={ref}
      className={cn("p-2 align-middle [&:has([role=checkbox])]:pr-0", className)}
      {...props}
    />
  )
}
const TableCell = React.forwardRef<
  HTMLTableCellElement,
  React.TdHTMLAttributes<HTMLTableCellElement>
>(TableCellImpl)

export { Table, TableHeader, TableBody, TableHead, TableRow, TableCell }
