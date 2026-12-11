import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import FioriPageHeader from './FioriPageHeader';
import { DataTable } from './ui/DataTable';
import { FieldWrapper } from './ui/FieldWrapper';
import { Select } from './ui/select';
import { SearchInput } from './ui/search-input';
import { Input } from './ui/input';
import { Button } from './ui/button';
import { getMyActivity } from '../services/api';
import { activityArea, activityLabel } from '../utils/activityFormat';
import './MyActivityView.css';

const DEFAULT_PAGE_SIZE = 25;
const PAGE_SIZE_OPTIONS = [10, 25, 50, 100];
const PAGE_SIZE_STORAGE_KEY = 'rx_activity_page_size';

function getInitialPageSize() {
  try {
    const raw = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(PAGE_SIZE_STORAGE_KEY) : null;
    const parsed = Number(raw);
    if (PAGE_SIZE_OPTIONS.includes(parsed)) {
      return parsed;
    }
  } catch {}
  return DEFAULT_PAGE_SIZE;
}

const AREA_OPTIONS = [
  { value: '', label: 'All areas' },
  { value: 'bom', label: 'BOM' },
  { value: 'auth', label: 'Account' },
  { value: 'admin', label: 'Admin' }
];

const RESULT_OPTIONS = [
  { value: '', label: 'All results' },
  { value: 'success', label: 'Done' },
  { value: 'failed', label: 'Failed' }
];

function formatDateTime(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString([], {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

/** Ends the day at 23:59:59.999 local time so "To" includes that whole day. */
function endOfDayIso(dateStr) {
  const d = new Date(`${dateStr}T23:59:59.999`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function startOfDayIso(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * The signed-in user's own audit trail. The server filters by the session user,
 * so this page can never show someone else's actions.
 */
export default function MyActivityView({ onNavigateHome }) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(getInitialPageSize);
  const [searchText, setSearchText] = useState('');
  const [search, setSearch] = useState('');
  const [area, setArea] = useState('');
  const [result, setResult] = useState('');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [reloadToken, setReloadToken] = useState(0);
  const [state, setState] = useState({ loading: true, rows: [], count: 0, totalPages: 0, error: null, notConfigured: false });

  const rootRef = useRef(null);
  const headerWrapRef = useRef(null);
  const bodyRef = useRef(null);
  const filtersRef = useRef(null);
  const tableScrollRef = useRef(null);

  const scrollTableToTop = useCallback(() => {
    if (tableScrollRef.current) {
      tableScrollRef.current.scrollTop = 0;
    }
  }, []);

  // Measure header, filter bar, and page padding so only the table scrolls inside the viewport
  useLayoutEffect(() => {
    const rootEl = rootRef.current;
    if (!rootEl || typeof window === 'undefined') return undefined;

    const updateMaxHeight = () => {
      const topOffset = Math.max(0, rootEl.getBoundingClientRect().top);
      const headerHeight = headerWrapRef.current?.offsetHeight || 0;
      const filtersHeight = filtersRef.current?.offsetHeight || 0;
      const bodyEl = bodyRef.current;
      let bodyPadAndGaps = 64;
      if (bodyEl) {
        const cs = window.getComputedStyle(bodyEl);
        const padTop = parseFloat(cs.paddingTop) || 0;
        const padBottom = parseFloat(cs.paddingBottom) || 0;
        const gap = parseFloat(cs.rowGap || cs.gap) || 0;
        bodyPadAndGaps = padTop + padBottom + gap;
      }
      const paginationEl = rootEl.querySelector('.rx-table-pagination');
      const paginationHeight = paginationEl ? paginationEl.offsetHeight : 56;
      const totalChrome = Math.round(topOffset + headerHeight + filtersHeight + bodyPadAndGaps + paginationHeight + 4);
      rootEl.style.setProperty('--rx-activity-table-max-h', `max(20rem, calc(100vh - ${totalChrome}px))`);
    };

    updateMaxHeight();
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateMaxHeight);
      observer.observe(rootEl);
      if (headerWrapRef.current) observer.observe(headerWrapRef.current);
      if (filtersRef.current) observer.observe(filtersRef.current);
    }
    window.addEventListener('resize', updateMaxHeight);
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', updateMaxHeight);
    };
  }, [state.loading, state.count, state.error, state.notConfigured]);

  // Debounce typing in the search box
  useEffect(() => {
    const t = setTimeout(() => {
      const trimmed = searchText.trim();
      setSearch((prev) => {
        if (prev !== trimmed) {
          setPage(1);
        }
        return trimmed;
      });
    }, 300);
    return () => clearTimeout(t);
  }, [searchText]);

  useEffect(() => {
    const controller = new AbortController();
    setState((prev) => ({ ...prev, loading: true, error: null }));
    getMyActivity(
      {
        page,
        pageSize,
        q: search || undefined,
        feature: area || undefined,
        status: result || undefined,
        startDate: fromDate ? startOfDayIso(fromDate) : undefined,
        endDate: toDate ? endOfDayIso(toDate) : undefined
      },
      { signal: controller.signal }
    )
      .then((res) => {
        setState({
          loading: false,
          rows: Array.isArray(res?.data) ? res.data : [],
          count: res?.count || 0,
          totalPages: res?.totalPages || 0,
          error: null,
          notConfigured: Boolean(res?.notConfigured)
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setState({ loading: false, rows: [], count: 0, totalPages: 0, error: 'Your activity could not be loaded. Please try again.', notConfigured: false });
      });
    return () => controller.abort();
  }, [page, pageSize, search, area, result, fromDate, toDate, reloadToken]);

  useEffect(() => {
    scrollTableToTop();
  }, [page, pageSize, search, area, result, fromDate, toDate, scrollTableToTop]);

  const hasFilters = Boolean(searchText || area || result || fromDate || toDate);

  const clearFilters = () => {
    setSearchText('');
    setSearch('');
    setArea('');
    setResult('');
    setFromDate('');
    setToDate('');
    setPage(1);
    scrollTableToTop();
  };

  const handlePageSizeChange = (nextSize) => {
    if (!PAGE_SIZE_OPTIONS.includes(nextSize) || nextSize === pageSize) return;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(PAGE_SIZE_STORAGE_KEY, String(nextSize));
      }
    } catch {}
    setPageSize(nextSize);
    setPage(1);
    scrollTableToTop();
  };

  const columns = useMemo(() => [
    {
      key: 'created_at',
      title: 'When',
      width: '11rem',
      render: (value) => <span className="rx-activity-muted">{formatDateTime(value)}</span>
    },
    {
      key: 'area',
      title: 'Area',
      width: '6rem',
      render: (_, row) => <span className="rx-activity-tag">{activityArea(row)}</span>
    },
    {
      key: 'action',
      title: 'Action',
      width: '10rem',
      render: (_, row) => <span className="rx-activity-strong">{activityLabel(row)}</span>
    },
    {
      key: 'target',
      title: 'Object',
      minWidth: '10rem',
      isMono: true,
      render: (value) => value || '—'
    },
    {
      key: 'server_name',
      title: 'Server',
      width: '9rem',
      render: (value) => value || '—'
    },
    {
      key: 'status',
      title: 'Result',
      width: '6rem',
      render: (value) => (
        <span className={`rx-activity-badge ${value === 'failed' ? 'rx-activity-badge-failed' : 'rx-activity-badge-done'}`}>
          {value === 'failed' ? 'Failed' : 'Done'}
        </span>
      )
    },
    {
      key: 'message',
      title: 'Details',
      minWidth: '14rem',
      render: (value) => (
        <span className="rx-activity-message" title={value || ''}>{value || '—'}</span>
      )
    }
  ], []);

  const from = state.count === 0 ? 0 : (page - 1) * pageSize + 1;
  const to = Math.min(page * pageSize, state.count);
  const computedTotalPages = state.totalPages || Math.max(1, Math.ceil(state.count / pageSize));

  return (
    <div ref={rootRef} className="fiori-app-view-root rx-activity" style={{ width: '100%', height: '100%', overflowY: 'auto' }}>
      <div ref={headerWrapRef} className="rx-activity-header-wrap">
        <FioriPageHeader
          title="My activity"
          subtitle="Everything you did in RexaEdge, newest first. Only you and administrators can see this."
          breadcrumbs={[
            { label: 'Home', onClick: onNavigateHome },
            { label: 'My activity' }
          ]}
        />
      </div>

      <div ref={bodyRef} className="fiori-body rx-activity-body">
        <div ref={filtersRef} className="rx-activity-filters" role="search" aria-label="Filter your activity">
          <FieldWrapper label="Search" htmlFor="rx-activity-search" className="rx-activity-filter-search">
            <SearchInput
              id="rx-activity-search"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              onClear={() => setSearchText('')}
              placeholder="Material, plant or message"
            />
          </FieldWrapper>
          <FieldWrapper label="Area" htmlFor="rx-activity-area">
            <Select id="rx-activity-area" name="area" value={area} onChange={(e) => { setArea(e.target.value); setPage(1); }}>
              {AREA_OPTIONS.map((o) => <option key={o.value || 'all'} value={o.value}>{o.label}</option>)}
            </Select>
          </FieldWrapper>
          <FieldWrapper label="Result" htmlFor="rx-activity-result">
            <Select id="rx-activity-result" name="result" value={result} onChange={(e) => { setResult(e.target.value); setPage(1); }}>
              {RESULT_OPTIONS.map((o) => <option key={o.value || 'all'} value={o.value}>{o.label}</option>)}
            </Select>
          </FieldWrapper>
          <FieldWrapper label="From" htmlFor="rx-activity-from">
            <Input id="rx-activity-from" type="date" value={fromDate} max={toDate || undefined} onChange={(e) => { setFromDate(e.target.value); setPage(1); }} />
          </FieldWrapper>
          <FieldWrapper label="To" htmlFor="rx-activity-to">
            <Input id="rx-activity-to" type="date" value={toDate} min={fromDate || undefined} onChange={(e) => { setToDate(e.target.value); setPage(1); }} />
          </FieldWrapper>
          <div className="rx-activity-filter-actions">
            <Button type="button" variant="secondary" disabled={!hasFilters} onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        </div>

        {state.notConfigured ? (
          <div className="rx-activity-notice" role="status">
            Activity logging is not set up on this installation yet. Ask your administrator to run the logs migration.
          </div>
        ) : (
          <DataTable
            columns={columns}
            data={state.rows}
            keyField="id"
            isLoading={state.loading}
            skeletonRows={8}
            error={state.error}
            onRetry={() => setReloadToken((n) => n + 1)}
            emptyMessage="No activity found"
            emptyAction={hasFilters ? (
              <Button type="button" variant="secondary" size="sm" onClick={clearFilters}>
                Clear filters
              </Button>
            ) : null}
            maxHeight="var(--rx-activity-table-max-h, max(20rem, calc(100vh - 24rem)))"
            tableMinWidth="54rem"
            ariaLabel="Activity table"
            stickyFirstColumn
            scrollContainerRef={tableScrollRef}
            scrollContainerClassName="rx-activity-table-scroll"
            pagination={!state.loading && !state.error && state.count > 0 ? {
              page,
              totalPages: computedTotalPages,
              from,
              to,
              total: state.count,
              pageSize,
              pageSizeOptions: PAGE_SIZE_OPTIONS,
              onPageSizeChange: handlePageSizeChange,
              onPrev: () => setPage((p) => Math.max(1, p - 1)),
              onNext: () => setPage((p) => Math.min(computedTotalPages, p + 1))
            } : null}
          />
        )}
      </div>
    </div>
  );
}
