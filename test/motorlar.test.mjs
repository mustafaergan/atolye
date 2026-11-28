// Kullanıcının eklediği ACP motorları: kayıt, komut ayrıştırma, bağlantı denemesi ve eklenen motorla tam oturum.
// Motor olarak resmî ACP kütüphanesiyle yazılmış sahte ajan kullanılır (test/fixtures/fake-copilot.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atolye-motorlar-'));
process.env.ATOLYE_STATE_FILE = path.join(HOME, 'durum.json');
process.env.ATOLYE_MOTORLAR_FILE = path.join(HOME, 'motorlar.json');
process.env.ATOLYE_TRANSCRIPT_DIR = path.join(HOME, 'copilot');
const FAKE = fileURLToPath(new URL('./fixtures/fake-copilot.mjs', import.meta.url));
const KOMUT = `"${process.execPath}" "${FAKE}" --acp`;

const motorlar = await import('../src/motorlar.js');
const { CopilotSession } = await import('../src/copilot.js');
const { SessionManager } = await import('../src/manager.js');
const { StateStore } = await import('../src/store.js');

const until = async (fn, ms = 15_000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('zaman aşımı');
    await new Promise((r) => setTimeout(r, 25));
  }
};
const sdk = (events, type) => events.filter((e) => e.type === 'sdk' && e.msg.type === type).map((e) => e.msg);

test('komut satırı tırnaklara göre parçalanır; kapanmayan tırnak hata', () => {
  assert.deepEqual(motorlar.splitCommand('gemini --experimental-acp'), ['gemini', '--experimental-acp']);
  assert.deepEqual(motorlar.splitCommand('"C:\\Program Files\\ajan\\ajan.exe" acp --ad "iki kelime"'), ['C:\\Program Files\\ajan\\ajan.exe', 'acp', '--ad', 'iki kelime']);
  assert.deepEqual(motorlar.splitCommand(`npx 'paket@1' ""`), ['npx', 'paket@1', '']);
  assert.throws(() => motorlar.splitCommand('ajan "kapanmadı'), /bad-command/);
});

test('ortam değişkenleri: AD=değer satırları; Atölye iç değişkenleri reddedilir', () => {
  assert.deepEqual(motorlar.parseEnv('# yorum\nGEMINI_API_KEY=abc=def\n\n  UZUN_AD = x y \n'), { GEMINI_API_KEY: 'abc=def', UZUN_AD: 'x y' });
  assert.throws(() => motorlar.parseEnv('ATOLYE_YEREL_OTURUM=1'), /bad-env/);
  assert.throws(() => motorlar.parseEnv('bozuk satır'), /bad-env/);
});

test('kayıt: ekleme, düzenleme (ortam korunur / silinir), arayüze değer gitmez, kaldırma', () => {
  let st = motorlar.save({ ad: 'Ajanım', komut: KOMUT, ortam: 'ANAHTAR=gizli' });
  assert.equal(st.motorlar.length, 1);
  const m = st.motorlar[0];
  assert.deepEqual(m.ortam, ['ANAHTAR']);
  assert.ok(!JSON.stringify(st).includes('gizli'), 'değer arayüze gönderilmez');
  // Ortam alanı boş: kayıtlı değişkenler kalır
  st = motorlar.save({ id: m.id, ad: 'Yeni ad', komut: KOMUT, ortam: '' });
  assert.equal(st.motorlar[0].ad, 'Yeni ad');
  assert.equal(motorlar.motorConfig(m.id).ortam.ANAHTAR, 'gizli');
  // "-": değişkenler silinir
  motorlar.save({ id: m.id, ad: 'Yeni ad', komut: KOMUT, ortam: '-' });
  assert.deepEqual(motorlar.motorConfig(m.id).ortam, {});
  assert.throws(() => motorlar.save({ komut: '  ' }), /no-command/);
  assert.throws(() => motorlar.save({ id: 'yok', komut: KOMUT }), /motor-not-found/);
  // Ad verilmezse komutun ilk parçasının dosya adı
  const st2 = motorlar.save({ komut: 'C:\\araclar\\goose.exe acp' });
  assert.equal(st2.motorlar.at(-1).ad, 'goose.exe');
  for (const x of motorlar.status().motorlar) motorlar.remove(x.id);
  assert.equal(motorlar.status().motorlar.length, 0);
});

test('bağlantı denemesi: ajanın adı ve sürümü; ACP konuşmayan program anlaşılır hata verir', async () => {
  const r = await motorlar.test({ komut: KOMUT, ortam: {} });
  assert.equal(r.ok, true);
  assert.equal(r.name, 'sahte-copilot');
  assert.equal(r.version, '1.0.0');
  // node --version çalışır ve çıkar, ama ACP konuşmaz
  await assert.rejects(motorlar.test({ komut: `"${process.execPath}" --version`, ortam: {} }), (err) => err.code === 'motor-no-acp');
  await assert.rejects(motorlar.test({ komut: 'olmayan-ajan-xyz --acp', ortam: {} }), (err) => err.code === 'motor-no-command' && err.detail === 'olmayan-ajan-xyz');
});

test('eklenen motorla oturum: akış arayüz biçimine çevrilir, motor türü acp', async () => {
  const events = [];
  const s = new CopilotSession({
    cwd: process.cwd(),
    acp: { id: 'm1', ad: 'Ajanım', komut: KOMUT, ortam: { MOTOR_DENEME: '1' } },
    emit: (e) => { events.push(e); if (e.type === 'permission') setTimeout(() => s.answer(e.id, { behavior: 'allow' }), 5); },
  });
  assert.equal(s.engine, 'acp');
  s.start();
  s.send('testleri çalıştır');
  await until(() => sdk(events, 'result').length);
  const init = sdk(events, 'system').find((m) => m.subtype === 'init');
  assert.match(init.session_id, /^sahte-/);
  const texts = sdk(events, 'assistant').flatMap((m) => m.message.content).filter((c) => c.type === 'text').map((c) => c.text);
  assert.ok(texts.join('').includes('Bitti'));
  s.close();
});

test('yönetici: acp oturumu motorun kimliğiyle açılır ve listede o motorla kaydedilir', async () => {
  const st = motorlar.save({ ad: 'Ajanım', komut: KOMUT, ortam: '' });
  const id = st.motorlar[0].id;
  const store = new StateStore();
  const manager = new SessionManager({ store });
  const entry = await manager.open({ engine: 'acp', motorId: id, cwd: process.cwd(), mode: 'default' });
  assert.equal(entry.engine, 'acp');
  const events = [];
  manager.subscribe(entry, (e) => {
    events.push(e);
    if (e.type === 'permission') setTimeout(() => entry.agent.answer(e.id, { behavior: 'allow' }), 5);
  }, []);
  assert.equal(events[0].type, 'opened');
  assert.equal(events[0].local, id);
  manager.send(entry, 'testleri çalıştır');
  await until(() => sdk(events, 'result').length);
  await until(() => store.get().copilotSessions.length);
  const rec = store.get().copilotSessions[0];
  assert.equal(rec.motor, id);
  // Tanımı silinen motorla oturum açılmaz
  await assert.rejects(manager.open({ engine: 'acp', motorId: 'silinmis', cwd: process.cwd() }), /tanımlı değil/);
  manager.closeAll?.();
  entry.agent.close();
});

test('açılışta çöken motor: programın son hata iletisi kullanıcıya gösterilir', async () => {
  const events = [];
  const s = new CopilotSession({
    cwd: process.cwd(),
    acp: { id: 'm2', ad: 'Çöken', komut: `"${process.execPath}" -e "console.error('Error: eksik paket win32-x64'); process.exit(1)"`, ortam: {} },
    emit: (e) => events.push(e),
  });
  s.start();
  await until(() => events.some((e) => e.type === 'error'));
  const err = events.find((e) => e.type === 'error');
  assert.match(err.message, /Çöken/);
  assert.match(err.message, /eksik paket win32-x64/);
});
