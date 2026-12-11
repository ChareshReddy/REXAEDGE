import SingleBulkSwitch from './layout/SingleBulkSwitch';
import { getBreadcrumbTrail } from '@shared/breadcrumbs.js';
import React, { useState, useEffect, useRef } from 'react';
import useReportBusy from '../hooks/useReportBusy';
import { readableMessage } from '../utils/readableMessage.js';
import {
  ArrowLeft,
  ChevronLeft,
  Copy,
  CheckCircle2,
  AlertTriangle,
  ShieldCheck,
  Loader2,
  ArrowRight,
  Info,
  RefreshCw,
  X
} from 'lucide-react';
import { PageContainer } from './layout';
import CreateBomForm from './CreateBomForm';
import ConfirmationCard from './ConfirmationCard';
import FioriPageHeader from './FioriPageHeader';
import { previewCopyBom, copyBom, verifyCopiedBom } from '../services/api';
import activityTracker from '../services/activityTracker';
import { useToast } from '../context/ToastContext';
import { useStepBackHistory } from '../context/RouterContext';
import { extractErrorInfo } from '../utils/friendlyError';
import { sortVariantRows, sortCreatedBomsList } from '@shared/bomItemUtils.js';
import './CopyResultSections.css';

export default function CopyBomView({
  systemKey = 'DEV',
  onBack,
  onNavigateHome,
  onNavigateProducts,
  onNavigateBom, initialMaterial, initialPlant, onBusyChange }) {
  const toast = useToast();
  const [proposedAction, setProposedAction] = useState(null);
  const [actionStatus, setActionStatus] = useState('pending'); // 'pending' | 'executing' | 'confirmed' | 'cancelled' | 'failed'
  const [executionResult, setExecutionResult] = useState(null);
  const [errorMessage, _setErrorMessage] = useState('');
  const setErrorMessage = (msg, err = null) => {
    _setErrorMessage(typeof msg === 'string' ? msg : '');
    if (err) {
      const info = extractErrorInfo(err, typeof msg === 'string' ? msg : 'Failed to execute Copy BOM action.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } else if (msg) {
      const info = extractErrorInfo(msg);
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    }
  };
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [lastSubmittedForm, setLastSubmittedForm] = useState(null);

  // Background Verification State
  const [isReadingBack, setIsReadingBack] = useState(false);
  const [verifiedData, setVerifiedData] = useState(null);
  const [readBackError, setReadBackError] = useState('');
  const [showDiscrepancies, setShowDiscrepancies] = useState(false);
  const [verifyElapsed, setVerifyElapsed] = useState(0);
  useReportBusy(actionStatus === 'executing' || isSubmitting || isReadingBack, onBusyChange);
  const verifyTimerRef = useRef(null);

  const formatElapsed = (sec) => {
    const mins = Math.floor(sec / 60);
    const s = sec % 60;
    return `${mins}:${s < 10 ? '0' : ''}${s}`;
  };

  const startVerifyTimer = () => {
    if (verifyTimerRef.current) clearInterval(verifyTimerRef.current);
    setVerifyElapsed(0);
    const startTime = Date.now();
    verifyTimerRef.current = setInterval(() => {
      const elapsed = Math.floor((Date.now() - startTime) / 1000);
      setVerifyElapsed(elapsed);
    }, 1000);
  };

  const stopVerifyTimer = () => {
    if (verifyTimerRef.current) {
      clearInterval(verifyTimerRef.current);
      verifyTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => stopVerifyTimer();
  }, []);

  const triggerVerification = async (formDetails, targetAlt) => {
    setIsReadingBack(true);
    setReadBackError('');
    startVerifyTimer();

    // 120-second client-side timeout limit (cleared on completion)
    let timeoutId = null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error('Verification timed out after 120 seconds.')), 120000);
    });

    try {
      const verifyPromise = verifyCopiedBom({
        sourceMaterial: formDetails?.sourceMaterial,
        sourcePlant: formDetails?.sourcePlant,
        sourceUsage: formDetails?.sourceUsage || '1',
        sourceAlternative: formDetails?.sourceAltBom || '1',
        targetMaterial: formDetails?.targetMaterial,
        targetPlant: formDetails?.targetPlant,
        targetUsage: formDetails?.targetUsage || '1',
        targetAlternative: targetAlt
      });

      const verifyResult = await Promise.race([verifyPromise, timeoutPromise]);

      if (verifyResult && (verifyResult.verification || verifyResult.status === 'SUCCESS' || verifyResult.status === 'PARTIAL' || verifyResult.bomsCreated !== undefined)) {
        setVerifiedData(verifyResult);
        setReadBackError('');
      } else if (verifyResult?.message) {
        setReadBackError(verifyResult.message);
      }
    } catch (readErr) {
      console.error('[CopyBomView] Read-back failed:', readErr);
      setReadBackError(
        readErr.response?.data?.message || readErr.message || 'Unable to read back target hierarchy from SAP.'
      );
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      stopVerifyTimer();
      setIsReadingBack(false);
    }
  };

  const handleVerifyAgain = () => {
    if (!lastSubmittedForm) return;
    const resolvedAlt =
      verifiedData?.rootAlternative ||
      executionResult?.alternativeBom ||
      executionResult?.createdAlternative ||
      lastSubmittedForm?.targetAltBom ||
      '01';
    triggerVerification(lastSubmittedForm, resolvedAlt);
  };

  useEffect(() => {
    activityTracker.setOperation('copy_bom', isSubmitting || actionStatus === 'executing');
    return () => activityTracker.setOperation('copy_bom', false);
  }, [isSubmitting, actionStatus]);

  useEffect(() => {
    const isPending = Boolean(proposedAction && actionStatus === 'pending');
    activityTracker.setConfirmation('copy_bom', isPending);
    return () => activityTracker.setConfirmation('copy_bom', false);
  }, [proposedAction, actionStatus]);

  const abortControllerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  const handleCancelChecking = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsSubmitting(false);
    setErrorMessage('');
  };

  const handleFormSubmit = async (formData) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setErrorMessage('');
    setExecutionResult(null);
    setProposedAction(null);
    setVerifiedData(null);
    setReadBackError('');
    setShowDiscrepancies(false);
    setIsSubmitting(true);
    setLastSubmittedForm(formData);

    try {
      // Validates in SAP and returns the proposal to review; nothing is written yet
      const response = await previewCopyBom(formData, { signal: controller.signal });

      if (controller.signal.aborted) return;

      if (!response?.success) {
        setErrorMessage(response?.message || 'Failed to generate Copy BOM proposal.');
      } else if (response.proposedAction) {
        setProposedAction(response.proposedAction);
        setActionStatus('pending');
      } else {
        setErrorMessage(response.message || 'Unexpected response from SAP.');
      }
    } catch (err) {
      if (controller.signal.aborted || err.name === 'CanceledError' || err.code === 'ERR_CANCELED' || err.name === 'AbortError') {
        return; // Cancelled by user - do not show error toast
      }
      console.error('Error proposing Copy BOM:', err);
      const text = err.response?.data?.message || err.response?.data?.error || err.message || 'Unable to submit Copy BOM request.';
      setErrorMessage(text, err);
    } finally {
      if (!controller.signal.aborted) {
        setIsSubmitting(false);
      }
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  };

  const handleConfirmAction = async () => {
    setActionStatus('executing');
    setErrorMessage('');
    setVerifiedData(null);
    setReadBackError('');
    setShowDiscrepancies(false);

    const { source = {}, target = {} } = proposedAction?.payload || {};

    try {
      // Runs the reviewed copy through /api/bom/copy (BOM lock + activity log)
      const response = await copyBom({
        sourceMaterial: source.material,
        sourcePlant: source.plant,
        targetMaterial: target.material,
        targetPlant: target.plant,
        bomUsage: target.bomUsage || '1',
        sourceAlternative: source.alternativeBom || '1',
        targetAlternative: target.alternativeBom || '01'
      });

      if (!response?.success) {
        setActionStatus('failed');
        setErrorMessage(response?.message || 'Copy BOM execution failed.');
      } else {
        const resolvedAlt =
          response.alternativeBom ||
          response.createdAlternative ||
          response.targetAlternative ||
          target.alternativeBom ||
          lastSubmittedForm?.targetAltBom ||
          '01';

        setActionStatus('confirmed');
        // The copy's own answer is the result. The extra read-back check after the copy was removed:
        // SAP often rejected that large read ("CPIC RFC response is malformed") although the copy had worked.
        setExecutionResult({ ...response, reply: response.message, createdAlternative: resolvedAlt });
      }
    } catch (err) {
      console.error('Error confirming Copy BOM:', err);
      setActionStatus('failed');
      const text = err.response?.data?.message || err.response?.data?.error || err.message || 'Failed to execute Copy BOM action.';
      setErrorMessage(text, err);
    }
  };

  const handleCancelAction = () => {
    // Nothing is held on the server for a proposal, so cancelling is local only
    setProposedAction(null);
    setActionStatus('cancelled');
    setLastSubmittedForm(null);
  };

  const handleReset = () => {
    setProposedAction(null);
    setActionStatus('pending');
    setExecutionResult(null);
    setVerifiedData(null);
    setReadBackError('');
    setIsReadingBack(false);
    setShowDiscrepancies(false);
    setErrorMessage('');
    setLastSubmittedForm(null);
  };

  // Immediate values from executionResult
  const actionRes = executionResult?.actionResult || executionResult || {};
  const immediateBoms =
    (actionRes.bomsCreated && actionRes.bomsCreated > 0 ? actionRes.bomsCreated : null) ??
    (actionRes.totalBoms && actionRes.totalBoms > 0 ? actionRes.totalBoms : null) ??
    (actionRes.totalBomsCreated && actionRes.totalBomsCreated > 0 ? actionRes.totalBomsCreated : null) ??
    (actionRes.copiedCount && actionRes.copiedCount > 0 ? actionRes.copiedCount : null) ??
    (executionResult?.totalBoms && executionResult.totalBoms > 0 ? executionResult.totalBoms : null) ??
    (executionResult?.bomsCreated && executionResult.bomsCreated > 0 ? executionResult.bomsCreated : null) ??
    (Array.isArray(actionRes.hierarchy) && actionRes.hierarchy.length > 0 ? actionRes.hierarchy.filter((h) => h.status === 'COPIED' || !h.status).length : null) ??
    (Array.isArray(executionResult?.data) && executionResult.data.length > 0 ? executionResult.data.length : null) ??
    1;

  const immediateComps =
    (actionRes.totalComponents !== undefined && actionRes.totalComponents !== null)
      ? actionRes.totalComponents
      : (executionResult?.totalComponents !== undefined && executionResult?.totalComponents !== null)
        ? executionResult.totalComponents
        : (Array.isArray(actionRes.hierarchy) && actionRes.hierarchy.length > 0
            ? actionRes.hierarchy.reduce((sum, h) => sum + (h.componentCount || (Array.isArray(h.components) ? h.components.length : 0)), 0)
            : (Array.isArray(executionResult?.hierarchy) && executionResult.hierarchy.length > 0
                ? executionResult.hierarchy.reduce((sum, h) => sum + (h.componentCount || 0), 0)
                : (Array.isArray(executionResult?.data) && executionResult.data.length > 0
                    ? executionResult.data.reduce((sum, h) => sum + (h.componentCount || (Array.isArray(h.components) ? h.components.length : 0)), 0)
                    : null)));

  const immediateLevels =
    actionRes.totalLevels ??
    actionRes.hierarchyDepth ??
    executionResult?.totalLevels ??
    null;

  // Verification status evaluation
  const isVerificationFailed = Boolean(
    readBackError ||
    (verifiedData && (verifiedData.status === 'FAILED' || verifiedData.success === false) && (!verifiedData.verification?.differences || verifiedData.verification.differences.length === 0))
  );

  const realDifferences = (verifiedData?.verification?.differences || []).filter(
    (d) => !d.toLowerCase().includes('failed to read') && !d.toLowerCase().includes('could not be read') && !d.toLowerCase().includes('not found in sap database')
  );

  const hasDifferences = !isVerificationFailed && verifiedData && realDifferences.length > 0;
  const diffCount = realDifferences.length;

  // Consistent single source of truth for all counts across banner and cards
  const bomsCount = (!isVerificationFailed && verifiedData?.bomsCreated && verifiedData.bomsCreated > 0)
    ? verifiedData.bomsCreated
    : immediateBoms;
  const compsCount = (!isVerificationFailed && verifiedData?.totalComponents !== undefined && verifiedData?.totalComponents !== null)
    ? verifiedData.totalComponents
    : immediateComps;
  const levelsCount = (!isVerificationFailed && verifiedData?.totalLevels && verifiedData.totalLevels > 0)
    ? verifiedData.totalLevels
    : (isReadingBack ? immediateLevels : (immediateLevels ?? 1));

  const rootAlt =
    verifiedData?.rootAlternative ||
    actionRes.alternativeBom ||
    actionRes.createdAlternative ||
    executionResult?.alternativeBom ||
    executionResult?.createdAlternative ||
    executionResult?.executedAction?.alternative ||
    lastSubmittedForm?.targetAltBom ||
    '01';

  const targetMat =
    lastSubmittedForm?.targetMaterial ||
    executionResult?.executedAction?.recordId ||
    'BOM';

  // Plain text banner subtitle
  let bannerSubtitle = null;
  if (isReadingBack) {
    bannerSubtitle = 'Verifying copied hierarchy...';
  } else if (isVerificationFailed) {
    bannerSubtitle = 'Copy completed. Verification could not be completed.';
  } else {
    bannerSubtitle = `Created Alternative ${rootAlt} for ${String(targetMat || '').toUpperCase()}: ${bomsCount} BOMs across ${levelsCount} levels.`;
  }

  const verificationErrorDetail = isVerificationFailed
    ? (readBackError || verifiedData?.message || verifiedData?.verification?.message || '')
    : '';

  const fmtUpperMat = (v) => String(v || '').trim().toUpperCase();
  const fmtAlt2 = (v) => {
    const s = String(v || '').trim();
    if (!s) return '01';
    return /^\d+$/.test(s) ? s.padStart(2, '0') : s.toUpperCase();
  };

  const srcSummary = {
    material: fmtUpperMat(actionRes.source?.material || proposedAction?.payload?.source?.material || lastSubmittedForm?.sourceMaterial || ''),
    plant: fmtUpperMat(actionRes.source?.plant || proposedAction?.payload?.source?.plant || lastSubmittedForm?.sourcePlant || ''),
    usage: String(actionRes.source?.usage || actionRes.source?.bomUsage || proposedAction?.payload?.source?.bomUsage || lastSubmittedForm?.sourceUsage || '1').trim(),
    alternative: fmtAlt2(actionRes.source?.alternative || proposedAction?.payload?.source?.alternativeBom || lastSubmittedForm?.sourceAltBom || '01')
  };
  const tgtSummary = {
    material: fmtUpperMat(actionRes.target?.material || proposedAction?.payload?.target?.material || targetMat || ''),
    plant: fmtUpperMat(actionRes.target?.plant || proposedAction?.payload?.target?.plant || lastSubmittedForm?.targetPlant || ''),
    usage: String(actionRes.target?.usage || actionRes.target?.bomUsage || proposedAction?.payload?.target?.bomUsage || lastSubmittedForm?.targetUsage || '1').trim(),
    alternative: fmtAlt2(rootAlt)
  };

  const rawHierarchy =
    (Array.isArray(actionRes.hierarchy) && actionRes.hierarchy.length > 0 ? actionRes.hierarchy : null) ??
    (Array.isArray(executionResult?.hierarchy) && executionResult.hierarchy.length > 0 ? executionResult.hierarchy : null) ??
    [];

  const createdBomsList = (() => {
    const seenKeys = new Set();
    const rows = [];
    for (const entry of rawHierarchy) {
      const st = String(entry.status || '').toUpperCase();
      if (st === 'REUSED' || st === 'FAILED' || st === 'VERIFICATION_FAILED') continue;
      const mat = fmtUpperMat(entry.material);
      const plt = fmtUpperMat(entry.plant || tgtSummary.plant);
      const usg = String(entry.usage || entry.bomUsage || tgtSummary.usage || '1').trim();
      const alt = fmtAlt2(entry.alternative || (entry.level === 0 ? tgtSummary.alternative : '01'));
      const lvl = Number.isFinite(Number(entry.level)) ? Number(entry.level) : 0;
      const key = `${lvl}|${mat}|${plt}|${usg}|${alt}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      rows.push({
        level: lvl,
        material: mat,
        plant: plt,
        usage: usg,
        alternative: alt,
        components: entry.componentCount ?? (Array.isArray(entry.components) ? entry.components.length : null)
      });
    }
    if (rows.length === 0 && !isVerificationFailed && Array.isArray(verifiedData?.groups) && verifiedData.groups.length > 0) {
      verifiedData.groups.forEach((g, idx) => {
        const mat = fmtUpperMat(g.parentMaterial || g.rawParentMaterial || (idx === 0 ? tgtSummary.material : ''));
        const lvl = Number.isFinite(Number(g.level)) ? Number(g.level) : idx;
        rows.push({
          level: lvl,
          material: mat,
          plant: tgtSummary.plant,
          usage: tgtSummary.usage,
          alternative: lvl === 0 ? tgtSummary.alternative : '01',
          components: g.componentCount ?? (Array.isArray(g.components) ? g.components.length : null)
        });
      });
    }
    if (rows.length === 0 && tgtSummary.material) {
      rows.push({
        level: 0,
        material: tgtSummary.material,
        plant: tgtSummary.plant,
        usage: tgtSummary.usage,
        alternative: tgtSummary.alternative,
        components: compsCount ?? executionResult?.sourceComponentCount ?? null
      });
    }
    return sortCreatedBomsList(rows);
  })();

  const isStep2 = Boolean(proposedAction || executionResult);
  const handleBackToStep1 = useStepBackHistory(isStep2, () => {
    setProposedAction(null);
    setActionStatus('pending');
    setExecutionResult(null);
    setVerifiedData(null);
    setReadBackError('');
    setIsReadingBack(false);
    setShowDiscrepancies(false);
    setErrorMessage('');
  });

  return (
    <div className="fiori-app-view-root sap-page-viewport">
      {/* Full-width Fiori Horizon Header */}
      <FioriPageHeader
        title="Copy Single BOM"
        extraTitleContent={<SingleBulkSwitch operation="copy" mode="single" />}
        subtitle="Copy a BOM to another plant, with automatic alternative numbers and sub-assemblies."
        onBack={onBack}
        backHandler={isStep2 ? handleBackToStep1 : null}
        backAriaLabel={isStep2 ? 'Back to copy form' : 'Back to Copy BOM'}
        backTitle="Back to Copy BOM"
        systemKey={systemKey}
        breadcrumbs={getBreadcrumbTrail('copy_bom', { onNavigateHome, onNavigateProducts, onNavigateBom, onBack })}
      />

      <PageContainer>
        <div style={{ marginTop: 20 }}>
          {/* Step 1: Form View (when no proposal is pending and not yet confirmed) */}
          {!proposedAction && !executionResult && (
            <div className="sap-form-view-section" style={{ width: '100%' }}>
              {isSubmitting ? (
                <div
                  className="sap-loading-card"
                  style={{
                    width: '100%',
                    textAlign: 'center',
                    padding: '36px 20px',
                    borderRadius: 'var(--radius-md)',
                    border: '1px solid var(--sap-border)'
                  }}
                >
                  <Loader2 size={36} className="sap-spin" style={{ color: 'var(--sap-primary)', marginBottom: 14 }} />
                  <h4 style={{ fontSize: '15px', fontWeight: 600, color: 'var(--sap-text)', margin: '0 0 6px' }}>
                    Validating BOMs in SAP...
                  </h4>
                  <p style={{ fontSize: '12.5px', color: 'var(--sap-text-muted)', maxWidth: 480, margin: '0 auto' }}>
                    Simulating multi-level BOM creation in the target plant to verify all components and plants before execution.
                  </p>
                  <button
                    type="button"
                    className="sap-button"
                    onClick={handleCancelChecking}
                    style={{ height: 30, padding: '0 16px', fontSize: 'var(--sap-size-button)', marginTop: 20 }}
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <CreateBomForm
                  formId="copy-bom-form"
                  onSubmit={handleFormSubmit}
                  onCancel={onBack}
                  initialValues={lastSubmittedForm || (initialMaterial ? { sourceMaterial: initialMaterial, sourcePlant: initialPlant || '' } : {})}
                  hideHeader={true}
                  hideFormActions={false}
                  isSubmitting={isSubmitting}
                  style={{ width: '100%' }}
                />
              )}
            </div>
          )}

          {/* Step 2: Confirmation Proposal Gate */}
          {proposedAction && !executionResult && (
            <div className="sap-proposal-view-section" style={{ maxWidth: 960, width: '100%', margin: '0 auto' }}>
              <div className="sap-proposal-header-card">
                <ShieldCheck size={20} color="var(--sap-primary)" style={{ flexShrink: 0 }} />
                <div>
                  <h4>Review the copy before it runs</h4>
                  <p>Review the source and target parameters below. Confirming will execute the copy in SAP.</p>
                </div>
              </div>

              <ConfirmationCard
                action={proposedAction}
                status={actionStatus}
                onConfirm={handleConfirmAction}
                onCancel={handleCancelAction}
              />
            </div>
          )}

          {/* Step 3: Copy result */}
          {executionResult && (() => {
            const isChecking = isReadingBack;
            const isUnchecked = !isChecking && isVerificationFailed;
            const resultState = isChecking ? 'checking' : isUnchecked ? 'unchecked' : hasDifferences ? 'differences' : 'done';
            const compsKnown = compsCount !== null && compsCount !== undefined;
            const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? '' : 's'}`;
            const resultTitle = {
              checking: 'BOM copied. Checking it in SAP…',
              unchecked: 'BOM copied',
              differences: `BOM copied, with ${plural(diffCount, 'difference')}`,
              done: 'BOM copied successfully'
            }[resultState];
            const resultSubtitle = {
              checking: `The copy is done. RexaEdge is reading the new BOM back from SAP to confirm it matches the source (${formatElapsed(verifyElapsed)}).`,
              unchecked: "The copy finished in SAP, but RexaEdge couldn't check the new BOM automatically.",
              differences: 'The new BOM is saved in SAP, but it does not fully match the source. Review the differences below.',
              done: `${tgtSummary.material} now has alternative ${tgtSummary.alternative} in plant ${tgtSummary.plant}${compsKnown ? `, with ${plural(compsCount, 'component')}` : ''}${bomsCount > 1 ? ` across ${plural(bomsCount, 'BOM')}` : ''}.`
            }[resultState];
            const StatusIcon = resultState === 'checking' ? Loader2 : resultState === 'done' ? CheckCircle2 : resultState === 'differences' ? AlertTriangle : Info;
            const factValue = (value, testId) => {
              if (value !== null && value !== undefined) return <span className="rx-copy-fact-value">{value}</span>;
              if (isChecking) {
                return (
                  <span className="rx-copy-fact-pending" data-testid={testId}>
                    <Loader2 size={14} className="sap-spin" aria-hidden="true" />
                    Checking…
                  </span>
                );
              }
              return <span className="rx-copy-fact-muted">—</span>;
            };

            return (
            <div className="sap-result-view-section rx-copy-result" data-state={resultState}>
              <div className="sap-result-success-card rx-copy-result-card">
                {/* Status */}
                <div className="rx-copy-result-status" role="status">
                  <span className="rx-copy-result-icon" aria-hidden="true">
                    <StatusIcon
                      size={22}
                      className={resultState === 'checking' ? 'sap-spin' : undefined}
                      data-testid={resultState === 'differences' ? 'warning-icon' : resultState === 'done' ? 'success-icon' : 'info-icon'}
                    />
                  </span>
                  <div className="rx-copy-result-status-text">
                    <h3 className="rx-copy-result-title">{resultTitle}</h3>
                    <p className="rx-copy-result-subtitle">{resultSubtitle}</p>
                  </div>
                </div>

                {/* Could not check: plain reason + one way forward */}
                {isUnchecked && (
                  <div className="rx-copy-result-notice">
                    <p className="rx-copy-result-notice-text" data-testid="verify-error-detail">
                      {readableMessage(verificationErrorDetail) || 'SAP did not answer the check.'} Your BOM is copied; only the automatic check is missing.
                    </p>
                    <button
                      type="button"
                      className="sap-button sap-btn sap-btn-secondary rx-copy-result-notice-btn"
                      data-testid="banner-verify-again"
                      onClick={handleVerifyAgain}
                    >
                      <RefreshCw size={14} aria-hidden="true" />
                      <span>Check again</span>
                    </button>
                  </div>
                )}

                {/* Differences from the source */}
                {hasDifferences && realDifferences.length > 0 && (
                  <div className="rx-copy-result-diffs">
                    <button
                      type="button"
                      className="rx-copy-result-diffs-toggle"
                      aria-expanded={showDiscrepancies}
                      onClick={() => setShowDiscrepancies((prev) => !prev)}
                    >
                      {showDiscrepancies ? 'Hide differences' : `Show ${plural(realDifferences.length, 'difference')}`}
                    </button>
                    {showDiscrepancies && (
                      <ul className="rx-copy-result-diffs-list">
                        {realDifferences.map((diff, idx) => (
                          <li key={idx}>{readableMessage(diff)}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {/* From -> To */}
                {srcSummary.material && tgtSummary.material && (
                  <div className="rx-copy-route-summary rx-copy-result-route" data-testid="copy-route-summary">
                    <div className="rx-copy-route-side">
                      <span className="rx-copy-route-label">Copied from</span>
                      <span className="rx-copy-route-material">{srcSummary.material}</span>
                      <div className="rx-copy-route-meta">
                        <span>Plant <strong className="rx-copy-route-meta-val">{srcSummary.plant}</strong></span>
                        <span>Usage <strong className="rx-copy-route-meta-val">{srcSummary.usage}</strong></span>
                        <span>Alternative <strong className="rx-copy-route-meta-val">{srcSummary.alternative}</strong></span>
                      </div>
                    </div>
                    <div className="rx-copy-route-arrow" aria-hidden="true">
                      <ArrowRight size={18} />
                    </div>
                    <div className="rx-copy-route-side rx-copy-route-side-target">
                      <span className="rx-copy-route-label">New BOM</span>
                      <span className="rx-copy-route-material">{tgtSummary.material}</span>
                      <div className="rx-copy-route-meta">
                        <span>Plant <strong className="rx-copy-route-meta-val">{tgtSummary.plant}</strong></span>
                        <span>Usage <strong className="rx-copy-route-meta-val">{tgtSummary.usage}</strong></span>
                        <span>Alternative <strong className="rx-copy-route-meta-val">{tgtSummary.alternative}</strong></span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Key facts */}
                <dl className="rx-copy-facts">
                  <div className="rx-copy-fact">
                    <dt>BOMs created</dt>
                    <dd>{factValue(bomsCount)}</dd>
                  </div>
                  <div className="rx-copy-fact">
                    <dt>Components copied</dt>
                    <dd>{factValue(compsKnown ? compsCount : null, 'verifying-components')}</dd>
                  </div>
                  <div className="rx-copy-fact">
                    <dt>Levels</dt>
                    <dd>{factValue(levelsCount, 'verifying-levels')}</dd>
                  </div>
                  <div className="rx-copy-fact">
                    <dt>New alternative</dt>
                    <dd><span className="rx-copy-fact-value">{rootAlt}</span></dd>
                  </div>
                </dl>

                {/* BOMs created */}
                {createdBomsList.length > 0 && (
                  <div className="rx-copy-boms-section" data-testid="copy-boms-created-section">
                    <div className="rx-copy-boms-header">
                      <span className="rx-copy-boms-title">BOMs created</span>
                      <span className="sap-badge sap-badge-secondary">
                        {createdBomsList.length}
                      </span>
                    </div>
                    <div className="rx-copy-boms-scroll" data-testid="copy-boms-created-scroll" tabIndex={0}>
                      <table className="rx-copy-boms-table" data-testid="copy-boms-created-table">
                        <thead>
                          <tr>
                            <th className="rx-col-num">Level</th>
                            <th>Material</th>
                            <th>Plant</th>
                            <th>Usage</th>
                            <th>Alternative</th>
                            <th className="rx-col-num">Components</th>
                          </tr>
                        </thead>
                        <tbody>
                          {createdBomsList.map((b, idx) => (
                            <tr key={`${b.level}-${b.material}-${b.alternative}-${idx}`}>
                              <td className="rx-col-num rx-mono-cell">{b.level}</td>
                              <td className="rx-mono-cell">{b.material}</td>
                              <td className="rx-mono-cell">{b.plant}</td>
                              <td className="rx-mono-cell">{b.usage}</td>
                              <td className="rx-mono-cell">{b.alternative}</td>
                              <td className="rx-col-num rx-mono-cell">{b.components ?? '-'}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Variant Data Section */}
                {(() => {
                  const variantCopy = executionResult?.variantCopy;
                  const variantWarning = executionResult?.variantWarning;
                  const isUnsupported = variantCopy?.unsupported || variantCopy?.status === 'unsupported' || variantWarning?.code === 'VARIANT_DATA_NOT_COPIED';
                  const isNoVariants = variantCopy?.status === 'no_source_variants' || (!variantCopy && !variantWarning);

                  const copiedItems = variantCopy?.copiedItems || [];
                  const failedItems = variantCopy?.failedItems || [];
                  const skippedItems = variantCopy?.skippedItems || [];
                  const totalRowsCopied = variantCopy?.totalRowsCopied || 0;
                  const hasItems = copiedItems.length > 0 || failedItems.length > 0 || skippedItems.length > 0;

                  const normalizedVariantRows = sortVariantRows([
                    ...copiedItems.map((c) => ({
                      status: 'Copied',
                      bomMat: fmtUpperMat(c.material || tgtSummary.material),
                      bomAlt: fmtAlt2(c.alternative || tgtSummary.alternative),
                      item: String(c.item || '').trim(),
                      component: fmtUpperMat(c.component),
                      count: c.count,
                      details: `${c.count} variant row${c.count === 1 ? '' : 's'} copied`,
                      variantCode: ''
                    })),
                    ...failedItems.map((f) => ({
                      status: 'Failed',
                      bomMat: fmtUpperMat(f.material || tgtSummary.material),
                      bomAlt: fmtAlt2(f.alternative || tgtSummary.alternative),
                      item: String(f.item || '').trim(),
                      component: fmtUpperMat(f.component),
                      details: f.reason,
                      variantCode: f.variantCode || ''
                    })),
                    ...skippedItems.map((s) => ({
                      status: 'Skipped',
                      bomMat: fmtUpperMat(s.material || tgtSummary.material),
                      bomAlt: fmtAlt2(s.alternative || tgtSummary.alternative),
                      item: String(s.item || '').trim(),
                      component: fmtUpperMat(s.component),
                      details: s.reason,
                      variantCode: ''
                    }))
                  ]);

                  return (
                    <div
                      className="sap-variant-data-section"
                      data-testid="variant-data-section"
                      style={{
                        marginTop: 18,
                        padding: '14px 18px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        backgroundColor: 'var(--color-surface-subtle)'
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: hasItems ? 12 : 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--color-navy-900)' }}>
                            Variant data
                          </span>
                          {hasItems && (
                            <div style={{ display: 'flex', gap: 6 }}>
                              <span className="sap-badge sap-badge-success" style={{ fontSize: 11, padding: '1px 6px' }}>
                                {copiedItems.length} copied ({totalRowsCopied} rows)
                              </span>
                              {failedItems.length > 0 && (
                                <span className="sap-badge sap-badge-danger" style={{ fontSize: 11, padding: '1px 6px', backgroundColor: 'var(--color-danger-bg)', color: 'var(--color-danger)', border: '1px solid var(--color-danger-border)' }}>
                                  {failedItems.length} failed
                                </span>
                              )}
                              {skippedItems.length > 0 && (
                                <span className="sap-badge sap-badge-secondary" style={{ fontSize: 11, padding: '1px 6px' }}>
                                  {skippedItems.length} skipped
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      {isUnsupported && (
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', lineHeight: 1.4 }}>
                          {variantWarning?.message || 'This SAP server cannot copy variant data yet: the required SAP functions are not installed.'}
                        </div>
                      )}

                      {!isUnsupported && isNoVariants && !hasItems && (
                        <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', lineHeight: 1.4 }}>
                          No variant (deviation) rows present in source BOM.
                        </div>
                      )}

                      {variantWarning && !isUnsupported && (
                        <div
                          style={{
                            marginBottom: 10,
                            padding: '8px 12px',
                            borderRadius: 4,
                            backgroundColor: 'var(--color-warning-bg)',
                            border: '1px solid var(--color-warning-border)',
                            color: 'var(--color-warning-text)',
                            fontSize: 12,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 6
                          }}
                        >
                          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                          <span>{variantWarning.message}</span>
                        </div>
                      )}

                      {hasItems && (
                        <div
                          className="sap-variant-table-wrap"
                          data-testid="copy-variant-table-wrap"
                          style={{
                            maxHeight: 220,
                            overflowY: 'auto',
                            overflowX: 'auto',
                            marginTop: 8,
                            borderRadius: 'var(--radius-sm)',
                            border: '1px solid var(--color-border)',
                            backgroundColor: 'var(--color-surface)'
                          }}
                        >
                          <table className="sap-table rx-copy-variant-table">
                            <thead>
                              <tr>
                                <th className="rx-col-bom">BOM</th>
                                <th className="rx-col-item">Item</th>
                                <th className="rx-col-comp">Component</th>
                                <th className="rx-col-status">Status</th>
                                <th className="rx-col-details">Details</th>
                              </tr>
                            </thead>
                            <tbody>
                              {normalizedVariantRows.map((row, idx) => (
                                <tr key={`${row.status}-${row.bomMat}-${row.bomAlt}-${row.item}-${idx}`}>
                                  <td className="rx-mono-cell">
                                    {row.bomMat} / {row.bomAlt}
                                  </td>
                                  <td className="rx-mono-cell">{row.item}</td>
                                  <td className="rx-mono-cell">{row.component}</td>
                                  <td>
                                    <span
                                      className={
                                        row.status === 'Copied'
                                          ? 'rx-variant-status-saved'
                                          : row.status === 'Failed'
                                            ? 'rx-variant-status-failed'
                                            : 'rx-variant-status-skipped'
                                      }
                                    >
                                      {row.status}
                                    </span>
                                  </td>
                                  <td
                                    className={
                                      row.status === 'Failed'
                                        ? 'rx-variant-details-cell rx-variant-details-error'
                                        : 'rx-variant-details-cell'
                                    }
                                    style={{
                                      color: row.status === 'Failed' ? 'var(--color-danger)' : 'var(--color-text-secondary)',
                                      wordBreak: 'break-word',
                                      overflowWrap: 'anywhere',
                                      whiteSpace: 'normal'
                                    }}
                                  >
                                    {row.details}
                                    {row.variantCode && !row.details?.includes(row.variantCode) && (
                                      <span className="rx-variant-detail-sub">
                                        Variant: {row.variantCode}
                                      </span>
                                    )}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* Next steps */}
                <div className="rx-copy-result-actions">
                  <button
                    type="button"
                    className="sap-button"
                    onClick={onBack}
                  >
                    <ArrowLeft size={14} aria-hidden="true" />
                    <span>Return to Launchpad</span>
                  </button>
                  <button
                    type="button"
                    className="sap-button primary"
                    onClick={handleReset}
                  >
                    <Copy size={14} aria-hidden="true" />
                    <span>Copy another BOM</span>
                  </button>
                </div>
              </div>
            </div>
            );
          })()}
        </div>
      </PageContainer>
    </div>
  );
}
