import React, { useState, useEffect, useMemo, useRef } from 'react';
import useReportBusy from '../hooks/useReportBusy';
import {
  FileEdit,
  CheckCircle2,
  AlertTriangle,
  XCircle,
  Plus,
  Trash2,
  Undo2,
  ArrowLeft,
  ChevronLeft,
  Eye,
  Loader2,
  Layers,
  Factory,
  Hash,
  AlertCircle,
  RefreshCw,
  Search,
  Check,
  Grid3x3
} from 'lucide-react';
import Modal from './Modal';
import FioriPageHeader from './FioriPageHeader';
import ValueHelpInput from './ValueHelpInput';
import Tooltip from './Tooltip';
import { Button } from './ui/button';
import { FormSection, FormGrid, FormActions } from './ui/form-layout';
import { FieldWrapper } from './ui/FieldWrapper';
import { Input } from './ui/input';
import { Badge } from './ui/badge';
import { DataTable } from './ui/DataTable';
import { formatMaterialNumber } from './BomExplorerView';
import { PageContainer } from './layout';
import { readBom, changeBom, getBomAlternatives, getVariantCapability, validateBomVariants, saveBomVariants } from '../services/api';
import VariantDeviationScreen from './VariantDeviationScreen';
import activityTracker from '../services/activityTracker';
import { useToast } from '../context/ToastContext';
import { useStepBackHistory } from '../context/RouterContext';
import { extractErrorInfo } from '../utils/friendlyError';
import { getBreadcrumbTrail } from '@shared/breadcrumbs.js';
import { FIELD_RULES } from '@shared/fieldRules.js';
import {
  sortBomComponents,
  sortChangeBomComponentsPreserveNew,
  sortVariantRows,
  computeNextBomItemNumber,
  DEFAULT_BOM_ITEM_INCREMENT
} from '@shared/bomItemUtils.js';
import { planChangeBomSteps } from '@shared/bomChangePlanner.js';
import './ChangeBomSteps.css';

export default function ChangeBomView({
  systemKey = 'DEV',
  onBack,
  onNavigateHome,
  onNavigateProducts,
  onNavigateBom,
  initialMaterial = '',
  initialPlant = '',
  initialAlternative = '',
  onBusyChange
}) {
  const toast = useToast();

  // 1. Initial Load Search State
  const [searchParams, setSearchParams] = useState({
    material: initialMaterial || '',
    plant: initialPlant || '',
    bomUsage: '1',
    alternativeBom: initialAlternative || '',
    changeNo: '',
    validFrom: ''
  });
  const [fieldErrors, setFieldErrors] = useState({});
  const [touched, setTouched] = useState({});
  const [isLoadingBom, setIsLoadingBom] = useState(false);

  // Alternative Selection Modal State
  const [isAlternativeModalOpen, setIsAlternativeModalOpen] = useState(false);
  const [alternativeList, setAlternativeList] = useState([]);
  const [selectedAlternative, setSelectedAlternative] = useState(null);
  const [isLoadingAlternatives, setIsLoadingAlternatives] = useState(false);
  const [alternativeLookupError, setAlternativeLookupError] = useState(null);

  // 2. Loaded BOM state and Original snapshot for diffing
  const [isLoaded, setIsLoaded] = useState(false);
  const [originalSnapshot, setOriginalSnapshot] = useState(null);

  // 3. Editable Header State
  const [headerData, setHeaderData] = useState({
    baseQty: '1',
    baseUnit: 'EA',
    bomStatus: '01',
    headerText: '',
    validFrom: '',
    changeNo: ''
  });

  // 4. Editable Components State
  const [components, setComponents] = useState([]);
  const [itemIncrement, setItemIncrement] = useState(DEFAULT_BOM_ITEM_INCREMENT);

  // 4b. Fashion variant data (Deviation Quantity screen per item)
  const [isFashionSystem, setIsFashionSystem] = useState(false);
  const [canSaveVariants, setCanSaveVariants] = useState(false);
  const [materialDescription, setMaterialDescription] = useState('');
  const [variantTarget, setVariantTarget] = useState(null); // component row whose variants are open
  const [variantEdits, setVariantEdits] = useState({}); // item -> edits made on its Deviation Quantity screen
  const [variantValidation, setVariantValidation] = useState({ loading: false, error: null, results: [], hasError: false });

  // 5. Review Modal & Save State
  const [isReviewOpen, setIsReviewOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  useReportBusy(isSaving, onBusyChange);
  const [executionResult, setExecutionResult] = useState(null);

  // Variant data column only on SAP Fashion systems (they keep size/colour deviation quantities)
  useEffect(() => {
    if (!isLoaded) return undefined;
    const controller = new AbortController();
    getVariantCapability({ signal: controller.signal })
      .then((cap) => {
        setIsFashionSystem(cap?.isFashion === true);
        setCanSaveVariants(cap?.canSaveVariants === true);
      })
      .catch(() => {
        setIsFashionSystem(false);
        setCanSaveVariants(false);
      });
    return () => controller.abort();
  }, [isLoaded]);

  // Extract edited variant items with their changed rows
  const editedVariantItems = useMemo(() => {
    const list = [];
    for (const comp of components) {
      const e = variantEdits[comp.item];
      if (!e || !e.cells) continue;
      const changedRows = [];
      for (const [cvKey, hvMap] of Object.entries(e.cells)) {
        for (const [hvKey, val] of Object.entries(hvMap)) {
          // An edit is only stored when it differs from SAP, so an empty value here means the user
          // cleared a saved quantity: send it as 0 (remove the deviation) instead of dropping it.
          if (val !== undefined && val !== null) {
            const cleared = String(val).trim() === '';
            changedRows.push({
              variant_matnr: hvKey.replace(/^H-/, ''),
              comp_var_matnr: e.isPlainComponent ? '' : cvKey.replace(/^C-/, ''),
              dev_menge: cleared ? '0' : val,
              ...(cleared ? { cleared: true } : {}),
              meins: comp.unit || ''
            });
          }
        }
      }
      if (changedRows.length > 0) {
        list.push({
          item: comp.item,
          component: comp.component,
          unit: comp.unit || '',
          isNew: Boolean(comp.isNew),
          changedRows
        });
      }
    }
    return list;
  }, [components, variantEdits]);

  const hasVariantEdits = editedVariantItems.length > 0;

  // In the review popup: run pre-flight test validation (IV_TEST = 'X') once per edited item
  useEffect(() => {
    if (!isReviewOpen || editedVariantItems.length === 0) {
      setVariantValidation({ loading: false, error: null, results: [], hasError: false });
      return undefined;
    }

    const controller = new AbortController();
    setVariantValidation({ loading: true, error: null, results: [], hasError: false });

    validateBomVariants({
      material: searchParams.material.trim(),
      plant: searchParams.plant.trim(),
      bomUsage: searchParams.bomUsage || '1',
      alternativeBom: searchParams.alternativeBom || '01',
      items: editedVariantItems
    }, { signal: controller.signal })
      .then((res) => {
        const results = res.results || [];
        const hasError = !res.success || results.some((r) => r.status === 'ERROR');
        setVariantValidation({ loading: false, error: null, results, hasError });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setVariantValidation({
          loading: false,
          error: err?.response?.data?.message || 'Variant test validation failed.',
          results: [],
          hasError: true
        });
      });

    return () => controller.abort();
  }, [isReviewOpen, editedVariantItems, searchParams.material, searchParams.plant, searchParams.bomUsage, searchParams.alternativeBom]);

  const openVariantScreen = (comp) => {
    setVariantTarget(comp);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  // Clear errors when SAP server changes
  useEffect(() => {
    const handleServerChanged = () => {
      setFieldErrors({});
      setTouched({});
    };
    window.addEventListener('sap-server-changed', handleServerChanged);
    return () => window.removeEventListener('sap-server-changed', handleServerChanged);
  }, []);

  // Validation for initial load
  const validateSearch = () => {
    const errors = {};
    if (!searchParams.material || !String(searchParams.material).trim()) {
      errors.material = 'Material number is required.';
    }
    if (!searchParams.plant || !String(searchParams.plant).trim()) {
      errors.plant = 'Plant code is required.';
    }
    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  };

  // Helper to populate loaded BOM into form state
  const applyLoadedBom = (res, chosenAlt) => {
    const rawItems = res.components || [];
    const effAlt = chosenAlt || res.alternativeBom || res.alternative || res.header?.alternative || '01';
    setSearchParams((prev) => ({
      ...prev,
      alternativeBom: effAlt
    }));

    const loadedHeader = {
      baseQty: String(res.baseQty || res.header?.baseQty || '1'),
      baseUnit: res.baseUnit || res.header?.baseUnit || 'EA',
      bomStatus: String(res.bomStatus || res.header?.bomStatus || '01'),
      headerText: res.headerText || res.altText || res.header?.headerText || '',
      validFrom: res.validFrom || res.header?.validFrom || searchParams.validFrom || '',
      changeNo: res.changeNo || res.header?.changeNo || searchParams.changeNo || ''
    };

    const mappedItems = rawItems.map((item, idx) => {
      const rawQty = item.quantity !== undefined && item.quantity !== null && String(item.quantity).trim() !== ''
        ? item.quantity
        : (item.menge !== undefined && item.menge !== null && String(item.menge).trim() !== ''
          ? item.menge
          : (item.compQty !== undefined && item.compQty !== null && String(item.compQty).trim() !== ''
            ? item.compQty
            : null));
      const itemPos = item.item || item.itemNo || null;
      const itemUnit = item.unit || item.meins || null;
      const itemQty = rawQty !== null && rawQty !== undefined && String(rawQty).trim() !== '' ? String(rawQty) : null;
      const hasMissingField = !itemPos || !itemUnit || !itemQty || isNaN(parseFloat(itemQty)) || parseFloat(itemQty) <= 0;

      return {
        id: `loaded-${idx + 1}`,
        item: itemPos || '',
        itemNode: item.itemNode || String(idx + 1).padStart(8, '0'),
        component: item.component || item.idnrk || '',
        description: item.description || item.potx1 || '',
        quantity: itemQty !== null ? String(itemQty) : '',
        unit: itemUnit || '',
        itemCategory: item.itemCategory || item.postp || 'L',
        storageLocation: item.storageLocation || item.lgort || item.issStLoc || '',
        itemText: item.itemText || item.potx1 || '',
        sanka: item.sanka || '',
        sanko: item.sanko || '',
        isNew: false,
        isDeleted: false,
        hasMissingField,
        missingFieldWarning: hasMissingField ? `Missing ${[!itemPos && 'item position', !itemUnit && 'unit', (!itemQty || isNaN(parseFloat(itemQty)) || parseFloat(itemQty) <= 0) && 'quantity'].filter(Boolean).join(', ')}` : null
      };
    });

    const sortedMappedItems = sortBomComponents(mappedItems);

    setHeaderData(loadedHeader);
    setMaterialDescription(res.materialDescription || res.header?.materialDescription || res.header?.maktx || res.description || '');
    setItemIncrement(res.itemIncrement || res.header?.itemIncrement || DEFAULT_BOM_ITEM_INCREMENT);
    setComponents(sortedMappedItems);
    setOriginalSnapshot({
      header: { ...loadedHeader },
      items: sortedMappedItems.map((it) => ({ ...it }))
    });
    setIsLoaded(true);
    toast.success(`BOM ${searchParams.material.toUpperCase()} loaded successfully.`);
  };

  // Confirm alternative from selection popup
  const handleConfirmAlternative = async (chosenAlt) => {
    const targetAlt = chosenAlt || selectedAlternative;
    setIsAlternativeModalOpen(false);
    const found = alternativeList.find((a) => a.alternative === targetAlt);

    if (found?.fullData?.components) {
      applyLoadedBom(found.fullData, targetAlt);
      return;
    }

    setIsLoadingBom(true);
    activityTracker.setOperation('change_bom_load', true);
    try {
      const res = await readBom({
        material: searchParams.material.trim(),
        plant: searchParams.plant.trim(),
        bomUsage: searchParams.bomUsage || '1',
        alternativeBom: targetAlt
      });
      if (!res.success) {
        throw new Error(res.message || 'Failed to read BOM from SAP.');
      }
      applyLoadedBom(res, targetAlt);
    } catch (err) {
      const info = extractErrorInfo(err, 'Failed to load BOM.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } finally {
      setIsLoadingBom(false);
      activityTracker.setOperation('change_bom_load', false);
    }
  };

  // Keyboard navigation for Alternative BOM selection popup
  const handleAlternativeKeyDown = (e) => {
    if (!alternativeList || alternativeList.length === 0) return;
    const currentIndex = alternativeList.findIndex((a) => a.alternative === selectedAlternative);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const nextIndex = currentIndex < alternativeList.length - 1 ? currentIndex + 1 : 0;
      setSelectedAlternative(alternativeList[nextIndex].alternative);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prevIndex = currentIndex > 0 ? currentIndex - 1 : alternativeList.length - 1;
      setSelectedAlternative(alternativeList[prevIndex].alternative);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (selectedAlternative) {
        handleConfirmAlternative(selectedAlternative);
      }
    }
  };

  // Load existing BOM from SAP
  const handleLoadBom = async () => {
    setTouched({ material: true, plant: true });
    if (!validateSearch()) return;

    setIsLoadingBom(true);
    activityTracker.setOperation('change_bom_load', true);

    const typedAlt = searchParams.alternativeBom ? searchParams.alternativeBom.trim() : '';

    try {
      if (typedAlt) {
        // User explicitly typed an alternative: open directly without popup
        const res = await readBom({
          material: searchParams.material.trim(),
          plant: searchParams.plant.trim(),
          bomUsage: searchParams.bomUsage || '1',
          alternativeBom: typedAlt
        });

        if (!res.success) {
          throw new Error(res.message || 'Failed to read BOM from SAP.');
        }

        applyLoadedBom(res, typedAlt);
      } else {
        // Alternative BOM field is empty: lightweight lookup of alternatives (MAST + STKO, no STAS/STPO)
        setIsLoadingAlternatives(true);
        const altLookup = await getBomAlternatives({
          material: searchParams.material.trim(),
          plant: searchParams.plant.trim(),
          bomUsage: searchParams.bomUsage || '1'
        });

        if (!altLookup.success || altLookup.bomExists === false) {
          throw new Error(altLookup.message || `No BOM exists for material ${searchParams.material.toUpperCase()} in plant ${searchParams.plant}.`);
        }

        const rawAlts = altLookup.alternatives || [];
        if (rawAlts.length === 0) {
          throw new Error(`No BOM exists for material ${searchParams.material.toUpperCase()} in plant ${searchParams.plant}.`);
        }

        if (rawAlts.length === 1) {
          // Exactly one alternative exists: read components and open directly
          const singleAlt = rawAlts[0].alternative || rawAlts[0].STLAL || '01';
          const singleRes = await readBom({
            material: searchParams.material.trim(),
            plant: searchParams.plant.trim(),
            bomUsage: searchParams.bomUsage || '1',
            alternativeBom: singleAlt
          });

          if (!singleRes.success) {
            throw new Error(singleRes.message || 'Failed to read BOM from SAP.');
          }

          applyLoadedBom(singleRes, singleAlt);
        } else {
          // Multiple alternatives exist: open selection popup (components not loaded yet!)
          const altDetails = rawAlts.map((a) => ({
            alternative: a.alternative || a.STLAL,
            bomStatus: String(a.bomStatus || a.status || a.STLST || '01'),
            baseQty: String(a.baseQty || a.BMENG || '1'),
            baseUnit: a.baseUnit || a.unit || a.BMEIN || 'EA',
            validFrom: a.validFrom || a.DATUV || '',
            headerText: a.headerText || a.description || a.BKTXT || '',
            fullData: null // Components are loaded only when user selects and opens this alternative
          }));
          setAlternativeList(altDetails);
          setSelectedAlternative(altDetails[0].alternative);
          setIsAlternativeModalOpen(true);
        }
      }
    } catch (err) {
      const info = extractErrorInfo(err, 'Failed to load BOM.');
      setAlternativeLookupError(info.message);
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } finally {
      setIsLoadingAlternatives(false);
      setIsLoadingBom(false);
      activityTracker.setOperation('change_bom_load', false);
    }
  };

  // Reset to load a different BOM
  const handleResetToSearch = () => {
    setVariantTarget(null);
    setVariantEdits({});
    setIsLoaded(false);
    setOriginalSnapshot(null);
    setComponents([]);
    setItemIncrement(DEFAULT_BOM_ITEM_INCREMENT);
    setExecutionResult(null);
    setIsReviewOpen(false);
  };

  // Add a new component row
  const pendingFocusNewRowIdRef = useRef(null);
  const handleAddComponent = () => {
    const nextItemRes = computeNextBomItemNumber({
      items: components,
      increment: itemIncrement
    });
    if (!nextItemRes.ok) {
      toast.error(nextItemRes.error, { title: 'Item number limit reached' });
      return;
    }

    const newItem = {
      id: `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      item: nextItemRes.itemNo,
      itemNode: null, // New items don't have itemNode yet
      component: '',
      description: '',
      quantity: '1',
      unit: 'EA',
      itemCategory: 'L', // Decision: Default to L, not editable
      storageLocation: '',
      itemText: '',
      isNew: true,
      isDeleted: false
    };

    pendingFocusNewRowIdRef.current = newItem.id;
    setComponents((prev) => [...prev, newItem]);
  };

  // Scroll to new row and focus its first input when component added
  useEffect(() => {
    if (pendingFocusNewRowIdRef.current) {
      const targetId = pendingFocusNewRowIdRef.current;
      pendingFocusNewRowIdRef.current = null;
      setTimeout(() => {
        const rowEl = document.querySelector(`[data-component-row="${targetId}"]`);
        if (rowEl) {
          rowEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          const firstInput = rowEl.querySelector('input');
          if (firstInput) {
            firstInput.focus();
          }
        }
      }, 50);
    }
  }, [components]);

  // Update item field
  const handleItemChange = (id, field, value) => {
    setComponents((prev) =>
      prev.map((c) => (c.id === id ? { ...c, [field]: value } : c))
    );
  };

  // Mark item for deletion or delete unpersisted new item
  const handleDeleteItem = (id) => {
    setComponents((prev) => {
      const target = prev.find((c) => c.id === id);
      if (!target) return prev;
      if (target.isNew) {
        return prev.filter((c) => c.id !== id);
      }
      return prev.map((c) => (c.id === id ? { ...c, isDeleted: true } : c));
    });
  };

  // Undo deletion of an existing item
  const handleUndoDelete = (id) => {
    setComponents((prev) =>
      prev.map((c) => (c.id === id ? { ...c, isDeleted: false } : c))
    );
  };

  // Calculate Differences between current working state and original snapshot
  const diff = useMemo(() => {
    if (!originalSnapshot) {
      return { hasChanges: false, headerChanges: {}, modifiedItems: [], addedItems: [], deletedItems: [] };
    }

    const headerChanges = {};
    if (headerData.baseQty.trim() !== originalSnapshot.header.baseQty.trim()) {
      headerChanges.baseQty = { old: originalSnapshot.header.baseQty, new: headerData.baseQty };
    }
    if (headerData.bomStatus.trim() !== originalSnapshot.header.bomStatus.trim()) {
      headerChanges.bomStatus = { old: originalSnapshot.header.bomStatus, new: headerData.bomStatus };
    }
    if (headerData.headerText.trim() !== originalSnapshot.header.headerText.trim()) {
      headerChanges.headerText = { old: originalSnapshot.header.headerText, new: headerData.headerText };
    }

    const addedItems = [];
    const modifiedItems = [];
    const deletedItems = [];

    for (const comp of components) {
      if (comp.isNew) {
        if (comp.component && comp.component.trim()) {
          addedItems.push(comp);
        }
      } else {
        const orig = originalSnapshot.items.find((it) => it.id === comp.id || it.itemNode === comp.itemNode);
        if (comp.isDeleted) {
          deletedItems.push(comp);
        } else if (orig) {
          const changes = {};
          if (String(comp.quantity).trim() !== String(orig.quantity).trim()) {
            changes.quantity = { old: orig.quantity, new: comp.quantity };
          }
          if (String(comp.unit || '').trim() !== String(orig.unit || '').trim()) {
            changes.unit = { old: orig.unit, new: comp.unit };
          }
          if (String(comp.storageLocation || '').trim() !== String(orig.storageLocation || '').trim()) {
            changes.storageLocation = { old: orig.storageLocation, new: comp.storageLocation };
          }
          if (String(comp.itemText || '').trim() !== String(orig.itemText || '').trim()) {
            changes.itemText = { old: orig.itemText, new: comp.itemText };
          }
          if (Object.keys(changes).length > 0) {
            modifiedItems.push({ ...comp, changes });
          }
        }
      }
    }

    const hasChanges =
      Object.keys(headerChanges).length > 0 ||
      modifiedItems.length > 0 ||
      addedItems.length > 0 ||
      deletedItems.length > 0;

    return {
      hasChanges,
      headerChanges,
      modifiedItems,
      addedItems,
      deletedItems
    };
  }, [originalSnapshot, headerData, components]);

  // Grouped changes for Confirmation Modal
  const { modifiedChanges, addedChanges, deletedChanges } = useMemo(() => {
    const mod = [
      ...Object.entries(diff.headerChanges).map(([fKey, chg]) => ({
        id: `hdr-${fKey}`,
        item: 'Header',
        component: searchParams.material,
        field: fKey === 'baseQty' ? 'Base Quantity' : fKey === 'bomStatus' ? 'BOM Status' : fKey === 'headerText' ? 'Header Text' : fKey,
        oldValue: String(chg.old || '—'),
        newValue: String(chg.new || '—'),
        isDeleted: false
      })),
      ...sortBomComponents(diff.modifiedItems).flatMap((m) =>
        Object.entries(m.changes).map(([fKey, chg]) => ({
          id: `mod-${m.id || m.itemNode}-${fKey}`,
          item: m.item,
          itemNode: m.itemNode,
          component: m.component,
          field: fKey === 'quantity' ? 'Quantity' : fKey === 'unit' ? 'Unit' : fKey === 'storageLocation' ? 'Storage Location' : fKey === 'itemText' ? 'Item Text' : fKey,
          oldValue: String(chg.old ?? '—'),
          newValue: String(chg.new ?? '—'),
          isDeleted: false
        }))
      )
    ];

    const add = diff.addedItems.map((a, idx) => ({
      id: `add-${a.id || a.component || idx}`,
      item: a.item || 'New',
      component: a.component || '—',
      quantity: a.quantity !== undefined && a.quantity !== null && a.quantity !== '' ? a.quantity : '—',
      unit: a.unit || '—',
      itemCategory: a.itemCategory || 'L',
      storageLocation: a.storageLocation || '—',
      itemText: a.itemText || '—',
      isDeleted: false
    }));

    const del = sortBomComponents(diff.deletedItems).map((d, idx) => ({
      id: `del-${d.id || d.itemNode || idx}`,
      item: d.item || '—',
      itemNode: d.itemNode,
      component: d.component || '—',
      quantity: d.quantity !== undefined && d.quantity !== null && d.quantity !== '' ? d.quantity : '—',
      unit: d.unit || '—',
      isDeleted: true
    }));

    return { modifiedChanges: mod, addedChanges: add, deletedChanges: del };
  }, [diff, searchParams.material]);

  const changeColumns = useMemo(() => [
    {
      key: 'item',
      title: 'Item',
      width: '75px',
      align: 'center',
      isMono: true,
      render: (val) => <span className="font-mono text-xs text-[var(--sap-text-muted)]">{val}</span>
    },
    {
      key: 'component',
      title: 'Component',
      width: '160px',
      isMono: true,
      render: (val) => (
        <span className="font-mono text-xs font-medium text-[var(--color-navy-900)]">
          {formatMaterialNumber(val)}
        </span>
      )
    },
    {
      key: 'field',
      title: 'Field',
      width: '140px',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)]">{val}</span>
    },
    {
      key: 'oldValue',
      title: 'Old Value',
      render: (val, row) => (
        <span className={row.isDeleted ? 'text-xs text-[var(--color-danger)] line-through' : 'text-xs text-[var(--sap-text-muted)] line-through'}>
          {val}
        </span>
      )
    },
    {
      key: 'newValue',
      title: 'New Value',
      render: (val, row) => (
        <span className={row.isDeleted ? 'text-xs font-bold text-[var(--color-danger)]' : 'text-xs font-bold text-[var(--sap-success)]'}>
          {val}
        </span>
      )
    }
  ], []);

  const addedColumns = useMemo(() => [
    {
      key: 'item',
      title: 'Item',
      width: '65px',
      align: 'center',
      isMono: true,
      render: (val) => <span className="font-mono text-xs text-[var(--sap-text-muted)]">{val || '—'}</span>
    },
    {
      key: 'component',
      title: 'Component',
      width: '160px',
      isMono: true,
      render: (val) => (
        <span className="font-mono text-xs font-medium text-[var(--color-navy-900)]">
          {formatMaterialNumber(val) || '—'}
        </span>
      )
    },
    {
      key: 'quantity',
      title: 'Quantity',
      width: '80px',
      align: 'right',
      render: (val) => <span className="text-xs font-medium">{val !== undefined && val !== null && val !== '' ? val : '—'}</span>
    },
    {
      key: 'unit',
      title: 'Unit',
      width: '60px',
      align: 'center',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)]">{val || '—'}</span>
    },
    {
      key: 'itemCategory',
      title: 'Category',
      width: '70px',
      align: 'center',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)]">{val || '—'}</span>
    },
    {
      key: 'storageLocation',
      title: 'Storage Location',
      width: '120px',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)]">{val || '—'}</span>
    },
    {
      key: 'itemText',
      title: 'Item Text',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)] truncate">{val || '—'}</span>
    }
  ], []);

  const deletedColumns = useMemo(() => [
    {
      key: 'item',
      title: 'Item',
      width: '75px',
      align: 'center',
      isMono: true,
      render: (val) => <span className="font-mono text-xs text-[var(--sap-text-muted)]">{val || '—'}</span>
    },
    {
      key: 'component',
      title: 'Component',
      width: '170px',
      isMono: true,
      render: (val) => (
        <span className="font-mono text-xs font-medium text-[var(--color-navy-900)]">
          {formatMaterialNumber(val) || '—'}
        </span>
      )
    },
    {
      key: 'quantity',
      title: 'Quantity',
      width: '95px',
      align: 'right',
      render: (val) => <span className="text-xs">{val !== undefined && val !== null && val !== '' ? val : '—'}</span>
    },
    {
      key: 'unit',
      title: 'Unit',
      width: '75px',
      align: 'center',
      render: (val) => <span className="text-xs text-[var(--sap-text-dark)]">{val || '—'}</span>
    }
  ], []);

  const alternativeColumns = useMemo(() => [
    {
      key: 'alternative',
      title: 'Alternative',
      width: '90px',
      align: 'center',
      isMono: true,
      render: (val) => (
        <span className="font-mono text-xs font-semibold text-[var(--color-navy-900)]">
          {val}
        </span>
      )
    },
    {
      key: 'bomStatus',
      title: 'Status',
      width: '95px',
      align: 'left',
      render: (val, row) => {
        const statusMap = { '01': 'Active', '1': 'Active', '02': 'Inactive', '2': 'Inactive' };
        const text = row?.bomStatusText || statusMap[String(val || '').trim()] || '';
        return (
          <span className="text-xs text-[var(--color-text-primary)]">
            {val ? (text ? `${val} (${text})` : val) : '—'}
          </span>
        );
      }
    },
    {
      key: 'baseQty',
      title: 'Base Qty',
      width: '85px',
      align: 'right',
      render: (val) => <span className="font-mono text-xs text-[var(--color-text-primary)]">{val || '—'}</span>
    },
    {
      key: 'baseUnit',
      title: 'Unit',
      width: '65px',
      align: 'center',
      render: (val) => <span className="text-xs text-[var(--color-text-primary)]">{val || '—'}</span>
    },
    {
      key: 'validFrom',
      title: 'Valid From',
      width: '105px',
      align: 'center',
      isMono: true,
      render: (val) => <span className="font-mono text-xs text-[var(--color-text-muted)]">{val || '—'}</span>
    },
    {
      key: 'headerText',
      title: 'Description',
      render: (val) => (
        <span
          className="text-xs text-[var(--color-text-primary)] truncate block max-w-full"
          title={val || undefined}
        >
          {val || '—'}
        </span>
      )
    }
  ], []);

  const pendingCs02Payload = useMemo(() => {
    if (!diff.hasChanges) return { header: undefined, items: [] };
    const payloadHeader = {};
    if (diff.headerChanges.baseQty) payloadHeader.baseQty = headerData.baseQty;
    if (diff.headerChanges.bomStatus) payloadHeader.bomStatus = headerData.bomStatus;
    if (diff.headerChanges.headerText) payloadHeader.headerText = headerData.headerText;

    const payloadItems = [];
    for (const m of diff.modifiedItems) {
      const itemPayload = {
        changeType: 'CHANGE',
        itemNode: m.itemNode,
        item: m.item,
        component: m.component,
        unit: m.unit,
        storageLocation: m.storageLocation,
        itemText: m.itemText,
        sanka: m.sanka,
        sanko: m.sanko
      };
      if (m.quantity !== undefined && m.quantity !== null && String(m.quantity).trim() !== '') {
        const q = typeof m.quantity === 'number' ? m.quantity : parseFloat(String(m.quantity).replace(',', '.'));
        if (!isNaN(q)) {
          itemPayload.quantity = q;
        }
      }
      payloadItems.push(itemPayload);
    }

    for (const a of diff.addedItems) {
      payloadItems.push({
        changeType: 'ADD',
        item: a.item,
        component: a.component.trim(),
        quantity: parseFloat(a.quantity),
        unit: a.unit || 'EA',
        itemCategory: 'L',
        storageLocation: a.storageLocation,
        itemText: a.itemText
      });
    }

    for (const d of diff.deletedItems) {
      payloadItems.push({
        changeType: 'DELETE',
        itemNode: d.itemNode,
        item: d.item,
        component: d.component
      });
    }

    return {
      header: Object.keys(payloadHeader).length > 0 ? payloadHeader : undefined,
      items: payloadItems
    };
  }, [diff, headerData]);

  const plannedChangeRun = useMemo(() => {
    if (!diff.hasChanges) return { hasChanges: false, stepCount: 0, steps: [] };
    return planChangeBomSteps({
      header: pendingCs02Payload.header,
      items: pendingCs02Payload.items,
      baselineComponents: originalSnapshot?.items || []
    });
  }, [diff.hasChanges, pendingCs02Payload, originalSnapshot?.items]);

  const buildResultState = (cs02Res, variantRes) => {
    const hasStepPartial = Boolean(cs02Res?.partial);
    const hasVariantPartial = Boolean(variantRes && !variantRes.allSaved);
    const isOverallSuccess = (cs02Res ? Boolean(cs02Res.success) : true) && (!variantRes || Boolean(variantRes.success));
    const isUnverifiedWrite = Boolean(cs02Res?.code === 'WRITE_OUTCOME_UNKNOWN' && !hasStepPartial);
    const isPartial = hasStepPartial || hasVariantPartial || (cs02Res?.success && !cs02Res.verified);

    let status = 'FAILED';
    if (isOverallSuccess && !isPartial) status = 'SUCCESS';
    else if (isPartial) status = 'PARTIAL';
    else if (isUnverifiedWrite) status = 'UNKNOWN';

    return {
      success: isOverallSuccess,
      status,
      partial: Boolean(cs02Res?.partial),
      code: cs02Res?.code || null,
      steps: Array.isArray(cs02Res?.steps) ? cs02Res.steps : [],
      totalSteps: cs02Res?.totalSteps || (Array.isArray(cs02Res?.steps) ? cs02Res.steps.length : 0),
      completedSteps: cs02Res?.completedSteps || 0,
      failedStepNumber: cs02Res?.failedStepNumber || null,
      sapMessage: cs02Res?.sapMessage || null,
      canRetryRemaining: Boolean(cs02Res?.canRetryRemaining && cs02Res?.retryPlan),
      retryPlan: cs02Res?.retryPlan || null,
      summary: cs02Res?.summary || {
        headerChanged: Object.keys(diff.headerChanges).length > 0,
        itemsModified: diff.modifiedItems.length,
        itemsAdded: diff.addedItems.length,
        itemsDeleted: diff.deletedItems.length,
        totalComponentsAfter: cs02Res?.components?.length || components.length
      },
      components: cs02Res?.components || components,
      variantResult: variantRes,
      message: variantRes
        ? (variantRes.allSaved ? 'BOM and variant data saved successfully in SAP.' : `Variant save finished: ${variantRes.savedCount || 0} saved, ${variantRes.failedCount || 0} failed.`)
        : (cs02Res?.message || 'BOM changed successfully in SAP.')
    };
  };

  // Execute Save Changes to SAP
  const handleConfirmSave = async () => {
    if (!diff.hasChanges && !hasVariantEdits) return;

    // If there are CS02 changes, validate active components
    if (diff.hasChanges) {
      const invalidActiveItem = components.find(
        (c) => !c.isDeleted && (!c.quantity || String(c.quantity).trim() === '' || isNaN(parseFloat(c.quantity)) || parseFloat(c.quantity) <= 0 || !c.unit || String(c.unit).trim() === '' || !c.item || String(c.item).trim() === '')
      );
      if (invalidActiveItem) {
        const field = !invalidActiveItem.item ? 'item position' : (!invalidActiveItem.unit ? 'unit' : 'quantity');
        toast.error(`Component ${invalidActiveItem.component || invalidActiveItem.item || 'row'} is missing required ${field}. Values cannot be saved until all required fields are present.`);
        return;
      }

      // Pre-flight check: validate added/modified quantities > 0
      for (const itm of [...diff.addedItems, ...diff.modifiedItems]) {
        const q = parseFloat(itm.quantity);
        if (isNaN(q) || q <= 0) {
          toast.error(`Invalid quantity for component ${itm.component || itm.item}: must be greater than 0.`);
          return;
        }
      }
    }

    setIsSaving(true);
    activityTracker.setOperation('change_bom_save', true);

    try {
      let cs02Res = null;

      // 1. Run CS02 save (single or planned multi-step) if there are header/component changes
      if (diff.hasChanges) {
        cs02Res = await changeBom({
          material: searchParams.material.trim(),
          plant: searchParams.plant.trim(),
          bomUsage: searchParams.bomUsage || '1',
          alternativeBom: searchParams.alternativeBom || '01',
          changeNo: searchParams.changeNo || undefined,
          validFrom: searchParams.validFrom || undefined,
          header: pendingCs02Payload.header,
          items: pendingCs02Payload.items
        });

        // If multi-step partial/failure occurred, display per-step result screen cleanly
        if (!cs02Res.success) {
          setIsReviewOpen(false);
          if (cs02Res.partial || (Array.isArray(cs02Res.steps) && cs02Res.steps.length > 1)) {
            setExecutionResult(buildResultState(cs02Res, null));
            toast.warning(cs02Res.message || 'Some steps saved in SAP before an error occurred.');
            return;
          }
          const info = extractErrorInfo(cs02Res, 'Failed to save BOM changes.');
          toast.error(info.message, { title: info.title || 'Error', hint: info.hint, errorRef: info.errorRef });
          return;
        }
      }

      // 2. Run variant save if there are variant edits (only after CS02 succeeds)
      let variantRes = null;
      if (hasVariantEdits) {
        variantRes = await saveBomVariants({
          material: searchParams.material.trim(),
          plant: searchParams.plant.trim(),
          bomUsage: searchParams.bomUsage || '1',
          alternativeBom: searchParams.alternativeBom || '01',
          items: editedVariantItems
        });
      }

      setIsReviewOpen(false);
      setVariantEdits({});

      const nextResult = buildResultState(cs02Res, variantRes);
      setExecutionResult(nextResult);

      if (nextResult.status === 'SUCCESS') {
        toast.success('BOM changes saved and verified successfully.');
      } else if (nextResult.status === 'PARTIAL') {
        toast.warning('BOM changes completed with warnings or partial failures.');
      }

      // Reload grid
      try {
        await handleLoadBom();
      } catch {}
    } catch (err) {
      setIsReviewOpen(false);
      const errData = err?.response?.data;
      if (errData && (errData.partial || (Array.isArray(errData.steps) && errData.steps.length > 1))) {
        setExecutionResult(buildResultState(errData, null));
        toast.warning(errData.message || 'BOM change stopped after a failed step.');
        return;
      }
      const info = extractErrorInfo(err, 'Failed to save BOM changes.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } finally {
      setIsSaving(false);
      activityTracker.setOperation('change_bom_save', false);
    }
  };

  // Safe retry ONLY for remaining failed + not-run steps after partial success
  const handleRetryRemainingSteps = async () => {
    if (!executionResult?.retryPlan) return;
    setIsSaving(true);
    activityTracker.setOperation('change_bom_save', true);
    try {
      const retryRes = await changeBom({
        material: searchParams.material.trim(),
        plant: searchParams.plant.trim(),
        bomUsage: searchParams.bomUsage || '1',
        alternativeBom: searchParams.alternativeBom || '01',
        changeNo: searchParams.changeNo || undefined,
        validFrom: searchParams.validFrom || undefined,
        retryPlan: executionResult.retryPlan
      });

      if (!retryRes.success) {
        setExecutionResult(buildResultState(retryRes, null));
        toast.warning(retryRes.message || 'Remaining step failed in SAP.');
        return;
      }

      let variantRes = null;
      if (hasVariantEdits) {
        variantRes = await saveBomVariants({
          material: searchParams.material.trim(),
          plant: searchParams.plant.trim(),
          bomUsage: searchParams.bomUsage || '1',
          alternativeBom: searchParams.alternativeBom || '01',
          items: editedVariantItems
        });
      }

      setVariantEdits({});
      const nextResult = buildResultState(retryRes, variantRes);
      setExecutionResult(nextResult);
      if (nextResult.status === 'SUCCESS') {
        toast.success('Remaining steps saved and verified successfully.');
      }
      try {
        await handleLoadBom();
      } catch {}
    } catch (err) {
      const errData = err?.response?.data;
      if (errData && Array.isArray(errData.steps)) {
        setExecutionResult(buildResultState(errData, null));
        toast.warning(errData.message || 'Retry stopped after a failed step.');
        return;
      }
      const info = extractErrorInfo(err, 'Failed to retry remaining BOM steps.');
      toast.error(info.message, { title: info.title, hint: info.hint, errorRef: info.errorRef });
    } finally {
      setIsSaving(false);
      activityTracker.setOperation('change_bom_save', false);
    }
  };

  const handleReloadBomFromResult = async () => {
    setExecutionResult(null);
    await handleLoadBom();
  };

  // Sort verified result components ascending by item number (POSNR, ties broken by STLKN)
  const sortedVerifiedComponents = useMemo(() => {
    if (!executionResult?.components || !Array.isArray(executionResult.components)) return [];
    return sortBomComponents(executionResult.components);
  }, [executionResult?.components]);

  // Existing rows sorted in SAP CS02 order while keeping unsaved new rows at the end in added order
  const orderedEditComponents = useMemo(
    () => sortChangeBomComponentsPreserveNew(components),
    [components]
  );

  const isFormDirty = useMemo(() => {
    if (executionResult?.success || executionResult?.status === 'SUCCESS' || executionResult?.status === 'PARTIAL') {
      return false;
    }
    if (isLoaded) {
      return Boolean(diff.hasChanges || hasVariantEdits || components.some((c) => c.isNew));
    }
    return Boolean(
      searchParams.material !== (initialMaterial || '') ||
      searchParams.plant !== (initialPlant || '') ||
      searchParams.bomUsage !== '1' ||
      searchParams.alternativeBom !== (initialAlternative || '') ||
      searchParams.changeNo !== '' ||
      searchParams.validFrom !== ''
    );
  }, [executionResult, isLoaded, diff.hasChanges, hasVariantEdits, components, searchParams, initialMaterial, initialPlant, initialAlternative]);

  const isStep2 = Boolean(isLoaded || executionResult);
  const handleBackToStep1 = useStepBackHistory(isStep2, () => {
    setVariantTarget(null);
    setExecutionResult(null);
    setIsLoaded(false);
    setComponents([]);
    setItemIncrement(DEFAULT_BOM_ITEM_INCREMENT);
    setHeaderData(null);
    setOriginalSnapshot(null);
    setVariantEdits({});
    setIsReviewOpen(false);
  });

  return (
    <div className="flex-1 flex flex-col min-w-0">
      <FioriPageHeader
        title="Change Bill of Materials"
        subtitle="Modify existing BOM header and components in SAP (CS02)"
        icon={FileEdit}
        backHandler={isStep2 ? handleBackToStep1 : null}
        backAriaLabel={isStep2 ? 'Back to search form' : 'Back to BOM management'}
        hasUnsavedChanges={isFormDirty}
        breadcrumbs={getBreadcrumbTrail('change_bom', { onNavigateHome, onNavigateProducts, onNavigateBom: onNavigateBom || onBack, onBack })}
      />

      <PageContainer style={{ marginTop: 24, paddingBottom: 24 }}>
        {/* RESULT SCREEN */}
        {executionResult ? (
          <div>
            {/* Result Banner */}
            {executionResult.status === 'SUCCESS' ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '16px 20px',
                  borderRadius: 'var(--radius-lg)',
                  background: 'var(--sap-success-bg)',
                  border: '1px solid var(--sap-success-border)',
                  color: 'var(--sap-success)',
                  marginBottom: 24
                }}
              >
                <CheckCircle2 size={24} />
                <div>
                  <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>BOM Changed Successfully</h3>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--sap-text-dark)' }}>
                    Material {(searchParams.material || '').toUpperCase()} (Plant {searchParams.plant}, Alt {searchParams.alternativeBom}): Changes written and verified in SAP.
                  </p>
                </div>
              </div>
            ) : executionResult.status === 'PARTIAL' ? (
              <div className="rx-chg-partial-banner" data-testid="partial-save-banner">
                <AlertTriangle size={24} />
                <div>
                  <h3 className="rx-chg-partial-title">BOM Change Partially Saved</h3>
                  <p className="rx-chg-partial-msg">
                    {executionResult.message}
                    {executionResult.sapMessage ? ` — ${executionResult.sapMessage}` : ''}
                  </p>
                </div>
              </div>
            ) : executionResult.status === 'UNKNOWN' ? (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '16px 20px',
                  borderRadius: 'var(--radius-lg)',
                  background: 'var(--sap-warning-bg)',
                  border: '1px solid var(--sap-warning-border)',
                  color: 'var(--sap-warning)',
                  marginBottom: 24
                }}
              >
                <AlertTriangle size={24} />
                <div>
                  <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Write Outcome Unknown</h3>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--sap-text-dark)' }}>
                    {executionResult.message || 'Operation timed out during write. Please use Display BOM to verify whether changes took effect before retrying.'}
                  </p>
                </div>
              </div>
            ) : (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 12,
                  padding: '16px 20px',
                  borderRadius: 'var(--radius-lg)',
                  background: 'var(--sap-error-bg)',
                  border: '1px solid var(--sap-error-border)',
                  color: 'var(--sap-error)',
                  marginBottom: 24
                }}
              >
                <XCircle size={24} />
                <div>
                  <h3 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>BOM Change Failed</h3>
                  <p style={{ margin: '4px 0 0', fontSize: 13, color: 'var(--sap-text-dark)' }}>
                    {executionResult.sapMessage || executionResult.message || 'The SAP system rejected the BOM change request.'}
                  </p>
                </div>
              </div>
            )}

            {/* Per-step execution breakdown */}
            {Array.isArray(executionResult.steps) && executionResult.steps.length > 0 && (
              <div className="rx-chg-steps-section" data-testid="change-bom-step-results">
                <div className="rx-chg-steps-header">
                  <h4 className="rx-chg-steps-heading">
                    Save Steps ({executionResult.steps.filter((s) => s.status === 'saved').length} of {executionResult.steps.length} saved)
                  </h4>
                </div>
                <div className="rx-chg-steps-scroll">
                  <table className="rx-chg-steps-table">
                    <thead>
                      <tr>
                        <th className="rx-chg-steps-th">Step</th>
                        <th className="rx-chg-steps-th">What this step does</th>
                        <th className="rx-chg-steps-th">Status</th>
                        <th className="rx-chg-steps-th">SAP Message</th>
                      </tr>
                    </thead>
                    <tbody>
                      {executionResult.steps.map((st) => {
                        const statusLabel = st.status === 'saved'
                          ? 'Saved'
                          : st.status === 'failed'
                          ? 'Failed'
                          : 'Not run';
                        const badgeClass = st.status === 'saved'
                          ? 'rx-chg-step-badge-saved'
                          : st.status === 'failed'
                          ? 'rx-chg-step-badge-failed'
                          : 'rx-chg-step-badge-notrun';
                        return (
                          <tr key={st.stepNumber} data-testid={`step-result-row-${st.stepNumber}`}>
                            <td className="rx-chg-steps-td">Step {st.stepNumber}</td>
                            <td className="rx-chg-steps-td">{st.description}</td>
                            <td className="rx-chg-steps-td">
                              <span className={`rx-chg-step-badge ${badgeClass}`}>
                                {statusLabel}
                              </span>
                            </td>
                            <td className="rx-chg-steps-td">
                              {st.status === 'failed' ? (st.sapMessage || st.message || 'Failed in SAP') : (st.status === 'saved' ? (st.message || 'Saved') : '—')}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {!executionResult.success && (
                  <div className="rx-chg-retry-bar">
                    {executionResult.canRetryRemaining && executionResult.retryPlan ? (
                      <>
                        <span className="rx-chg-retry-hint">
                          Completed steps are kept in SAP. You can retry only the failed and not-run steps.
                        </span>
                        <Button
                          id="btn-retry-remaining-steps"
                          type="button"
                          variant="default"
                          disabled={isSaving}
                          onClick={handleRetryRemainingSteps}
                          className="sap-btn sap-btn-primary"
                        >
                          {isSaving ? 'Retrying...' : 'Retry Remaining Steps'}
                        </Button>
                      </>
                    ) : (
                      <>
                        <span className="rx-chg-retry-hint" data-testid="reload-bom-guidance">
                          Auto-retry is not safe for this error. Reload the BOM to inspect saved changes in SAP and re-apply only what remains.
                        </span>
                        <Button
                          id="btn-reload-bom-partial"
                          type="button"
                          variant="secondary"
                          disabled={isSaving}
                          onClick={handleReloadBomFromResult}
                          className="sap-btn sap-btn-secondary"
                        >
                          Reload BOM
                        </Button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Summary KPI Cards */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                gap: 16,
                marginBottom: 28
              }}
            >
              <div className="sap-card" style={{ padding: 16, textAlign: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--sap-text-muted)', marginBottom: 4 }}>Header Changed</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--sap-text-dark)' }}>
                  {executionResult.summary?.headerChanged ? 'Yes' : 'No'}
                </div>
              </div>
              <div className="sap-card" style={{ padding: 16, textAlign: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--sap-text-muted)', marginBottom: 4 }}>Items Modified</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--color-primary, var(--color-blue-600))' }}>
                  {executionResult.summary?.itemsModified || 0}
                </div>
              </div>
              <div className="sap-card" style={{ padding: 16, textAlign: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--sap-text-muted)', marginBottom: 4 }}>Items Added</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--sap-success)' }}>
                  {executionResult.summary?.itemsAdded || 0}
                </div>
              </div>
              <div className="sap-card" style={{ padding: 16, textAlign: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--sap-text-muted)', marginBottom: 4 }}>Items Deleted</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--sap-error)' }}>
                  {executionResult.summary?.itemsDeleted || 0}
                </div>
              </div>
              <div className="sap-card" style={{ padding: 16, textAlign: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--sap-text-muted)', marginBottom: 4 }}>Total Components</div>
                <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--sap-text-dark)' }}>
                  {executionResult.summary?.totalComponentsAfter || executionResult.components?.length || 0}
                </div>
              </div>
            </div>

            {/* Verified Components Table */}
            {sortedVerifiedComponents.length > 0 && (
              <div className="mb-6">
                <div className="flex items-center justify-between mb-2">
                  <h4 className="text-sm font-semibold text-[var(--color-navy-900)]">
                    Verified BOM Components in SAP
                  </h4>
                  <Badge variant="outline" className="text-xs">
                    {sortedVerifiedComponents.length} components
                  </Badge>
                </div>
                <div
                  className="sap-table-container sap-card-table-scroll"
                  tabIndex={0}
                  role="region"
                  aria-label="Verified BOM Components Table"
                  style={{
                    maxHeight: 380,
                    overflowY: 'auto',
                    overflowX: 'auto',
                    border: '1px solid var(--color-border)',
                    borderRadius: 'var(--radius-md)'
                  }}
                >
                  <table
                    className="sap-table"
                    style={{
                      width: '100%',
                      tableLayout: 'fixed',
                      borderCollapse: 'separate',
                      borderSpacing: 0
                    }}
                  >
                    <thead>
                      <tr>
                        <th style={{ width: '8%', textAlign: 'center', padding: '10px 14px' }}>Item</th>
                        <th style={{ width: '9%', textAlign: 'center', padding: '10px 14px' }}>Category</th>
                        <th style={{ width: '20%', textAlign: 'left', padding: '10px 14px' }}>Component</th>
                        <th style={{ width: '13%', textAlign: 'right', padding: '10px 14px' }}>Quantity</th>
                        <th style={{ width: '8%', textAlign: 'center', padding: '10px 14px' }}>Unit</th>
                        <th style={{ width: '14%', textAlign: 'left', padding: '10px 14px' }}>SLoc</th>
                        <th style={{ width: '28%', textAlign: 'left', padding: '10px 14px' }}>Item Text</th>
                      </tr>
                    </thead>
                    <tbody>
                      {sortedVerifiedComponents.map((c, idx) => {
                        const displayMat = formatMaterialNumber(c.component || c.IDNRK || c.material || '-');
                        const itemCat = c.itemCategory || c.POSTP || c.category || 'L';
                        const itemNo = c.item || c.itemNo || c.POSNR || (idx + 1) * 10;
                        const sLoc = c.storageLocation || c.LGORT || '';
                        const text = c.itemText || c.description || '';
                        const hasQty = c.quantity !== undefined && c.quantity !== null && c.quantity !== '';
                        return (
                          <tr key={c.id || idx}>
                            <td
                              className="sap-col-code"
                              style={{
                                textAlign: 'center',
                                padding: '10px 14px',
                                fontFamily: 'var(--sap-font-mono)',
                                fontWeight: 'var(--font-weight-code)'
                              }}
                            >
                              {itemNo}
                            </td>
                            <td style={{ textAlign: 'center', padding: '10px 14px' }}>
                              {itemCat}
                            </td>
                            <td style={{ textAlign: 'left', padding: '10px 14px' }}>
                              <span
                                className="sap-col-code"
                                style={{
                                  fontFamily: 'var(--sap-font-mono)',
                                  fontWeight: 'var(--font-weight-code)'
                                }}
                              >
                                {displayMat}
                              </span>
                            </td>
                            <td style={{ textAlign: 'right', padding: '10px 14px' }}>
                              {hasQty ? (
                                <span style={{ fontFamily: 'var(--sap-font-mono)' }}>{c.quantity}</span>
                              ) : (
                                <span className="text-[var(--color-text-muted)]">—</span>
                              )}
                            </td>
                            <td style={{ textAlign: 'center', padding: '10px 14px' }}>
                              {c.unit || c.MEINS || <span className="text-[var(--color-text-muted)]">—</span>}
                            </td>
                            <td style={{ textAlign: 'left', padding: '10px 14px' }}>
                              {sLoc || <span className="text-[var(--color-text-muted)]">—</span>}
                            </td>
                            <td
                              style={{
                                textAlign: 'left',
                                padding: '10px 14px',
                                overflow: 'hidden',
                                textOverflow: 'ellipsis',
                                whiteSpace: 'nowrap'
                              }}
                              title={text || undefined}
                            >
                              {text || <span className="text-[var(--color-text-muted)]">—</span>}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Variant Deviation Quantity Results */}
                {executionResult.variantResult?.results && executionResult.variantResult.results.length > 0 && (
                  <div style={{ marginTop: 20 }}>
                    <div className="flex items-center gap-2 mb-2">
                      <Grid3x3 size={16} strokeWidth={2} style={{ color: 'var(--color-navy-900)' }} />
                      <span className="font-semibold text-sm">Variant Deviation Quantity Results</span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {sortVariantRows(executionResult.variantResult.results).map((vr) => {
                        const isSaved = vr.status === 'SAVED';
                        const isFailed = vr.status === 'FAILED';
                        return (
                          <div
                            key={vr.item}
                            className="p-3 rounded border text-xs flex items-center justify-between"
                            style={{
                              backgroundColor: isSaved ? 'var(--sap-success-bg)' : (isFailed ? 'var(--color-danger-bg)' : 'var(--color-bg-subtle)'),
                              borderColor: isSaved ? 'var(--sap-success-border)' : (isFailed ? 'var(--color-danger-border)' : 'var(--color-border)')
                            }}
                          >
                            <div className="flex items-center gap-2">
                              {isSaved ? (
                                <CheckCircle2 size={14} className="text-[var(--color-success)]" />
                              ) : isFailed ? (
                                <AlertCircle size={14} className="text-[var(--color-danger)]" />
                              ) : (
                                <AlertTriangle size={14} className="text-[var(--color-warning)]" />
                              )}
                              <span className="font-semibold">Item {vr.item}</span>
                              <span className="text-[var(--color-text-secondary)]">{vr.component}</span>
                              <span style={{ color: isSaved ? 'var(--color-success)' : (isFailed ? 'var(--color-danger)' : 'var(--color-text-secondary)') }}>
                                {vr.message}
                              </span>
                            </div>
                            <span
                              className="sap-badge"
                              style={{
                                backgroundColor: isSaved ? 'var(--color-success-bg)' : (isFailed ? 'var(--color-danger-bg)' : 'var(--color-bg-subtle)'),
                                color: isSaved ? 'var(--color-success)' : (isFailed ? 'var(--color-danger)' : 'var(--color-text-secondary)')
                              }}
                            >
                              {vr.status}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Actions */}
            <div style={{ display: 'flex', gap: 12, marginTop: 24, paddingBottom: 24 }}>
              <Button
                type="button"
                variant="default"
                className="sap-btn sap-btn-primary"
                onClick={handleResetToSearch}
                style={{ padding: '9px 20px' }}
              >
                Change Another BOM
              </Button>
              <Button
                type="button"
                variant="secondary"
                className="sap-btn sap-btn-secondary"
                onClick={onBack}
                style={{ padding: '9px 20px' }}
              >
                Return to Launchpad
              </Button>
            </div>
          </div>
        ) : !isLoaded ? (
          /* STEP 1: LOAD FORM */
          <FormSection
            title="Select BOM to Change"
            description="Enter the Material, Plant, and Alternative to fetch current BOM details from SAP."
            icon={Search}
          >
            <FormGrid cols={4}>
              <FieldWrapper
                label="Material"
                htmlFor="chgMaterial"
                required
                error={touched.material ? fieldErrors.material || null : null}
              >
                <ValueHelpInput
                  id="chgMaterial"
                  kind="material"
                  plant={searchParams.plant}
                  placeholder="Ex. MAT-CHG-001"
                  maxLength={FIELD_RULES.material.maxLength}
                  value={searchParams.material}
                  onChange={(e) => {
                    setSearchParams((prev) => ({ ...prev, material: e.target.value }));
                    if (fieldErrors.material) setFieldErrors((prev) => ({ ...prev, material: null }));
                  }}
                  onBlur={() => setTouched((prev) => ({ ...prev, material: true }))}
                  onSelect={(val, full) => {
                    setSearchParams((prev) => ({
                      ...prev,
                      material: val,
                      ...(full?.stlal ? { alternativeBom: full.stlal } : {}),
                      ...(full?.werks && !prev.plant ? { plant: full.werks } : {})
                    }));
                    if (fieldErrors.material) setFieldErrors((prev) => ({ ...prev, material: null }));
                  }}
                  hasError={Boolean(touched.material && fieldErrors.material)}
                  aria-label="Change BOM Material"
                />
              </FieldWrapper>

              <FieldWrapper
                label="Plant"
                htmlFor="chgPlant"
                required
                error={touched.plant ? fieldErrors.plant || null : null}
              >
                <ValueHelpInput
                  id="chgPlant"
                  kind="plant"
                  material={searchParams.material}
                  placeholder="Ex. 1000"
                  maxLength={FIELD_RULES.plant.maxLength}
                  value={searchParams.plant}
                  onChange={(e) => {
                    setSearchParams((prev) => ({ ...prev, plant: e.target.value }));
                    if (fieldErrors.plant) setFieldErrors((prev) => ({ ...prev, plant: null }));
                  }}
                  onBlur={() => setTouched((prev) => ({ ...prev, plant: true }))}
                  hasError={Boolean(touched.plant && fieldErrors.plant)}
                  aria-label="Change BOM Plant"
                />
              </FieldWrapper>

              <FieldWrapper
                label="BOM Usage"
                htmlFor="chgUsage"
              >
                <ValueHelpInput
                  id="chgUsage"
                  kind="bomUsage"
                  placeholder="1 (Production)"
                  maxLength={FIELD_RULES.bomUsage.maxLength}
                  value={searchParams.bomUsage}
                  onChange={(e) => setSearchParams((prev) => ({ ...prev, bomUsage: e.target.value }))}
                  aria-label="Change BOM Usage"
                />
              </FieldWrapper>

              <FieldWrapper
                label="Alternative BOM"
                htmlFor="chgAlt"
              >
                <Input
                  id="chgAlt"
                  type="text"
                  placeholder="Ex. 01"
                  maxLength={FIELD_RULES.alternativeBom.maxLength}
                  value={searchParams.alternativeBom}
                  onChange={(e) => setSearchParams((prev) => ({ ...prev, alternativeBom: e.target.value }))}
                  isMono
                  aria-label="Change BOM Alternative"
                />
              </FieldWrapper>
            </FormGrid>

            {/* Engineering Change Management */}
            <div className="mt-4 pt-3 border-t border-[var(--color-border-subtle)]">
              <h4
                className="text-xs font-semibold text-[var(--color-text-secondary)] uppercase tracking-wider block"
                style={{ marginTop: '16px', marginBottom: '16px' }}
              >
                Engineering change management
              </h4>
              <FormGrid cols={2}>
                <FieldWrapper label="Change Number" htmlFor="chgChangeNo">
                  <Input
                    id="chgChangeNo"
                    type="text"
                    placeholder="Ex. ECM-2026-001"
                    value={searchParams.changeNo}
                    onChange={(e) => setSearchParams((prev) => ({ ...prev, changeNo: e.target.value }))}
                    isMono
                  />
                </FieldWrapper>
                <FieldWrapper label="Valid-From Date" htmlFor="chgValidFrom">
                  <Input
                    id="chgValidFrom"
                    type="text"
                    placeholder="DD.MM.YYYY"
                    value={searchParams.validFrom}
                    onChange={(e) => setSearchParams((prev) => ({ ...prev, validFrom: e.target.value }))}
                    isMono
                  />
                </FieldWrapper>
              </FormGrid>
            </div>

            {alternativeLookupError && (
              <div
                id="alternative-lookup-error-banner"
                className="mt-4 p-3 bg-[var(--color-danger-bg)] border border-[var(--color-danger-border)] rounded-md flex items-center justify-between gap-3 text-xs text-[var(--color-danger)]"
                role="alert"
              >
                <div className="flex items-center gap-2">
                  <AlertCircle size={16} className="shrink-0" />
                  <span>{alternativeLookupError}</span>
                </div>
                <Button
                  id="btn-retry-lookup"
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="sap-btn sap-btn-secondary text-xs h-7 px-3 shrink-0"
                  onClick={handleLoadBom}
                >
                  Retry
                </Button>
              </div>
            )}

            <FormActions
              className="mt-6 pt-4 border-t border-[var(--color-border-subtle)]"
              right={
                <Button
                  id="btn-load-bom"
                  type="button"
                  onClick={handleLoadBom}
                  disabled={isLoadingBom || isLoadingAlternatives}
                  style={{
                    backgroundColor: 'var(--color-navy-900)',
                    color: 'var(--color-text-inverse)',
                    padding: '8px 24px'
                  }}
                >
                  {isLoadingBom || isLoadingAlternatives ? (
                    <>
                      <Loader2 size={16} className="animate-spin mr-2 inline" />
                      Loading from SAP...
                    </>
                  ) : (
                    <>
                      <Search size={16} className="mr-2 inline" />
                      Load BOM
                    </>
                  )}
                </Button>
              }
            />
          </FormSection>
        ) : variantTarget ? (
          /* STEP 2b: DEVIATION QUANTITY (variant data) of one item, in place of the editor */
          <VariantDeviationScreen
            bom={{
              material: searchParams.material,
              materialDescription,
              plant: searchParams.plant,
              bomUsage: searchParams.bomUsage,
              alternative: searchParams.alternativeBom
            }}
            row={variantTarget}
            edits={variantEdits[variantTarget.item] || {}}
            onEditsChange={(next) => setVariantEdits((prev) => ({ ...prev, [variantTarget.item]: next }))}
            onBack={() => setVariantTarget(null)}
            onSave={() => setIsReviewOpen(true)}
          />
        ) : (
          /* STEP 2: EDIT BOM */
          <div className="flex flex-col gap-6">
            {/* Target BOM Context Bar */}
            <div
              className="sap-card"
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 'var(--space-12)',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '14px 20px',
                background: 'var(--color-blue-50)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)'
              }}
            >
              <div className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm">
                <div>
                  <span className="text-[var(--sap-text-muted)] mr-2 font-medium">Material:</span>
                  <span className="font-mono font-bold text-[var(--color-navy-900)] text-base">{searchParams.material.toUpperCase()}</span>
                </div>
                <div>
                  <span className="text-[var(--sap-text-muted)] mr-2 font-medium">Plant:</span>
                  <span className="font-semibold text-[var(--color-navy-900)]">{searchParams.plant}</span>
                </div>
                <div>
                  <span className="text-[var(--sap-text-muted)] mr-2 font-medium">Usage:</span>
                  <span className="font-semibold">{searchParams.bomUsage}</span>
                </div>
                <div>
                  <span className="text-[var(--sap-text-muted)] mr-2 font-medium">Alternative:</span>
                  <span className="font-mono font-semibold">{searchParams.alternativeBom}</span>
                </div>
              </div>
              <button
                type="button"
                className="sap-btn sap-btn-secondary text-xs"
                onClick={handleResetToSearch}
                style={{ padding: '6px 14px' }}
              >
                Switch BOM
              </button>
            </div>

            {/* Header Data Section */}
            <FormSection
              title="BOM Header Data"
              description="Header fields permitted to be modified in SAP."
              icon={Layers}
            >
              <FormGrid cols={3}>
                <FieldWrapper label="Base Quantity" htmlFor="hdrBaseQty" required>
                  <div className="flex gap-2">
                    <Input
                      id="hdrBaseQty"
                      type="number"
                      step="any"
                      min="0.001"
                      value={headerData.baseQty}
                      onChange={(e) => setHeaderData((prev) => ({ ...prev, baseQty: e.target.value }))}
                      style={{ flex: 2 }}
                    />
                    <Input
                      id="hdrBaseUnit"
                      type="text"
                      disabled
                      value={headerData.baseUnit}
                      style={{ flex: 1, backgroundColor: 'var(--color-surface-subtle)' }}
                    />
                  </div>
                </FieldWrapper>

                <FieldWrapper label="BOM Status" htmlFor="hdrBomStatus" required>
                  <select
                    id="hdrBomStatus"
                    className="rx-input h-[38px]"
                    value={headerData.bomStatus}
                    onChange={(e) => setHeaderData((prev) => ({ ...prev, bomStatus: e.target.value }))}
                  >
                    <option value="01">01 - Active</option>
                    <option value="02">02 - Inactive</option>
                  </select>
                </FieldWrapper>

                {/* Read-only: CS02 batch input has no recording for the header text field yet */}
                <FieldWrapper
                  label="Header Text"
                  htmlFor="hdrText"
                  hint="Header text can't be changed from RexaEdge yet. Change it in SAP (CS02) if needed."
                >
                  <Input
                    id="hdrText"
                    type="text"
                    value={headerData.headerText}
                    readOnly
                    aria-readonly="true"
                    placeholder="—"
                  />
                </FieldWrapper>
              </FormGrid>
            </FormSection>

            {/* Editable Components Section */}
            <FormSection
              title="BOM Components"
              description="Modify quantities, units, and storage locations. Mark items for deletion or add new components."
              icon={Plus}
              actions={
                <Button
                  id="btn-add-component"
                  type="button"
                  variant="default"
                  onClick={handleAddComponent}
                  className="sap-btn sap-btn-primary"
                  style={{
                    backgroundColor: 'var(--color-navy-900)',
                    color: 'var(--color-text-inverse)',
                    border: 'none',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 13,
                    fontWeight: 500,
                    cursor: 'pointer',
                    padding: '8px 16px',
                    borderRadius: 'var(--radius-md)'
                  }}
                >
                  <Plus size={16} strokeWidth={2.4} />
                  <span>Add Component</span>
                </Button>
              }
            >
              <div className="sap-table-container fiori-table-wrapper rounded-[var(--radius-md)] border border-[var(--color-border)] rx-components-table-container">
                <table className="sap-table w-full border-collapse text-[13px] rx-components-table" style={{ width: '100%', tableLayout: 'fixed' }}>
                  <colgroup>
                    <col style={{ width: '6%' }} />
                    <col style={{ width: isFashionSystem ? '22%' : '25%' }} />
                    <col style={{ width: '11%' }} />
                    <col style={{ width: '7%' }} />
                    <col style={{ width: '8%' }} />
                    <col style={{ width: '15%' }} />
                    <col style={{ width: isFashionSystem ? '16%' : '20%' }} />
                    {isFashionSystem && <col style={{ width: '8%' }} />}
                    <col style={{ width: '7%' }} />
                  </colgroup>
                  <thead>
                    <tr className="bg-[var(--table-header-bg)] border-b border-[var(--color-border)] h-[48px]">
                      <th style={{ textAlign: 'center', padding: '0 8px' }}>Item</th>
                      <th style={{ textAlign: 'left', padding: '0 8px' }}>Component</th>
                      <th style={{ textAlign: 'left', padding: '0 8px' }}>Quantity</th>
                      <th style={{ textAlign: 'left', padding: '0 8px' }}>Unit</th>
                      <th style={{ textAlign: 'center', padding: '0 8px' }}>Category</th>
                      <th style={{ textAlign: 'left', padding: '0 8px' }}>Storage Loc</th>
                      <th style={{ textAlign: 'left', padding: '0 8px' }}>Item Text</th>
                      {isFashionSystem && <th style={{ textAlign: 'center', padding: '0 8px' }}>Variant data</th>}
                      <th style={{ textAlign: 'center', padding: '0 8px' }}>Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {components.length === 0 ? (
                      <tr>
                        <td colSpan={isFashionSystem ? 9 : 8} className="p-8 text-center text-[var(--color-text-secondary)]">
                          No components found. Click "Add Component" above.
                        </td>
                      </tr>
                    ) : (
                      orderedEditComponents.map((comp, idx) => {
                        const isDeleted = comp.isDeleted;
                        const rowStyle = isDeleted
                          ? {
                              textDecoration: 'line-through',
                              opacity: 0.6,
                              backgroundColor: 'var(--color-danger-bg)'
                            }
                          : {};

                        return (
                          <tr
                            key={comp.id}
                            data-component-row={comp.id}
                            className={`border-b border-[var(--color-border-subtle)] hover:bg-[var(--color-blue-50)] h-[46px] ${isDeleted ? 'opacity-60 bg-red-50/50' : ''}`}
                            style={rowStyle}
                          >
                            {/* Item POSNR */}
                            <td style={{ textAlign: 'center', color: 'var(--sap-text-muted)' }} className="px-2 py-1.5 font-mono">
                              {comp.item}
                            </td>

                            {/* Component Material */}
                            <td className="px-2 py-1.5">
                              {comp.isNew ? (
                                <ValueHelpInput
                                  id={`comp_mat_${comp.id}`}
                                  kind="material"
                                  plant={searchParams.plant}
                                  placeholder="Component material"
                                  maxLength={FIELD_RULES.component.maxLength}
                                  isTable={true}
                                  value={comp.component}
                                  onChange={(e) => handleItemChange(comp.id, 'component', e.target.value)}
                                  aria-label={`Component ${idx + 1}`}
                                />
                              ) : (
                                <div className="flex flex-col">
                                  <span className="font-mono font-medium text-[var(--color-navy-900)]">
                                    {comp.component}
                                  </span>
                                  {comp.description && (
                                    <span className="text-xs text-[var(--sap-text-muted)] truncate">
                                      {comp.description}
                                    </span>
                                  )}
                                </div>
                              )}
                            </td>

                            {/* Quantity */}
                            <td className="px-2 py-1.5">
                              <input
                                type="number"
                                step="any"
                                min="0.001"
                                className="rx-input rx-input-table"
                                disabled={isDeleted}
                                value={comp.quantity}
                                onChange={(e) => handleItemChange(comp.id, 'quantity', e.target.value)}
                                aria-label={`Quantity for ${comp.component || comp.item}`}
                              />
                            </td>

                            {/* Unit */}
                            <td className="px-2 py-1.5">
                              <input
                                type="text"
                                className="rx-input rx-input-table uppercase text-center"
                                maxLength={3}
                                disabled={isDeleted}
                                value={comp.unit}
                                onChange={(e) => handleItemChange(comp.id, 'unit', e.target.value)}
                                aria-label={`Unit for ${comp.component || comp.item}`}
                              />
                            </td>

                            {/* Category (Read-only L) */}
                            <td className="px-2 py-1.5 text-center">
                              <span className="px-2 py-0.5 rounded text-xs font-semibold bg-[var(--color-blue-100)] text-[var(--color-primary,var(--color-blue-600))]">
                                {comp.itemCategory}
                              </span>
                            </td>

                            {/* Storage Location */}
                            <td className="px-2 py-1.5">
                              <ValueHelpInput
                                kind="storageLocation"
                                plant={searchParams.plant}
                                placeholder="SLoc"
                                isTable={true}
                                disabled={isDeleted}
                                value={comp.storageLocation}
                                onChange={(e) => handleItemChange(comp.id, 'storageLocation', e.target.value)}
                                onSelect={(sloc) => handleItemChange(comp.id, 'storageLocation', sloc)}
                                aria-label={`Storage location for ${comp.component || comp.item}`}
                              />
                            </td>

                            {/* Item Text */}
                            <td className="px-2 py-1.5">
                              <input
                                type="text"
                                className="rx-input rx-input-table"
                                placeholder="Notes..."
                                disabled={isDeleted}
                                value={comp.itemText}
                                onChange={(e) => handleItemChange(comp.id, 'itemText', e.target.value)}
                                aria-label={`Item text for ${comp.component || comp.item}`}
                              />
                            </td>

                            {/* Variant data (Deviation Quantity screen) */}
                            {isFashionSystem && (
                              <td className="px-2 py-1.5 text-center">
                                <button
                                  type="button"
                                  className="rx-variant-btn"
                                  onClick={() => openVariantScreen(comp)}
                                  disabled={comp.isNew || isDeleted}
                                  title={comp.isNew ? 'Save the new component first' : isDeleted ? 'Component is marked for deletion' : 'Variant data (deviation quantities)'}
                                  aria-label={`Variant data for ${comp.component || comp.item}`}
                                  data-has-edits={variantEdits[comp.item] && Object.keys(variantEdits[comp.item]).length > 0 ? 'true' : undefined}
                                >
                                  <Grid3x3 size={16} strokeWidth={1.8} aria-hidden="true" />
                                </button>
                              </td>
                            )}

                            {/* Actions (Delete / Undo) */}
                            <td className="px-2 py-1.5 text-center">
                              {isDeleted ? (
                                <button
                                  type="button"
                                  className="rx-btn rx-btn-sm rx-btn-secondary inline-flex items-center gap-1 text-xs"
                                  onClick={() => handleUndoDelete(comp.id)}
                                  title="Undo deletion"
                                >
                                  <Undo2 size={13} />
                                  <span>Undo</span>
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="p-1 text-[var(--color-text-secondary)] hover:text-[var(--color-danger)] transition-colors rounded"
                                  onClick={() => handleDeleteItem(comp.id)}
                                  title={comp.isNew ? 'Remove component' : 'Mark for deletion'}
                                  aria-label={`Delete component ${comp.component || comp.item}`}
                                >
                                  <Trash2 size={16} />
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </FormSection>

            {/* Bottom Actions Bar */}
            <div
              className="flex items-center justify-between p-4 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-[var(--radius-md)]"
            >
              <div className="text-xs text-[var(--sap-text-muted)]">
                {diff.hasChanges ? (
                  <span className="text-[var(--color-primary)] font-medium">
                    Changes pending: {[
                      Object.keys(diff.headerChanges).length > 0 ? 'Header' : null,
                      diff.modifiedItems.length > 0 ? `${diff.modifiedItems.length} modified` : null,
                      diff.addedItems.length > 0 ? `${diff.addedItems.length} added` : null,
                      diff.deletedItems.length > 0 ? `${diff.deletedItems.length} deleted` : null
                    ].filter(Boolean).join(', ')}
                  </span>
                ) : (
                  <span>No changes detected. Save is disabled until modifications are made.</span>
                )}
              </div>

              <div className="flex items-center gap-3">
                <button
                  type="button"
                  className="sap-btn sap-btn-secondary"
                  onClick={onBack}
                >
                  Cancel
                </button>
                <Button
                  id="btn-review-changes"
                  type="button"
                  disabled={
                    (!diff.hasChanges && (!canSaveVariants || !hasVariantEdits)) ||
                    isSaving ||
                    (diff.hasChanges && components.some((c) => !c.isDeleted && (!c.quantity || String(c.quantity).trim() === '' || isNaN(parseFloat(c.quantity)) || parseFloat(c.quantity) <= 0 || !c.unit || String(c.unit).trim() === '' || !c.item || String(c.item).trim() === '')))
                  }
                  onClick={() => setIsReviewOpen(true)}
                  style={{
                    backgroundColor: ((diff.hasChanges || (canSaveVariants && hasVariantEdits)) && !(diff.hasChanges && components.some((c) => !c.isDeleted && (!c.quantity || String(c.quantity).trim() === '' || isNaN(parseFloat(c.quantity)) || parseFloat(c.quantity) <= 0 || !c.unit || String(c.unit).trim() === '' || !c.item || String(c.item).trim() === ''))))
                      ? 'var(--color-navy-900)'
                      : 'var(--color-border)',
                    color: 'var(--color-text-inverse)',
                    padding: '8px 24px',
                    fontWeight: 600,
                    cursor: ((diff.hasChanges || (canSaveVariants && hasVariantEdits)) && !(diff.hasChanges && components.some((c) => !c.isDeleted && (!c.quantity || String(c.quantity).trim() === '' || isNaN(parseFloat(c.quantity)) || parseFloat(c.quantity) <= 0 || !c.unit || String(c.unit).trim() === '' || !c.item || String(c.item).trim() === ''))))
                      ? 'pointer'
                      : 'not-allowed'
                  }}
                >
                  Review Changes
                </Button>
              </div>
            </div>
          </div>
        )}
      </PageContainer>

      {/* REVIEW CHANGES MODAL (Modal rule: never closes on backdrop click) */}
      <Modal
        isOpen={isReviewOpen}
        onClose={() => !isSaving && setIsReviewOpen(false)}
        title="Review BOM Changes"
        subtitle={`Material: ${(formatMaterialNumber(searchParams.material) || '').toUpperCase()} | Plant: ${searchParams.plant} | Alternative BOM: ${searchParams.alternativeBom || '01'}`}
        icon={FileEdit}
        maxWidth={760}
        isLoading={isSaving}
        footer={
          <div className="flex justify-end gap-3 w-full">
            <Button
              id="btn-cancel-save-bom"
              type="button"
              variant="secondary"
              className="sap-btn sap-btn-secondary"
              disabled={isSaving}
              onClick={() => setIsReviewOpen(false)}
            >
              Cancel
            </Button>
            <Button
              id="btn-confirm-save-bom"
              type="button"
              variant="default"
              disabled={
                isSaving ||
                (hasVariantEdits && (variantValidation.loading || variantValidation.hasError))
              }
              onClick={handleConfirmSave}
              style={{
                backgroundColor: (isSaving || (hasVariantEdits && (variantValidation.loading || variantValidation.hasError)))
                  ? 'var(--color-border)'
                  : 'var(--color-navy-900)',
                color: 'var(--color-text-inverse)',
                padding: '8px 20px',
                cursor: (isSaving || (hasVariantEdits && (variantValidation.loading || variantValidation.hasError)))
                  ? 'not-allowed'
                  : 'pointer'
              }}
            >
              {isSaving ? (
                <>
                  <Loader2 size={16} className="animate-spin mr-2 inline" />
                  Saving to SAP...
                </>
              ) : (
                'Confirm and Save'
              )}
            </Button>
          </div>
        }
      >
        <div className="flex flex-col gap-5 text-sm">
          {/* Planned CS02 Step Breakdown */}
          {plannedChangeRun.steps.length > 0 && (
            <div className="rx-chg-plan-box" data-testid="review-step-plan">
              <p className="rx-chg-plan-title">
                This change will be saved in {plannedChangeRun.stepCount} {plannedChangeRun.stepCount === 1 ? 'step' : 'steps'}
              </p>
              <ol className="rx-chg-plan-list">
                {plannedChangeRun.steps.map((step) => (
                  <li key={step.stepNumber} className="rx-chg-plan-item">
                    <span className="rx-chg-plan-step-num">{step.stepNumber}</span>
                    <span>Step {step.stepNumber}: {step.description}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {/* Group: Modified */}
          {modifiedChanges.length > 0 && (
            <div className="flex flex-col">
              <div
                className="flex items-center gap-2"
                style={{
                  borderLeft: '3px solid var(--color-navy-900)',
                  paddingLeft: '10px',
                  paddingTop: '12px',
                  paddingBottom: '12px',
                  marginBottom: '8px',
                  borderBottom: '1px solid var(--color-border-subtle)'
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-navy-900)' }}>
                  Modified Items
                </span>
                <span
                  style={{
                    backgroundColor: 'var(--color-info-bg)',
                    color: 'var(--color-info)',
                    border: '1px solid var(--color-info-border)',
                    height: '20px',
                    fontSize: '11px',
                    fontWeight: 500,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-full)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  {modifiedChanges.length}
                </span>
                <span className="sr-only">Changed Components ({modifiedChanges.length})</span>
              </div>
              <DataTable
                columns={changeColumns}
                data={modifiedChanges}
                keyField="id"
                className="max-h-[180px] overflow-y-auto border border-[var(--color-border)]"
              />
            </div>
          )}

          {/* Group: Added */}
          {addedChanges.length > 0 && (
            <div className="flex flex-col">
              <div
                className="flex items-center gap-2"
                style={{
                  borderLeft: '3px solid var(--color-navy-900)',
                  paddingLeft: '10px',
                  paddingTop: '12px',
                  paddingBottom: '12px',
                  marginBottom: '8px',
                  borderBottom: '1px solid var(--color-border-subtle)'
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-navy-900)' }}>
                  Added Items
                </span>
                <span
                  style={{
                    backgroundColor: 'var(--color-success-bg)',
                    color: 'var(--color-success-strong)',
                    border: '1px solid var(--color-success-border)',
                    height: '20px',
                    fontSize: '11px',
                    fontWeight: 500,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-full)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  {addedChanges.length}
                </span>
                <span className="sr-only">Added Components ({addedChanges.length})</span>
              </div>
              <DataTable
                columns={addedColumns}
                data={addedChanges}
                keyField="id"
                className="max-h-[180px] overflow-y-auto border border-[var(--color-border)]"
              />
            </div>
          )}

          {/* Group: Deleted */}
          {deletedChanges.length > 0 && (
            <div className="flex flex-col">
              <div
                className="flex items-center gap-2"
                style={{
                  borderLeft: '3px solid var(--color-navy-900)',
                  paddingLeft: '10px',
                  paddingTop: '12px',
                  paddingBottom: '12px',
                  marginBottom: '8px',
                  borderBottom: '1px solid var(--color-border-subtle)'
                }}
              >
                <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-navy-900)' }}>
                  Deleted Items
                </span>
                <span
                  style={{
                    backgroundColor: 'var(--color-danger-bg)',
                    color: 'var(--color-danger)',
                    border: '1px solid var(--color-danger-border)',
                    height: '20px',
                    fontSize: '11px',
                    fontWeight: 500,
                    padding: '0 8px',
                    borderRadius: 'var(--radius-full)',
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center'
                  }}
                >
                  {deletedChanges.length}
                </span>
                <span className="sr-only">Deleted Components ({deletedChanges.length})</span>
              </div>
              <DataTable
                columns={deletedColumns}
                data={deletedChanges}
                keyField="id"
                className="max-h-[180px] overflow-y-auto border border-[var(--color-border)]"
              />
            </div>
          )}

          {/* Group: Variant Deviation Changes */}
          {hasVariantEdits && (
            <div className="flex flex-col">
              <div
                className="flex items-center justify-between"
                style={{
                  borderLeft: '3px solid var(--color-navy-900)',
                  paddingLeft: '10px',
                  paddingTop: '12px',
                  paddingBottom: '12px',
                  marginBottom: '8px',
                  borderBottom: '1px solid var(--color-border-subtle)'
                }}
              >
                <div className="flex items-center gap-2">
                  <span style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-navy-900)' }}>
                    Variant Deviation Quantities
                  </span>
                  <span
                    style={{
                      backgroundColor: 'var(--color-info-bg)',
                      color: 'var(--color-info)',
                      border: '1px solid var(--color-info-border)',
                      height: '20px',
                      fontSize: '11px',
                      fontWeight: 500,
                      padding: '0 8px',
                      borderRadius: 'var(--radius-full)',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center'
                    }}
                  >
                    {editedVariantItems.length}
                  </span>
                </div>
                {variantValidation.loading ? (
                  <span className="flex items-center gap-1.5 text-xs text-[var(--color-text-secondary)]">
                    <Loader2 size={12} className="animate-spin" />
                    <span>Validating (IV_TEST)...</span>
                  </span>
                ) : variantValidation.hasError ? (
                  <span className="flex items-center gap-1.5 text-xs text-[var(--color-danger)] font-medium">
                    <AlertCircle size={13} />
                    <span>Test run failed</span>
                  </span>
                ) : (
                  <span className="flex items-center gap-1.5 text-xs text-[var(--color-success)] font-medium">
                    <CheckCircle2 size={13} />
                    <span>Test validated</span>
                  </span>
                )}
              </div>

              <div className="flex flex-col gap-2">
                {editedVariantItems.map((itm) => {
                  const valRes = variantValidation.results.find((r) => String(r.item).replace(/^0+/, '') === String(itm.item).replace(/^0+/, ''));
                  const isError = valRes?.status === 'ERROR';
                  const isWarn = valRes?.status === 'WARNING';
                  return (
                    <div
                      key={itm.item}
                      className="p-2.5 rounded border text-xs flex flex-col gap-1"
                      style={{
                        backgroundColor: isError ? 'var(--color-danger-bg)' : (isWarn ? 'var(--color-warning-bg)' : 'var(--color-bg-subtle)'),
                        borderColor: isError ? 'var(--color-danger-border)' : (isWarn ? 'var(--color-warning-border)' : 'var(--color-border)')
                      }}
                    >
                      <div className="flex items-center justify-between font-medium">
                        <span>Item {itm.item} · {itm.component}</span>
                        <span className="text-[var(--color-text-secondary)]">
                          {itm.changedRows.length} changed cell{itm.changedRows.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      {valRes?.message && (
                        <div
                          className="flex items-center gap-1.5 mt-0.5"
                          style={{
                            color: isError ? 'var(--color-danger)' : (isWarn ? 'var(--color-warning-text)' : 'var(--color-success)')
                          }}
                        >
                          {isError ? (
                            <AlertCircle size={13} className="shrink-0" />
                          ) : isWarn ? (
                            <AlertTriangle size={13} className="shrink-0" />
                          ) : (
                            <CheckCircle2 size={13} className="shrink-0" />
                          )}
                          <span>{valRes.message}</span>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Alternative BOM Selection Modal */}
      <Modal
        isOpen={isAlternativeModalOpen}
        onClose={() => setIsAlternativeModalOpen(false)}
        title="Select Alternative BOM"
        subtitle={`Material ${searchParams.material.toUpperCase()} | Plant ${searchParams.plant} | BOM usage ${searchParams.bomUsage || '1'}`}
        maxWidth={760}
        cardClassName="max-w-[760px] w-full"
        footer={
          <div className="flex items-center justify-between w-full px-1">
            <span className="text-xs text-[var(--color-text-secondary)] font-medium">
              {alternativeList.length} {alternativeList.length === 1 ? 'alternative' : 'alternatives'}
            </span>
            <div className="flex items-center gap-2">
              <Button
                id="btn-cancel-alt-selection"
                type="button"
                variant="secondary"
                className="sap-btn sap-btn-secondary"
                onClick={() => setIsAlternativeModalOpen(false)}
                style={{ padding: '6px 14px', height: '32px', fontSize: '13px' }}
              >
                Cancel
              </Button>
              <Button
                id="btn-open-selected-alt"
                type="button"
                variant="default"
                disabled={!selectedAlternative || isLoadingAlternatives}
                onClick={() => handleConfirmAlternative(selectedAlternative)}
                style={{
                  backgroundColor: 'var(--color-navy-900)',
                  color: 'var(--color-text-inverse)',
                  padding: '6px 16px',
                  height: '32px',
                  fontSize: '13px'
                }}
              >
                Open
              </Button>
            </div>
          </div>
        }
      >
        <div
          className="flex flex-col gap-2.5 outline-none"
          tabIndex={0}
          data-autofocus="true"
          onKeyDown={handleAlternativeKeyDown}
        >
          <p className="text-xs text-[var(--color-text-secondary)] m-0">
            Select an alternative to open for editing. Double click a row to open it.
          </p>
          <DataTable
            columns={alternativeColumns}
            data={alternativeList}
            keyField="alternative"
            selectedRowKey={selectedAlternative}
            onRowSelect={(row) => setSelectedAlternative(row.alternative)}
            onRowDoubleClick={(row) => handleConfirmAlternative(row.alternative)}
            isLoading={isLoadingAlternatives}
            error={alternativeLookupError}
            emptyMessage="No alternative BOMs found"
            className="max-h-[280px] overflow-y-auto border border-[var(--color-border)] rx-table-alt-selection"
          />
        </div>
      </Modal>
    </div>
  );
}
