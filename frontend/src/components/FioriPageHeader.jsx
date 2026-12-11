import React, { useState, useCallback } from 'react';
import { ArrowLeft, AlertTriangle } from 'lucide-react';
import { Link, useRouter } from '../context/RouterContext';
import Modal from './ui/Modal';

/**
 * Shared Fiori Page Header Component
 * Layout (top to bottom):
 * 1. Breadcrumbs on top (13px, muted slate, chevrons, current navy semi-bold)
 * 2. Header band with [back arrow] | [heading + subtitle stacked] and optional right-side actions
 * 3. Children (tabs, filters, etc. at bottom edge with 16px gap above)
 */
export default function FioriPageHeader({
  title,
  subtitle,
  onBack,
  backHandler = null,
  backTitle,
  backHref,
  backAriaLabel = null,
  hasUnsavedChanges = false,
  isLocked = false,
  breadcrumbs,
  systemKey,
  extraTitleContent,
  children,
  className = '',
  style = {}
}) {
  let router = null;
  try {
    router = useRouter();
  } catch {
    router = null;
  }

  const isProductsPage = title === 'Products';
  const [isDiscardModalOpen, setIsDiscardModalOpen] = useState(false);

  const hasBackHandler = typeof backHandler === 'function';
  const hasBreadcrumbParent = Array.isArray(breadcrumbs) && breadcrumbs.length >= 2;
  const parentCrumb = hasBreadcrumbParent ? breadcrumbs[breadcrumbs.length - 2] : null;
  const parentLabel = parentCrumb?.label || '';
  const resolvedHref = backHref || parentCrumb?.path || parentCrumb?.to || null;
  const showBackButton = Boolean(hasBackHandler || backHref || hasBreadcrumbParent);
  const computedBackAriaLabel = backAriaLabel || (parentLabel ? `Back to ${parentLabel}` : (backTitle || 'Back'));

  const performBackNavigation = useCallback(() => {
    if (isLocked) return;
    if (typeof backHandler === 'function') {
      backHandler();
      return;
    }
    if (backHref) {
      if (router?.navigate) {
        router.navigate(backHref);
      } else if (typeof window !== 'undefined') {
        window.location.assign(backHref);
      }
      return;
    }
    if (parentCrumb?.path || parentCrumb?.to) {
      const target = parentCrumb.path || parentCrumb.to;
      if (router?.navigate) {
        router.navigate(target);
      } else if (typeof window !== 'undefined') {
        window.location.assign(target);
      }
      return;
    }
    if (typeof parentCrumb?.onClick === 'function') {
      parentCrumb.onClick();
      return;
    }
    if (typeof onBack === 'function') {
      onBack();
      return;
    }
    if (router?.navigate && parentLabel === 'Home') {
      router.navigate('/home');
    }
  }, [isLocked, backHandler, backHref, parentCrumb, onBack, router, parentLabel]);

  const handleBackButtonClick = () => {
    if (isLocked) return;
    if (hasUnsavedChanges) {
      setIsDiscardModalOpen(true);
      return;
    }
    performBackNavigation();
  };

  const handleBackLinkClick = (e) => {
    if (isLocked) {
      e.preventDefault();
      return;
    }
    if (
      hasUnsavedChanges &&
      e.button === 0 &&
      !e.metaKey &&
      !e.ctrlKey &&
      !e.shiftKey &&
      !e.altKey
    ) {
      e.preventDefault();
      setIsDiscardModalOpen(true);
    }
  };

  const handleConfirmDiscard = () => {
    setIsDiscardModalOpen(false);
    performBackNavigation();
  };

  const renderBackTrigger = () => {
    const icon = <ArrowLeft size={16} strokeWidth={2} aria-hidden="true" />;
    if (!hasBackHandler && resolvedHref && !isLocked && router) {
      return (
        <Link
          to={resolvedHref}
          className="rx-ph-back-btn"
          ariaLabel={computedBackAriaLabel}
          onClick={handleBackLinkClick}
          data-testid="page-header-back"
        >
          {icon}
        </Link>
      );
    }
    return (
      <button
        type="button"
        className="rx-ph-back-btn"
        aria-label={computedBackAriaLabel}
        disabled={isLocked}
        onClick={handleBackButtonClick}
        data-testid="page-header-back"
      >
        {icon}
      </button>
    );
  };

  const renderBreadcrumbItem = (b, isLast = false) => {
    if (isLast) {
      return <span className="fiori-bc-current">{b.label}</span>;
    }
    if (b.path || b.to) {
      return (
        <Link to={b.path || b.to} className="fiori-bc-link">
          {b.label}
        </Link>
      );
    }
    if (b.onClick) {
      return (
        <button
          type="button"
          className="fiori-bc-link"
          onClick={b.onClick}
        >
          {b.label}
        </button>
      );
    }
    return <span className="fiori-bc-current">{b.label}</span>;
  };

  return (
    <div className={`fiori-ph-container ${className}`} style={{ width: '100%', ...style }}>
      {/* 1. Breadcrumbs Trail on normal page background (above the header band) */}
      {Array.isArray(breadcrumbs) && breadcrumbs.length > 0 && (
        <div
          className="fiori-ph-breadcrumbs-bar"
          style={{
            width: '100%',
            boxSizing: 'border-box',
            padding: '12px var(--page-gutter) 8px',
            backgroundColor: 'transparent'
          }}
        >
          <nav className="fiori-bc" aria-label="Breadcrumb">
            {breadcrumbs.length <= 2 ? (
              breadcrumbs.map((b, idx) => (
                <React.Fragment key={idx}>
                  {idx > 0 && <span className="fiori-bc-sep">›</span>}
                  {renderBreadcrumbItem(b, idx === breadcrumbs.length - 1)}
                </React.Fragment>
              ))
            ) : (
              <>
                <span className="fiori-bc-desktop">
                  {breadcrumbs.map((b, idx) => (
                    <React.Fragment key={idx}>
                      {idx > 0 && <span className="fiori-bc-sep">›</span>}
                      {renderBreadcrumbItem(b, idx === breadcrumbs.length - 1)}
                    </React.Fragment>
                  ))}
                </span>
                <span className="fiori-bc-mobile">
                  {renderBreadcrumbItem(breadcrumbs[0], false)}
                  <span className="fiori-bc-sep">›</span>
                  <span
                    className="fiori-bc-collapsed"
                    title={breadcrumbs.slice(1, -1).map((b) => b.label).join(' › ')}
                  >
                    …
                  </span>
                  <span className="fiori-bc-sep">›</span>
                  {renderBreadcrumbItem(breadcrumbs[breadcrumbs.length - 1], true)}
                </span>
              </>
            )}
          </nav>
        </div>
      )}

      {/* 2. Full-width Header Band */}
      <header className="fiori-ph fiori-ph-band" data-testid="page-header" style={{ width: '100%', boxSizing: 'border-box' }}>
        <div className="sap-layout-header-inner" style={{ width: '100%', boxSizing: 'border-box' }}>
          {/* Title Row: [arrow] | [heading + subtitle stacked] + optional right-side actions */}
          <div className="fiori-ph-title-row">
            <div className={`rx-ph-main-group${showBackButton ? ' rx-ph-has-back' : ''}`}>
              {showBackButton && (
                <div className="rx-ph-back-col">
                  {renderBackTrigger()}
                </div>
              )}
              <div className="rx-ph-heading-col">
                <h1 className={`fiori-ph-title ${isProductsPage ? 'fiori-ph-title-products' : ''} rx-welcome-title`}>
                  {title}
                </h1>
                {subtitle && (
                  <p className="fiori-ph-subtitle sap-layout-subtitle">
                    {subtitle}
                  </p>
                )}
              </div>
            </div>
            {extraTitleContent && (
              <div className="fiori-ph-actions-right">
                {extraTitleContent}
              </div>
            )}
          </div>

          {/* Children (tabs, toolbar, etc.) */}
          {children}
        </div>
      </header>

      {/* Unsaved Changes Confirmation Dialog */}
      <Modal
        isOpen={isDiscardModalOpen}
        onClose={() => setIsDiscardModalOpen(false)}
        title="Discard changes?"
        icon={AlertTriangle}
        maxWidth={420}
        cardClassName="rx-discard-dialog"
        footer={
          <>
            <button
              type="button"
              className="sap-button sap-btn sap-btn-secondary"
              onClick={() => setIsDiscardModalOpen(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="sap-button sap-btn destructive sap-button-danger"
              onClick={handleConfirmDiscard}
            >
              Discard
            </button>
          </>
        }
      >
        <p className="rx-discard-dialog-body">
          Your entries will be lost.
        </p>
      </Modal>
    </div>
  );
}
