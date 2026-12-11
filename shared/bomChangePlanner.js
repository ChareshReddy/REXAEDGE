/**
 * ============================================================================
 * PURE CHANGE BOM (CS02) STEP PLANNER
 * ============================================================================
 * Splits arbitrarily large or mixed BOM change sets into deterministic,
 * ordered save steps that each stay strictly inside proven CS02 BDC limits:
 *   - Step 1: header + all qty changes + all deletes + up to 2 adds + (<= 1 existing detail edit, placed last)
 *   - Additional adds in batches of up to 2 per step
 *   - Remaining existing-item detail edits: 1 per step
 *   - Detail or follow-up edits on newly added items: 1 per step after the add step
 * ============================================================================
 */

import { sortBomComponents, parseBomItemNumber, formatBomItemNumber } from './bomItemUtils.js';

export const CS02_MAX_ADDS_PER_STEP = 2;
export const CS02_MAX_DETAIL_EDITS_PER_STEP = 1;

function normStr(val) {
  return val === undefined || val === null ? '' : String(val).trim();
}

function normUpper(val) {
  return normStr(val).toUpperCase();
}

function normNum(val) {
  const s = normStr(val);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function normalizeMatnrKey(matnr) {
  const s = normUpper(matnr);
  if (!s) return '';
  return /^\d+$/.test(s) ? (s.replace(/^0+/, '') || '0') : s;
}

function padPosnr(val) {
  const s = normStr(val);
  if (!s || !/^\d+$/.test(s)) return s ? s.padStart(4, '0') : '';
  return s.padStart(4, '0');
}

function hasDetailFieldsOnItem(itm) {
  if (!itm) return false;
  const sloc = normStr(itm.storageLocation !== undefined ? itm.storageLocation : (itm.lgort !== undefined ? itm.lgort : itm.issStLoc));
  const txt = normStr(itm.itemText !== undefined ? itm.itemText : itm.description);
  const fixedQty = normStr(itm.fixedQuantity);
  const scrap = normStr(itm.componentScrap !== undefined ? itm.componentScrap : itm.scrap);
  return Boolean(sloc || txt || fixedQty || scrap);
}

function buildBaselineLookup(baselineComponents = []) {
  const byNode = new Map();
  const byPos = new Map();
  for (const c of (Array.isArray(baselineComponents) ? baselineComponents : [])) {
    if (!c || typeof c !== 'object') continue;
    const node = normStr(c.itemNode || c.stlkn || c.STLKN || c.ITEM_NODE);
    const pos = padPosnr(c.item || c.itemNo || c.posnr || c.POSNR);
    if (node) byNode.set(node, c);
    if (pos && pos !== '0000') byPos.set(pos, c);
  }
  return { byNode, byPos };
}

function detectChangedFields(itm, orig) {
  const origUnit = orig ? normUpper(orig.unit !== undefined ? orig.unit : (orig.meins !== undefined ? orig.meins : orig.baseUnit)) : '';
  const origLgort = orig ? normUpper(orig.storageLocation !== undefined ? orig.storageLocation : (orig.lgort !== undefined ? orig.lgort : orig.issStLoc)) : '';
  const origText = orig ? normStr(orig.itemText !== undefined ? orig.itemText : (orig.description !== undefined ? orig.description : '')) : '';
  const origQty = orig ? normNum(orig.quantity !== undefined ? orig.quantity : (orig.menge !== undefined ? orig.menge : orig.compQty)) : null;

  const hasUnit = itm.unit !== undefined || itm.meins !== undefined;
  const currUnit = normUpper(itm.unit !== undefined ? itm.unit : itm.meins);
  const unitChanged = hasUnit && currUnit !== origUnit;

  const hasLgort = itm.storageLocation !== undefined || itm.lgort !== undefined || itm.issStLoc !== undefined;
  const currLgort = normUpper(itm.storageLocation !== undefined ? itm.storageLocation : (itm.lgort !== undefined ? itm.lgort : itm.issStLoc));
  const lgortChanged = hasLgort && currLgort !== origLgort;

  const hasText = itm.itemText !== undefined || itm.description !== undefined;
  const currText = normStr(itm.itemText !== undefined ? itm.itemText : itm.description);
  const textChanged = hasText && currText !== origText;

  const fixedChanged = itm.fixedQuantity !== undefined && (!orig || normStr(itm.fixedQuantity) !== normStr(orig.fixedQuantity));
  const scrapChanged = (itm.componentScrap !== undefined && (!orig || normStr(itm.componentScrap) !== normStr(orig.componentScrap))) ||
    (itm.scrap !== undefined && (!orig || normStr(itm.scrap) !== normStr(orig.scrap)));

  const hasQty = itm.quantity !== undefined || itm.menge !== undefined || itm.compQty !== undefined;
  const currQty = normNum(itm.quantity !== undefined ? itm.quantity : (itm.menge !== undefined ? itm.menge : itm.compQty));
  const qtyChanged = hasQty && currQty !== null && (origQty === null || currQty !== origQty);

  const detailLabels = [];
  if (unitChanged) detailLabels.push('Unit');
  if (lgortChanged) detailLabels.push('Storage Location');
  if (textChanged) detailLabels.push('Item Text');
  if (fixedChanged) detailLabels.push('Fixed Quantity');
  if (scrapChanged) detailLabels.push('Scrap');

  return {
    qtyChanged,
    isDetail: detailLabels.length > 0,
    detailLabels,
    hasAnyChange: qtyChanged || detailLabels.length > 0
  };
}

function buildStepDescription({ header, quantityChanges, deletions, adds, detailChange, deferredEdit }) {
  const parts = [];
  if (header) parts.push('header update');
  if (quantityChanges.length > 0) {
    parts.push(
      quantityChanges.length === 1
        ? `quantity update on item ${padPosnr(quantityChanges[0].item || quantityChanges[0].itemNo || '') || quantityChanges[0].component || ''}`
        : `${quantityChanges.length} quantity updates`
    );
  }
  if (deletions.length > 0) {
    parts.push(deletions.length === 1 ? `delete 1 item` : `delete ${deletions.length} items`);
  }
  if (adds.length > 0) {
    const names = adds.map((a) => normalizeMatnrKey(a.component || a.material) || a.component).filter(Boolean);
    parts.push(adds.length === 1 ? `add ${names[0] || '1 item'}` : `add ${adds.length} items (${names.join(', ')})`);
  }
  if (detailChange) {
    const pos = padPosnr(detailChange.item || detailChange.itemNo || detailChange.posnr);
    const labelStr = (detailChange._detailLabels && detailChange._detailLabels.length > 0)
      ? ` (${detailChange._detailLabels.join(', ')})`
      : '';
    parts.push(`detail edit on item ${pos || detailChange.component || ''}${labelStr}`);
  }
  if (deferredEdit) {
    const compName = normalizeMatnrKey(deferredEdit.component) || deferredEdit.component || 'new item';
    const labelStr = deferredEdit.detailLabels && deferredEdit.detailLabels.length > 0
      ? ` (${deferredEdit.detailLabels.join(', ')})`
      : ' (Quantity)';
    parts.push(`edit newly added ${compName}${labelStr}`);
  }
  if (parts.length === 0) return 'Save BOM changes';
  const joined = parts.join(', ');
  return joined.charAt(0).toUpperCase() + joined.slice(1);
}

/**
 * Pure planner: splits a pending change set into ordered, guard-safe CS02 steps.
 */
export function planChangeBomSteps({ header = null, items = [], baselineComponents = [] } = {}) {
  const hasHeaderChanges = Boolean(
    header && (
      (header.baseQty !== undefined && header.baseQty !== null && String(header.baseQty).trim() !== '') ||
      (header.bomStatus !== undefined && header.bomStatus !== null && String(header.bomStatus).trim() !== '') ||
      (header.headerText !== undefined && header.headerText !== null && String(header.headerText).trim() !== '')
    )
  );
  const cleanHeader = hasHeaderChanges ? { ...header } : null;

  const rawItems = Array.isArray(items) ? items : [];
  const { byNode, byPos } = buildBaselineLookup(baselineComponents);

  const rawDeletions = [];
  const deletedNodeKeys = new Set();
  const deletedPosKeys = new Set();
  const rawAdds = [];
  const rawChanges = [];

  for (const itm of rawItems) {
    if (!itm || typeof itm !== 'object') continue;
    const type = normUpper(itm.changeType);
    if (type === 'DELETE') {
      rawDeletions.push(itm);
      const n = normStr(itm.itemNode || itm.stlkn);
      const p = padPosnr(itm.item || itm.itemNo || itm.posnr);
      if (n) deletedNodeKeys.add(n);
      if (p) deletedPosKeys.add(p);
    } else if (type === 'ADD') {
      const addIndex = rawAdds.length;
      rawAdds.push({ ...itm, _addIndex: addIndex });
    } else if (type === 'CHANGE') {
      rawChanges.push(itm);
    }
  }

  // Track deferred edits keyed by addIndex (created either from detail fields on ADD or follow-up CHANGE on ADD)
  const deferredByAddIndex = new Map();
  const ensureDeferred = (addEntry) => {
    if (!deferredByAddIndex.has(addEntry._addIndex)) {
      deferredByAddIndex.set(addEntry._addIndex, {
        addIndex: addEntry._addIndex,
        component: addEntry.component || addEntry.material || '',
        hintItemNo: padPosnr(addEntry.item || addEntry.itemNo || addEntry.posnr),
        unit: normUpper(addEntry.unit || addEntry.meins),
        quantity: addEntry.quantity,
        storageLocation: '',
        itemText: '',
        fixedQuantity: undefined,
        componentScrap: undefined,
        detailLabels: [],
        hasDetail: false,
        hasQtyEdit: false
      });
    }
    return deferredByAddIndex.get(addEntry._addIndex);
  };

  const sanitizedAdds = rawAdds.map((addEntry) => {
    const sloc = normStr(addEntry.storageLocation !== undefined ? addEntry.storageLocation : (addEntry.lgort !== undefined ? addEntry.lgort : addEntry.issStLoc));
    const txt = normStr(addEntry.itemText !== undefined ? addEntry.itemText : addEntry.description);
    const fixedQty = normStr(addEntry.fixedQuantity);
    const scrap = normStr(addEntry.componentScrap !== undefined ? addEntry.componentScrap : addEntry.scrap);

    if (hasDetailFieldsOnItem(addEntry)) {
      const def = ensureDeferred(addEntry);
      if (sloc) {
        def.storageLocation = sloc;
        if (!def.detailLabels.includes('Storage Location')) def.detailLabels.push('Storage Location');
        def.hasDetail = true;
      }
      if (txt) {
        def.itemText = txt;
        if (!def.detailLabels.includes('Item Text')) def.detailLabels.push('Item Text');
        def.hasDetail = true;
      }
      if (fixedQty) {
        def.fixedQuantity = addEntry.fixedQuantity;
        if (!def.detailLabels.includes('Fixed Quantity')) def.detailLabels.push('Fixed Quantity');
        def.hasDetail = true;
      }
      if (scrap) {
        def.componentScrap = addEntry.componentScrap !== undefined ? addEntry.componentScrap : addEntry.scrap;
        if (!def.detailLabels.includes('Scrap')) def.detailLabels.push('Scrap');
        def.hasDetail = true;
      }
    }

    const baseAdd = {
      changeType: 'ADD',
      component: addEntry.component || addEntry.material || '',
      quantity: addEntry.quantity,
      unit: addEntry.unit || addEntry.meins || 'EA',
      itemCategory: addEntry.itemCategory || 'L',
      _addIndex: addEntry._addIndex
    };
    if (addEntry.item || addEntry.itemNo || addEntry.posnr) {
      baseAdd.item = addEntry.item || addEntry.itemNo || addEntry.posnr;
    }
    if (addEntry.clientId) baseAdd.clientId = addEntry.clientId;
    return baseAdd;
  });

  // Classify CHANGE items: either targeting one of the ADDs in this batch or targeting an existing item
  const existingQtyChanges = [];
  const existingDetailChanges = [];

  for (const chg of rawChanges) {
    const chgNode = normStr(chg.itemNode || chg.stlkn);
    const chgPos = padPosnr(chg.item || chg.itemNo || chg.posnr);
    const chgCompKey = normalizeMatnrKey(chg.component || chg.material);

    if ((chgNode && deletedNodeKeys.has(chgNode)) || (chgPos && deletedPosKeys.has(chgPos))) {
      continue;
    }

    // Match against ADD items in the same change set
    let matchedAdd = null;
    if (chg._addIndex !== undefined) {
      matchedAdd = rawAdds.find((a) => a._addIndex === chg._addIndex) || null;
    }
    if (!matchedAdd && chgPos) {
      const addWithSamePos = rawAdds.find((a) => padPosnr(a.item || a.itemNo || a.posnr) === chgPos);
      if (addWithSamePos && !byPos.has(chgPos)) {
        matchedAdd = addWithSamePos;
      }
    }
    if (!matchedAdd && chgCompKey && !(chgNode && byNode.has(chgNode)) && !(chgPos && byPos.has(chgPos))) {
      const addWithSameComp = rawAdds.find((a) => normalizeMatnrKey(a.component || a.material) === chgCompKey);
      if (addWithSameComp) matchedAdd = addWithSameComp;
    }

    if (matchedAdd) {
      const def = ensureDeferred(matchedAdd);
      if (chg.quantity !== undefined && normStr(chg.quantity) !== '') {
        def.quantity = chg.quantity;
        def.hasQtyEdit = true;
      }
      if (chg.unit !== undefined || chg.meins !== undefined) {
        const nextUnit = normUpper(chg.unit !== undefined ? chg.unit : chg.meins);
        if (nextUnit && nextUnit !== normUpper(matchedAdd.unit || matchedAdd.meins)) {
          def.unit = nextUnit;
          if (!def.detailLabels.includes('Unit')) def.detailLabels.push('Unit');
          def.hasDetail = true;
        }
      }
      const nextSloc = normStr(chg.storageLocation !== undefined ? chg.storageLocation : (chg.lgort !== undefined ? chg.lgort : chg.issStLoc));
      if (nextSloc) {
        def.storageLocation = nextSloc;
        if (!def.detailLabels.includes('Storage Location')) def.detailLabels.push('Storage Location');
        def.hasDetail = true;
      }
      const nextTxt = normStr(chg.itemText !== undefined ? chg.itemText : chg.description);
      if (nextTxt) {
        def.itemText = nextTxt;
        if (!def.detailLabels.includes('Item Text')) def.detailLabels.push('Item Text');
        def.hasDetail = true;
      }
      if (chg.fixedQuantity !== undefined) {
        def.fixedQuantity = chg.fixedQuantity;
        if (!def.detailLabels.includes('Fixed Quantity')) def.detailLabels.push('Fixed Quantity');
        def.hasDetail = true;
      }
      if (chg.componentScrap !== undefined || chg.scrap !== undefined) {
        def.componentScrap = chg.componentScrap !== undefined ? chg.componentScrap : chg.scrap;
        if (!def.detailLabels.includes('Scrap')) def.detailLabels.push('Scrap');
        def.hasDetail = true;
      }
      continue;
    }

    const orig = chg.original || chg.orig || (chgNode && byNode.get(chgNode)) || (chgPos && byPos.get(chgPos)) || null;
    const detected = detectChangedFields(chg, orig);
    if (!detected.hasAnyChange) continue;

    if (detected.isDetail) {
      existingDetailChanges.push({
        ...chg,
        changeType: 'CHANGE',
        _detailLabels: detected.detailLabels
      });
    } else if (detected.qtyChanged) {
      existingQtyChanges.push({
        ...chg,
        changeType: 'CHANGE'
      });
    }
  }

  const sortedDeletions = sortBomComponents(rawDeletions);
  const sortedQtyChanges = sortBomComponents(existingQtyChanges);
  const sortedExistingDetails = sortBomComponents(existingDetailChanges);
  const deferredNewEdits = [...deferredByAddIndex.values()]
    .filter((d) => d.hasDetail || d.hasQtyEdit)
    .sort((a, b) => a.addIndex - b.addIndex);

  const hasAnyWork = Boolean(
    cleanHeader ||
    sortedDeletions.length > 0 ||
    sortedQtyChanges.length > 0 ||
    sanitizedAdds.length > 0 ||
    sortedExistingDetails.length > 0 ||
    deferredNewEdits.length > 0
  );

  if (!hasAnyWork) {
    return { hasChanges: false, stepCount: 0, steps: [] };
  }

  const steps = [];
  const pushStep = ({ header: stepHdr = null, quantityChanges = [], deletions = [], adds = [], detailChange = null, deferredEdit = null }) => {
    const stepItems = [
      ...deletions,
      ...quantityChanges,
      ...adds,
      ...(detailChange ? [detailChange] : [])
    ];
    const stepNumber = steps.length + 1;
    steps.push({
      stepNumber,
      description: buildStepDescription({ header: stepHdr, quantityChanges, deletions, adds, detailChange, deferredEdit }),
      header: stepHdr,
      items: stepItems,
      adds,
      deletions,
      quantityChanges,
      detailChange,
      deferredTarget: deferredEdit
        ? {
            addIndex: deferredEdit.addIndex,
            component: deferredEdit.component,
            hintItemNo: deferredEdit.hintItemNo,
            edit: {
              quantity: deferredEdit.quantity,
              unit: deferredEdit.unit,
              storageLocation: deferredEdit.storageLocation,
              itemText: deferredEdit.itemText,
              fixedQuantity: deferredEdit.fixedQuantity,
              componentScrap: deferredEdit.componentScrap
            },
            hasDetail: deferredEdit.hasDetail,
            detailLabels: deferredEdit.detailLabels
          }
        : null,
      addedIndices: adds.map((a) => a._addIndex),
      counts: {
        headerChanged: Boolean(stepHdr),
        qtyUpdates: quantityChanges.length,
        deletions: deletions.length,
        adds: adds.length,
        detailEdits: (detailChange ? 1 : 0) + (deferredEdit && deferredEdit.hasDetail ? 1 : 0),
        deferredQtyEdits: deferredEdit && !deferredEdit.hasDetail && deferredEdit.hasQtyEdit ? 1 : 0
      }
    });
  };

  // Rule 1: Step 1 = header + all existing qty changes + all deletes + up to 2 adds + (<= 1 existing detail edit, placed last)
  pushStep({
    header: cleanHeader,
    quantityChanges: sortedQtyChanges,
    deletions: sortedDeletions,
    adds: sanitizedAdds.slice(0, CS02_MAX_ADDS_PER_STEP),
    detailChange: sortedExistingDetails[0] || null
  });

  // Rule 2: Remaining adds, 2 per step
  for (let i = CS02_MAX_ADDS_PER_STEP; i < sanitizedAdds.length; i += CS02_MAX_ADDS_PER_STEP) {
    pushStep({
      adds: sanitizedAdds.slice(i, i + CS02_MAX_ADDS_PER_STEP)
    });
  }

  // Rule 3: Remaining detail edits on existing items, 1 per step
  for (let i = 1; i < sortedExistingDetails.length; i++) {
    pushStep({
      detailChange: sortedExistingDetails[i]
    });
  }

  // Rule 3 & 4: Deferred edits on newly added items, 1 per step after all add steps
  for (const def of deferredNewEdits) {
    pushStep({
      deferredEdit: def
    });
  }

  return {
    hasChanges: true,
    stepCount: steps.length,
    steps
  };
}

/**
 * Resolves the real POSNR and STLKN assigned by SAP to a newly added component
 * by comparing before-step and after-step BOM components (never guessing).
 */
export function resolveNewlyAddedItemFromBom({
  addSpec,
  beforeComponents = [],
  afterComponents = [],
  consumedKeys = new Set()
}) {
  const beforeNodes = new Set();
  const beforePosKeys = new Set();
  for (const c of (Array.isArray(beforeComponents) ? beforeComponents : [])) {
    const n = normStr(c.itemNode || c.stlkn);
    const p = padPosnr(c.item || c.itemNo || c.posnr);
    if (n) beforeNodes.add(n);
    if (p) beforePosKeys.add(p);
  }

  const targetMat = normalizeMatnrKey(addSpec?.component || addSpec?.material);
  const sortedAfter = sortBomComponents(Array.isArray(afterComponents) ? afterComponents : []);

  const rowKey = (c) => `${normStr(c.itemNode || c.stlkn)}|${padPosnr(c.item || c.itemNo || c.posnr)}`;

  // Prefer rows whose itemNode or POSNR was NOT in beforeComponents
  let match = sortedAfter.find((c) => {
    const rk = rowKey(c);
    if (consumedKeys.has(rk)) return false;
    const cMat = normalizeMatnrKey(c.component || c.idnrk || c.material);
    if (targetMat && cMat !== targetMat) return false;
    const n = normStr(c.itemNode || c.stlkn);
    const p = padPosnr(c.item || c.itemNo || c.posnr);
    return (n && !beforeNodes.has(n)) || (p && !beforePosKeys.has(p));
  });

  // Secondary match: if mock/SAP reused item slot or omitted itemNode, pick last unconsumed matching component
  if (!match) {
    const candidates = sortedAfter.filter((c) => {
      const rk = rowKey(c);
      if (consumedKeys.has(rk)) return false;
      const cMat = normalizeMatnrKey(c.component || c.idnrk || c.material);
      return targetMat && cMat === targetMat;
    });
    if (candidates.length > 0) {
      match = candidates[candidates.length - 1];
    }
  }

  if (!match) return null;

  consumedKeys.add(rowKey(match));
  const numPos = parseBomItemNumber(match.item || match.itemNo || match.posnr);
  return {
    item: numPos !== null ? formatBomItemNumber(numPos) : padPosnr(match.item || match.itemNo || match.posnr),
    itemNode: normStr(match.itemNode || match.stlkn),
    component: match.component || match.idnrk || addSpec?.component || '',
    quantity: match.quantity,
    unit: match.unit || match.meins || addSpec?.unit || ''
  };
}
