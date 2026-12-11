process.env.NODE_ENV = 'test';
process.env.USE_MOCK_SAP = 'true';
process.env.USE_MOCK_SUPABASE = 'true';
import 'dotenv/config';
if (!process.env.ENCRYPTION_KEY) {
  process.env.ENCRYPTION_KEY = 'c4a8990172bf46e9df53e9a4e4d6d678d120a1122bfbe2580b03e05151598f82';
}
import assert from 'assert';
import http from 'http';
import app from '../server.js';

let server;
let baseUrl;

function makeRequest(method, path, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, baseUrl);
    const headers = {
      'Authorization': 'Bearer admin-test-token'
    };
    if (body) headers['Content-Type'] = 'application/json';

    const req = http.request(url, { method, headers }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

async function run() {
  server = http.createServer(app);
  await new Promise(r => server.listen(0, r));
  baseUrl = `http://localhost:${server.address().port}`;

  try {
    // Assert admin server CRUD endpoints are active and validate input
    {
      const res = await makeRequest('POST', '/api/admin/servers', {"name":"Test"});
      assert.strictEqual(res.status, 400, 'POST /api/admin/servers without ashost must return 400');
      console.log('   ✓ Verified POST /api/admin/servers validates input (400)');
    }
    {
      const res = await makeRequest('PUT', '/api/admin/servers/test-id', {"name":"Update"});
      assert.strictEqual(res.status, 404, 'PUT /api/admin/servers/test-id for non-existent server returns 404');
      console.log('   ✓ Verified PUT /api/admin/servers/test-id returns 404 for unknown server');
    }
    console.log('✓ stage6AdminServersAndLimits.test.js: All admin server route assertions passed');
  } finally {
    server.close();
  }
}

run().catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
