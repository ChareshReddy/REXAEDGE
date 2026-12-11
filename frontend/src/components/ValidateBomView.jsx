import { getBreadcrumbTrail } from '@shared/breadcrumbs.js';
import React, { useState, useEffect } from 'react';
import {
  ShieldCheck,
  Search,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  ChevronLeft,
  Layers,
  Factory,
  Hash,
  X
} from 'lucide-react';
import { validateSourceBom } from '../services/api';
import { readableMessage } from '../utils/readableMessage.js';
import activityTracker from '../services/activityTracker';
import { useToast } from '../context/ToastContext';
import { useStepBackHistory } from '../context/RouterContext';
import { extractErrorInfo } from '../utils/friendlyError';
import FioriPageHeader from './FioriPageHeader';
import ValueHelpInput from './ValueHelpInput';
import { FormSection, FormGrid, FormActions } from './ui/form-layout';
import { Alert, AlertTitle, AlertDescription } from './ui/alert';
import { FieldWrapper } from './ui/FieldWrapper';
import { Input } from './ui/input';
import { PageContainer } from './layout';
import { FIELD_RULES, validateField } from '@shared/fieldRules.js';
import { checkFieldExistence } from '../services/fieldValidationService';

export default function ValidateBomView({
  systemKey = 'DEV',
  onBack,
  onNavigateBom,
  onNavigateProducts,
  onNavigateHome
}) {
  const toast = useToast();
  const [formData, setFormData] = useState({
    material: '',
    plant: '',
    bomUsage: '1',
    alternativeBom: ''
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [touched, setTouched] = useState({});
  const [isSubmitted, setIsSubmitted] = useState(false);
  const userInteractedRef = React.useRef({});
  const validationSeqRef = React.useRef({});

  const handleUserInteraction = (field) => {
    userInteractedRef.current[field] = true;
  };

  useEffect(() => {
    setTouched({});
    setFieldErrors({});
    setIsSubmitted(false);
    userInteractedRef.current = {};
    validationSeqRef.current = {};
  }, [systemKey]);

  useEffect(() => {
    const handleServerChanged = () => {
      setTouched({});
      setFieldErrors({});
      setIsSubmitted(false);
      userInteractedRef.current = {};
      validationSeqRef.current = {};
    };
    window.addEventListener('sap-server-changed', handleServerChanged);
    return () => window.removeEventListener('sap-server-changed', handleServerChanged);
  }, []);
  const [isLoading, setIsLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [errorMsg, _setErrorMsg] = useState('');
  const setErrorMsg = (msg, err = null) => {
    _setErrorMsg(typeof msg === 'string' ? msg : '');
    if (err) {
      const info = extractErrorInfo(err, typeof msg === 'string' ? msg : 'Error communicating with SAP validation service.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } else if (msg) {
      const info = extractErrorInfo(msg);
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    }
  };

  useEffect(() => {
    activityTracker.setOperation('validate_bom', isLoading);
    return () => {
      activityTracker.setOperation('validate_bom', false);
    };
  }, [isLoading]);

  const handleBlur = async (field, ruleKey, isRequired) => {
    setTouched((prev) => ({ ...prev, [field]: true }));
    const val = formData[field];
    const res = validateField(ruleKey, val, isRequired);
    if (!res.valid) {
      setFieldErrors((prev) => ({ ...prev, [field]: res.error }));
      return;
    }
    setFieldErrors((prev) => ({ ...prev, [field]: false }));

    if (val && val.trim() && (ruleKey === 'material' || ruleKey === 'plant')) {
      const curVal = val.trim();
      validationSeqRef.current[field] = (validationSeqRef.current[field] || 0) + 1;
      const seq = validationSeqRef.current[field];
      const existRes = await checkFieldExistence({
        kind: ruleKey,
        value: curVal,
        plant: formData.plant,
        serverId: systemKey
      });
      if (validationSeqRef.current[field] !== seq || formData[field]?.trim() !== curVal) return;
      if (!existRes.valid && existRes.error) {
        setFieldErrors((prev) => ({ ...prev, [field]: existRes.error }));
      }
    }
  };

  const handleValidate = async (e) => {
    e.preventDefault();
    setIsSubmitted(true);
    setTouched({ material: true, plant: true, bomUsage: true, alternativeBom: true });
    const errors = {};
    const missing = [];

    const matRes = validateField('material', formData.material, true);
    if (!matRes.valid) {
      errors.material = matRes.error;
      missing.push(!formData.material.trim() ? 'Material number is required' : matRes.error);
    }
    const plantRes = validateField('plant', formData.plant, true);
    if (!plantRes.valid) {
      errors.plant = plantRes.error;
      missing.push(!formData.plant.trim() ? 'Plant code is required' : plantRes.error);
    }
    const usageRes = validateField('bomUsage', formData.bomUsage, false);
    if (!usageRes.valid) {
      errors.bomUsage = usageRes.error;
      missing.push(usageRes.error);
    }
    const altRes = validateField('alternativeBom', formData.alternativeBom, false);
    if (!altRes.valid) {
      errors.alternativeBom = altRes.error;
      missing.push(altRes.error);
    }

    // Show progress at once: the existence checks below already talk to SAP
    setIsLoading(true);
    setErrorMsg('');
    setResult(null);

    // Check existence if format passed (material and plant in parallel; each gives up after a short wait)
    const [matExist, plantExist] = await Promise.all([
      !errors.material && formData.material.trim()
        ? checkFieldExistence({ kind: 'material', value: formData.material.trim(), plant: formData.plant, serverId: systemKey })
        : null,
      !errors.plant && formData.plant.trim()
        ? checkFieldExistence({ kind: 'plant', value: formData.plant.trim(), serverId: systemKey })
        : null
    ]);
    if (matExist && !matExist.valid && matExist.error) {
      errors.material = matExist.error;
      missing.push(matExist.error);
    }
    if (plantExist && !plantExist.valid && plantExist.error) {
      errors.plant = plantExist.error;
      missing.push(plantExist.error);
    }

    if (missing.length > 0) {
      setIsLoading(false);
      setFieldErrors(errors);
      toast.error('Please fill in valid required fields', { messages: missing });
      if (errors.material) document.getElementById('valMaterial')?.focus();
      else if (errors.plant) document.getElementById('valPlant')?.focus();
      return;
    }

    setFieldErrors({});

    try {
      const res = await validateSourceBom({
        material: formData.material.trim().toUpperCase(),
        plant: formData.plant.trim().toUpperCase(),
        bomUsage: formData.bomUsage.trim() || '1',
        alternativeBom: formData.alternativeBom.trim() || undefined
      });
      setResult(res);
      if (!res.success) {
        setErrorMsg(readableMessage(res.message) || 'BOM validation returned errors.');
      }
    } catch (err) {
      console.error('BOM validation error:', err);
      const text = err.response?.data?.message || err.message || 'Error communicating with SAP validation service.';
      setErrorMsg(text, err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleReset = () => {
    setFormData({
      material: '',
      plant: '',
      bomUsage: '1',
      alternativeBom: ''
    });
    setFieldErrors({});
    setTouched({});
    setIsSubmitted(false);
    userInteractedRef.current = {};
    validationSeqRef.current = {};
    setResult(null);
    setErrorMsg('');
  };

  const hasResult = Boolean(result);
  const handleBackToForm = useStepBackHistory(hasResult, () => {
    setResult(null);
    setErrorMsg('');
  });

  return (
    <div className="fiori-app-view-root sap-page-viewport">
      {/* Full-Width SAP Fiori Horizon Page Header */}
      <FioriPageHeader
        title="Validate BOM"
        subtitle="Check that a material and its BOM are ready in SAP before you create or copy."
        onBack={onBack}
        backHandler={hasResult ? handleBackToForm : null}
        backAriaLabel={hasResult ? 'Back to search form' : 'Back to BOM management'}
        backTitle="Back to Bill of Materials"
        isLocked={isLoading}
        systemKey={systemKey}
        breadcrumbs={getBreadcrumbTrail('validate_bom', { onNavigateHome, onNavigateProducts, onNavigateBom: onNavigateBom || onBack, onBack }, { isLocked: isLoading })}
      />

      <PageContainer>
        <div style={{ marginTop: 20 }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16, width: '100%' }}>
              {/* Validation Parameters Card */}
              <FormSection
                title="BOM Validation Parameters"
                className="mb-4"
              >
                <form onSubmit={handleValidate}>
                  <FormGrid cols={4}>
                    <FieldWrapper
                      label="Material Number"
                      htmlFor="valMaterial"
                      required
                      error={(touched.material || isSubmitted) ? fieldErrors.material || null : null}
                    >
                      <ValueHelpInput
                        id="valMaterial"
                        kind="material"
                        plant={formData.plant}
                        placeholder="Ex. 100001"
                        maxLength={FIELD_RULES.material.maxLength}
                        value={formData.material}
                        onChange={(e) => {
                          setFormData((p) => ({ ...p, material: e.target.value }));
                          if (fieldErrors.material) setFieldErrors((p) => ({ ...p, material: false }));
                        }}
                        onBlur={() => handleBlur('material', 'material', true)}
                        onSelect={(val, full) => {
                          setFormData((p) => ({
                            ...p,
                            material: val,
                            ...(full?.stlal ? { alternativeBom: full.stlal } : {}),
                            ...(full?.werks && !p.plant ? { plant: full.werks } : {})
                          }));
                          if (fieldErrors.material) setFieldErrors((p) => ({ ...p, material: false }));
                        }}
                        hasError={Boolean((touched.material || isSubmitted) && fieldErrors.material)} onPointerDown={() => handleUserInteraction('material')} onKeyDown={() => handleUserInteraction('material')}
                        aria-label="Validate Material"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="Plant Code"
                      htmlFor="valPlant"
                      required
                      error={(touched.plant || isSubmitted) ? fieldErrors.plant || null : null}
                    >
                      <ValueHelpInput
                        id="valPlant"
                        kind="plant"
                        material={formData.material}
                        placeholder="Ex. 1000"
                        maxLength={FIELD_RULES.plant.maxLength}
                        value={formData.plant}
                        onChange={(e) => {
                          setFormData((p) => ({ ...p, plant: e.target.value }));
                          if (fieldErrors.plant) setFieldErrors((p) => ({ ...p, plant: false }));
                        }}
                        onBlur={() => handleBlur('plant', 'plant', true)}
                        hasError={Boolean((touched.plant || isSubmitted) && fieldErrors.plant)} onPointerDown={() => handleUserInteraction('plant')} onKeyDown={() => handleUserInteraction('plant')}
                        aria-label="Validate Plant"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="BOM Usage"
                      htmlFor="valUsage"
                      error={(touched.bomUsage || isSubmitted) ? fieldErrors.bomUsage || null : null}
                    >
                      <ValueHelpInput
                        id="valUsage"
                        kind="bomUsage"
                        placeholder="1 (Production)"
                        maxLength={FIELD_RULES.bomUsage.maxLength}
                        value={formData.bomUsage}
                        onChange={(e) => setFormData((p) => ({ ...p, bomUsage: e.target.value }))}
                        onBlur={() => handleBlur('bomUsage', 'bomUsage', false)}
                        hasError={Boolean((touched.bomUsage || isSubmitted) && fieldErrors.bomUsage)} onPointerDown={() => handleUserInteraction('bomUsage')} onKeyDown={() => handleUserInteraction('bomUsage')}
                        aria-label="Validate BOM Usage"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="Alternative BOM"
                      htmlFor="valAlternativeBom"
                      error={(touched.alternativeBom || isSubmitted) ? fieldErrors.alternativeBom || null : null}
                    >
                      <Input
                        id="valAlternativeBom"
                        type="text"
                        placeholder="Ex. 01"
                        maxLength={FIELD_RULES.alternativeBom.maxLength}
                        value={formData.alternativeBom}
                        onChange={(e) => setFormData((p) => ({ ...p, alternativeBom: e.target.value }))}
                        onBlur={() => handleBlur('alternativeBom', 'alternativeBom', false)}
                        hasError={Boolean((touched.alternativeBom || isSubmitted) && fieldErrors.alternativeBom)} onPointerDown={() => handleUserInteraction('alternativeBom')} onKeyDown={() => handleUserInteraction('alternativeBom')}
                        isMono
                      />
                    </FieldWrapper>
                  </FormGrid>

                  <FormActions
                    className="sap-card-action-row mt-4 pt-3 border-t border-[var(--color-border-subtle)]"
                    left={
                      <button
                        type="button"
                        className="rx-btn rx-btn-secondary"
                        onClick={handleReset}
                      >
                        <X size={14} />
                        <span>Clear</span>
                      </button>
                    }
                    right={
                      <button
                        type="submit"
                        className="rx-btn rx-btn-primary"
                        disabled={isLoading}
                      >
                        {isLoading ? (
                          <>
                            <span className="sap-spinner" style={{ width: 14, height: 14 }} />
                            <span>Validating in SAP...</span>
                          </>
                        ) : (
                          <>
                            <Search size={14} />
                            <span>Validate in SAP</span>
                          </>
                        )}
                      </button>
                    }
                  />
                </form>
              </FormSection>

              {/* Validation failed: say what is wrong on the page, not only in a passing popup */}
              {!isLoading && errorMsg && !(result && result.success) && (
                <Alert variant="destructive" className="rx-validate-error" data-testid="validate-error" role="alert">
                  <AlertCircle size={18} aria-hidden="true" />
                  <AlertTitle>
                    {result?.errorCode === 'ALTERNATIVE_NOT_FOUND' ? 'This alternative does not exist' : 'BOM could not be validated'}
                  </AlertTitle>
                  <AlertDescription>
                    <p>{errorMsg}</p>
                    {Array.isArray(result?.availableAlternatives) && result.availableAlternatives.length > 0 && (
                      <div className="rx-validate-alt-list">
                        <span>Alternatives in SAP:</span>
                        {result.availableAlternatives.map((alt) => (
                          <button
                            key={alt}
                            type="button"
                            className="sap-badge sap-badge-secondary rx-validate-alt-chip"
                            onClick={() => setFormData((prev) => ({ ...prev, alternativeBom: String(alt) }))}
                            title={`Use alternative ${alt}`}
                          >
                            {alt}
                          </button>
                        ))}
                      </div>
                    )}
                  </AlertDescription>
                </Alert>
              )}

              {/* Validation Result Box */}
              {result && result.success && (
                <div
                  style={{
                    width: '100%',
                    padding: '16px 20px',
                    borderRadius: 'var(--radius-xl)',
                    backgroundColor: (result.bomExists !== false) ? 'var(--sap-success-bg)' : 'var(--sap-warning-bg)',
                    border: `1px solid ${(result.bomExists !== false) ? 'var(--sap-success-border)' : 'var(--sap-warning-border)'}`,
                    boxShadow: 'var(--sap-shadow-sm)'
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                    {(result.bomExists !== false) ? (
                      <CheckCircle2 size={18} color="var(--sap-success)" />
                    ) : (
                      <AlertTriangle size={18} color="var(--sap-warning)" />
                    )}
                    <strong style={{ fontSize: '14px', color: (result.bomExists !== false) ? 'var(--sap-success-text)' : 'var(--sap-warning-text)' }}>
                      {(result.bomExists !== false) ? 'BOM Exists in SAP' : 'No BOM Found'}
                    </strong>
                  </div>
                  <p style={{ fontSize: '12.5px', color: 'var(--sap-text)', marginBottom: 12 }}>{result.message}</p>

                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12, fontSize: '12px', background: 'var(--color-surface)', padding: '12px 16px', borderRadius: 'var(--radius-md)', border: '1px solid var(--sap-border-subtle)' }}>
                    <div>Material: <strong>{result.material || formData.material}</strong></div>
                    <div>Plant: <strong>{result.plant || formData.plant}</strong></div>
                    <div>Components: <strong>{result.componentCount || 0}</strong></div>
                    <div>Alternatives: <strong>{(result.availableAlternatives || []).join(', ') || '01'}</strong></div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </PageContainer>
    </div>
  );
}
