import { getBreadcrumbTrail } from '@shared/breadcrumbs.js';
import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import {
  Search,
  Layers,
  FolderTree,
  GitBranch,
  RefreshCw,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Grid3x3,
  Copy,
  Check,
  Pencil,
  AlertCircle,
  Loader2,
  ChevronLeft,
  ChevronRight,
  ChevronDown
} from 'lucide-react';
import { readBom, explodeBomHierarchy, getItemVariantCounts } from '../services/api';
import VariantDeviationScreen from './VariantDeviationScreen';
import { useToast } from '../context/ToastContext';
import { useStepBackHistory } from '../context/RouterContext';
import activityTracker from '../services/activityTracker';
import FioriPageHeader from './FioriPageHeader';
import ValueHelpInput from './ValueHelpInput';
import { FormSection, FormActions } from './ui/form-layout';
import { FieldWrapper } from './ui/FieldWrapper';
import { Input, SearchInput } from './ui/input';
import { Button } from './ui/button';
import { extractErrorInfo } from '../utils/friendlyError';
import { PageContainer } from './layout';
import { FIELD_RULES, validateField } from '@shared/fieldRules.js';
import { compareBomComponents, sortBomComponents, sortMultiLevelBomComponents } from '@shared/bomItemUtils.js';
import { checkFieldExistence } from '../services/fieldValidationService';
import './BomExplorerView.css';

const LAST_PARAMS_STORAGE_KEY = 'rx_display_bom_last_params';
const EXPLORER_PAGE_SIZE_OPTIONS = [25, 50, 100];
const EXPLORER_DEFAULT_PAGE_SIZE = 25;

function loadLastDisplayParams() {
  try {
    if (typeof sessionStorage === 'undefined') return null;
    const raw = sessionStorage.getItem(LAST_PARAMS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        material: String(parsed.material || ''),
        plant: String(parsed.plant || '')
      };
    }
  } catch {}
  return null;
}

function saveLastDisplayParams(material, plant) {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.setItem(
      LAST_PARAMS_STORAGE_KEY,
      JSON.stringify({ material: String(material || ''), plant: String(plant || '') })
    );
  } catch {}
}

function clearLastDisplayParams() {
  try {
    if (typeof sessionStorage === 'undefined') return;
    sessionStorage.removeItem(LAST_PARAMS_STORAGE_KEY);
  } catch {}
}

/**
 * Trims leading zeros only on purely numeric material numbers.
 * Alphanumeric ones remain unchanged.
 */
export function formatMaterialNumber(mat) {
  if (!mat) return '';
  const s = String(mat).trim();
  if (/^\d+$/.test(s)) {
    const trimmed = s.replace(/^0+/, '');
    return trimmed.length > 0 ? trimmed : '0';
  }
  return s;
}

/**
 * Formats alternative numbers by stripping leading zeros for display ("Alt 1", "Alt 2").
 */
export function formatAlternativeLabel(alt) {
  if (alt === undefined || alt === null || alt === '') return 'Alt 1';
  const s = String(alt).trim();
  const num = parseInt(s, 10);
  if (!isNaN(num) && num > 0) {
    return `Alt ${num}`;
  }
  const stripped = s.replace(/^0+/, '');
  return `Alt ${stripped || s}`;
}

/**
 * Formats alternative number for loading sentence (Ex. "02" -> "2").
 */
export function formatAltNumber(alt) {
  if (alt === undefined || alt === null || alt === '') return '1';
  const s = String(alt).trim();
  const num = parseInt(s, 10);
  if (!isNaN(num) && num > 0) {
    return String(num);
  }
  const stripped = s.replace(/^0+/, '');
  return stripped || s;
}

export default function BomExplorerView({
  systemKey = 'DEV',
  onBack,
  onNavigateHome,
  onNavigateProducts,
  onNavigateBom,
  initialMaterial,
  initialPlant
}) {
  const toast = useToast();
  const [searchParams, setSearchParams] = useState(() => {
    const saved = !initialMaterial && !initialPlant ? loadLastDisplayParams() : null;
    return {
      material: initialMaterial || saved?.material || '',
      plant: initialPlant || saved?.plant || '',
      bomUsage: '1',
      alternativeBom: ''
    };
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [touched, setTouched] = useState({});
  const [isSubmitted, setIsSubmitted] = useState(false);
  const [isEditingParams, setIsEditingParams] = useState(true);
  const userInteractedRef = React.useRef({});
  const validationSeqRef = React.useRef({});

  const handleUserInteraction = (field) => {
    userInteractedRef.current[field] = true;
  };

  useEffect(() => {
    setFieldErrors({});
    setTouched({});
    setIsSubmitted(false);
    userInteractedRef.current = {};
    validationSeqRef.current = {};
  }, [systemKey]);

  useEffect(() => {
    const handleServerChanged = () => {
      setFieldErrors({});
      setTouched({});
      setIsSubmitted(false);
      userInteractedRef.current = {};
      validationSeqRef.current = {};
    };
    window.addEventListener('sap-server-changed', handleServerChanged);
    return () => window.removeEventListener('sap-server-changed', handleServerChanged);
  }, []);

  const handleBlur = async (field, ruleKey, isRequired) => {
    setTouched((prev) => ({ ...prev, [field]: true }));
    const val = searchParams[field];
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
        plant: searchParams.plant,
        serverId: systemKey
      });
      if (validationSeqRef.current[field] !== seq || searchParams[field]?.trim() !== curVal) return;
      if (!existRes.valid && existRes.error) {
        setFieldErrors((prev) => ({ ...prev, [field]: existRes.error }));
      }
    }
  };

  const [isLoading, setIsLoading] = useState(false);
  const [loadingType, setLoadingType] = useState(null); // 'search' | 'mode' | 'alternative' | null
  const [loadingMessage, setLoadingMessage] = useState('');
  const [pendingAlternative, setPendingAlternative] = useState(null);
  const [bomData, setBomData] = useState(null);
  const [errorMessage, _setErrorMessage] = useState('');
  const setErrorMessage = (msg, err = null) => {
    _setErrorMessage(msg);
    if (err) {
      const info = extractErrorInfo(err, typeof msg === 'string' ? msg : 'Error communicating with SAP service.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } else if (msg) {
      const info = extractErrorInfo(msg);
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    }
  };
  const [filterText, setFilterText] = useState('');
  const [viewMode, setViewMode] = useState('items'); // 'items' | 'hierarchy'
  const [sortConfig, setSortConfig] = useState({ key: '', direction: 'asc' });
  const [currentPage, setCurrentPage] = useState(1);
  const [pageSize, setPageSize] = useState(EXPLORER_DEFAULT_PAGE_SIZE);
  const [copiedKey, setCopiedKey] = useState(null);
  const [subBomStack, setSubBomStack] = useState([]);
  const [liveAnnouncement, setLiveAnnouncement] = useState('');

  const lastRequestIdRef = useRef(0);
  const lastSuccessfulBomDataRef = useRef(null);
  const lastSuccessfulAltRef = useRef('01');
  const lastSuccessfulModeRef = useRef('items');
  const viewCacheRef = useRef({});
  const [variantInfo, setVariantInfo] = useState({ isFashion: false, hasVariants: false, itemCounts: {} });
  const [variantTarget, setVariantTarget] = useState(null);
  const matrixCacheRef = useRef({});
  const scrollPosRef = useRef(0);

  const explorerRootRef = useRef(null);
  const topCardRef = useRef(null);
  const summaryCardRef = useRef(null);
  const tableScrollRef = useRef(null);
  const copyTimerRef = useRef(null);

  const activeAlt = pendingAlternative || bomData?.alternativeBom || bomData?.header?.alternative || bomData?.header?.stlal || searchParams.alternativeBom || '01';
  const matKey = bomData?.header?.material || bomData?.material || searchParams.material?.trim().toUpperCase();
  const plantKey = bomData?.header?.plant || bomData?.plant || searchParams.plant?.trim().toUpperCase();
  const usageKey = bomData?.header?.bomUsage || bomData?.bomUsage || searchParams.bomUsage?.trim() || '1';
  const altKey = String(activeAlt || '01').padStart(2, '0');
  const currentViewCacheKey = `${matKey}|${plantKey}|${usageKey}|${altKey}`;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!bomData || !matKey || !plantKey) {
      setVariantInfo({ isFashion: false, hasVariants: false, itemCounts: {} });
      return undefined;
    }
    const controller = new AbortController();
    getItemVariantCounts(
      {
        material: matKey,
        plant: plantKey,
        bomUsage: usageKey,
        alternativeBom: altKey
      },
      { signal: controller.signal }
    )
      .then((data) => {
        setVariantInfo({
          isFashion: Boolean(data?.isFashion),
          hasVariants: Boolean(data?.hasVariants),
          itemCounts: data?.itemCounts || {}
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setVariantInfo({ isFashion: false, hasVariants: false, itemCounts: {} });
      });
    return () => controller.abort();
  }, [bomData, matKey, plantKey, usageKey, altKey]);

  const openVariantScreen = (comp) => {
    scrollPosRef.current = window.scrollY || document.documentElement.scrollTop || 0;
    const rawItemNo = comp.itemNo || comp.item || comp.POSNR || '0010';
    setVariantTarget({
      item: String(rawItemNo).padStart(4, '0'),
      component: comp.component || comp.IDNRK || comp.material || '',
      description: comp.description || comp.MAKTX || '',
      quantity: comp.quantity !== undefined && comp.quantity !== null && comp.quantity !== '' ? comp.quantity : '1',
      unit: comp.unit || comp.MEINS || 'ST',
      itemCategory: comp.itemCategory || comp.POSTP || 'L'
    });
  };

  const closeVariantScreen = () => {
    setVariantTarget(null);
    setTimeout(() => {
      window.scrollTo({ top: scrollPosRef.current, behavior: 'auto' });
    }, 0);
  };

  useEffect(() => {
    activityTracker.setOperation('bom_explorer', isLoading);
    return () => {
      activityTracker.setOperation('bom_explorer', false);
    };
  }, [isLoading]);

  const handleCopyText = async (key, value) => {
    const text = String(value || '').trim();
    if (!text) return;
    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedKey(key);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      toast.error('Could not copy to clipboard.');
    }
  };

  const handleClear = () => {
    if (isLoading) return;
    setSearchParams({
      material: '',
      plant: '',
      bomUsage: '1',
      alternativeBom: ''
    });
    clearLastDisplayParams();
    setFieldErrors({});
    setTouched({});
    setIsSubmitted(false);
    userInteractedRef.current = {};
    validationSeqRef.current = {};
    setBomData(null);
    lastSuccessfulBomDataRef.current = null;
    viewCacheRef.current = {};
    _setErrorMessage('');
    setFilterText('');
    setSortConfig({ key: '', direction: 'asc' });
    setCurrentPage(1);
    setVariantTarget(null);
    setSubBomStack([]);
    setIsEditingParams(true);
    setLiveAnnouncement('');
  };

  const executeFetchBom = async (overrideParams = null, options = {}) => {
    const params = overrideParams || searchParams;
    const modeToFetch = options.mode || viewMode;
    const preserveStack = Boolean(options.preserveStack);

    setLoadingType('search');
    setLoadingMessage('Loading BOM...');
    setIsLoading(true);
    _setErrorMessage('');
    setFilterText('');
    setCurrentPage(1);
    setPendingAlternative(null);

    const targetAlt = String(params.alternativeBom || '').trim();
    const payload = {
      material: String(params.material || '').trim().toUpperCase(),
      plant: String(params.plant || '').trim().toUpperCase(),
      bomUsage: String(params.bomUsage || '').trim() || '1',
      alternativeBom: targetAlt || undefined
    };

    saveLastDisplayParams(payload.material, payload.plant);
    const currentReqId = ++lastRequestIdRef.current;

    try {
      const res = modeToFetch === 'hierarchy'
        ? await explodeBomHierarchy(payload)
        : await readBom(payload);

      if (currentReqId !== lastRequestIdRef.current) return;

      if (!res.success) {
        setErrorMessage(res.message || 'BOM not found in SAP for given parameters.');
        setBomData(null);
        lastSuccessfulBomDataRef.current = null;
        setIsEditingParams(true);
      } else if (!res.bomExists && res.bomExists !== undefined) {
        setErrorMessage(res.message || `No BOM exists for Material ${payload.material} in Plant ${payload.plant}.`);
        setBomData(null);
        lastSuccessfulBomDataRef.current = null;
        setIsEditingParams(true);
      } else {
        setBomData(res);
        lastSuccessfulBomDataRef.current = res;
        const resolvedAlt = String(res.alternativeBom || res.header?.alternative || res.header?.stlal || targetAlt || '01');
        lastSuccessfulAltRef.current = resolvedAlt;
        lastSuccessfulModeRef.current = modeToFetch;
        setIsEditingParams(false);
        if (!preserveStack && !overrideParams) {
          setSubBomStack([]);
        }
        setSearchParams((prev) => ({
          ...prev,
          material: payload.material,
          plant: payload.plant,
          bomUsage: payload.bomUsage,
          alternativeBom: resolvedAlt.padStart(2, '0')
        }));

        const cacheKey = `${payload.material}|${payload.plant}|${payload.bomUsage}|${resolvedAlt.padStart(2, '0')}`;
        viewCacheRef.current[cacheKey] = {
          ...(viewCacheRef.current[cacheKey] || {}),
          [modeToFetch]: res
        };

        const loadedCount = Array.isArray(res.components || res.items) ? (res.components || res.items).length : 0;
        setLiveAnnouncement(`${loadedCount} component${loadedCount === 1 ? '' : 's'} loaded`);
      }
    } catch (err) {
      if (currentReqId !== lastRequestIdRef.current) return;
      console.error('Error querying BOM in SAP:', err);
      const text = err.response?.data?.message || err.message || 'Error communicating with SAP service.';
      setErrorMessage(text, err);
      setBomData(null);
      lastSuccessfulBomDataRef.current = null;
      setIsEditingParams(true);
    } finally {
      if (currentReqId === lastRequestIdRef.current) {
        setIsLoading(false);
        setLoadingType(null);
        setLoadingMessage('');
      }
    }
  };

  const handleSearch = async (e) => {
    if (e && e.preventDefault) e.preventDefault();
    setVariantTarget(null);
    setIsSubmitted(true);
    setTouched({ material: true, plant: true, bomUsage: true, alternativeBom: true });
    if (isLoading) return;

    const errors = {};
    const matRes = validateField('material', searchParams.material, true);
    if (!matRes.valid) errors.material = matRes.error;
    const plantRes = validateField('plant', searchParams.plant, true);
    if (!plantRes.valid) errors.plant = plantRes.error;
    const usageRes = validateField('bomUsage', searchParams.bomUsage, false);
    if (!usageRes.valid) errors.bomUsage = usageRes.error;
    const altRes = validateField('alternativeBom', searchParams.alternativeBom, false);
    if (!altRes.valid) errors.alternativeBom = altRes.error;

    if (!errors.material && searchParams.material.trim()) {
      const existRes = await checkFieldExistence({
        kind: 'material',
        value: searchParams.material.trim(),
        plant: searchParams.plant,
        serverId: systemKey
      });
      if (!existRes.valid && existRes.error) {
        errors.material = existRes.error;
      }
    }
    if (!errors.plant && searchParams.plant.trim()) {
      const existRes = await checkFieldExistence({
        kind: 'plant',
        value: searchParams.plant.trim(),
        serverId: systemKey
      });
      if (!existRes.valid && existRes.error) {
        errors.plant = existRes.error;
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (!searchParams.material.trim() || !searchParams.plant.trim()) {
        setErrorMessage('Please enter both Material and Plant to inspect the BOM.');
      } else {
        setErrorMessage(errors.material || errors.plant || matRes.error || plantRes.error || usageRes.error || altRes.error);
      }
      if (errors.material) document.getElementById('expMaterial')?.focus();
      else if (errors.plant) document.getElementById('expPlant')?.focus();
      return;
    }

    await executeFetchBom();
  };

  const handleModeClick = async (newMode) => {
    if (viewMode === newMode || isLoading) return;
    setVariantTarget(null);
    setCurrentPage(1);

    if (!bomData) {
      setViewMode(newMode);
      return;
    }

    const cached = viewCacheRef.current[currentViewCacheKey];
    if (newMode === 'items') {
      if (cached?.items) {
        setViewMode('items');
        setBomData(cached.items);
        return;
      }
      // Already have level-1 components in memory -> switch view with zero refetch
      setViewMode('items');
      return;
    }

    if (cached?.hierarchy) {
      setViewMode('hierarchy');
      setBomData(cached.hierarchy);
      return;
    }

    const rawComps = bomData?.components || bomData?.items || [];
    const alreadyHasHierarchy = rawComps.some((c) => c.level && Number(c.level) > 1);
    const hasAnySubBom = rawComps.some((c) => Boolean(c.hasSubBom || c.subBomExists || c.isSubAssembly));
    if (alreadyHasHierarchy || !hasAnySubBom) {
      setViewMode('hierarchy');
      return;
    }

    const prevMode = viewMode;
    const currentAlt = pendingAlternative || bomData.alternativeBom || bomData.header?.alternative || bomData.header?.stlal || searchParams.alternativeBom || '01';
    setViewMode(newMode);
    setLoadingType('mode');
    setLoadingMessage('Loading components...');
    setLiveAnnouncement('Loading components...');
    setIsLoading(true);

    const payload = {
      material: searchParams.material.trim().toUpperCase(),
      plant: searchParams.plant.trim().toUpperCase(),
      bomUsage: searchParams.bomUsage.trim() || '1',
      alternativeBom: currentAlt ? String(currentAlt).trim() : undefined
    };

    const currentReqId = ++lastRequestIdRef.current;

    try {
      const res = await explodeBomHierarchy(payload);
      if (currentReqId !== lastRequestIdRef.current) return;

      if (!res.success || res.bomExists === false) {
        const text = res.message || 'Failed to load hierarchy view.';
        setErrorMessage(text, res);
        setViewMode(prevMode);
        setBomData(lastSuccessfulBomDataRef.current);
      } else {
        setViewMode('hierarchy');
        lastSuccessfulModeRef.current = 'hierarchy';
        setBomData(res);
        lastSuccessfulBomDataRef.current = res;
        viewCacheRef.current[currentViewCacheKey] = {
          ...(viewCacheRef.current[currentViewCacheKey] || {}),
          hierarchy: res
        };
        const loadedCount = Array.isArray(res.components || res.items) ? (res.components || res.items).length : 0;
        setLiveAnnouncement(`${loadedCount} component${loadedCount === 1 ? '' : 's'} loaded`);
      }
    } catch (err) {
      if (currentReqId !== lastRequestIdRef.current) return;
      console.error('Error switching BOM view mode:', err);
      const text = err.response?.data?.message || err.message || 'Error communicating with SAP service.';
      setErrorMessage(text, err);
      setViewMode(prevMode);
      setBomData(lastSuccessfulBomDataRef.current);
    } finally {
      if (currentReqId === lastRequestIdRef.current) {
        setIsLoading(false);
        setLoadingType(null);
        setLoadingMessage('');
      }
    }
  };

  const handleSwitchAlternative = async (newAlt) => {
    if (isLoading) return;

    const cleanAlt = String(newAlt).trim();
    const currentAlt = bomData?.alternativeBom || bomData?.header?.alternative || bomData?.header?.stlal || '01';
    if (String(currentAlt).padStart(2, '0') === String(cleanAlt).padStart(2, '0')) {
      return;
    }

    setVariantTarget(null);
    setCurrentPage(1);

    const altDisplayNum = formatAltNumber(cleanAlt);
    setLoadingType('alternative');
    setLoadingMessage(`Loading alternative ${altDisplayNum}...`);
    setIsLoading(true);
    setPendingAlternative(cleanAlt);

    const payload = {
      material: searchParams.material.trim().toUpperCase(),
      plant: searchParams.plant.trim().toUpperCase(),
      bomUsage: searchParams.bomUsage.trim() || '1',
      alternativeBom: cleanAlt
    };

    const currentReqId = ++lastRequestIdRef.current;

    try {
      const res = viewMode === 'hierarchy'
        ? await explodeBomHierarchy(payload)
        : await readBom(payload);

      if (currentReqId !== lastRequestIdRef.current) return;

      if (!res.success || res.bomExists === false) {
        const text = res.message || `No BOM exists for Alternative ${cleanAlt}.`;
        setErrorMessage(text, res);
        setPendingAlternative(null);
        setBomData(lastSuccessfulBomDataRef.current);
        setSearchParams((prev) => ({ ...prev, alternativeBom: String(lastSuccessfulAltRef.current).padStart(2, '0') }));
      } else {
        setBomData(res);
        lastSuccessfulBomDataRef.current = res;
        lastSuccessfulAltRef.current = cleanAlt;
        setPendingAlternative(null);
        setSearchParams((prev) => ({ ...prev, alternativeBom: cleanAlt.padStart(2, '0') }));
        const nextCacheKey = `${payload.material}|${payload.plant}|${payload.bomUsage}|${cleanAlt.padStart(2, '0')}`;
        viewCacheRef.current[nextCacheKey] = {
          ...(viewCacheRef.current[nextCacheKey] || {}),
          [viewMode]: res
        };
      }
    } catch (err) {
      if (currentReqId !== lastRequestIdRef.current) return;
      console.error('Error switching alternative BOM:', err);
      const text = err.response?.data?.message || err.message || 'Error communicating with SAP service.';
      setErrorMessage(text, err);
      setPendingAlternative(null);
      setBomData(lastSuccessfulBomDataRef.current);
      setSearchParams((prev) => ({ ...prev, alternativeBom: String(lastSuccessfulAltRef.current).padStart(2, '0') }));
    } finally {
      if (currentReqId === lastRequestIdRef.current) {
        setIsLoading(false);
        setLoadingType(null);
        setLoadingMessage('');
      }
    }
  };

  const handleOpenSubBom = async (item) => {
    if (isLoading) return;
    const rawComp = String(item.component || item.IDNRK || item.material || '').trim().toUpperCase();
    if (!rawComp) return;

    const currentSnapshot = {
      material: matKey,
      plant: plantKey,
      bomUsage: usageKey,
      alternativeBom: altKey,
      bomData,
      viewMode,
      filterText
    };
    setSubBomStack((prev) => [...prev, currentSnapshot]);
    const nextParams = {
      material: rawComp,
      plant: plantKey,
      bomUsage: usageKey,
      alternativeBom: ''
    };
    setSearchParams(nextParams);
    setVariantTarget(null);
    await executeFetchBom(nextParams, { mode: viewMode, preserveStack: true });
  };

  const handleRestoreFromBreadcrumb = (targetIndex) => {
    if (isLoading) return;
    const entry = subBomStack[targetIndex];
    if (!entry) return;
    setSubBomStack((prev) => prev.slice(0, targetIndex));
    setSearchParams({
      material: entry.material,
      plant: entry.plant,
      bomUsage: entry.bomUsage,
      alternativeBom: String(entry.alternativeBom || '01').padStart(2, '0')
    });
    setBomData(entry.bomData);
    lastSuccessfulBomDataRef.current = entry.bomData;
    setViewMode(entry.viewMode);
    setFilterText(entry.filterText || '');
    setCurrentPage(1);
    setVariantTarget(null);
    setIsEditingParams(false);
    _setErrorMessage('');
  };

  const allComponents = useMemo(() => {
    return bomData?.components || bomData?.items || [];
  }, [bomData]);

  const components = useMemo(() => {
    if (viewMode === 'items') {
      return sortBomComponents(
        allComponents.filter((c) => c.level === undefined || c.level === null || Number(c.level) === 1)
      );
    }
    return sortMultiLevelBomComponents(allComponents);
  }, [allComponents, viewMode]);

  const isMultiLevel = useMemo(() => {
    return viewMode === 'hierarchy' || components.some((c) => c.level && c.level > 1);
  }, [viewMode, components]);

  const handleSort = (key) => {
    setSortConfig((prev) => ({
      key,
      direction: prev.key === key && prev.direction === 'asc' ? 'desc' : 'asc'
    }));
  };

  const getAriaSort = (key) => {
    if (sortConfig.key !== key) return 'none';
    return sortConfig.direction === 'asc' ? 'ascending' : 'descending';
  };

  const renderSortIcon = (key) => {
    if (sortConfig.key !== key) {
      return <ArrowUpDown size={11} style={{ opacity: 0.4, flexShrink: 0 }} aria-hidden="true" />;
    }
    return sortConfig.direction === 'asc' ? (
      <ArrowUp size={11} color="var(--sap-primary)" style={{ flexShrink: 0 }} aria-hidden="true" />
    ) : (
      <ArrowDown size={11} color="var(--sap-primary)" style={{ flexShrink: 0 }} aria-hidden="true" />
    );
  };

  const filteredComponents = useMemo(() => {
    let list = components;
    if (filterText) {
      const term = filterText.toLowerCase();
      list = list.filter((item) => {
        const mat = (item.component || item.material || item.IDNRK || '').toLowerCase();
        const rawMat = (item.rawComponent || '').toLowerCase();
        const formattedMat = formatMaterialNumber(item.component || item.material || item.IDNRK || '').toLowerCase();
        const desc = (item.description || item.OJTXP || item.MAKTX || '').toLowerCase();
        const itemNo = String(item.itemNo || item.item || item.POSNR || '').toLowerCase();
        return (
          mat.includes(term) ||
          rawMat.includes(term) ||
          formattedMat.includes(term) ||
          desc.includes(term) ||
          itemNo.includes(term)
        );
      });
    }

    if (sortConfig.key) {
      list = [...list].sort((a, b) => {
        let aVal = a[sortConfig.key];
        let bVal = b[sortConfig.key];

        if (sortConfig.key === 'component') {
          aVal = formatMaterialNumber(a.component || a.material || a.IDNRK || '');
          bVal = formatMaterialNumber(b.component || b.material || b.IDNRK || '');
        } else if (sortConfig.key === 'description') {
          aVal = a.description || a.OJTXP || a.MAKTX || '';
          bVal = b.description || b.OJTXP || b.MAKTX || '';
        } else if (sortConfig.key === 'quantity') {
          aVal = Number(a.quantity || a.MENGE || 0);
          bVal = Number(b.quantity || b.MENGE || 0);
        } else if (sortConfig.key === 'itemNo') {
          const comp = compareBomComponents(a, b);
          return sortConfig.direction === 'asc' ? comp : -comp;
        } else if (sortConfig.key === 'level') {
          aVal = Number(a.level || 1);
          bVal = Number(b.level || 1);
        } else if (sortConfig.key === 'validFrom') {
          aVal = String(a.validFrom || a.DATUV || '');
          bVal = String(b.validFrom || b.DATUV || '');
        } else if (sortConfig.key === 'hasSubBom') {
          aVal = a.hasSubBom ? 1 : 0;
          bVal = b.hasSubBom ? 1 : 0;
        }

        if (typeof aVal === 'string') {
          const comp = aVal.localeCompare(String(bVal));
          return sortConfig.direction === 'asc' ? comp : -comp;
        }
        const comp = aVal < bVal ? -1 : aVal > bVal ? 1 : 0;
        return sortConfig.direction === 'asc' ? comp : -comp;
      });
    }

    return list;
  }, [components, filterText, sortConfig]);

  const shouldPaginate = filteredComponents.length > 50;
  const totalPages = shouldPaginate ? Math.max(1, Math.ceil(filteredComponents.length / pageSize)) : 1;
  const safePage = Math.min(currentPage, totalPages);
  const displayedComponents = shouldPaginate
    ? filteredComponents.slice((safePage - 1) * pageSize, safePage * pageSize)
    : filteredComponents;
  const pageFrom = filteredComponents.length === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const pageTo = shouldPaginate ? Math.min(safePage * pageSize, filteredComponents.length) : filteredComponents.length;

  // Measure header, collapsed/params card, summary card, and list toolbar so table scrolls without double page scroll
  useLayoutEffect(() => {
    const rootEl = explorerRootRef.current;
    if (!rootEl || typeof window === 'undefined') return undefined;

    const updateMaxHeight = () => {
      const topOffset = Math.max(0, rootEl.getBoundingClientRect().top);
      const topCardH = topCardRef.current?.offsetHeight || 0;
      const summaryH = summaryCardRef.current?.offsetHeight || 0;
      const listHeaderEl = rootEl.querySelector('.rx-explorer-list-card > [data-testid="rx-card-header"]');
      const listHeaderH = listHeaderEl?.offsetHeight || 48;
      const paginationEl = rootEl.querySelector('.rx-explorer-pagination');
      const paginationH = paginationEl ? paginationEl.offsetHeight : 0;
      const gapsAndPad = 24 * 3 + 28;
      const totalChrome = Math.round(topOffset + topCardH + summaryH + listHeaderH + paginationH + gapsAndPad);
      rootEl.style.setProperty('--rx-explorer-table-max-h', `max(20rem, calc(100vh - ${totalChrome}px))`);
    };

    updateMaxHeight();
    let observer = null;
    if (typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(updateMaxHeight);
      observer.observe(rootEl);
      if (topCardRef.current) observer.observe(topCardRef.current);
      if (summaryCardRef.current) observer.observe(summaryCardRef.current);
    }
    window.addEventListener('resize', updateMaxHeight);
    return () => {
      if (observer) observer.disconnect();
      window.removeEventListener('resize', updateMaxHeight);
    };
  }, [bomData, isLoading, isEditingParams, variantTarget, filteredComponents.length]);

  useEffect(() => {
    setCurrentPage(1);
  }, [filterText, viewMode, bomData]);

  useEffect(() => {
    if (tableScrollRef.current) {
      tableScrollRef.current.scrollTop = 0;
    }
  }, [safePage, pageSize]);

  const baseBreadcrumbs = getBreadcrumbTrail('bom_explorer', {
    onNavigateHome,
    onNavigateProducts,
    onNavigateBom: onNavigateBom || onBack,
    onBack
  });

  const explorerBreadcrumbs = subBomStack.length > 0
    ? [
        ...baseBreadcrumbs.slice(0, -1),
        {
          label: baseBreadcrumbs[baseBreadcrumbs.length - 1].label,
          onClick: () => handleRestoreFromBreadcrumb(0)
        },
        ...subBomStack.map((entry, idx) => ({
          label: formatMaterialNumber(entry.material),
          onClick: () => handleRestoreFromBreadcrumb(idx)
        })),
        { label: formatMaterialNumber(matKey) }
      ]
    : baseBreadcrumbs;

  const isResultsShowing = Boolean(bomData && !isEditingParams);
  const handleBackToForm = useStepBackHistory(isResultsShowing, () => {
    setVariantTarget(null);
    setBomData(null);
    setIsEditingParams(true);
    setSubBomStack([]);
    _setErrorMessage('');
    setLiveAnnouncement('');
  });

  const isDisplayDisabled = isLoading || !searchParams.material.trim() || !searchParams.plant.trim();
  const bomNumberValue = bomData?.header?.bomNumber || bomData?.header?.stlnr || '-';
  const currentAlternative = pendingAlternative || bomData?.alternativeBom || bomData?.header?.alternative || bomData?.header?.stlal || '01';
  const availableAlternatives = bomData?.availableAlternatives || bomData?.allAlternatives || bomData?.header?.availableAlternatives || [];

  return (
    <div className="fiori-app-view-root sap-page-viewport">
      {/* Full-width Fiori Horizon Header */}
      <FioriPageHeader
        title="Display BOM"
        subtitle="View a material's BOM components and structure."
        onBack={onBack}
        backHandler={isResultsShowing ? handleBackToForm : null}
        backAriaLabel={isResultsShowing ? 'Back to search form' : 'Back to BOM management'}
        backTitle="Back to Bill of Materials"
        systemKey={systemKey}
        breadcrumbs={explorerBreadcrumbs}
      />

      <PageContainer>
        <div ref={explorerRootRef} className="rx-bom-explorer">
          <div className="sr-only" aria-live="polite" aria-atomic="true">
            {liveAnnouncement}
          </div>

          {/* 1. PARAMETERS CARD / COLLAPSED BAR / SEARCH LOADING */}
          <div ref={topCardRef} className="rx-explorer-top-card">
            {isLoading && loadingType === 'search' ? (
              <div className="rx-card bg-[var(--color-surface)] border border-[var(--color-border)] rounded-[var(--radius-md)]">
                <div className="rx-explorer-loading-box" role="status" aria-live="polite">
                  <Loader2
                    size={28}
                    className="sap-spin"
                    color="var(--color-blue-600)"
                    aria-hidden="true"
                  />
                  <span className="rx-explorer-loading-text">{loadingMessage || 'Loading BOM...'}</span>
                </div>
              </div>
            ) : bomData && !isEditingParams ? (
              <section className="rx-explorer-collapsed-card" aria-label="Selected BOM parameters">
                <div className="rx-explorer-collapsed-bar">
                  <div className="rx-explorer-param-item">
                    <span className="rx-explorer-param-label">Material</span>
                    <span className="rx-explorer-param-value rx-explorer-param-mono">
                      <span>{formatMaterialNumber(matKey)}</span>
                      <button
                        type="button"
                        className="rx-copy-icon-btn"
                        onClick={() => handleCopyText('param-mat', formatMaterialNumber(matKey))}
                        aria-label={`Copy material ${formatMaterialNumber(matKey)}`}
                        title="Copy material"
                      >
                        {copiedKey === 'param-mat' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      </button>
                    </span>
                  </div>
                  <div className="rx-explorer-param-item">
                    <span className="rx-explorer-param-label">Plant</span>
                    <span className="rx-explorer-param-value rx-explorer-param-mono">{plantKey}</span>
                  </div>
                  <div className="rx-explorer-param-item">
                    <span className="rx-explorer-param-label">BOM Usage</span>
                    <span className="rx-explorer-param-value">{usageKey}</span>
                  </div>
                  <div className="rx-explorer-param-item">
                    <span className="rx-explorer-param-label">Alternative BOM</span>
                    <span className="rx-explorer-param-value">{String(currentAlternative).padStart(2, '0')}</span>
                  </div>
                  <div className="rx-explorer-edit-wrap">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      icon={Pencil}
                      onClick={() => setIsEditingParams(true)}
                    >
                      Edit
                    </Button>
                  </div>
                </div>
              </section>
            ) : (
              <FormSection title="BOM Explorer Parameters">
                <form onSubmit={handleSearch}>
                  <div className="rx-explorer-form-grid">
                    <FieldWrapper
                      label="Material"
                      htmlFor="expMaterial"
                      required
                      error={(touched.material || isSubmitted) ? fieldErrors.material || null : null}
                    >
                      <ValueHelpInput
                        id="expMaterial"
                        kind="material"
                        plant={searchParams.plant}
                        placeholder="Ex. A1BH0214C or 100001"
                        maxLength={FIELD_RULES.material.maxLength}
                        value={searchParams.material}
                        aria-required="true"
                        onChange={(e) => {
                          setSearchParams((prev) => ({ ...prev, material: e.target.value }));
                          if (fieldErrors.material) setFieldErrors((prev) => ({ ...prev, material: false }));
                        }}
                        onBlur={() => handleBlur('material', 'material', true)}
                        onSelect={(val, full) => {
                          setSearchParams((prev) => ({
                            ...prev,
                            material: val,
                            ...(full?.stlal ? { alternativeBom: full.stlal } : {}),
                            ...(full?.werks && !prev.plant ? { plant: full.werks } : {})
                          }));
                          if (fieldErrors.material) setFieldErrors((prev) => ({ ...prev, material: false }));
                        }}
                        hasError={Boolean((touched.material || isSubmitted) && fieldErrors.material)}
                        onPointerDown={() => handleUserInteraction('material')}
                        onKeyDown={() => handleUserInteraction('material')}
                        aria-label="Display BOM Material"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="Plant"
                      htmlFor="expPlant"
                      required
                      error={(touched.plant || isSubmitted) ? fieldErrors.plant || null : null}
                    >
                      <ValueHelpInput
                        id="expPlant"
                        kind="plant"
                        material={searchParams.material}
                        placeholder="Ex. 1010 or 1000"
                        maxLength={FIELD_RULES.plant.maxLength}
                        value={searchParams.plant}
                        aria-required="true"
                        onChange={(e) => {
                          setSearchParams((prev) => ({ ...prev, plant: e.target.value }));
                          if (fieldErrors.plant) setFieldErrors((prev) => ({ ...prev, plant: false }));
                        }}
                        onBlur={() => handleBlur('plant', 'plant', true)}
                        hasError={Boolean((touched.plant || isSubmitted) && fieldErrors.plant)}
                        onPointerDown={() => handleUserInteraction('plant')}
                        onKeyDown={() => handleUserInteraction('plant')}
                        aria-label="Display BOM Plant"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="BOM Usage"
                      htmlFor="expUsage"
                      error={(touched.bomUsage || isSubmitted) ? fieldErrors.bomUsage || null : null}
                    >
                      <ValueHelpInput
                        id="expUsage"
                        kind="bomUsage"
                        placeholder="1 (Production)"
                        maxLength={FIELD_RULES.bomUsage.maxLength}
                        value={searchParams.bomUsage}
                        onChange={(e) => setSearchParams((prev) => ({ ...prev, bomUsage: e.target.value }))}
                        onBlur={() => handleBlur('bomUsage', 'bomUsage', false)}
                        hasError={Boolean((touched.bomUsage || isSubmitted) && fieldErrors.bomUsage)}
                        onPointerDown={() => handleUserInteraction('bomUsage')}
                        onKeyDown={() => handleUserInteraction('bomUsage')}
                        aria-label="Display BOM Usage"
                      />
                    </FieldWrapper>

                    <FieldWrapper
                      label="Alternative BOM"
                      htmlFor="expAlternativeBom"
                      error={(touched.alternativeBom || isSubmitted) ? fieldErrors.alternativeBom || null : null}
                    >
                      <Input
                        id="expAlternativeBom"
                        type="text"
                        placeholder="Ex. 01"
                        maxLength={FIELD_RULES.alternativeBom.maxLength}
                        value={searchParams.alternativeBom}
                        onChange={(e) => setSearchParams((prev) => ({ ...prev, alternativeBom: e.target.value }))}
                        onBlur={() => handleBlur('alternativeBom', 'alternativeBom', false)}
                        hasError={Boolean((touched.alternativeBom || isSubmitted) && fieldErrors.alternativeBom)}
                        onPointerDown={() => handleUserInteraction('alternativeBom')}
                        onKeyDown={() => handleUserInteraction('alternativeBom')}
                        isMono
                      />
                    </FieldWrapper>
                  </div>

                  {errorMessage && (
                    <div className="rx-explorer-error-banner" role="alert">
                      <span className="rx-explorer-error-msg">
                        <AlertCircle size={16} aria-hidden="true" />
                        <span>{errorMessage}</span>
                      </span>
                      <Button type="button" variant="secondary" size="sm" onClick={handleSearch}>
                        Retry
                      </Button>
                    </div>
                  )}

                  <FormActions
                    className="mt-4 pt-3 border-t border-[var(--color-border-subtle)]"
                    right={
                      <div className="rx-explorer-actions-right flex items-center gap-3">
                        <button
                          type="button"
                          className="rx-btn rx-btn-secondary"
                          onClick={handleClear}
                          disabled={isLoading}
                        >
                          Clear
                        </button>
                        <button
                          type="submit"
                          className="rx-btn rx-btn-primary"
                          disabled={isDisplayDisabled}
                        >
                          <Search size={15} aria-hidden="true" />
                          <span>Display BOM</span>
                        </button>
                      </div>
                    }
                  />
                </form>
              </FormSection>
            )}
          </div>

          {/* 2. LOADING SKELETONS BELOW SEARCH SPINNER */}
          {isLoading && loadingType === 'search' ? (
            <>
              <div className="rx-explorer-skeleton-summary" aria-hidden="true">
                {[1, 2, 3, 4].map((n) => (
                  <div key={n} className="flex flex-col gap-2">
                    <div className="rx-skeleton h-3 w-20" />
                    <div className="rx-skeleton h-5 w-24" />
                  </div>
                ))}
              </div>
              <div className="rx-explorer-skeleton-table" aria-hidden="true">
                {[1, 2, 3, 4, 5, 6].map((n) => (
                  <div key={n} className="rx-skeleton h-8 w-full" />
                ))}
              </div>
            </>
          ) : !bomData ? (
            !errorMessage && (
              <div className="rx-explorer-empty-card" role="status">
                Enter a material and plant, then click Display BOM.
              </div>
            )
          ) : (
            <div className="sap-bom-explorer-results">
              {/* 3. SUMMARY CARD */}
              <div ref={summaryCardRef} className="sap-result-meta-grid rx-explorer-summary-card">
                <div className="sap-result-meta-item">
                  <span className="sap-result-meta-label">BOM Number (STLNR)</span>
                  <strong className="sap-result-meta-val rx-explorer-param-mono">
                    <span>{bomNumberValue}</span>
                    {bomNumberValue !== '-' && (
                      <button
                        type="button"
                        className="rx-copy-icon-btn"
                        onClick={() => handleCopyText('bom-stlnr', bomNumberValue)}
                        aria-label={`Copy BOM number ${bomNumberValue}`}
                        title="Copy BOM number"
                      >
                        {copiedKey === 'bom-stlnr' ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      </button>
                    )}
                  </strong>
                </div>
                <div className="sap-result-meta-item">
                  <label htmlFor="alt-bom-select" className="sap-result-meta-label">Alternative (STLAL)</label>
                  <div className="rx-explorer-alt-field">
                    {availableAlternatives.length > 1 ? (
                      <div className="rx-explorer-alt-select-wrap">
                        <select
                          id="alt-bom-select"
                          value={String(currentAlternative).padStart(2, '0')}
                          onChange={(e) => handleSwitchAlternative(e.target.value)}
                          disabled={isLoading}
                          className="rx-explorer-alt-select"
                          aria-label="Select Alternative BOM"
                        >
                          {availableAlternatives.map((alt) => {
                            const altStr = String(alt).padStart(2, '0');
                            return (
                              <option key={alt} value={altStr}>
                                {formatAlternativeLabel(alt)}
                              </option>
                            );
                          })}
                        </select>
                        <ChevronDown size={15} className="rx-explorer-alt-chevron" aria-hidden="true" />
                      </div>
                    ) : (
                      <strong className="sap-result-meta-val" id="alt-bom-select">
                        {formatAlternativeLabel(currentAlternative)}
                      </strong>
                    )}
                  </div>
                </div>
                <div className="sap-result-meta-item">
                  <span className="sap-result-meta-label">Base Quantity</span>
                  <strong className="sap-result-meta-val">
                    {isLoading ? '-' : `${bomData.header?.baseQty || '1'} ${bomData.header?.baseUnit || 'ST'}`}
                  </strong>
                </div>
                <div className="sap-result-meta-item">
                  <span className="sap-result-meta-label">Total Components</span>
                  <strong className="sap-result-meta-val">
                    {isLoading ? '-' : components.length}
                  </strong>
                </div>
              </div>

              {/* 4. VARIANT DEVIATION SCREEN OR COMPONENTS LIST CARD */}
              {variantTarget ? (
                <VariantDeviationScreen
                  bom={{
                    material: bomData.header?.material || bomData.material || searchParams.material.trim().toUpperCase(),
                    plant: bomData.header?.plant || bomData.plant || searchParams.plant.trim().toUpperCase(),
                    bomUsage: bomData.header?.bomUsage || bomData.bomUsage || searchParams.bomUsage.trim() || '1',
                    alternative: String(currentAlternative),
                    materialDescription: bomData.header?.materialDescription || bomData.materialDescription || ''
                  }}
                  row={variantTarget}
                  readOnly={true}
                  cache={matrixCacheRef.current}
                  onBack={closeVariantScreen}
                />
              ) : (
                <FormSection
                  title="Components List"
                  badge={<span className="sap-badge sap-badge-neutral">{filteredComponents.length} items</span>}
                  actions={
                    <div className="rx-explorer-header-actions">
                      <div
                        className="rx-segmented-toggle"
                        role="tablist"
                        aria-label="BOM view level"
                        aria-busy={isLoading && loadingType === 'mode' ? 'true' : 'false'}
                      >
                        <button
                          type="button"
                          role="tab"
                          aria-selected={viewMode === 'items'}
                          className={`rx-segmented-btn ${viewMode === 'items' ? 'active' : ''}`}
                          onClick={() => handleModeClick('items')}
                          disabled={isLoading}
                        >
                          <Layers size={13} aria-hidden="true" />
                          <span>Single level</span>
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={viewMode === 'hierarchy'}
                          className={`rx-segmented-btn ${viewMode === 'hierarchy' ? 'active' : ''}`}
                          onClick={() => handleModeClick('hierarchy')}
                          disabled={isLoading}
                        >
                          <FolderTree size={13} aria-hidden="true" />
                          <span>Multi-level</span>
                        </button>
                      </div>

                      <SearchInput
                        placeholder="Filter components..."
                        value={filterText}
                        onChange={(e) => setFilterText(e.target.value)}
                        onClear={() => setFilterText('')}
                        isTable
                        wrapperClassName="rx-explorer-filter-wrap"
                        wrapperStyle={{ width: 190 }}
                      />
                    </div>
                  }
                  className="sap-table-card rx-explorer-list-card"
                  style={{ height: 'auto', flex: 'none' }}
                >
                  <div
                    ref={tableScrollRef}
                    className="sap-table-container sap-card-table-scroll"
                    tabIndex={0}
                    role="region"
                    aria-label="Components table"
                    aria-busy={isLoading && loadingType === 'mode' ? 'true' : 'false'}
                  >
                    {(isLoading && loadingType === 'mode') || displayedComponents.length > 0 ? (
                      <table className="sap-table rx-explorer-table">
                        <thead>
                          <tr>
                            {isMultiLevel && (
                              <th scope="col" aria-sort={getAriaSort('level')} style={{ width: 76 }}>
                                <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('level')}>
                                  <span>Level</span>
                                  {renderSortIcon('level')}
                                </button>
                              </th>
                            )}
                            <th scope="col" aria-sort={getAriaSort('itemNo')} className="rx-col-sticky-item" style={{ width: 78 }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('itemNo')}>
                                <span>Item</span>
                                {renderSortIcon('itemNo')}
                              </button>
                            </th>
                            <th
                              scope="col"
                              aria-sort={getAriaSort('component')}
                              style={isMultiLevel ? { minWidth: 260 } : { width: 205 }}
                            >
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('component')}>
                                <span>Component Material</span>
                                {renderSortIcon('component')}
                              </button>
                            </th>
                            <th scope="col" aria-sort={getAriaSort('description')}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('description')}>
                                <span>Description</span>
                                {renderSortIcon('description')}
                              </button>
                            </th>
                            <th scope="col" aria-sort={getAriaSort('quantity')} style={{ width: 105, textAlign: 'left' }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('quantity')}>
                                <span>Quantity</span>
                                {renderSortIcon('quantity')}
                              </button>
                            </th>
                            <th scope="col" aria-sort={getAriaSort('unit')} style={{ width: 78 }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('unit')}>
                                <span>Unit</span>
                                {renderSortIcon('unit')}
                              </button>
                            </th>
                            <th scope="col" aria-sort={getAriaSort('itemCategory')} style={{ width: 112 }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('itemCategory')}>
                                <span>Category</span>
                                {renderSortIcon('itemCategory')}
                              </button>
                            </th>
                            <th scope="col" aria-sort={getAriaSort('validFrom')} style={{ width: 115 }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('validFrom')}>
                                <span>Valid From</span>
                                {renderSortIcon('validFrom')}
                              </button>
                            </th>
                            {variantInfo.isFashion && variantInfo.hasVariants && (
                              <th scope="col" style={{ textAlign: 'center', padding: '0 8px', width: 105 }}>
                                Variant data
                              </th>
                            )}
                            <th scope="col" aria-sort={getAriaSort('hasSubBom')} style={{ width: 115 }}>
                              <button type="button" className="rx-sort-header-btn" onClick={() => handleSort('hasSubBom')}>
                                <span>Sub-BOM</span>
                                {renderSortIcon('hasSubBom')}
                              </button>
                            </th>
                          </tr>
                        </thead>
                        {isLoading && loadingType === 'mode' ? (
                          <tbody>
                            <tr>
                              <td
                                colSpan={8 + (isMultiLevel ? 1 : 0) + (variantInfo.isFashion && variantInfo.hasVariants ? 1 : 0)}
                                className="rx-explorer-mode-loading-cell"
                              >
                                <div className="rx-explorer-loading-box rx-explorer-mode-loading-box" role="status" aria-live="polite">
                                  <Loader2
                                    size={26}
                                    className="sap-spin"
                                    color="var(--color-blue-600)"
                                    aria-hidden="true"
                                  />
                                  <span className="rx-explorer-loading-text">{loadingMessage || 'Loading components...'}</span>
                                </div>
                              </td>
                            </tr>
                          </tbody>
                        ) : (
                          <tbody>
                          {displayedComponents.map((item, idx) => {
                            const hasSubBom = Boolean(item.hasSubBom || item.subBomExists || item.isSubAssembly);
                            const displayMat = formatMaterialNumber(item.component || item.IDNRK || item.material || '-');
                            const indentLevel = item.level && item.level > 1 ? item.level - 1 : 0;
                            const rawItemNo = item.itemNo || item.item || item.POSNR || (idx + 1) * 10;
                            const itemNo = String(rawItemNo).padStart(4, '0');
                            const count = variantInfo.itemCounts?.[itemNo] || 0;
                            const hasVariants = count > 0;
                            const copyId = `row-mat-${itemNo}-${idx}`;

                            return (
                              <tr key={`${itemNo}-${idx}`}>
                                {isMultiLevel && (
                                  <td>
                                    <span className="sap-badge sap-badge-neutral" style={{ fontSize: '11px', fontWeight: 600 }}>
                                      L{item.level || 1}
                                    </span>
                                  </td>
                                )}
                                <td className="sap-col-code rx-col-sticky-item" style={{ fontFamily: 'var(--sap-font-mono)', fontWeight: 'var(--font-weight-code)' }}>
                                  {rawItemNo}
                                </td>
                                <td>
                                  <div className="rx-explorer-mat-cell" style={{ paddingLeft: indentLevel * 20 }}>
                                    {indentLevel > 0 && (
                                      <span style={{ color: 'var(--sap-text-muted)', marginRight: 6, fontFamily: 'monospace', fontWeight: 400 }}>
                                        └──
                                      </span>
                                    )}
                                    <span className="sap-col-code" style={{ fontFamily: 'var(--sap-font-mono)', fontWeight: 'var(--font-weight-code)' }}>
                                      {displayMat}
                                    </span>
                                    {displayMat && displayMat !== '-' && (
                                      <button
                                        type="button"
                                        className="rx-copy-icon-btn"
                                        onClick={() => handleCopyText(copyId, displayMat)}
                                        aria-label={`Copy component material ${displayMat}`}
                                        title="Copy material"
                                      >
                                        {copiedKey === copyId ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                                      </button>
                                    )}
                                  </div>
                                </td>
                                <td className="rx-explorer-desc-cell" title={item.description || ''}>
                                  {item.description || '-'}
                                </td>
                                <td className="rx-explorer-qty-cell">
                                  {item.quantity !== undefined && item.quantity !== null && item.quantity !== '' ? item.quantity : '-'}
                                </td>
                                <td>{item.unit || item.MEINS || '-'}</td>
                                <td>{item.itemCategory || item.POSTP || 'L'}</td>
                                <td>{item.validFrom || item.DATUV || '-'}</td>
                                {variantInfo.isFashion && variantInfo.hasVariants && (
                                  <td className="px-2 py-1.5 text-center">
                                    <button
                                      type="button"
                                      className="rx-variant-btn"
                                      onClick={() => openVariantScreen(item)}
                                      data-has-stored={hasVariants ? 'true' : 'false'}
                                      title={hasVariants ? 'Variant data (deviation quantities)' : 'View variant data (default quantities apply)'}
                                      aria-label={`Variant data for ${item.component || item.IDNRK || item.material || itemNo}`}
                                    >
                                      <Grid3x3 size={16} strokeWidth={1.8} aria-hidden="true" />
                                    </button>
                                  </td>
                                )}
                                <td>
                                  {hasSubBom ? (
                                    <button
                                      type="button"
                                      className="rx-subbom-link"
                                      onClick={() => handleOpenSubBom(item)}
                                      title={`Open sub-BOM for ${displayMat}`}
                                    >
                                      <GitBranch size={13} aria-hidden="true" />
                                      <span>Sub-BOM</span>
                                    </button>
                                  ) : (
                                    <span className="rx-bom-muted-dash">-</span>
                                  )}
                                </td>
                              </tr>
                            );
                          })}
                          </tbody>
                        )}
                      </table>
                    ) : (
                      <div className="rx-explorer-empty-filter">
                        <p style={{ margin: 0 }}>No matching components</p>
                        {filterText && (
                          <Button type="button" variant="secondary" size="sm" onClick={() => setFilterText('')}>
                            Clear filter
                          </Button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Pagination Footer outside the scroll area when items exceed 50 */}
                  {shouldPaginate && (
                    <div className="rx-table-pagination rx-explorer-pagination">
                      <div className="rx-table-pagination-count">
                        Showing {pageFrom}-{pageTo} of {filteredComponents.length}
                      </div>
                      <div className="rx-table-pagination-controls">
                        <label className="rx-table-pagesize-label">
                          <span>Rows per page</span>
                          <select
                            className="rx-select rx-table-pagesize-select"
                            aria-label="Rows per page"
                            value={pageSize}
                            onChange={(e) => {
                              setPageSize(Number(e.target.value));
                              setCurrentPage(1);
                            }}
                          >
                            {EXPLORER_PAGE_SIZE_OPTIONS.map((opt) => (
                              <option key={opt} value={opt}>{opt}</option>
                            ))}
                          </select>
                        </label>
                        <div className="rx-table-page-buttons">
                          <button
                            type="button"
                            className="rx-btn rx-btn-secondary rx-btn-sm rx-table-page-btn"
                            disabled={safePage <= 1}
                            onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                            aria-label="Previous page"
                          >
                            <ChevronLeft size={14} aria-hidden="true" />
                            <span>Previous</span>
                          </button>
                          <button
                            type="button"
                            className="rx-btn rx-btn-secondary rx-btn-sm rx-table-page-btn"
                            disabled={safePage >= totalPages}
                            onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                            aria-label="Next page"
                          >
                            <span>Next</span>
                            <ChevronRight size={14} aria-hidden="true" />
                          </button>
                        </div>
                      </div>
                      <div className="sr-only" aria-live="polite" aria-atomic="true">
                        Page {safePage} of {totalPages}, showing {pageFrom} to {pageTo} of {filteredComponents.length}
                      </div>
                    </div>
                  )}
                </FormSection>
              )}
            </div>
          )}
        </div>
      </PageContainer>
    </div>
  );
}
