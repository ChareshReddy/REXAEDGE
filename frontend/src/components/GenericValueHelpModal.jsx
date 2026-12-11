import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { X, Check } from 'lucide-react';
import { getBomStatuses, getBomItemCategories } from '../services/api';
import { lockScroll } from '../utils/scrollLock';
import { useDraggableModal } from '../hooks/useDraggableModal';
import F4PopupOverlay from './F4PopupOverlay';
import TableLoadingState from './TableLoadingState';
import F4ErrorState from './F4ErrorState';
import { extractErrorInfo } from '../utils/friendlyError';
import { SearchInput } from './ui/search-input';

const MODAL_CONFIGS = {
  bomStatus: {
    titlePrefix: 'BOM Status',
    codeLabel: 'Status',
    textLabel: 'Description',
    searchPlaceholder: 'Filter by status or description…',
    loadingMessage: 'Loading BOM statuses from SAP…',
    emptyMessage: 'No matching BOM statuses found.',
    errorMessage: 'Failed to load BOM statuses from SAP',
    fetchEntries: (options) => getBomStatuses({}, options)
  },
  itemCategory: {
    titlePrefix: 'Item Category',
    codeLabel: 'Cat.',
    textLabel: 'Description',
    searchPlaceholder: 'Filter by category or description…',
    loadingMessage: 'Loading item categories from SAP…',
    emptyMessage: 'No matching item categories found.',
    errorMessage: 'Failed to load item categories from SAP',
    fetchEntries: (options) => getBomItemCategories({}, options)
  }
};

/**
 * Shared SAP-style F4 Value Help popup for code/description DDIC tables
 * (BOM Status T415S/T415T and Item Category T418/T418T).
 */
export default function GenericValueHelpModal({
  kind = 'bomStatus',
  isOpen,
  initialValue = '',
  onSelect,
  onClose
}) {
  const cfg = MODAL_CONFIGS[kind] || MODAL_CONFIGS.bomStatus;

  const [searchTerm, setSearchTerm] = useState('');
  const [entries, setEntries] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [selectedIndex, setSelectedIndex] = useState(0);

  const searchInputRef = useRef(null);
  const modalDialogRef = useRef(null);
  const rowRefs = useRef([]);
  const abortControllerRef = useRef(null);

  const selectedIndexRef = useRef(0);
  const filteredRef = useRef([]);

  const { dialogStyle, headerProps } = useDraggableModal({
    isOpen,
    dialogRef: modalDialogRef,
    defaultTopRatio: 0.12
  });

  useEffect(() => {
    selectedIndexRef.current = selectedIndex;
  }, [selectedIndex]);

  const loadEntries = useCallback((signal) => {
    setIsLoading(true);
    setError(null);
    return cfg.fetchEntries({ signal })
      .then((res) => {
        if (signal?.aborted) return;
        const list = Array.isArray(res) ? res : (res?.data || []);
        setEntries(list);

        const cleanInitial = String(initialValue || '').trim().toUpperCase();
        let targetIdx = list.length > 0 ? 0 : -1;
        if (cleanInitial) {
          const found = list.findIndex((item) => String(item.code || '').trim().toUpperCase() === cleanInitial);
          if (found >= 0) targetIdx = found;
        }
        setSelectedIndex(targetIdx);
        selectedIndexRef.current = targetIdx;

        setTimeout(() => {
          if (targetIdx >= 0 && rowRefs.current[targetIdx]) {
            rowRefs.current[targetIdx].scrollIntoView({ block: 'nearest' });
          }
        }, 50);
      })
      .catch((err) => {
        if (signal?.aborted) return;
        setError(extractErrorInfo(err, cfg.errorMessage));
        setEntries([]);
      })
      .finally(() => {
        if (!signal?.aborted) {
          setIsLoading(false);
        }
      });
  }, [cfg, initialValue]);

  useEffect(() => {
    if (!isOpen) return undefined;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSearchTerm('');
    const unlock = lockScroll();
    loadEntries(controller.signal);

    return () => {
      unlock();
      controller.abort();
    };
  }, [isOpen, loadEntries]);

  const filteredEntries = useMemo(() => {
    const q = String(searchTerm || '').trim().toUpperCase();
    if (!q) return entries;
    return entries.filter((item) => {
      const code = String(item.code || '').toUpperCase();
      const desc = String(item.description || '').toUpperCase();
      return code.includes(q) || desc.includes(q);
    });
  }, [entries, searchTerm]);

  useEffect(() => {
    filteredRef.current = filteredEntries;
  }, [filteredEntries]);

  useEffect(() => {
    if (isOpen && !isLoading) {
      const timer = setTimeout(() => {
        searchInputRef.current?.focus();
      }, 40);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isOpen, isLoading]);

  const moveSelection = useCallback((delta) => {
    const list = filteredRef.current;
    if (!list || list.length === 0) return;
    const current = selectedIndexRef.current >= 0 ? selectedIndexRef.current : 0;
    const next = Math.max(0, Math.min(list.length - 1, current + delta));
    setSelectedIndex(next);
    selectedIndexRef.current = next;
    rowRefs.current[next]?.scrollIntoView({ block: 'nearest' });
  }, []);

  const handleKeyDown = useCallback((e) => {
    if (!isOpen) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(1);
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      moveSelection(-1);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      const idx = selectedIndexRef.current;
      const list = filteredRef.current;
      if (idx >= 0 && idx < list.length && list[idx]) {
        onSelect(list[idx].code, list[idx]);
      }
    }
  }, [isOpen, moveSelection, onClose, onSelect]);

  useEffect(() => {
    if (!isOpen) return undefined;
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isOpen, handleKeyDown]);

  if (!isOpen) return null;

  const modalTitle = `${cfg.titlePrefix} ${filteredEntries.length} Entries`;
  const activeItem = selectedIndex >= 0 && selectedIndex < filteredEntries.length
    ? filteredEntries[selectedIndex]
    : null;

  return createPortal(
    <F4PopupOverlay
      className="sap-modal-overlay sap-f4-overlay sap-f4-portal-overlay"
      role="presentation"
      ariaLabel={modalTitle}
    >
      <div
        ref={modalDialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={modalTitle}
        tabIndex={-1}
        className="sap-modal-dialog sap-f4-dialog sap-f4-modal-dialog rx-f4-generic-dialog"
        style={dialogStyle}
        onClick={(e) => e.stopPropagation()}
      >
        <div {...headerProps} className="sap-modal-header sap-f4-header rx-f4-cursor-drag">
          <div>
            <h3>{modalTitle}</h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cancel (Esc)"
            title="Cancel (Esc)"
            className="sap-modal-close sap-modal-close-btn sap-f4-header-close"
            data-no-drag="true"
          >
            <X size={16} />
          </button>
        </div>

        <div className="rx-f4-filter-bar">
          <SearchInput
            ref={searchInputRef}
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setSelectedIndex(0);
              selectedIndexRef.current = 0;
            }}
            onClear={() => {
              setSearchTerm('');
              setSelectedIndex(0);
              selectedIndexRef.current = 0;
            }}
            placeholder={cfg.searchPlaceholder}
            className="rx-f4-filter-input-wrap"
          />
        </div>

        <div className="sap-f4-table-container rx-f4-table-scroll">
          {isLoading ? (
            <TableLoadingState borderless message={cfg.loadingMessage} />
          ) : error ? (
            <F4ErrorState
              error={error}
              onRetry={() => loadEntries(abortControllerRef.current?.signal)}
            />
          ) : filteredEntries.length === 0 ? (
            <div className="rx-f4-empty-state">
              <p className="rx-f4-empty-msg">{cfg.emptyMessage}</p>
            </div>
          ) : (
            <table className="sap-f4-table rx-f4-generic-table">
              <thead>
                <tr>
                  <th className="sap-f4-sticky-col rx-f4-sticky-col sap-col-center">
                    <span>{cfg.codeLabel}</span>
                  </th>
                  <th className="sap-col-left">
                    <span>{cfg.textLabel}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredEntries.map((item, idx) => {
                  const isSelected = idx === selectedIndex;
                  const rowClass = isSelected ? 'selected' : (idx % 2 === 1 ? 'rx-f4-row-alt' : '');
                  return (
                    <tr
                      key={`${item.code}-${idx}`}
                      ref={(el) => { rowRefs.current[idx] = el; }}
                      className={rowClass}
                      onClick={(e) => {
                        e.preventDefault();
                        setSelectedIndex(idx);
                        selectedIndexRef.current = idx;
                        modalDialogRef.current?.focus();
                      }}
                      onDoubleClick={() => onSelect(item.code, item)}
                    >
                      <td className="sap-f4-sticky-col sap-col-code rx-f4-code-cell">
                        {item.code}
                      </td>
                      <td className="sap-f4-col-text sap-col-left rx-f4-text-cell" title={item.description || ''}>
                        {item.description || '-'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="sap-f4-footer rx-f4-footer-bar">
          <div className="sap-f4-footer-preview rx-f4-footer-selected">
            {activeItem ? (
              <span>
                Selected: <strong>{activeItem.code}</strong>
                {activeItem.description ? ` - ${activeItem.description}` : ''}
              </span>
            ) : (
              <span>Double-click or press Enter to select</span>
            )}
          </div>
          <div className="sap-f4-footer-actions rx-f4-footer-btns">
            <button type="button" className="sap-button" onClick={onClose}>
              <span>Cancel</span>
            </button>
            <button
              type="button"
              className="sap-button primary"
              disabled={!activeItem}
              onClick={() => activeItem && onSelect(activeItem.code, activeItem)}
            >
              <Check size={14} />
              <span>Select</span>
            </button>
          </div>
        </div>
      </div>
    </F4PopupOverlay>,
    document.body
  );
}
