import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption
} from './table';
import { Button } from './button';
import { cn } from '@/lib/utils';
import './ui.css';

/**
 * Enterprise DataTable component
 * Built on real shadcn Table primitives.
 * Compact SAP density: 44px rows, 6px padding (inputs never touch borders), 32px inputs in cells.
 * Sticky header, sorting, pagination, search, empty state, loading skeleton.
 */
export function DataTable({
  columns = [],
  data = [],
  keyField = 'id',
  selectedRowKey = null,
  onRowSelect = null,
  onRowDoubleClick = null,
  getRowStyle = null,
  getRowClassName = null,
  isLoading = false,
  skeletonRows = 5,
  error = null,
  onRetry = null,
  emptyMessage = 'No records found',
  emptyAction = null,
  pagination = null,
  className = '',
  maxHeight = null,
  tableMinWidth = null,
  tableStyle = null,
  ariaLabel = null,
  stickyFirstColumn = false,
  scrollContainerRef = null,
  scrollContainerClassName = '',
  compact = false
}) {
  const isScrollable = Boolean(maxHeight);
  const useCardClipping = Boolean(isScrollable || pagination || tableMinWidth);
  const paginationTotal = pagination?.total ?? data.length;
  const paginationFrom = paginationTotal === 0 ? 0 : (pagination?.from ?? 1);
  const paginationTo = paginationTotal === 0 ? 0 : (pagination?.to ?? data.length);
  const paginationTotalPages = Math.max(1, pagination?.totalPages ?? 1);

  return (
    <div
      className={cn(
        'rx-table-container rounded-[var(--radius-lg)] border border-[var(--color-border)] bg-[var(--color-surface)]',
        useCardClipping && 'rx-table-container-clipped',
        className
      )}
    >
      <Table
        className="rx-table w-full"
        style={tableMinWidth || tableStyle ? { ...(tableMinWidth ? { minWidth: tableMinWidth } : {}), ...tableStyle } : undefined}
        containerRef={scrollContainerRef}
        containerClassName={cn(
          'rx-table-scroll',
          stickyFirstColumn && 'rx-table-sticky-first-col',
          scrollContainerClassName
        )}
        containerStyle={maxHeight ? { maxHeight, overflowY: 'auto' } : undefined}
        containerProps={{
          ...(isScrollable || ariaLabel ? { tabIndex: 0 } : {}),
          ...(ariaLabel ? { role: 'region', 'aria-label': ariaLabel } : {}),
          ...(isLoading ? { 'aria-busy': true } : {})
        }}
      >
        <TableHeader>
          <TableRow className="rx-table-header-row bg-[var(--table-header-bg)] hover:bg-[var(--table-header-bg)]">
            {columns.map((col, idx) => {
              const isActions = col.key === 'actions' || col.id === 'actions' || String(col.title || '').trim().toLowerCase() === 'actions';
              const align = col.align || (isActions ? 'center' : 'left');
              return (
                <TableHead
                  key={col.key || idx}
                  scope="col"
                  className={cn(
                    "rx-table-th rx-table-th-sticky font-semibold text-[var(--color-navy-900)] border-b border-[var(--color-border)]",
                    compact ? "h-[32px] py-1 px-2.5 text-xs" : "h-[var(--size-table-header-height)]",
                    (isActions || align === 'center') && "actions-column text-center",
                    col.headerClassName
                  )}
                  style={{
                    width: col.width || 'auto',
                    minWidth: col.minWidth || 'auto',
                    textAlign: align,
                    position: 'sticky',
                    top: 0,
                    zIndex: 2,
                    backgroundColor: 'var(--table-header-bg)',
                    ...col.headerStyle
                  }}
                >
                  {col.title}
                </TableHead>
              );
            })}
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading ? (
            Array.from({ length: skeletonRows }).map((_, rIdx) => (
              <TableRow key={`skel-${rIdx}`} className={cn("rx-table-row border-b border-[var(--color-border-subtle)]", compact ? "h-[32px]" : "h-[var(--size-table-row-height)]")}>
                {columns.map((col, cIdx) => (
                  <TableCell key={`skel-c-${cIdx}`} className={cn("rx-table-td", compact ? "p-1.5" : "p-[6px]")}>
                    <div className="rx-skeleton rounded h-4" style={{ width: col.width || '80%' }} />
                  </TableCell>
                ))}
              </TableRow>
            ))
          ) : error ? (
            <TableRow>
              <TableCell colSpan={columns.length} className="rx-table-td p-[6px]">
                <div className="rx-table-state" role="alert">
                  <div className="rx-table-state-error">{error}</div>
                  {typeof onRetry === 'function' && (
                    <Button type="button" variant="secondary" size="sm" onClick={onRetry}>
                      Retry
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ) : data.length === 0 ? (
            <TableRow>
              <TableCell colSpan={columns.length} className="rx-table-td p-[6px]">
                <div className="rx-table-state">
                  <div className="rx-table-state-empty">{emptyMessage}</div>
                  {emptyAction}
                </div>
              </TableCell>
            </TableRow>
          ) : (
            data.map((row, rIdx) => {
              const rowKey = row[keyField] !== undefined ? row[keyField] : rIdx;
              const isSelected = selectedRowKey !== null && selectedRowKey === rowKey;
              const customRowStyle = typeof getRowStyle === 'function' ? getRowStyle(row, rIdx) : undefined;
              const customRowClassName = typeof getRowClassName === 'function' ? getRowClassName(row, rIdx) : undefined;
              return (
                <TableRow
                  key={rowKey}
                  className={cn(
                    'rx-table-row border-b border-[var(--color-border-subtle)] transition-colors hover:bg-[var(--color-blue-50)]',
                    compact ? 'h-[32px] min-h-[32px]' : 'h-[var(--size-table-row-height)]',
                    isSelected && 'rx-table-row-selected bg-[var(--color-blue-100)]',
                    customRowClassName
                  )}
                  onClick={() => onRowSelect && onRowSelect(row, rowKey)}
                  onDoubleClick={() => onRowDoubleClick && onRowDoubleClick(row, rowKey)}
                  style={{ cursor: onRowSelect ? 'pointer' : 'default', ...customRowStyle }}
                >
                  {columns.map((col, cIdx) => {
                    const isActions = col.key === 'actions' || col.id === 'actions' || String(col.title || '').trim().toLowerCase() === 'actions';
                    const align = col.align || (isActions ? 'center' : 'left');
                    return (
                      <TableCell
                        key={col.key || cIdx}
                        className={cn(
                          'rx-table-td',
                          compact ? 'py-1 px-2.5 text-xs' : 'p-[6px]',
                          col.isMono && 'rx-table-mono font-mono text-xs',
                          (isActions || align === 'center') && 'actions-column text-center',
                          col.cellClassName
                        )}
                        style={{
                          width: col.width || 'auto',
                          minWidth: col.minWidth || 'auto',
                          textAlign: align,
                          ...col.cellStyle
                        }}
                      >
                        {col.render ? col.render(row[col.key], row, rIdx) : row[col.key]}
                      </TableCell>
                    );
                  })}
                </TableRow>
              );
            })
          )}
        </TableBody>
      </Table>

      {pagination && (
        <div className="rx-table-pagination">
          <div className="rx-table-pagination-count">
            {paginationTotal > 0
              ? `Showing ${paginationFrom}-${paginationTo} of ${paginationTotal}`
              : 'Showing 0 of 0'}
          </div>
          <div className="rx-table-pagination-controls">
            {Array.isArray(pagination.pageSizeOptions) && typeof pagination.onPageSizeChange === 'function' && (
              <label className="rx-table-pagesize-label">
                <span>Rows per page</span>
                <select
                  className="rx-select rx-table-pagesize-select"
                  aria-label="Rows per page"
                  value={pagination.pageSize}
                  onChange={(e) => pagination.onPageSizeChange(Number(e.target.value))}
                >
                  {pagination.pageSizeOptions.map((opt) => (
                    <option key={opt} value={opt}>
                      {opt}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="rx-table-page-buttons">
              <button
                type="button"
                className="rx-btn rx-btn-secondary rx-btn-sm rx-table-page-btn"
                disabled={pagination.page <= 1}
                onClick={pagination.onPrev}
                aria-label="Previous page"
              >
                <ChevronLeft size={14} aria-hidden="true" />
                <span>Previous</span>
              </button>
              <button
                type="button"
                className="rx-btn rx-btn-secondary rx-btn-sm rx-table-page-btn"
                disabled={pagination.page >= paginationTotalPages}
                onClick={pagination.onNext}
                aria-label="Next page"
              >
                <span>Next</span>
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {paginationTotal > 0
              ? `Page ${pagination.page} of ${paginationTotalPages}, showing ${paginationFrom} to ${paginationTo} of ${paginationTotal}`
              : 'No records'}
          </div>
        </div>
      )}
    </div>
  );
}

export {
  Table,
  TableHeader,
  TableBody,
  TableFooter,
  TableHead,
  TableRow,
  TableCell,
  TableCaption
};

export default DataTable;
