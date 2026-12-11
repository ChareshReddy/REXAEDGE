import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = (rel) => fs.readFileSync(path.resolve(__dirname, '../../frontend/src', rel), 'utf8');

console.log('🧪 Popup consistency guards...\n');

// 1. No popup closes on an outside / backdrop click (AGENTS.md §4)
const app = src('App.jsx');
assert.doesNotMatch(app, /rexa-modal-backdrop/, 'App.jsx must not hand-build popups; use the shared Modal');
assert.match(app, /<ContactModal\b/, 'Contact popup must use the shared ContactModal');
const logs = src('components/AdminActivityLogsView.jsx');
const drawerAt = logs.indexOf('className="rx-log-detail-backdrop"');
assert.ok(drawerAt > 0, 'Log detail panel backdrop must be marked');
assert.doesNotMatch(logs.slice(drawerAt, drawerAt + 600), /onClick=\{\(\) => setSelectedLog\(null\)\}/, 'Log detail panel must not close on outside click');
assert.match(logs, /e\.key === 'Escape'[\s\S]{0,80}setSelectedLog\(null\)/, 'Log detail panel must close on Esc');
console.log('  ✓ No popup closes on an outside click; Contact and log detail close via buttons or Esc');

// 2. Actions live in the shared footer band, not in a button row inside the body
for (const file of ['components/AdminView.jsx', 'components/ValidateBomModal.jsx']) {
  assert.doesNotMatch(src(file), /className="sap-toolbar" style=\{\{[^}]*justifyContent: 'flex-end'/, `${file}: popup actions must use the Modal footer`);
}
console.log('  ✓ Admin and Validate BOM popups use the shared footer');

// 3. One footer button size and order everywhere
const popupsCss = src('components/ui/popups.css');
assert.match(popupsCss, /\.rx-modal-footer button:not\(\.rx-modal-close\),\s*\.sap-bulk-modal-footer button,\s*\.sap-f4-footer-actions button,\s*\.sap-restrict-footer-actions button \{[^}]*height: var\(--size-button-height\)/s, 'Footer buttons share one height');
assert.match(popupsCss, /\.rx-modal-header \.rx-modal-subtitle \{[^}]*-webkit-line-clamp: 2/s, 'Subtitles wrap to two lines');
const restrict = src('components/MaterialRestrictValueRangeModal.jsx');
const order = ['sap-restrict-btn-reset', 'sap-restrict-btn-cancel', 'sap-restrict-btn-continue'].map((c) => restrict.indexOf(`className="${c}"`));
assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], 'Restrict Value Range: Reset, Cancel, then the primary Continue');
console.log('  ✓ Footer buttons share one size; primary action is last');

// 4. Value-help titles use one format: "<Name> <N> Entries"
for (const [file, name] of [
  ['components/MaterialValueHelpModal.jsx', 'Material Number'],
  ['components/PlantValueHelpModal.jsx', 'Plant'],
  ['components/StorageLocationValueHelpModal.jsx', 'Storage Location'],
  ['components/BomUsageValueHelpModal.jsx', 'BOM Usage']
]) {
  const s = src(file);
  assert.ok(s.includes(`\`${name} \${countDisplay} Entries\``), `${file}: title must be "${name} <N> Entries"`);
  assert.ok(!s.includes(`${name} (\${countDisplay} entries)`), `${file}: no "(N entries)" title`);
}
assert.match(src('components/BomUsageValueHelpModal.jsx'), /sap-f4-portal-overlay/, 'BOM Usage uses the shared value-help backdrop');
console.log('  ✓ Value-help popups share one title format and backdrop');

console.log('\n🎉 ALL POPUP CONSISTENCY GUARDS PASSED!\n');
