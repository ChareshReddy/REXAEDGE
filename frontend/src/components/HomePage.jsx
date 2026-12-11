import React, { useState, useMemo, useRef, useEffect, useLayoutEffect, useCallback } from 'react';
import {
  ArrowRight,
  History,
  Layers,
  Package,
  Route,
  ShoppingCart,
  Factory,
  Server
} from 'lucide-react';
import { MODULE_REGISTRY, MODULE_STATUS, hasCardPermission } from '@shared/modules.js';
import { SearchInput } from './ui/search-input';
import { formatDisplayName } from '../utils/textFormatters';
import { Link } from '../context/RouterContext';
import './HomePage.css';

const ICON_MAP = {
  Layers,
  Package,
  Route,
  ShoppingCart,
  Factory,
  Server
};

const SHOW_MODULE_FILTERS = true;
const COMING_SOON_LIMIT = 8;

function isModuleAvailable(mod) {
  return Boolean(mod && (mod.status === MODULE_STATUS.AVAILABLE || mod.status === 'available'));
}

export default function HomePage({
  onExploreProducts,
  onOpenBom,
  onOpenActivity,
  onManageServers,
  user,
  sapSession,
  selectedServer,
  enabledModules = ['bom'],
  userRole = 'user',
  userPermissions,
  hasZeroServers = false,
  isLoading = false,
  onAddServer,
  modules = MODULE_REGISTRY
}) {
  const handleOpenModule = (mod) => {
    if (isModuleAvailable(mod)) {
      if (onOpenBom) {
        onOpenBom();
      } else if (onExploreProducts) {
        onExploreProducts();
      }
    }
  };

  const [selectedCategory, setSelectedCategory] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [showAllComingSoon, setShowAllComingSoon] = useState(false);
  const chipRefs = useRef([]);
  const statusLineRef = useRef(null);
  const lastStatusWidthRef = useRef(-1);

  const resolvedRole = user?.role || userRole;

  // Hide modules the signed-in user role / permissions cannot access
  const { accessibleAvailable, visibleComingSoonAll } = useMemo(() => {
    const avail = [];
    const soon = [];

    (modules || []).forEach((mod) => {
      if (Array.isArray(mod.roles) && resolvedRole !== 'admin' && !mod.roles.includes(resolvedRole)) {
        return;
      }

      if (isModuleAvailable(mod)) {
        if (resolvedRole !== 'admin') {
          if (Array.isArray(enabledModules) && !enabledModules.includes(mod.key)) {
            return;
          }
          if (mod.subApps && mod.subApps.length > 0 && Array.isArray(userPermissions) && !hasZeroServers) {
            const hasAnyApp = mod.subApps.some((sa) => hasCardPermission(sa, userPermissions, resolvedRole));
            if (!hasAnyApp) return;
          }
        }
        avail.push(mod);
      } else {
        soon.push(mod);
      }
    });

    return { accessibleAvailable: avail, visibleComingSoonAll: soon };
  }, [modules, resolvedRole, enabledModules, userPermissions, hasZeroServers]);

  // Category chips: count available modules only ("All" = total available)
  const { categories, availableCounts } = useMemo(() => {
    const counts = { All: accessibleAvailable.length };
    const totalPerGroup = {};
    const cats = ['All'];

    [...accessibleAvailable, ...visibleComingSoonAll].forEach((m) => {
      if (m.group) {
        if (!(m.group in totalPerGroup)) {
          totalPerGroup[m.group] = 0;
          counts[m.group] = 0;
          cats.push(m.group);
        }
        totalPerGroup[m.group] += 1;
        if (isModuleAvailable(m)) {
          counts[m.group] += 1;
        }
      }
    });

    const validCats = cats.filter((cat) => cat === 'All' || (totalPerGroup[cat] || 0) > 0);
    return { categories: validCats, availableCounts: counts };
  }, [accessibleAvailable, visibleComingSoonAll]);

  useEffect(() => {
    if (!categories.includes(selectedCategory)) {
      setSelectedCategory('All');
    }
  }, [categories, selectedCategory]);

  const showSearchFilter = accessibleAvailable.length >= 8;

  // Filter both Available and Coming soon sections by selected category and optional search query
  const { availableModules, comingSoonModules, totalCount } = useMemo(() => {
    const q = showSearchFilter ? searchQuery.trim().toLowerCase() : '';
    const matchesFilter = (m) => {
      if (selectedCategory !== 'All' && m.group !== selectedCategory) return false;
      if (!q) return true;
      return (
        String(m.label || '').toLowerCase().includes(q) ||
        String(m.desc || '').toLowerCase().includes(q) ||
        String(m.group || '').toLowerCase().includes(q)
      );
    };

    const avail = accessibleAvailable.filter(matchesFilter);
    const soon = visibleComingSoonAll.filter(matchesFilter);
    return {
      availableModules: avail,
      comingSoonModules: soon,
      totalCount: avail.length + soon.length
    };
  }, [accessibleAvailable, visibleComingSoonAll, selectedCategory, searchQuery, showSearchFilter]);

  const displayedComingSoon = showAllComingSoon
    ? comingSoonModules
    : comingSoonModules.slice(0, COMING_SOON_LIMIT);

  // Arrow-key / Home / End keyboard navigation across category chips
  const handleChipKeyDown = (e, index) => {
    let targetIndex = -1;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      targetIndex = (index + 1) % categories.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      targetIndex = (index - 1 + categories.length) % categories.length;
    } else if (e.key === 'Home') {
      e.preventDefault();
      targetIndex = 0;
    } else if (e.key === 'End') {
      e.preventDefault();
      targetIndex = categories.length - 1;
    }
    if (targetIndex >= 0) {
      chipRefs.current[targetIndex]?.focus();
    }
  };

  const handleResetFilters = () => {
    setSelectedCategory('All');
    setSearchQuery('');
  };

  const rawDisplayName = user?.name || (user?.email ? user.email.split('@')[0] : 'User');
  const displayName = formatDisplayName(rawDisplayName);

  const serverName = selectedServer?.name ? String(selectedServer.name).trim() : '';
  const serverEnvRaw = selectedServer?.type || selectedServer?.environment || '';
  const isProductionServer = /^(prod|production)$/i.test(String(serverEnvRaw).trim());
  const isConnected = Boolean(sapSession?.connected);
  const isNoServer = !isLoading && (!selectedServer || hasZeroServers || sapSession?.status === 'NO_SERVERS');
  const isChecking =
    !isNoServer &&
    !isConnected &&
    (isLoading || !selectedServer || sapSession?.status === 'CHECKING');

  let statusKind = 'offline';
  let statusPrefix = "Can't reach ";
  let statusServerText = serverName;
  let statusStateLabel = 'Offline';
  let statusDotClass = 'rx-dot-offline';
  let statusLinkLabel = 'Check servers';

  if (isChecking) {
    statusKind = 'checking';
    statusPrefix = serverName ? 'Checking connection to ' : 'Checking connection';
    statusServerText = serverName;
    statusStateLabel = 'Checking…';
    statusDotClass = 'rx-dot-checking';
    statusLinkLabel = '';
  } else if (isNoServer) {
    statusKind = 'no-server';
    statusPrefix = 'No server selected';
    statusServerText = '';
    statusStateLabel = 'Not connected';
    statusDotClass = 'rx-dot-amber';
    statusLinkLabel = 'Select server';
  } else if (isConnected) {
    statusKind = 'online';
    statusPrefix = 'Connected to ';
    statusServerText = serverName;
    statusStateLabel = 'Online';
    statusDotClass = 'rx-dot-online';
    statusLinkLabel = '';
  }

  const fullStatusTitle = `${statusPrefix}${statusServerText} — ${statusStateLabel}`;

  // Hide decorative leading dividers whenever a wrapped status segment starts a new line (mobile)
  const syncWrappedDividers = useCallback(() => {
    const container = statusLineRef.current;
    if (!container) return;

    const segments = Array.from(container.querySelectorAll('.rx-hero-status-segment'));
    const breaks = Array.from(container.querySelectorAll('.rx-hero-status-break'));
    breaks.forEach((b) => b.removeAttribute('data-active'));
    segments.forEach((s) => s.removeAttribute('data-wrapped'));

    const firstEl = container.querySelector('.rx-hero-status-text-group');
    if (!firstEl || segments.length === 0) return;

    const containerLeft = container.getBoundingClientRect().left;
    let prevTop = Math.round(firstEl.getBoundingClientRect().top);

    segments.forEach((seg, idx) => {
      const segRect = seg.getBoundingClientRect();
      const segTop = Math.round(segRect.top);
      const isNewLine = segTop > prevTop + 2 && segRect.left <= containerLeft + 2;
      if (isNewLine) {
        seg.setAttribute('data-wrapped', 'true');
        // Prevent hiding the 25px divider from pulling the segment back onto the previous row without a divider
        const afterHideTop = Math.round(seg.getBoundingClientRect().top);
        if (afterHideTop <= prevTop + 2 && breaks[idx]) {
          breaks[idx].setAttribute('data-active', 'true');
        }
      }
      prevTop = Math.round(seg.getBoundingClientRect().top);
    });
  }, []);

  useLayoutEffect(() => {
    syncWrappedDividers();
  }, [syncWrappedDividers, statusKind, statusPrefix, statusServerText, statusStateLabel, statusLinkLabel]);

  useEffect(() => {
    const container = statusLineRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return undefined;

    lastStatusWidthRef.current = Math.round(container.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const nextWidth = Math.round(entries[0]?.contentRect?.width ?? container.getBoundingClientRect().width);
      if (nextWidth !== lastStatusWidthRef.current) {
        lastStatusWidthRef.current = nextWidth;
        syncWrappedDividers();
      }
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, [syncWrappedDividers]);

  return (
    <div className="rexa-home-page">
      {/* 1. HERO BAND (Greeting, connection status line, Recent activity shortcut) */}
      <section
        className={`rx-home-hero rx-home-welcome-strip${isProductionServer && !isNoServer ? ' rx-home-hero-prod' : ''}`}
        aria-label="Welcome and System Status"
      >
        <div className="rx-hero-pattern-overlay" aria-hidden="true" />
        <div className="rx-hero-content">
          <div className="rx-hero-text">
            <h1 className="rx-hero-title rx-welcome-title">
              Welcome back, {displayName}
            </h1>

            <div
              ref={statusLineRef}
              className={`rx-hero-status-line rx-hero-status-${statusKind}`}
              role="status"
              aria-live="polite"
              title={fullStatusTitle}
            >
              <span className="rx-hero-status-text-group">
                <span className="rx-hero-status-prefix">{statusPrefix}</span>
                {statusServerText && (
                  <span className="rx-hero-status-server" title={statusServerText}>
                    {statusServerText}
                  </span>
                )}
              </span>

              <span className="rx-hero-status-break" aria-hidden="true" />
              <span className="rx-hero-status-segment">
                <span className="rx-hero-status-divider" aria-hidden="true" />
                <span className="rx-hero-status-badge">
                  <span className={`rx-hero-status-dot ${statusDotClass}`} aria-hidden="true" />
                  <span className="rx-hero-status-state">{statusStateLabel}</span>
                </span>
              </span>

              {statusLinkLabel && (
                <>
                  <span className="rx-hero-status-break" aria-hidden="true" />
                  <span className="rx-hero-status-segment">
                    <span className="rx-hero-status-divider" aria-hidden="true" />
                    <Link
                      to="/my-servers"
                      className="rx-hero-status-link"
                      onClick={(e) => {
                        if (onManageServers) {
                          e.preventDefault();
                          onManageServers();
                        }
                      }}
                    >
                      {statusLinkLabel}
                    </Link>
                  </span>
                </>
              )}
            </div>
          </div>

          <Link
            to="/my-activity"
            className="rx-hero-activity-pill"
            aria-label="Open recent activity"
            onClick={(e) => {
              if (onOpenActivity) {
                e.preventDefault();
                onOpenActivity();
              }
            }}
          >
            <History size={15} aria-hidden="true" />
            <span>Recent activity</span>
            <ArrowRight size={14} className="rx-hero-activity-arrow" aria-hidden="true" />
          </Link>
        </div>
      </section>

      {/* Persistent Home Banner when user has 0 servers configured */}
      {hasZeroServers && (
        <div className="rx-home-no-servers-banner" role="alert">
          <div className="rx-no-servers-info">
            <Server size={20} color="var(--color-navy-900)" aria-hidden="true" />
            <div>
              <div className="rx-no-servers-title">Add a SAP server to continue</div>
              <div className="rx-no-servers-desc">
                Configure your SAP connection to unlock BOM management and corporate ERP features.
              </div>
            </div>
          </div>
          <button
            type="button"
            className="rx-no-servers-btn"
            onClick={onAddServer}
          >
            Add your SAP server
          </button>
        </div>
      )}

      {/* 2. CATEGORY FILTER CHIPS & SEARCH (when >= 8 available modules) */}
      {SHOW_MODULE_FILTERS && (
        <section className="rx-home-filter-strip" aria-label="Module category filter">
          <div
            className="rx-category-chips"
            role="group"
            aria-label="Filter modules by category"
          >
            {categories.map((cat, idx) => {
              const isSelected = selectedCategory === cat;
              const availCount = availableCounts[cat] || 0;
              const isZeroAvailable = availCount === 0;
              return (
                <button
                  key={cat}
                  ref={(el) => (chipRefs.current[idx] = el)}
                  type="button"
                  id={`rx-category-tab-${cat.toLowerCase().replace(/\s+/g, '-')}`}
                  aria-pressed={isSelected}
                  className={`rx-chip-btn ${isSelected ? 'rx-chip-active' : ''} ${isZeroAvailable ? 'rx-chip-zero' : ''}`}
                  onClick={() => setSelectedCategory(cat)}
                  onKeyDown={(e) => handleChipKeyDown(e, idx)}
                >
                  <span className="rx-chip-label">{cat}</span>
                  <span className="rx-chip-count" aria-hidden="true">{availCount}</span>
                </button>
              );
            })}
          </div>

          {showSearchFilter && (
            <SearchInput
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onClear={() => setSearchQuery('')}
              placeholder="Filter modules..."
              aria-label="Filter available modules"
              wrapperClassName="rx-home-search-wrap"
            />
          )}

          <div className="rx-sr-only" role="status" aria-live="polite" aria-atomic="true">
            Showing {availableModules.length} available and {comingSoonModules.length} coming soon modules ({totalCount} total)
          </div>
        </section>
      )}

      {/* 3. MODULE SECTIONS: Full-width compact grids */}
      <div className="rx-home-sections">
        {isLoading ? (
          <section className="rx-modules-section rx-available-section" aria-label="Loading modules">
            <div className="rx-modules-grid">
              {[1, 2, 3].map((n) => (
                <div key={n} className="rx-module-card rx-card-skeleton" aria-hidden="true">
                  <div className="rx-skeleton rx-card-skeleton-icon" />
                  <div className="rx-skeleton rx-card-skeleton-tag" />
                  <div className="rx-skeleton rx-card-skeleton-title" />
                  <div className="rx-skeleton rx-card-skeleton-desc" />
                </div>
              ))}
            </div>
          </section>
        ) : (
          <>
            {accessibleAvailable.length > 0 && (
              <section className="rx-modules-section rx-available-section" aria-labelledby="rx-heading-available">
                <h2 id="rx-heading-available" className="rx-home-section-title">
                  Available modules <span className="rx-home-section-count">({availableModules.length})</span>
                </h2>
                {availableModules.length > 0 ? (
                  <div className="rx-modules-grid">
                    {availableModules.map((mod) => {
                      const Icon = (mod.iconName && ICON_MAP[mod.iconName]) || Layers;

                      return (
                        <button
                          key={mod.key}
                          type="button"
                          className="rx-module-card rx-card-available"
                          onClick={() => handleOpenModule(mod)}
                          aria-label={`${mod.label}: Open operations`}
                        >
                          <div className="rx-card-top-content">
                            <div className="rx-card-top-row">
                              <div className="rx-icon-badge" aria-hidden="true">
                                <Icon size={24} strokeWidth={1.75} className="rx-icon-svg" />
                              </div>
                            </div>

                            {mod.group && (
                              <div className="rx-module-group-tag">{mod.group}</div>
                            )}
                            <h3 className="rx-module-title" title={mod.label}>{mod.label}</h3>
                            <p className="rx-module-desc" title={mod.desc}>{mod.desc}</p>
                          </div>

                          <div className="rx-card-bottom-row">
                            <span className="rx-open-link" aria-hidden="true">
                              <span>Open operations</span>
                              <ArrowRight size={14} strokeWidth={2} />
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div className="rx-home-empty-state" role="status">
                    <p className="rx-home-empty-text">No modules match</p>
                    {(selectedCategory !== 'All' || searchQuery) && (
                      <button
                        type="button"
                        className="rx-btn rx-btn-secondary rx-btn-sm"
                        onClick={handleResetFilters}
                      >
                        Show all modules
                      </button>
                    )}
                  </div>
                )}
              </section>
            )}

            {accessibleAvailable.length === 0 && comingSoonModules.length === 0 && (
              <div className="rx-home-empty-state" role="status">
                <p className="rx-home-empty-text">No modules match</p>
                {(selectedCategory !== 'All' || searchQuery) && (
                  <button
                    type="button"
                    className="rx-btn rx-btn-secondary rx-btn-sm"
                    onClick={handleResetFilters}
                  >
                    Show all modules
                  </button>
                )}
              </div>
            )}

            {/* Coming Soon Section */}
            {comingSoonModules.length > 0 && (
              <section className="rx-modules-section rx-coming-soon-section" aria-labelledby="rx-heading-coming-soon">
                <div className="rx-section-header-row">
                  <h2 id="rx-heading-coming-soon" className="rx-home-section-title">
                    Coming soon <span className="rx-home-section-count">({comingSoonModules.length})</span>
                  </h2>
                  {comingSoonModules.length > COMING_SOON_LIMIT && (
                    <button
                      type="button"
                      className="rx-btn rx-btn-secondary rx-btn-sm rx-coming-soon-toggle"
                      aria-expanded={showAllComingSoon}
                      onClick={() => setShowAllComingSoon((prev) => !prev)}
                    >
                      {showAllComingSoon ? 'Show less' : `Show all (${comingSoonModules.length})`}
                    </button>
                  )}
                </div>
                <div className="rx-coming-soon-grid">
                  {displayedComingSoon.map((mod) => {
                    const Icon = (mod.iconName && ICON_MAP[mod.iconName]) || Layers;

                    return (
                      <div
                        key={mod.key}
                        className="rx-module-card rx-card-coming-soon"
                        role="article"
                        aria-label={`${mod.label}: Coming soon`}
                      >
                        <div className="rx-card-top-content">
                          <div className="rx-card-top-row">
                            <div className="rx-icon-badge" aria-hidden="true">
                              <Icon size={20} strokeWidth={1.75} className="rx-icon-svg" />
                            </div>
                            <span className="rx-coming-soon-badge">Coming soon</span>
                          </div>

                          {mod.group && (
                            <div className="rx-module-group-tag">{mod.group}</div>
                          )}
                          <h3 className="rx-module-title" title={mod.label}>{mod.label}</h3>
                          <p className="rx-module-desc" title={mod.desc}>{mod.desc}</p>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </div>
  );
}
