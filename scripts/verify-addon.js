const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

async function reqJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: res.status, headers: res.headers, text, json };
}

function waitForServerReady(port, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const check = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/status`);
        if (res.ok) return resolve();
      } catch { }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error('Server failed to become ready in time'));
      }
      setTimeout(check, 250);
    };
    check();
  });
}

function startServerProcess(port, storeFile, secret) {
  const child = spawn(process.execPath, [path.resolve(__dirname, '..', 'dist', 'addon.js')], {
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: '',
      SONIX_LOCAL_STORE_FILE: storeFile,
      CONFIG_SECRET: secret,
      VAVOO_DISABLE_EPG: '1',
      VAVOO_BOOT_REFRESH: '0',
      VAVOO_SCHEDULE_REFRESH: '0',
      VAVOO_DEBUG: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  return { child, getLogs: () => logs };
}

async function stopServerProcess(child) {
  if (!child || child.killed) return;
  child.kill('SIGTERM');
  await new Promise(resolve => {
    child.once('exit', resolve);
    setTimeout(resolve, 2500);
  });
}

async function runTests() {
  const tmpStore = path.resolve(__dirname, '..', 'data', `test-clients-${Date.now()}.json`);
  const testPort = 3456;
  const testSecret = 'test_sonix_aes256gcm_secret_key_min_32_chars_long_12345';

  // 1. Unit check: AES-256-GCM round-trip & tamper detection
  process.env.CONFIG_SECRET = testSecret;
  const cryptoMod = require('../dist/security/crypto');
  const cipher = cryptoMod.encryptSecret('SuperSecretProxyPass!99');
  assert(!cipher.includes('SuperSecretProxyPass'), 'Ciphertext must not leak plaintext');
  assert.strictEqual(cryptoMod.decryptSecret(cipher), 'SuperSecretProxyPass!99', 'Decryption must restore exact plaintext');
  const tampered = cipher.slice(0, -2) + (cipher.endsWith('aa') ? 'bb' : 'aa');
  assert.throws(() => cryptoMod.decryptSecret(tampered), 'Tampered ciphertext must fail authentication tag check');
  console.log('[PASS] 1. AES-256-GCM encryption & tamper rejection verified.');

  // 2. Taxonomy report checks
  const { getTaxonomyService } = require('../dist/channels/taxonomy');
  const tax = getTaxonomyService();
  const report = tax.buildTaxonomyReport();
  assert(report.totalUniqueChannels > 7000, 'Expected >7000 unique channels');
  assert(report.categories.some(c => c.slug === 'eurosport'), 'EUROSPORT brand category missing');
  assert(report.categories.some(c => c.slug === 'sky'), 'SKY brand category missing');
  assert(report.categories.some(c => c.slug === 'bein-sports'), 'beIN SPORTS brand category missing');
  assert(report.categories.some(c => c.slug === 'dazn'), 'DAZN brand category missing');
  assert(report.categories.some(c => c.slug === 'sport'), 'SPORT general category missing');
  assert(report.qualityBreakdown['4K'] > 50 && report.qualityBreakdown['FHD'] > 100 && report.qualityBreakdown['HD'] > 500, 'Quality variants missing');
  console.log(`[PASS] 2. Taxonomy verified (${report.totalUniqueChannels} unique channels, ${report.classificationCoveragePct}% classified across ${report.categories.length} categories).`);

  // 3. Boot live server instance #1
  let srv = startServerProcess(testPort, tmpStore, testSecret);
  try {
    await waitForServerReady(testPort);

    // 3a. Root manifest MUST be empty and branded SONIX only
    const rootManifest = await reqJson(`http://127.0.0.1:${testPort}/manifest.json`);
    assert.strictEqual(rootManifest.status, 200);
    assert.deepStrictEqual(rootManifest.json.catalogs, [], 'Root /manifest.json catalogs must be empty');
    assert.strictEqual(rootManifest.json.behaviorHints.configurationRequired, true);
    assert.strictEqual(rootManifest.json.behaviorHints.configurable, true);
    assert(!/vavoo\s*tv|tvvoo/i.test(rootManifest.text), 'Root manifest must not expose Vavoo TV / TvVoo branding');
    assert(rootManifest.json.description.includes('SONIX'), 'Root manifest must include SONIX Arabic description');
    console.log('[PASS] 3. Root /manifest.json is empty by default with configurationRequired:true & SONIX branding.');

    // 3b. Legacy Base64 cfg route rejected
    const legacyRes = await reqJson(`http://127.0.0.1:${testPort}/cfg-it-mfu_dGVzdA-mfp_c2VjcmV0/manifest.json`);
    assert.strictEqual(legacyRes.status, 410, 'Legacy URL config routes must return 410 Gone');

    // 3c. Fetch EUROSPORT & SKY channels from library API
    const euroCat = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/eurosport`);
    assert.strictEqual(euroCat.status, 200);
    assert(euroCat.json.items.length >= 3, 'Expected >=3 EUROSPORT channels');
    const euroIds = euroCat.json.items.slice(0, 3).map(c => c.id);

    const skyCat = await reqJson(`http://127.0.0.1:${testPort}/api/library/category/sky`);
    assert.strictEqual(skyCat.status, 200);
    assert(skyCat.json.items.length >= 2, 'Expected >=2 SKY channels');
    const skyIds = skyCat.json.items.slice(0, 2).map(c => c.id);

    // 3d. Create Client A (EUROSPORT 3 channels + EasyProxy) & Client B (SKY 2 channels + MediaFlow)
    const createA = await reqJson(`http://127.0.0.1:${testPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedChannels: euroIds,
        proxyMode: 'easyproxy',
        proxyUrl: 'https://proxy-a.example.com',
        proxyPassword: 'ClientA_Secret_Password_XYZ',
        showClean: false,
      }),
    });
    assert.strictEqual(createA.status, 201);
    const clientA = createA.json;
    assert(!JSON.stringify(clientA).includes('ClientA_Secret_Password_XYZ'), 'Create response must never leak raw proxy password');

    const createB = await reqJson(`http://127.0.0.1:${testPort}/api/clients`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        selectedChannels: skyIds,
        proxyMode: 'mediaflow',
        proxyUrl: 'https://proxy-b.example.com',
        proxyPassword: 'ClientB_Secret_Password_ABC',
        showClean: true,
      }),
    });
    assert.strictEqual(createB.status, 201);
    const clientB = createB.json;

    // 3e. Verify client manifests contain ONLY chosen categories & zero secrets
    const manA = await reqJson(clientA.manifestUrl);
    assert.strictEqual(manA.status, 200);
    assert.strictEqual(manA.json.behaviorHints.configurationRequired, false);
    assert(manA.json.catalogs.some(c => c.id === 'sonix_cat_eurosport'), 'Client A manifest missing EUROSPORT catalog');
    assert(!manA.json.catalogs.some(c => c.id === 'sonix_cat_sky'), 'Client A manifest must NOT include SKY');
    assert(!manA.text.includes('ClientA_Secret_Password_XYZ') && !manA.text.includes('proxy-a.example.com'), 'Manifest must not leak proxy URL/password');

    const manB = await reqJson(clientB.manifestUrl);
    assert.strictEqual(manB.status, 200);
    assert(manB.json.catalogs.some(c => c.id === 'sonix_cat_sky'), 'Client B manifest missing SKY catalog');
    assert(!manB.json.catalogs.some(c => c.id === 'sonix_cat_eurosport'), 'Client B manifest must NOT include EUROSPORT');

    // 3f. Verify catalog endpoints return ONLY chosen channels
    const catA = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/catalog/tv/sonix_cat_eurosport.json`);
    assert.strictEqual(catA.status, 200);
    assert.strictEqual(catA.json.metas.length, 3, 'Client A EUROSPORT catalog must contain exactly 3 chosen channels');
    const returnedAIds = catA.json.metas.map(m => m.id).sort();
    assert.deepStrictEqual(returnedAIds, euroIds.slice().sort());

    // Client A requesting SKY catalog must get empty metas
    const catACross = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/catalog/tv/sonix_cat_sky.json`);
    assert.strictEqual(catACross.status, 200);
    assert.strictEqual(catACross.json.metas.length, 0);

    // 3g. Verify unauthorized client reads/updates are blocked (401/403)
    const noTok = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientA.clientId}`);
    assert.strictEqual(noTok.status, 401);
    const wrongTok = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientA.clientId}`, {
      headers: { Authorization: `Bearer ${clientB.editToken}` },
    });
    assert.strictEqual(wrongTok.status, 403);

    // 3h. Update Client A (reduce to 2 EUROSPORT channels), verify Client B untouched
    const updateA = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientA.clientId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${clientA.editToken}`,
      },
      body: JSON.stringify({
        selectedChannels: euroIds.slice(0, 2),
        proxyMode: 'easyproxy',
        proxyUrl: 'https://proxy-a.example.com',
        keepExistingProxyPassword: true,
      }),
    });
    assert.strictEqual(updateA.status, 200);
    const catAAfter = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/catalog/tv/sonix_cat_eurosport.json`);
    assert.strictEqual(catAAfter.json.metas.length, 2, 'Updated Client A catalog must now have 2 channels');
    const catBAfter = await reqJson(`http://127.0.0.1:${testPort}/c/${clientB.clientId}/catalog/tv/sonix_cat_sky.json`);
    assert.strictEqual(catBAfter.json.metas.length, 2, 'Client B catalog must remain unaffected');

    // 3i. Meta check, HTML configure routes & encrypted proxy file on disk check
    const metaA = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/meta/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(metaA.status, 200);
    assert(metaA.json.meta && metaA.json.meta.id === euroIds[0], 'Meta handler must resolve selected channel');

    const cfgPage = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/configure`);
    assert.strictEqual(cfgPage.status, 200);
    assert(cfgPage.text.includes('SONIX Addons'), 'Configure page must render SONIX UI');
    assert(!/TvVoo|Vavoo TV/i.test(cfgPage.text), 'Configure UI must not display TvVoo or Vavoo TV');

    // Client A requesting stream for Client B's unselected SKY channel must be rejected cleanly (streams: [])
    const crossStream = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/stream/tv/${encodeURIComponent(skyIds[0])}.json`);
    assert.strictEqual(crossStream.status, 200);
    assert.deepStrictEqual(crossStream.json.streams, [], 'Client A must not receive streams for unselected channel');

    // Client A requesting stream for its own selected channel must execute cleanly (upstream network permitting)
    const ownStream = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/stream/tv/${encodeURIComponent(euroIds[0])}.json`);
    assert.strictEqual(ownStream.status, 200);
    assert(Array.isArray(ownStream.json.streams), 'Stream endpoint must always return valid streams array');
    console.log(`[INFO] Live stream probe for ${euroIds[0]} returned ${ownStream.json.streams.length} stream(s).`);

    const diskRaw = fs.readFileSync(tmpStore, 'utf8');
    assert(!diskRaw.includes('ClientA_Secret_Password_XYZ') && !diskRaw.includes('ClientB_Secret_Password_ABC'), 'Persisted file must never contain plaintext proxy passwords');
    assert(diskRaw.includes('v1:'), 'Persisted file must store AES-256-GCM v1: ciphertext');

    console.log('[PASS] 4. Client isolation, authorization checks, updates, meta, stream isolation, UI routes, and encrypted disk storage verified.');

    // 4. Restart Persistence Test: stop server and boot fresh process against same store & CONFIG_SECRET
    await stopServerProcess(srv.child);
    srv = startServerProcess(testPort, tmpStore, testSecret);
    await waitForServerReady(testPort);

    const restoreA = await reqJson(`http://127.0.0.1:${testPort}/api/clients/${clientA.clientId}`, {
      headers: { Authorization: `Bearer ${clientA.editToken}` },
    });
    assert.strictEqual(restoreA.status, 200);
    assert.strictEqual(restoreA.json.config.selectedChannels.length, 2);
    assert.strictEqual(restoreA.json.config.proxyUrl, 'https://proxy-a.example.com');
    assert.strictEqual(restoreA.json.config.hasProxyPassword, true);

    const catARestart = await reqJson(`http://127.0.0.1:${testPort}/c/${clientA.clientId}/catalog/tv/sonix_cat_eurosport.json`);
    assert.strictEqual(catARestart.status, 200);
    assert.strictEqual(catARestart.json.metas.length, 2);

    const serverLogs = srv.getLogs();
    assert(!serverLogs.includes('ClientA_Secret_Password_XYZ') && !serverLogs.includes('ClientB_Secret_Password_ABC'), 'Server logs must never contain proxy secrets');
    console.log('[PASS] 5. Server restart persistence & zero-secret logging verified.');
  } finally {
    await stopServerProcess(srv.child);
    try { fs.unlinkSync(tmpStore); } catch { }
  }
}

runTests().catch(err => {
  console.error('[FAIL]', err);
  process.exit(1);
});
