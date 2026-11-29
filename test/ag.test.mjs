// Şirket ağı desteği (src/ag.js): proxy seçimi kuralları ve isteğin gerçekten proxy'den geçtiği.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { agFetch, bypassed, isLocalHost, proxyFor, useSystemCA } from '../src/ag.js';

test('yerel adresler proxy\'ye gitmez: bu bilgisayar, iç ağ, tek parçalı adlar', () => {
  for (const h of ['localhost', '127.0.0.1', '10.1.2.3', '192.168.1.5', '172.20.0.1', 'ollama', 'pc.local', '::1']) assert.equal(isLocalHost(h), true, h);
  for (const h of ['gateway.sirket.example', 'api.anthropic.com', '8.8.8.8', '172.40.0.1']) assert.equal(isLocalHost(h), false, h);
});

test('NO_PROXY: tam ad, alt alan adı, "*"', () => {
  assert.equal(bypassed('api.sirket.com', 'sirket.com'), true);
  assert.equal(bypassed('api.sirket.com', '.sirket.com'), true);
  assert.equal(bypassed('sirketcom.org', 'sirket.com'), false);
  assert.equal(bypassed('x.y', '*'), true);
  assert.equal(bypassed('gateway.example', 'a.com, gateway.example:443'), true);
});

test('proxy seçimi: Atölye\'nin ayarı önce, yoksa HTTPS_PROXY; NO_PROXY ve yerel adres doğrudan', () => {
  const url = 'https://gateway.sirket.example/v1/messages';
  assert.equal(proxyFor(url, {}), null);
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://vekil:8080' }), 'http://vekil:8080');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://vekil:8080', COPILOT_PROXY: 'http://ali:sifre@kurum:3128' }), 'http://ali:sifre@kurum:3128');
  assert.equal(proxyFor(url, { HTTPS_PROXY: 'http://vekil:8080', NO_PROXY: 'sirket.example' }), null);
  assert.equal(proxyFor(url, { COPILOT_PROXY: 'http://kurum:3128', COPILOT_NO_PROXY: '.sirket.example' }), null);
  assert.equal(proxyFor('http://127.0.0.1:11434/v1/messages', { HTTPS_PROXY: 'http://vekil:8080' }), null, 'yerel model doğrudan');
});

test('istek proxy\'den geçer (CONNECT), NO_PROXY\'de doğrudan gider', async () => {
  const target = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const seen = [];
  const proxy = http.createServer((req, res) => { seen.push(`GET ${req.url}`); res.writeHead(502); res.end(); });
  proxy.on('connect', (req, sock, head) => {
    seen.push(`CONNECT ${req.url}`);
    const [h, p] = req.url.split(':');
    const up = net.connect(Number(p), h, () => { sock.write('HTTP/1.1 200 Connection Established\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy());
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${target.address().port}/v1/models`;
  const env = { COPILOT_PROXY: `http://127.0.0.1:${proxy.address().port}`, ATOLYE_PROXY_YEREL: '1' };
  try {
    const r = await agFetch(url, {}, env);
    assert.deepEqual(await r.json(), { ok: true });
    assert.equal(seen.length, 1, 'istek proxy\'den geçti');
    assert.match(seen[0], new RegExp(`CONNECT 127.0.0.1:${target.address().port}`));
    const r2 = await agFetch(url, {}, { ...env, NO_PROXY: '127.0.0.1' });
    assert.equal(r2.status, 200);
    assert.equal(seen.length, 1, 'NO_PROXY\'deki adrese doğrudan gidildi');
  } finally {
    proxy.closeAllConnections?.(); proxy.close();
    target.closeAllConnections?.(); target.close();
  }
});

test('sistem sertifikaları: destekleyen Node\'da etkinleşir, desteklemeyende sessizce geçilir', () => {
  assert.equal(typeof useSystemCA(), 'boolean');
});

test('proxy tüneli akış ortasında koparsa süreç düşmez; istek iptal edilince gövde hata verir', async () => {
  const { proxyFetch } = await import('../src/ag.js');
  // Hedef: başlıkları ve ilk parçayı gönderip bekler (uzun model yanıtı gibi)
  const target = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('ilk'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  // Proxy: CONNECT'i kabul eder, kısa süre sonra bağlantıyı sert keser (şirket proxy'si kesmiş gibi)
  const proxy = net.createServer((client) => {
    client.on('error', () => {});
    client.once('data', (head) => {
      const [h, p] = /^CONNECT (\S+)/.exec(String(head))[1].split(':');
      const up = net.connect(Number(p), h, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        client.pipe(up); up.pipe(client);
        setTimeout(() => { client.resetAndDestroy(); up.destroy(); }, 200);
      });
      up.on('error', () => {});
    });
  });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  let crashed = null;
  const onCrash = (e) => { crashed = e; };
  process.on('uncaughtException', onCrash);
  const ac = new AbortController(); // motorun bekleme bekçisi yerine
  try {
    const res = await proxyFetch(`http://127.0.0.1:${target.address().port}/akis`, { signal: ac.signal }, `http://127.0.0.1:${proxy.address().port}`);
    assert.equal(res.status, 200);
    setTimeout(() => ac.abort(), 600);
    await assert.rejects(res.text());
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(crashed, null, `süreç düşerdi: ${crashed?.message}`);
  } finally {
    process.off('uncaughtException', onCrash);
    target.closeAllConnections(); target.close(); proxy.close();
  }
});
