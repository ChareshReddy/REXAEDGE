import React, { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Filter, FilterX, RotateCcw, Info, Loader2, Save, AlertCircle, AlertTriangle } from 'lucide-react';
import { getVariantMatrix } from '../services/api';
import './VariantDeviationScreen.css';

/**
 * SAP "Deviation Quantity" screen (CS02 > Variant Data) for one BOM item, in RexaEdge styling.
 * Shown in place of the Change BOM table (not a popup); Back returns to the table.
 *
 * Layout follows SAP: Component Details, Filter On Characteristics, then the matrix of
 * component variants (rows) × header variants (columns). Fields are editable and edits are
 * kept by the parent (Change BOM) until the user leaves Change BOM.
 */

const matchesFilter = (value, filter) => {
  const f = String(filter || '').trim().toUpperCase();
  if (!f) return true;
  const v = String(value || '').toUpperCase();
  if (f.includes('*')) {
    const re = new RegExp(`^${f.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    return re.test(v);
  }
  return v === f;
};

const variantLabel = (v) => (
  v.values && v.values.some(Boolean)
    ? v.values.map((val) => String(val ?? '').trim()).join('|')
    : String(v.material || '').replace(/\s+\|\s*/g, '|')
);

// SAP shows item numbers without leading zeros and Component Details qty with three decimals
const sapItemNumber = (item) => String(item || '').replace(/^0+(?=\d)/, '');
const sapQuantity = (qty) => {
  const n = Number(String(qty ?? '').replace(/,/g, ''));
  return String(qty ?? '').trim() !== '' && Number.isFinite(n) ? n.toFixed(3) : String(qty ?? '');
};

// Grid cells drop trailing decimal zeros (100.000 -> 100, 2.500 -> 2.5, -0.405 -> -0.405)
const normalizeSign = (raw) => {
  let s = String(raw ?? '').trim().replace(/,/g, '.');
  if (/^[^-].*-$/.test(s)) {
    s = `-${s.slice(0, -1).trim()}`;
  }
  return s;
};

const formatCompactQty = (qty) => {
  const raw = normalizeSign(qty);
  if (raw === '' || raw === '-' || raw === '-.') return '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return String(qty ?? '').trim();
  if (n === 0) return '0';
  return n.toFixed(3).replace(/\.?0+$/, '');
};

const sanitizeQtyInput = (raw) => {
  const str = String(raw || '').trimStart();
  const neg = str.startsWith('-') ? '-' : '';
  let s = str.replace(/,/g, '.').replace(/[^0-9.]/g, '');
  const dotIdx = s.indexOf('.');
  if (dotIdx !== -1) {
    const intPart = s.slice(0, dotIdx);
    const decPart = s.slice(dotIdx + 1).replace(/\./g, '').slice(0, 3);
    s = `${intPart}.${decPart}`;
  }
  return `${neg}${s}`;
};

const areNumericEqual = (a, b) => {
  const sa = normalizeSign(a);
  const sb = normalizeSign(b);
  if (sa === '' && sb === '') return true;
  if (sa === '' || sb === '' || sa === '-' || sb === '-' || sa === '-.' || sb === '-.') return false;
  const na = Number(sa);
  const nb = Number(sb);
  if (!Number.isFinite(na) || !Number.isFinite(nb)) return sa === sb;
  return Math.abs(na - nb) < 1e-9;
};
const isNoEntriesWarning = (m) => m?.type === 'W' && /no\s+entries\s+in\s+fsh_bom_vd/i.test(String(m?.message || ''));

export default function VariantDeviationScreen({
  bom,
  row,
  edits = {},
  onEditsChange,
  onBack,
  onSave,
  readOnly = false,
  createMode = false,
  cache = null
}) {
  const [state, setState] = useState({ loading: true, error: null, data: null });
  const [reloadKey, setReloadKey] = useState(0);

  // Filter inputs (typed) and filters in force (after "Apply Filter")
  const [headerFilterInput, setHeaderFilterInput] = useState([]);
  const [componentFilterInput, setComponentFilterInput] = useState([]);
  const [activeFilter, setActiveFilter] = useState({ header: [], component: [] });

  const cacheKey = useMemo(() => {
    return `${createMode ? 'create' : 'edit'}-${bom.material || ''}-${bom.plant || ''}-${bom.bomUsage || '1'}-${bom.alternative || '1'}-${row.item || ''}-${row.component || ''}-${row.quantity || ''}-${row.unit || ''}`;
  }, [createMode, bom.material, bom.plant, bom.bomUsage, bom.alternative, row.item, row.component, row.quantity, row.unit]);

  useEffect(() => {
    if (cache && cache[cacheKey] && reloadKey === 0) {
      setState({ loading: false, error: null, data: cache[cacheKey] });
      return;
    }
    const controller = new AbortController();
    setState({ loading: true, error: null, data: null });
    getVariantMatrix(
      {
        material: bom.material,
        plant: bom.plant,
        bomUsage: bom.bomUsage || '1',
        alternativeBom: bom.alternative || '1',
        item: row.item,
        component: row.component,
        quantity: row.quantity,
        unit: row.unit,
        skipStoredRows: createMode
      },
      { signal: controller.signal }
    )
      .then((data) => {
        if (cache) cache[cacheKey] = data;
        setState({ loading: false, error: null, data });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setState({ loading: false, error: err?.response?.data?.message || 'Variant data could not be loaded from SAP.', data: null });
      });
    return () => controller.abort();
  }, [bom.material, bom.plant, bom.bomUsage, bom.alternative, row.item, row.component, row.quantity, row.unit, createMode, reloadKey, cache, cacheKey]);

  // Esc goes back, like SAP's Back (F3)
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('[role="dialog"]')) onBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onBack]);

  const data = state.data;
  const headerMaterial = String(bom.material || '').toUpperCase();
  const headerDescription = data?.headerDescription || bom.materialDescription || '';
  const characteristics = data?.characteristics || [];
  const cellEdits = edits.cells || {};
  const qtyDistProfile = edits.qtyDistProfile ?? '';
  const distrProfRef = Boolean(edits.distrProfRef);

  const rawHeaderVariants = data?.headerVariants || [];
  const rawComponentVariants = data?.componentVariants || [];
  const hasStoredRows = data?.hasStoredRows !== undefined
    ? Boolean(data.hasStoredRows)
    : Object.values(data?.cells || {}).some((rowMap) =>
        Object.values(rowMap || {}).some((v) => v !== undefined && v !== null && String(v).trim() !== '')
      );
  const isPlainComponent = data
    ? (data.isPlainComponent !== undefined
        ? Boolean(data.isPlainComponent)
        : (rawComponentVariants.length <= 1 && !rawComponentVariants.some((cv) => cv.values?.some(Boolean))))
    : false;
  const effectiveDefaultQty = isPlainComponent
    ? formatCompactQty(data?.defaultQuantity !== undefined && data.defaultQuantity !== '' ? data.defaultQuantity : row.quantity)
    : '';
  const defaultUnit = data?.defaultUnit || data?.unit || row.unit || '';
  const itemUnit = String(row.unit || defaultUnit || '').trim().toUpperCase();

  const effectiveComponentVariants = useMemo(() => {
    if (isPlainComponent && rawHeaderVariants.length > 0 && rawComponentVariants.length === 0 && row.component) {
      const compCode = String(row.component).trim().toUpperCase().replace(/^0+(?=\d)/, '');
      return [{ key: `C-${compCode}`, material: compCode, values: [] }];
    }
    return rawComponentVariants;
  }, [isPlainComponent, rawHeaderVariants.length, rawComponentVariants, row.component]);

  const visibleMessages = useMemo(
    () => (data?.messages || []).filter((m) => !isNoEntriesWarning(m)),
    [data?.messages]
  );
  const hasSapError = visibleMessages.some((m) => m.type === 'E');
  const showNoRowsInfo = Boolean(
    data &&
    !state.loading &&
    !state.error &&
    data.isFashion !== false &&
    rawHeaderVariants.length > 0 &&
    !hasStoredRows &&
    !hasSapError
  );

  const getBaselineQty = (cKey, hKey) => {
    const stored = data?.cells?.[cKey]?.[hKey];
    const hasStoredCell = stored !== undefined && stored !== null && String(stored).trim() !== '';
    return hasStoredCell ? formatCompactQty(stored) : (isPlainComponent ? effectiveDefaultQty : '');
  };

  const update = (patch) => onEditsChange?.({ ...edits, isPlainComponent, ...(itemUnit ? { resolvedUnit: itemUnit } : {}), ...patch });
  const setCell = (cKey, hKey, value, baseline = '', { isTyping = false } = {}) => {
    const next = { ...cellEdits, [cKey]: { ...(cellEdits[cKey] || {}) } };
    if (isTyping) {
      const strVal = String(value);
      if (strVal !== '-' && strVal !== '-.' && areNumericEqual(strVal, baseline) && !strVal.endsWith('.') && !/\.\d*0$/.test(strVal)) {
        delete next[cKey][hKey];
      } else {
        next[cKey][hKey] = value;
      }
    } else {
      const rawTrim = String(value ?? '').trim();
      if (rawTrim === '-' || rawTrim === '-.') {
        delete next[cKey][hKey];
      } else {
        const normalized = formatCompactQty(value);
        if (areNumericEqual(normalized, baseline)) delete next[cKey][hKey];
        else next[cKey][hKey] = normalized;
      }
    }
    if (Object.keys(next[cKey]).length === 0) delete next[cKey];
    update({ cells: next });
  };

  const changedCount = Object.entries(cellEdits).reduce((n, [cKey, hvMap]) => {
    return n + Object.entries(hvMap || {}).filter(([hKey, val]) => !areNumericEqual(val, getBaselineQty(cKey, hKey))).length;
  }, 0) + (qtyDistProfile ? 1 : 0) + (distrProfRef ? 1 : 0);

  const columns = useMemo(
    () => rawHeaderVariants.filter((hv) => activeFilter.header.every((f, i) => matchesFilter(hv.values?.[i], f))),
    [rawHeaderVariants, activeFilter.header]
  );
  const rows = useMemo(
    () => (isPlainComponent
      ? effectiveComponentVariants
      : effectiveComponentVariants.filter((cv) => activeFilter.component.every((f, i) => matchesFilter(cv.values?.[i], f)))),
    [effectiveComponentVariants, activeFilter.component, isPlainComponent]
  );
  const filtersActive = activeFilter.header.some(Boolean) || (!isPlainComponent && activeFilter.component.some(Boolean));
  const headingChars = useMemo(
    () => Math.max(9, ...rawHeaderVariants.map((hv) => variantLabel(hv).length)),
    [rawHeaderVariants]
  );

  const valuesFor = (list, i) => [...new Set((list || []).map((v) => String(v.values?.[i] ?? '').trim()).filter(Boolean))].sort();

  return (
    <div className="rx-dev" data-testid="variant-deviation-screen">
      {/* Title bar with Back */}
      <div className="rx-dev-titlebar">
        <button type="button" className="sap-button rx-dev-back" onClick={onBack} title="Back to BOM components (Esc)">
          <ArrowLeft size={16} aria-hidden="true" />
          <span>Back</span>
        </button>
        <div className="rx-dev-title-text">
          <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-8)' }}>
            <h2 className="rx-dev-title">Deviation Quantity</h2>
            {readOnly && <span className="rx-dev-badge-readonly">Read only</span>}
          </div>
          <p className="rx-dev-subtitle">
            Item {row.item} · {row.component} · BOM {headerMaterial} / Plant {bom.plant} / Usage {bom.bomUsage || '1'} / Alt. {bom.alternative}
          </p>
        </div>
      </div>

      {/* Neutral info when no rows are stored + real ET_RETURN warnings/errors */}
      {(showNoRowsInfo || visibleMessages.length > 0) && (
        <div className="flex flex-col gap-2 mb-3">
          {showNoRowsInfo && (
            <div className="rx-dev-info-banner" role="status" data-testid="no-stored-variants-info">
              <Info size={14} className="shrink-0" aria-hidden="true" />
              <span>
                {createMode
                  ? 'Default quantities apply for this item; edit cells to enter deviation quantities.'
                  : 'No variant quantities stored for this item; default quantities apply'}
              </span>
            </div>
          )}
          {visibleMessages.map((m, idx) => {
            const isError = m.type === 'E';
            return (
              <div
                key={idx}
                className="flex items-center gap-2 p-2.5 text-xs rounded border"
                style={{
                  backgroundColor: isError ? 'var(--color-danger-bg)' : 'var(--color-warning-bg)',
                  borderColor: isError ? 'var(--color-danger-border)' : 'var(--color-warning-border)',
                  color: isError ? 'var(--color-danger)' : 'var(--color-warning-text)'
                }}
                role={isError ? 'alert' : 'status'}
              >
                {isError ? <AlertCircle size={14} className="shrink-0" /> : <AlertTriangle size={14} className="shrink-0" />}
                <span>{m.message}</span>
              </div>
            );
          })}
        </div>
      )}

      {/* Component Details */}
      <section className="rx-dev-panel" aria-labelledby="rx-dev-component-title">
        <h3 id="rx-dev-component-title" className="rx-dev-panel-title">Component Details</h3>
        <div className="rx-dev-details">
          <div className="rx-dev-col">
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-item">Item Number</label>
              <input id="rx-dev-item" className="rx-dev-input rx-dev-input-xs" value={sapItemNumber(row.item)} readOnly />
            </div>
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-component">Component</label>
              <input id="rx-dev-component" className="rx-dev-input rx-dev-input-md rx-dev-mono" value={row.component} readOnly />
              <span className="rx-dev-desc">{row.description || data?.componentDescription || ''}</span>
            </div>
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-category">Item Category</label>
              <input id="rx-dev-category" className="rx-dev-input rx-dev-input-xxs" value={row.itemCategory || 'L'} readOnly />
            </div>
          </div>
          <div className="rx-dev-col">
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-qdp">Qty.Dist.Prf.</label>
              <input
                id="rx-dev-qdp"
                className="rx-dev-input rx-dev-input-md"
                value={qtyDistProfile}
                maxLength={12}
                readOnly={readOnly}
                onChange={(e) => !readOnly && update({ qtyDistProfile: e.target.value.toUpperCase() })}
              />
              {!readOnly && (
                <button
                  type="button"
                  className="sap-button rx-dev-small-btn"
                  disabled
                  title="Applying a distribution profile needs the SAP variant function"
                >
                  Apply
                </button>
              )}
              <label className="rx-dev-check">
                <input
                  type="checkbox"
                  checked={distrProfRef}
                  disabled={readOnly}
                  onChange={(e) => !readOnly && update({ distrProfRef: e.target.checked })}
                />
                <span>Distr.Prof.Ref</span>
              </label>
            </div>
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-qty">Quantity</label>
              <input id="rx-dev-qty" className="rx-dev-input rx-dev-input-md rx-dev-num" value={sapQuantity(row.quantity)} readOnly />
              <input aria-label="Unit" className="rx-dev-input rx-dev-input-xs" value={row.unit || defaultUnit} readOnly />
            </div>
          </div>
        </div>
      </section>

      {/* Filter On Characteristics */}
      <section className="rx-dev-panel" aria-labelledby="rx-dev-filter-title">
        <h3 id="rx-dev-filter-title" className="rx-dev-panel-title">Filter On Characteristics</h3>
        <div className="rx-dev-details">
          <div className="rx-dev-col">
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-hdr-mat">Header Material</label>
              <input id="rx-dev-hdr-mat" className="rx-dev-input rx-dev-input-md rx-dev-mono" value={headerMaterial} readOnly />
              <span className="rx-dev-desc">{headerDescription}</span>
            </div>
            {characteristics.map((name, i) => (
              <div className="rx-dev-field" key={`h-${name}`}>
                <label className="rx-dev-label" htmlFor={`rx-dev-hf-${i}`}>{name}</label>
                <input
                  id={`rx-dev-hf-${i}`}
                  className="rx-dev-input rx-dev-input-md"
                  list={`rx-dev-hf-list-${i}`}
                  placeholder=""
                  value={headerFilterInput[i] || ''}
                  onChange={(e) => {
                    const next = [...headerFilterInput];
                    next[i] = e.target.value.toUpperCase();
                    setHeaderFilterInput(next);
                  }}
                />
                <datalist id={`rx-dev-hf-list-${i}`}>
                  {valuesFor(data?.headerVariants, i).map((v) => <option key={v} value={v} />)}
                </datalist>
              </div>
            ))}
          </div>
          <div className="rx-dev-col">
            <div className="rx-dev-field">
              <label className="rx-dev-label" htmlFor="rx-dev-cmp-mat">Component</label>
              <input id="rx-dev-cmp-mat" className="rx-dev-input rx-dev-input-md rx-dev-mono" value={row.component} readOnly />
              <span className="rx-dev-desc">{row.description || data?.componentDescription || ''}</span>
            </div>
            {characteristics.map((name, i) => (
              <div className="rx-dev-field" key={`c-${name}`}>
                <label className="rx-dev-label" htmlFor={`rx-dev-cf-${i}`}>{name}</label>
                <input
                  id={`rx-dev-cf-${i}`}
                  className="rx-dev-input rx-dev-input-md"
                  list={`rx-dev-cf-list-${i}`}
                  placeholder={isPlainComponent ? 'No component variants' : ''}
                  disabled={isPlainComponent}
                  title={isPlainComponent ? 'Component has no variants of its own' : undefined}
                  value={isPlainComponent ? '' : (componentFilterInput[i] || '')}
                  onChange={(e) => {
                    if (isPlainComponent) return;
                    const next = [...componentFilterInput];
                    next[i] = e.target.value.toUpperCase();
                    setComponentFilterInput(next);
                  }}
                />
                <datalist id={`rx-dev-cf-list-${i}`}>
                  {valuesFor(data?.componentVariants, i).map((v) => <option key={v} value={v} />)}
                </datalist>
              </div>
            ))}
            <div className="rx-dev-field rx-dev-filter-actions">
              <span className="rx-dev-label" aria-hidden="true" />
            <button
              type="button"
              className="sap-button"
              disabled={characteristics.length === 0}
              onClick={() => setActiveFilter({ header: [...headerFilterInput], component: [...componentFilterInput] })}
            >
              <Filter size={14} aria-hidden="true" />
              <span>Apply Filter</span>
            </button>
            <button
              type="button"
              className="sap-button"
              disabled={!filtersActive && !headerFilterInput.some(Boolean) && !componentFilterInput.some(Boolean)}
              onClick={() => {
                setHeaderFilterInput([]);
                setComponentFilterInput([]);
                setActiveFilter({ header: [], component: [] });
              }}
            >
              <FilterX size={14} aria-hidden="true" />
              <span>Delete Filter</span>
            </button>
            </div>
          </div>
        </div>
      </section>

      {/* Matrix */}
      <section className="rx-dev-panel rx-dev-matrix-panel" aria-label="Deviation quantities">
        <div className="rx-dev-toolbar">
          {!readOnly && (
            <button
              type="button"
              className="sap-button rx-dev-small-btn"
              onClick={() => update({ cells: {} })}
              disabled={Object.keys(cellEdits).length === 0}
              title="Undo all quantity changes on this screen"
            >
              <RotateCcw size={14} aria-hidden="true" />
              <span>Undo changes</span>
            </button>
          )}
          <span className="rx-dev-toolbar-info">
            {data
              ? `${isPlainComponent ? `${rows.length} component` : `${rows.length} component variant${rows.length === 1 ? '' : 's'}`} × ${columns.length} header variant${columns.length === 1 ? '' : 's'}${filtersActive ? ' (filtered)' : ''}`
              : ''}
          </span>
        </div>

        {state.loading ? (
          <div className="rx-dev-state" role="status">
            <Loader2 size={18} className="sap-spin" aria-hidden="true" />
            <span>Reading variant data from SAP…</span>
          </div>
        ) : state.error ? (
          <div className="rx-dev-state rx-dev-state-error" role="alert">
            <span>{state.error}</span>
            <button type="button" className="sap-button rx-dev-small-btn" onClick={() => setReloadKey((k) => k + 1)}>Try again</button>
          </div>
        ) : data?.isFashion === false ? (
          <div className="rx-dev-state">This SAP system has no variant data (not a Fashion Management system).</div>
        ) : rawHeaderVariants.length === 0 ? (
          <div className="rx-dev-state">
            The header material has no variants in SAP.
          </div>
        ) : rows.length === 0 || columns.length === 0 ? (
          <div className="rx-dev-state">
            {filtersActive ? 'No variants match the filter.' : 'No variants to display for this item.'}
          </div>
        ) : (
          <div className="rx-dev-grid-wrap" tabIndex={0} role="region" aria-label="Deviation quantity matrix">
            <table className="rx-dev-grid" style={{ '--rx-heading-ch': headingChars }}>
              <thead>
                <tr>
                  <th scope="col" className="rx-dev-corner">Comp./Header</th>
                  {columns.map((hv) => (
                    <th scope="col" key={hv.key} title={hv.material}>{variantLabel(hv)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((cv) => (
                  <tr key={cv.key}>
                    <th scope="row" className="rx-dev-rowhead" title={cv.material}>{variantLabel(cv)}</th>
                    {columns.map((hv) => {
                      const stored = data.cells?.[cv.key]?.[hv.key];
                      const hasStoredCell = stored !== undefined && stored !== null && String(stored).trim() !== '';
                      const original = hasStoredCell ? formatCompactQty(stored) : (isPlainComponent ? effectiveDefaultQty : '');
                      const edited = cellEdits[cv.key]?.[hv.key];
                      const isChanged = !readOnly && edited !== undefined && !areNumericEqual(edited, original);
                      const isDefaultCell = !isChanged && !hasStoredCell && isPlainComponent && original !== '';
                      const value = edited !== undefined ? edited : original;
                      const rawCellUnit = String(data.cellUnits?.[cv.key]?.[hv.key] || data.unit || '').trim();
                      const showCellUnit = Boolean(rawCellUnit && itemUnit && rawCellUnit.toUpperCase() !== itemUnit && value !== '');
                      const tdClass = isChanged
                        ? 'rx-dev-cell-changed'
                        : (isDefaultCell ? 'rx-dev-cell-default' : undefined);
                      return (
                        <td
                          key={hv.key}
                          className={tdClass}
                          data-cell-source={isChanged ? 'changed' : (isDefaultCell ? 'default' : (hasStoredCell ? 'stored' : 'empty'))}
                        >
                          <div className="rx-dev-cell-wrap">
                            <input
                              className={`rx-dev-cell${readOnly ? ' rx-dev-cell-readonly' : ''}${isDefaultCell ? ' rx-dev-cell-input-default' : ''}`}
                              inputMode="decimal"
                              value={value}
                              readOnly={readOnly}
                              tabIndex={readOnly ? -1 : 0}
                              onChange={(e) => !readOnly && setCell(cv.key, hv.key, sanitizeQtyInput(e.target.value), original, { isTyping: true })}
                              onBlur={(e) => !readOnly && edited !== undefined && setCell(cv.key, hv.key, e.target.value, original, { isTyping: false })}
                              aria-label={`Quantity for component ${variantLabel(cv)}, header ${variantLabel(hv)}`}
                            />
                            {showCellUnit && (
                              <span className="rx-dev-cell-unit" aria-hidden="true">{rawCellUnit}</span>
                            )}
                          </div>
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Footer */}
      <div className="rx-dev-footer">
        <p className="rx-dev-footer-note">
          <Info size={14} aria-hidden="true" />
          <span>
            {readOnly
              ? 'Read-only view. Deviation quantities are displayed as stored in SAP.'
              : createMode
                ? (changedCount > 0 ? `${changedCount} change${changedCount === 1 ? '' : 's'} on this screen. ` : '') +
                  'Changes are kept for this item and saved when the BOM is created.'
                : (changedCount > 0 ? `${changedCount} change${changedCount === 1 ? '' : 's'} on this screen. ` : '') +
                  (data?.saveMessage || 'Saving deviation quantities needs the SAP function your team is preparing.')}
          </span>
        </p>
        <div className="rx-dev-footer-actions">
          <button type="button" className="sap-button" onClick={onBack}>Back</button>
          {!readOnly && onSave && (
            <button
              type="button"
              className="sap-button primary"
              disabled={!data?.canSave || changedCount === 0}
              onClick={onSave}
              title={data?.canSave ? 'Save deviation quantities in SAP' : 'Available when the SAP variant function is installed'}
            >
              <Save size={14} aria-hidden="true" />
              <span>Save</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
