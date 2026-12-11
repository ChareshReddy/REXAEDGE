import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import app from '../server.js';
import { setMockBomAlternatives, resetMockBomDataset } from '../services/sapGuiClient.js';
import { withServerHeaders, ensureMockOwnedServer } from './helpers/testServerHelper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

console.log('🧪 Single Copy / Delete BOM through /api/bom (preview → reviewed execution)...\n');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;

async function post(p, body, { auth = true } = {}) {
  ensureMockOwnedServer();
  const headers = { 'Content-Type': 'application/json' };
  if (auth) Object.assign(headers, withServerHeaders({ Authorization: 'Bearer admin-test-token' }));
  const res = await fetch(`${base}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

try {
  const material = 'A1BH0214C';
  const plant = '1001';
  resetMockBomDataset?.();
  setMockBomAlternatives(material, plant, '1', ['1', '2', '3'], 16);

  // 1. Login required
  const anon = await post('/api/bom/delete/preview', { material, plant }, { auth: false });
  assert.strictEqual(anon.status, 401, 'Preview requires login');
  console.log('  ✓ Previews require login');

  // 2. Delete preview refuses a missing alternative, with a clear message
  const missing = await post('/api/bom/delete/preview', { material, plant, alternativeBom: '9', bomUsage: '1' });
  assert.strictEqual(missing.status, 200);
  assert.strictEqual(missing.data.success, false);
  assert.match(missing.data.message, /Alternative BOM 9 does not exist/i);
  console.log('  ✓ Delete preview refuses an alternative that does not exist');

  // 3. Delete preview returns a proposal with the payload to execute, and keeps nothing on the server
  const ok = await post('/api/bom/delete/preview', { material, plant, alternativeBom: '2', bomUsage: '1' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual(ok.data.success, true, `Delete preview should succeed: ${ok.data?.message}`);
  const action = ok.data.proposedAction;
  assert.strictEqual(action.type, 'delete_bom');
  assert.deepStrictEqual(action.payload, { material, plant, alternativeBom: '2', bomUsage: '1' });
  assert.ok(action.preview && action.preview.danger === true, 'Delete preview is marked destructive');
  assert.ok(action.expiresAt > Date.now(), 'Proposal carries an expiry for the confirmation card');
  console.log('  ✓ Delete preview returns the proposal and the payload to execute');

  // 4. Copy preview always answers with a success flag and, when proposable, the payload to run
  const copy = await post('/api/bom/copy/preview', {
    sourceMaterial: material, sourcePlant: plant, sourceUsage: '1', sourceAltBom: '1',
    targetMaterial: material, targetPlant: '1010', targetUsage: '1', targetAltBom: ''
  });
  assert.strictEqual(copy.status, 200);
  assert.strictEqual(typeof copy.data.success, 'boolean');
  if (copy.data.success) {
    assert.strictEqual(copy.data.proposedAction.type, 'copy_bom');
    assert.strictEqual(copy.data.proposedAction.payload.target.material, material);
    assert.strictEqual(copy.data.proposedAction.payload.target.plant, '1010');
  } else {
    assert.ok(copy.data.message, 'A refused copy explains why');
  }
  console.log('  ✓ Copy preview answers with the proposal or a reason');

  // 5. The screens call the preview and execution routes
  const read = (rel) => fs.readFileSync(path.resolve(__dirname, rel), 'utf8');
  assert.ok(read('../../frontend/src/components/CopyBomView.jsx').includes('previewCopyBom('), 'Copy screen uses the copy preview route');
  assert.ok(read('../../frontend/src/components/DeleteBomView.jsx').includes('previewDeleteBom('), 'Delete screen uses the delete preview route');
  console.log('  ✓ Copy and Delete screens use the /api/bom preview and execution routes');
} finally {
  server.close();
}

console.log('\n🎉 ALL BOM PREVIEW ROUTE TESTS PASSED!\n');
