/**
 * ============================================================================
 * SHARED BOM COMPONENT SORTING & ITEM NUMBER UTILITIES
 * ============================================================================
 * Single source of truth for:
 *  - SAP CS02/CS03 item overview ordering: POSNR numeric ascending, STLKN tie-break
 *  - Multi-level BOM hierarchy ordering (preserving tree depth + sibling order)
 *  - Variant data table ordering (BOM -> item -> variant)
 *  - SAP BOM item number computation (max existing in alternative + increment, max 9999)
 * ============================================================================
 */

export const MAX_BOM_ITEM_NUMBER = 9999;
export const DEFAULT_BOM_ITEM_INCREMENT = 10;

/**
 * Extracts raw item number value (POSNR) from a component-like object or primitive.
 */
export function getComponentItemValue(comp) {
  if (comp === null || comp === undefined) return '';
  if (typeof comp !== 'object') return String(comp);
  return (
    comp.item ??
    comp.itemNo ??
    comp.posnr ??
    comp.POSNR ??
    comp.ITEM_NO ??
    comp.item_no ??
    ''
  );
}

/**
 * Extracts item node value (STLKN) from a component-like object.
 */
export function getComponentNodeValue(comp) {
  if (!comp || typeof comp !== 'object') return '';
  return (
    comp.itemNode ??
    comp.stlkn ??
    comp.STLKN ??
    comp.ITEM_NODE ??
    comp.item_node ??
    ''
  );
}

/**
 * Parses a strictly non-negative integer BOM item number (POSNR).
 * Returns null for empty or non-numeric strings (e.g. 'Header', 'New').
 */
export function parseBomItemNumber(val) {
  if (val === null || val === undefined) return null;
  const trimmed = String(val).trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const num = parseInt(trimmed, 10);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

/**
 * Formats an integer item number as a 4-digit zero-padded SAP POSNR (e.g. 10 -> '0010').
 */
export function formatBomItemNumber(num) {
  const parsed = typeof num === 'number' ? num : parseBomItemNumber(num);
  if (parsed === null || parsed < 0) return '';
  return String(parsed).padStart(4, '0');
}

/**
 * Comparator matching SAP CS02/CS03 item overview:
 *  1. Ascending numerically by item number (POSNR)
 *  2. Ties broken by item node (STLKN) numerically, then lexicographically
 */
export function compareBomComponents(a, b) {
  const rawA = getComponentItemValue(a);
  const rawB = getComponentItemValue(b);
  const numA = parseBomItemNumber(rawA);
  const numB = parseBomItemNumber(rawB);

  if (numA !== null && numB !== null) {
    if (numA !== numB) return numA - numB;
  } else if (numA !== null) {
    return -1;
  } else if (numB !== null) {
    return 1;
  } else {
    const strCmp = String(rawA).trim().localeCompare(String(rawB).trim());
    if (strCmp !== 0) return strCmp;
  }

  const nodeA = String(getComponentNodeValue(a) ?? '').trim();
  const nodeB = String(getComponentNodeValue(b) ?? '').trim();
  if (nodeA || nodeB) {
    const nodeNumA = parseBomItemNumber(nodeA);
    const nodeNumB = parseBomItemNumber(nodeB);
    if (nodeNumA !== null && nodeNumB !== null && nodeNumA !== nodeNumB) {
      return nodeNumA - nodeNumB;
    }
    const nodeCmp = nodeA.localeCompare(nodeB);
    if (nodeCmp !== 0) return nodeCmp;
  }

  return 0;
}

/**
 * Returns a new array of BOM components sorted in SAP CS02/CS03 order.
 */
export function sortBomComponents(components = []) {
  if (!Array.isArray(components)) return [];
  return [...components].sort(compareBomComponents);
}

/**
 * Sorts saved/existing rows in Change BOM by POSNR/STLKN while keeping
 * unsaved new rows (isNew === true) at the end in the order they were added.
 */
export function sortChangeBomComponentsPreserveNew(components = []) {
  if (!Array.isArray(components)) return [];
  const existing = [];
  const added = [];
  for (const c of components) {
    if (c && c.isNew) {
      added.push(c);
    } else {
      existing.push(c);
    }
  }
  return [...existing.sort(compareBomComponents), ...added];
}

/**
 * Sorts multi-level BOM hierarchy rows in DFS parent-child order while ensuring
 * siblings at every parent BOM are sorted ascending by POSNR (then STLKN).
 */
export function sortMultiLevelBomComponents(components = []) {
  if (!Array.isArray(components) || components.length <= 1) {
    return Array.isArray(components) ? [...components] : [];
  }

  const hasSubLevels = components.some((c) => Number(c?.level || 1) > 1);
  if (!hasSubLevels) {
    return sortBomComponents(components);
  }

  const roots = [];
  const stack = [];

  for (const row of components) {
    const level = Number(row?.level || 1);
    const node = { row, children: [] };
    while (stack.length > 0 && stack[stack.length - 1].level >= level) {
      stack.pop();
    }
    if (stack.length === 0) {
      roots.push(node);
    } else {
      stack[stack.length - 1].node.children.push(node);
    }
    stack.push({ level, node });
  }

  const flattenSorted = (nodes, out) => {
    const sortedNodes = [...nodes].sort((n1, n2) => compareBomComponents(n1.row, n2.row));
    for (const n of sortedNodes) {
      out.push(n.row);
      if (n.children.length > 0) {
        flattenSorted(n.children, out);
      }
    }
  };

  const result = [];
  flattenSorted(roots, result);
  return result;
}

/**
 * Comparator for variant tables: BOM (material, plant, usage, alternative),
 * then item (numeric POSNR + STLKN), then variant code.
 */
export function compareVariantRows(a, b) {
  const matA = String(a?.bomMat ?? a?.material ?? a?.MATNR ?? '').trim().toUpperCase();
  const matB = String(b?.bomMat ?? b?.material ?? b?.MATNR ?? '').trim().toUpperCase();
  if (matA !== matB) return matA.localeCompare(matB);

  const pltA = String(a?.bomPlant ?? a?.plant ?? a?.WERKS ?? '').trim().toUpperCase();
  const pltB = String(b?.bomPlant ?? b?.plant ?? b?.WERKS ?? '').trim().toUpperCase();
  if (pltA !== pltB) return pltA.localeCompare(pltB);

  const usgA = String(a?.bomUsage ?? a?.usage ?? a?.STLAN ?? '').trim().toUpperCase();
  const usgB = String(b?.bomUsage ?? b?.usage ?? b?.STLAN ?? '').trim().toUpperCase();
  if (usgA !== usgB) return usgA.localeCompare(usgB);

  const altRawA = String(a?.bomAlt ?? a?.alternative ?? a?.alternativeBom ?? a?.STLAL ?? '').trim();
  const altRawB = String(b?.bomAlt ?? b?.alternative ?? b?.alternativeBom ?? b?.STLAL ?? '').trim();
  const altNumA = parseBomItemNumber(altRawA);
  const altNumB = parseBomItemNumber(altRawB);
  if (altNumA !== null && altNumB !== null) {
    if (altNumA !== altNumB) return altNumA - altNumB;
  } else if (altRawA !== altRawB) {
    return altRawA.toUpperCase().localeCompare(altRawB.toUpperCase());
  }

  const itemCmp = compareBomComponents(a, b);
  if (itemCmp !== 0) return itemCmp;

  const varA = String(a?.variant ?? a?.variant_matnr ?? a?.VARIANT_MATNR ?? a?.variantCode ?? '').trim().toUpperCase();
  const varB = String(b?.variant ?? b?.variant_matnr ?? b?.VARIANT_MATNR ?? b?.variantCode ?? '').trim().toUpperCase();
  if (varA !== varB) return varA.localeCompare(varB);

  const cVarA = String(a?.comp_var_matnr ?? a?.compVariant ?? a?.COMP_VAR_MATNR ?? '').trim().toUpperCase();
  const cVarB = String(b?.comp_var_matnr ?? b?.compVariant ?? b?.COMP_VAR_MATNR ?? '').trim().toUpperCase();
  return cVarA.localeCompare(cVarB);
}

/**
 * Returns a new array of variant rows sorted by BOM -> item -> variant.
 */
export function sortVariantRows(rows = []) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort(compareVariantRows);
}

/**
 * Sorts "BOMs created" summary rows by hierarchy level (root 0 first),
 * then material, then alternative number numerically.
 */
export function sortCreatedBomsList(rows = []) {
  if (!Array.isArray(rows)) return [];
  return [...rows].sort((a, b) => {
    const lvlA = Number.isFinite(Number(a?.level)) ? Number(a.level) : 0;
    const lvlB = Number.isFinite(Number(b?.level)) ? Number(b.level) : 0;
    if (lvlA !== lvlB) return lvlA - lvlB;
    const matA = String(a?.material ?? '').trim().toUpperCase();
    const matB = String(b?.material ?? '').trim().toUpperCase();
    if (matA !== matB) return matA.localeCompare(matB);
    const altRawA = String(a?.alternative ?? a?.alternativeBom ?? '').trim();
    const altRawB = String(b?.alternative ?? b?.alternativeBom ?? '').trim();
    const altNumA = parseBomItemNumber(altRawA);
    const altNumB = parseBomItemNumber(altRawB);
    if (altNumA !== null && altNumB !== null && altNumA !== altNumB) return altNumA - altNumB;
    return altRawA.localeCompare(altRawB);
  });
}

/**
 * Returns SAP item number increment to use (defaults to 10 when not read from SAP).
 */
export function resolveBomItemIncrement(increment) {
  const n = parseBomItemNumber(increment);
  return n !== null && n > 0 ? n : DEFAULT_BOM_ITEM_INCREMENT;
}

/**
 * Computes the next item number for a single new component in a BOM alternative:
 * max(existing items on screen/BOM + already added rows) + increment, max 9999.
 */
export function computeNextBomItemNumber({
  items = [],
  existingItems = [],
  increment = DEFAULT_BOM_ITEM_INCREMENT,
  maxItem = MAX_BOM_ITEM_NUMBER
} = {}) {
  const step = resolveBomItemIncrement(increment);
  const combined = [
    ...(Array.isArray(existingItems) ? existingItems : []),
    ...(Array.isArray(items) ? items : [])
  ];

  let maxExisting = 0;
  for (const row of combined) {
    const n = parseBomItemNumber(getComponentItemValue(row));
    if (n !== null && n > maxExisting) {
      maxExisting = n;
    }
  }

  const nextNumber = maxExisting + step;
  if (nextNumber > maxItem) {
    return {
      ok: false,
      overflow: true,
      nextNumber,
      maxItem,
      itemNo: null,
      error: `Cannot add item: next item number (${nextNumber}) exceeds SAP maximum of ${maxItem} for this BOM alternative.`
    };
  }

  return {
    ok: true,
    overflow: false,
    nextNumber,
    maxItem,
    itemNo: formatBomItemNumber(nextNumber),
    error: null
  };
}

/**
 * Assigns item numbers sequentially for a batch of new items (e.g. Create BOM Single/Bulk
 * or Change BOM additions), honoring valid free user-typed item numbers and incrementing
 * consecutively from the highest existing item number in that BOM alternative.
 */
export function assignSequentialBomItemNumbers({
  existingItems = [],
  newItems = [],
  increment = DEFAULT_BOM_ITEM_INCREMENT,
  maxItem = MAX_BOM_ITEM_NUMBER
} = {}) {
  const step = resolveBomItemIncrement(increment);
  const used = new Set();
  let highest = 0;

  for (const row of Array.isArray(existingItems) ? existingItems : []) {
    const n = parseBomItemNumber(getComponentItemValue(row));
    if (n !== null) {
      used.add(n);
      if (n > highest) highest = n;
    }
  }

  const assigned = [];
  for (const row of Array.isArray(newItems) ? newItems : []) {
    const rawVal = getComponentItemValue(row);
    const trimmed = String(rawVal ?? '').trim();
    if (trimmed !== '') {
      const typed = parseBomItemNumber(trimmed);
      if (typed === null || typed <= 0) {
        return {
          ok: false,
          overflow: false,
          items: assigned,
          error: `Invalid item number "${trimmed}". Item numbers must be between 0001 and ${maxItem}.`
        };
      }
      if (typed > maxItem) {
        return {
          ok: false,
          overflow: true,
          items: assigned,
          error: `Item number "${trimmed}" exceeds SAP maximum of ${maxItem}.`
        };
      }
      if (used.has(typed)) {
        return {
          ok: false,
          overflow: false,
          items: assigned,
          error: `Duplicate item number ${formatBomItemNumber(typed)} in BOM alternative.`
        };
      }
      used.add(typed);
      if (typed > highest) highest = typed;
      assigned.push(formatBomItemNumber(typed));
    } else {
      const nextNum = highest + step;
      if (nextNum > maxItem) {
        return {
          ok: false,
          overflow: true,
          nextNumber: nextNum,
          maxItem,
          items: assigned,
          error: `Cannot assign item number: next item number (${nextNum}) exceeds SAP maximum of ${maxItem} for this BOM alternative.`
        };
      }
      used.add(nextNum);
      highest = nextNum;
      assigned.push(formatBomItemNumber(nextNum));
    }
  }

  return {
    ok: true,
    overflow: false,
    items: assigned,
    maxNumber: highest,
    error: null
  };
}
