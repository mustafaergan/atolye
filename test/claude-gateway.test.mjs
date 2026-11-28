// Claude (gateway): 1.0'da Claude Code yerine kendi motorumuz Claude modelleriyle çalışır. Geçişin oluşturduğu kayıt
// adres ve token'ı kopyalamaz; her kullanımda v1'in okuduğu yerlerden okur. Ek başlıklar, bekleme süresi ve model listesi
// motora geçer. Sahte HOME ve sahte model sunucusu kullanılır.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atolye-gateway-'));
const CLAUDE = path.join(HOME, '.claude');
fs.mkdirSync(CLAUDE, { recursive: true });
process.env.ATOLYE_STATE_FILE = path.join(HOME, '.atolye', 'durum.json');
process.env.ATOLYE_LOCAL_FILE = path.join(HOME, '.atolye', 'yerel-llm.json');
process.env.ATOLYE_ENV_FILE = path.join(HOME, 'kurulum.env');
process.env.ATOLYE_MOTOR_DIR = path.join(HOME, 'yerel-oturumlar');
process.env.CLAUDE_CONFIG_DIR = CLAUDE;
for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS', 'API_TIMEOUT_MS']) delete process.env[k];

const settings = await import('../src/settings.js');
const { parseCustomHeaders, createMessage } = await import('../src/motor/model.js');
const { query } = await import('../src/motor/index.js');

const writeClaude = (env) => fs.writeFileSync(path.join(CLAUDE, 'settings.json'), JSON.stringify({ env }));
const writeLocalFile = (models) => { fs.mkdirSync(path.dirname(process.env.ATOLYE_LOCAL_FILE), { recursive: true }); fs.writeFileSync(process.env.ATOLYE_LOCAL_FILE, JSON.stringify({ models })); };
const readLocalFile = () => fs.readFileSync(process.env.ATOLYE_LOCAL_FILE, 'utf8');

test('Claude erişimi v1 sırasıyla okunur: Atölye .env, ~/.claude/settings.json, ortam', () => {
  writeClaude({ ANTHROPIC_BASE_URL: 'https://gateway.sirket.example', ANTHROPIC_AUTH_TOKEN: 'ayar-token', ANTHROPIC_CUSTOM_HEADERS: 'X-Ekip: atolye', API_TIMEOUT_MS: '300000' });
  let a = settings.claudeSettingsAccess();
  assert.equal(a.kaynak, 'settings.json');
  assert.equal(a.url, 'https://gateway.sirket.example');
  assert.equal(a.key, 'ayar-token');
  assert.equal(a.headers, 'X-Ekip: atolye');
  assert.equal(a.timeoutMs, 300000);
  fs.writeFileSync(process.env.ATOLYE_ENV_FILE, 'ANTHROPIC_BASE_URL=https://diger.example\nANTHROPIC_AUTH_TOKEN=env-token\n');
  a = settings.claudeSettingsAccess();
  assert.equal(a.kaynak, '.env');
  assert.equal(a.key, 'env-token');
  fs.rmSync(process.env.ATOLYE_ENV_FILE);
  writeClaude({});
  assert.equal(settings.claudeSettingsAccess({ env: {} }), null);
  assert.equal(settings.claudeSettingsAccess({ env: { ANTHROPIC_API_KEY: 'k' } }).kaynak, 'ortam');
});

test('canlı bağlı kayıt: adres ve token dosyaya ve arayüze yazılmaz; token yenilenince yenisi kullanılır', () => {
  writeClaude({ ANTHROPIC_BASE_URL: 'https://gateway.sirket.example', ANTHROPIC_AUTH_TOKEN: 'birinci-token' });
  writeLocalFile([{ id: 'cl', name: 'Claude (gateway)', kaynak: 'claude-ayarlari', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5', 'claude-opus-5-5'] }]);
  let cfg = settings.localConfig('cl');
  assert.equal(cfg.url, 'https://gateway.sirket.example');
  assert.equal(cfg.key, 'birinci-token');
  const st = settings.localStatus().models[0];
  assert.equal(st.kaynak, 'claude-ayarlari');
  assert.equal(st.bagli, true);
  assert.deepEqual(st.models, ['claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.ok(!JSON.stringify(settings.localStatus()).includes('birinci-token'), 'arayüze token gitmez');
  writeClaude({ ANTHROPIC_BASE_URL: 'https://gateway.sirket.example', ANTHROPIC_AUTH_TOKEN: 'yeni-token' });
  assert.equal(settings.localConfig('cl').key, 'yeni-token', 'şirket token\'ı yenileyince Atölye yenisini kullanır');
  // Yalnızca ad / varsayılan model düzenlenirse bağlantı canlı kalır, dosyaya adres/token yazılmaz
  settings.saveLocal({ id: 'cl', name: 'Claude', url: '', model: 'claude-opus-5-5' });
  assert.ok(!readLocalFile().includes('yeni-token') && !readLocalFile().includes('gateway.sirket'));
  cfg = settings.localConfig('cl');
  assert.equal(cfg.model, 'claude-opus-5-5');
  assert.equal(cfg.kaynak, 'claude-ayarlari');
  // İçe aktarma da canlı kaydın o anki token'ını dosyaya yazmaz
  settings.importLocal({ data: { app: 'atolye', type: 'yerel-llm', models: [{ name: 'Ollama', url: 'http://127.0.0.1:11434', model: 'qwen3' }] } });
  assert.ok(!readLocalFile().includes('yeni-token'));
  // Adres yazılırsa kayıt sabit kayda döner (kullanıcı kendi bağlantısını girdi)
  settings.saveLocal({ id: 'cl', name: 'Claude', url: 'https://kendi.example', model: 'claude-opus-5-5', key: 'kendi' });
  assert.equal(settings.localConfig('cl').kaynak, undefined);
  assert.equal(settings.localConfig('cl').url, 'https://kendi.example');
});

test('motor ortamı: ek başlıklar, bekleme süresi, model listesi; uzak gateway proxy dışı bırakılmaz', () => {
  writeClaude({ ANTHROPIC_BASE_URL: 'https://gateway.sirket.example', ANTHROPIC_AUTH_TOKEN: 't', ANTHROPIC_CUSTOM_HEADERS: 'X-Ekip: atolye', API_TIMEOUT_MS: '120000' });
  writeLocalFile([{ id: 'cl', name: 'Claude (gateway)', kaynak: 'claude-ayarlari', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5', 'claude-opus-5-5'] }]);
  const env = settings.localEnv(settings.localConfig('cl'), { NO_PROXY: '' });
  assert.equal(env.ATOLYE_MOTOR_BASLIKLAR, 'X-Ekip: atolye');
  assert.equal(env.ATOLYE_MOTOR_BEKLEME, '120000');
  assert.deepEqual(JSON.parse(env.ATOLYE_YEREL_MODELLER), ['claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.ok(!env.NO_PROXY.includes('gateway.sirket.example'), 'şirket gateway\'i proxy üzerinden gidebilmeli');
  // Yerel sunucu ise proxy dışında kalır (eskisi gibi)
  assert.ok(settings.localEnv({ url: 'http://192.168.1.5:11434', model: 'q', kind: 'anthropic' }, {}).NO_PROXY.includes('192.168.1.5'));
});

test('ek başlıklar: "Ad: değer" satırları; yetki ve içerik başlıkları ezilemez', () => {
  assert.deepEqual(parseCustomHeaders('X-Ekip: atolye\nX-Bolum:  ar-ge \nbozuk satır\nAuthorization: ele\nx-api-key: ele'), { 'X-Ekip': 'atolye', 'X-Bolum': 'ar-ge' });
});

/** Gelen istekleri kaydeden, her isteğe kısa bir metin cevabı veren sahte Anthropic sunucusu */
async function fakeAnthropic() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests.push({ headers: req.headers, body: JSON.parse(body) });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (e) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      send({ type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: JSON.parse(body).model, content: [], usage: { input_tokens: 5, output_tokens: 0 } } });
      send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      send({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'tamam' } });
      send({ type: 'content_block_stop', index: 0 });
      send({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
      send({ type: 'message_stop' });
      res.end();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => { server.closeAllConnections(); server.close(); } };
}

test('motor: gateway\'in ek başlığı her isteğe eklenir; kayıttaki modeller seçicide, seçilen model istekte kullanılır', async () => {
  const srv = await fakeAnthropic();
  try {
    const env = { ATOLYE_YEREL_OTURUM: '1', ANTHROPIC_BASE_URL: srv.url, ANTHROPIC_AUTH_TOKEN: 'gizli', ANTHROPIC_MODEL: 'claude-sonnet-5-5', ATOLYE_MOTOR_BAGLAM: '128000', ATOLYE_MOTOR_BASLIKLAR: 'X-Ekip: atolye', ATOLYE_YEREL_MODELLER: JSON.stringify(['claude-sonnet-5-5', 'claude-opus-5-5']) };
    const items = [];
    let wake = null;
    const prompt = (async function* gen() { for (;;) { if (!items.length) await new Promise((r) => (wake = r)); wake = null; while (items.length) yield items.shift(); } })();
    const send = (text) => { items.push({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, parent_tool_use_id: null, session_id: '' }); wake?.(); };
    const q = query({ prompt, options: { cwd: HOME, env } });
    const models = await q.supportedModels();
    assert.deepEqual(models.map((m) => m.value), ['claude-sonnet-5-5', 'claude-opus-5-5']);
    const results = [];
    const reader = (async () => { for await (const m of q) if (m.type === 'result') results.push(m); })();
    send('merhaba');
    while (results.length < 1) await new Promise((r) => setTimeout(r, 20));
    await q.setModel('claude-opus-5-5');
    send('bir daha');
    while (results.length < 2) await new Promise((r) => setTimeout(r, 20));
    q.close?.();
    await Promise.race([reader, new Promise((r) => setTimeout(r, 500))]);
    assert.equal(srv.requests[0].headers['x-ekip'], 'atolye');
    assert.equal(srv.requests[0].body.model, 'claude-sonnet-5-5');
    assert.equal(srv.requests[1].body.model, 'claude-opus-5-5', 'oturum içinde model değişti');
    // Ek başlık yetki başlığını ezmez
    assert.equal(srv.requests[0].headers['x-api-key'], 'gizli');
  } finally { srv.close(); }
});

test('model listesi isteği anthropic-version başlığıyla gider (Anthropic uyumlu sunucular onsuz liste vermez)', async () => {
  let seen = null;
  const server = http.createServer((req, res) => { seen = req.headers; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }] })); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const ids = await settings.localModels({ url: `http://127.0.0.1:${server.address().port}`, key: 'k', kind: 'anthropic' });
    assert.deepEqual(ids, ['claude-sonnet-5-5']);
    assert.equal(seen['anthropic-version'], '2023-06-01');
  } finally { server.close(); }
  assert.ok(typeof createMessage === 'function');
});
