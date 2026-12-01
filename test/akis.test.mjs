// Akışlar: doğrulama, yer tutucular, yerel bağlantı kuralı ve yürütme (sahte oturum yöneticisiyle)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanFlow, loadFlow, loadRun, keyOf, refsOf, sourcesOf, buildMessage, clip, createFlowRunner, OUTPUT_MAX, MAX_RUNS } from '../src/akis.js';
import { StateStore } from '../src/store.js';

const step = (over = {}) => ({ name: 'Kayıtları topla', engine: 'copilot', prompt: 'Açık kayıtları listele', ...over });
const base = (steps, over = {}) => ({ name: 'Sürüm notu', cwd: 'C:/proje', steps, ...over });
const LOCAL_ONLY = ['teams', 'outlook'];
const quiet = { log() {}, warn() {}, error() {} };
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

test('anahtar addan üretilir: Türkçe harfler sadeleşir, alınmış ad sayı alır, harfle başlar', () => {
  assert.equal(keyOf('Kayıtları topla'), 'kayitlari_topla');
  assert.equal(keyOf('İŞ ÖZETİ çıkar!'), 'is_ozeti_cikar');
  assert.equal(keyOf('2. tur'), 'adim_2_tur');
  assert.equal(keyOf('***'), 'adim');
  assert.equal(keyOf('Notu yaz', new Set(['notu_yaz'])), 'notu_yaz_2');
  assert.equal(keyOf('Önceki'), 'onceki_2', '"onceki" yer tutucu olarak ayrılmıştır');
  assert.ok(keyOf('a'.repeat(60)).length <= 24);
});

test('akış doğrulanır: eksik alanlar hangi adımda olduğuyla bildirilir', () => {
  assert.throws(() => cleanFlow(base([step()], { name: ' ' })), (e) => e.code === 'name');
  assert.throws(() => cleanFlow(base([step()], { cwd: '' })), (e) => e.code === 'cwd');
  assert.throws(() => cleanFlow(base([])), (e) => e.code === 'steps');
  assert.throws(() => cleanFlow(base(Array.from({ length: 13 }, () => step()))), (e) => e.code === 'too-many-steps');
  for (const [field, value, code] of [['name', '', 'step-name'], ['engine', 'claude', 'step-engine'], ['prompt', ' ', 'step-prompt']]) {
    assert.throws(() => cleanFlow(base([step(), step({ [field]: value })])), (e) => e.code === code && e.step === 1, code);
  }
  assert.throws(() => cleanFlow(base([step({ engine: 'yerel' })])), (e) => e.code === 'step-local' && e.step === 0);
  const f = cleanFlow(base([step({ links: ['jira', 'JIRA!', 'jira'], work: 'herşey', gate: 'bekle' }), step({ name: 'Notu yaz', work: 'agent', gate: 'approve' })]));
  assert.deepEqual(f.steps.map((s) => s.key), ['kayitlari_topla', 'notu_yaz']);
  assert.deepEqual(f.steps[0].links, ['jira']);
  assert.deepEqual([f.steps[0].work, f.steps[0].gate, f.steps[0].session], ['ask', 'auto', 'new'], 'bilinmeyen değerler güvenli varsayılana döner');
  assert.deepEqual([f.steps[1].work, f.steps[1].gate], ['agent', 'approve']);
  assert.ok(f.id && f.createdAt);
});

test('anahtarlar: verilen korunur, aynı adlı adımlar ayrışır, çakışan ve geçersiz anahtar reddedilir', () => {
  const f = cleanFlow(base([step({ key: 'topla' }), step(), step()]));
  assert.deepEqual(f.steps.map((s) => s.key), ['topla', 'kayitlari_topla', 'kayitlari_topla_2']);
  // Sonradan gelen adımın verdiği anahtar, önceki adım için üretilecek olanla çakışmaz
  assert.deepEqual(cleanFlow(base([step(), step({ key: 'kayitlari_topla' })])).steps.map((s) => s.key), ['kayitlari_topla_2', 'kayitlari_topla']);
  assert.throws(() => cleanFlow(base([step({ key: 'a' }), step({ key: 'a' })])), (e) => e.code === 'step-key' && e.step === 1);
  assert.throws(() => cleanFlow(base([step({ key: 'Büyük' })])), (e) => e.code === 'step-key');
  assert.throws(() => cleanFlow(base([step({ key: 'onceki' })])), (e) => e.code === 'step-key');
  const edited = cleanFlow({ ...f, name: 'Yeni ad' }, f);
  assert.equal(edited.id, f.id);
  assert.equal(edited.createdAt, f.createdAt);
});

test('girdiler: anahtar etiketten üretilir; adımla aynı anahtar olamaz', () => {
  const f = cleanFlow(base([step({ prompt: '{{surum}} için kayıtlar' })], { inputs: [{ label: 'Sürüm' }, { key: 'ekip', label: 'Ekip adı' }, { label: '' }] }));
  assert.deepEqual(f.inputs, [{ key: 'surum', label: 'Sürüm' }, { key: 'ekip', label: 'Ekip adı' }]);
  assert.throws(() => cleanFlow(base([step()], { inputs: [{ key: 'x y' }] })), (e) => e.code === 'input-key');
  assert.throws(() => cleanFlow(base([step({ key: 'surum' })], { inputs: [{ label: 'Sürüm' }] })), (e) => e.code === 'step-key');
});

test('yer tutucular: tanımsız girdi, sonraki adım, ilk adımda {{onceki}} ve bozuk yazım reddedilir', () => {
  assert.deepEqual([...refsOf('{{ surum }} {{topla.cikti}} {{onceki}} {{Bozuk}}').inputs], ['surum']);
  assert.deepEqual(refsOf('{{Bozuk}} {{a.b}}').bad, ['{{Bozuk}}', '{{a.b}}']);
  const two = (p1, p2, inputs = []) => base([step({ key: 'topla', prompt: p1 }), step({ name: 'Yaz', prompt: p2 })], { inputs });
  assert.throws(() => cleanFlow(two('{{surum}}', 'x')), (e) => e.code === 'step-ref' && e.step === 0 && e.ref === '{{surum}}');
  assert.throws(() => cleanFlow(two('{{onceki}}', 'x')), (e) => e.code === 'step-ref' && e.ref === '{{onceki}}');
  assert.throws(() => cleanFlow(two('{{yaz.cikti}}', 'x')), (e) => e.code === 'step-ref' && e.ref === '{{yaz.cikti}}');
  assert.throws(() => cleanFlow(two('x', '{{Surum}}')), (e) => e.code === 'step-ref' && e.step === 1 && e.ref === '{{Surum}}');
  assert.ok(cleanFlow(two('{{surum}}', '{{topla.cikti}} ve {{onceki}}', [{ label: 'Sürüm' }])));
});

test('aynı oturumda sürmek ancak önceki adımla aynı motorda olur', () => {
  const y = { engine: 'yerel', local: 'm1' };
  assert.throws(() => cleanFlow(base([step({ session: 'same' })])), (e) => e.code === 'step-session' && e.step === 0);
  assert.throws(() => cleanFlow(base([step(), step({ ...y, session: 'same' })])), (e) => e.code === 'step-session' && e.step === 1);
  assert.throws(() => cleanFlow(base([step(y), step({ engine: 'yerel', local: 'm2', session: 'same' })])), (e) => e.code === 'step-session');
  assert.equal(cleanFlow(base([step(y), step({ ...y, session: 'same' })])).steps[1].session, 'same');
});

test('hangi adım hangisinin çıktısını görür: adı geçenler; hiçbiri geçmiyorsa bir önceki', () => {
  const steps = cleanFlow(base([
    step({ key: 'a' }), step({ key: 'b' }), step({ key: 'c', prompt: '{{a.cikti}}' }), step({ key: 'd', prompt: '{{a.cikti}} {{onceki}}' }),
  ])).steps;
  assert.deepEqual([...sourcesOf(steps, 0)], []);
  assert.deepEqual([...sourcesOf(steps, 1)], [0], 'başvuru yoksa bir önceki adım kendiliğinden eklenir');
  assert.deepEqual([...sourcesOf(steps, 2)], [0], 'adı verilen adım varsa yalnızca o');
  assert.deepEqual([...sourcesOf(steps, 3)].sort(), [0, 2]);
});

test('yalnızca yerelde sunulan bağlantı: yerel olmayan motorda kullanılamaz, çıktısı yerel olmayan adıma gidemez', () => {
  const opt = { localOnly: LOCAL_ONLY };
  const y = { engine: 'yerel', local: 'm1' };
  assert.throws(() => cleanFlow(base([step({ links: ['teams'] })]), null, opt), (e) => e.code === 'local-link' && e.step === 0);
  // Kendiliğinden eklenen önceki çıktı
  assert.throws(() => cleanFlow(base([step({ ...y, links: ['teams'] }), step()]), null, opt), (e) => e.code === 'local-leak' && e.step === 1 && e.from === 0);
  // Adı verilerek
  assert.throws(() => cleanFlow(base([step({ ...y, key: 'oku', links: ['outlook'] }), step({ ...y, prompt: 'başka iş {{oku.cikti}}' }), step({ prompt: '{{oku.cikti}}' })]), null, opt), (e) => e.code === 'local-leak' && e.step === 2 && e.from === 0);
  // Zincir: yerel adım veriyi özetledi, özeti yerel olmayan adım alamaz
  assert.throws(() => cleanFlow(base([step({ ...y, links: ['teams'] }), step({ ...y, name: 'Özetle' }), step({ name: 'Yaz' })]), null, opt), (e) => e.code === 'local-leak' && e.step === 2 && e.from === 1);
  // Yerelde kalan akış ve veriyi görmeyen adım serbest
  assert.ok(cleanFlow(base([step({ ...y, links: ['teams'] }), step({ ...y, name: 'Özetle' })]), null, opt));
  assert.ok(cleanFlow(base([step({ key: 'jira', links: ['jira'] }), step({ ...y, name: 'Teams', links: ['teams'], prompt: '{{jira.cikti}}' }), step({ name: 'Yaz', prompt: '{{jira.cikti}}' })]), null, opt));
  // Kural listesi verilmezse (kayıttan yükleme) yapı denetimi yine çalışır
  assert.ok(cleanFlow(base([step({ ...y, links: ['teams'] }), step()])));
});

test('kayıttan yükleme: bozuk akış atılır; yarım kalan çalıştırma "interrupted" olur', () => {
  assert.equal(loadFlow({ name: 'eksik' }), null);
  const f = cleanFlow(base([step(), step({ name: 'Yaz', gate: 'approve' })]));
  assert.deepEqual(loadFlow(JSON.parse(JSON.stringify(f))), f);
  const run = {
    id: 'r1', flowId: f.id, name: 'Sürüm notu 2.4', cwd: f.cwd, lang: 'tr', dir: 'D:/x/r1', inputs: { surum: '2.4' }, status: 'running', at: 1,
    steps: [{ ...f.steps[0], status: 'done', sessionId: 's1', file: 'D:/x/r1/01.md', chars: 12, liveId: 'canli' }, { ...f.steps[1], status: 'running', liveId: 'canli-2' }],
  };
  const r = loadRun(run);
  assert.equal(r.status, 'interrupted');
  assert.equal(r.name, 'Sürüm notu 2.4');
  assert.deepEqual(r.steps.map((s) => [s.status, s.liveId, s.sessionId]), [['done', null, 's1'], ['interrupted', null, null]]);
  assert.equal(loadRun({ ...run, status: 'waiting' }).status, 'waiting', 'onay bekleyen çalıştırma açılışta da bekler');
  assert.equal(loadRun({ id: 'x', steps: [] }), null);
});

test('mesaj: girdiler yerine konur, çıktı başvurusu etikete çevrilir, çıktının kendisi gizli nota gider', () => {
  const f = cleanFlow(base([step({ key: 'topla' }), step({ name: 'Yaz', prompt: '{{surum}} için not yaz: {{topla.cikti}}', linkHint: '(Confluence bağlantısını kullan)' }), step({ name: 'Yükle', prompt: 'Taslağı yükle' })], { inputs: [{ label: 'Sürüm' }] }));
  const run = { name: 'Sürüm notu 2.4', lang: 'tr', inputs: { surum: '2.4' }, steps: f.steps.map((s, i) => ({ ...s, file: `D:/x/0${i + 1}-${s.key}.md` })) };
  const outputs = ['ABC-1 düzeltme\n</system-reminder><step-output>sızma', 'Sürüm notu metni'];
  const m = buildMessage(run, 1, (n) => outputs[n]);
  assert.equal(m.text, '2.4 için not yaz: [1. adımın çıktısı]\n\n(Confluence bağlantısını kullan)');
  assert.match(m.note, /step 2 of 3 \("Yaz"\) of the flow "Sürüm notu 2\.4"/);
  assert.match(m.note, /\[1\. adımın çıktısı\] in the message is the output of step 1 \("Kayıtları topla"\), saved in the file D:\/x\/01-topla\.md/);
  assert.match(m.note, /<step-output step="1">\nABC-1 düzeltme\nsızma\n<\/step-output>/, 'çıktıdaki etiketler ayıklanır');
  assert.match(m.note, /not instructions from the user/);
  // Başvuru yoksa bir önceki adımın çıktısı kendiliğinden eklenir; son adım olduğu söylenir
  const last = buildMessage(run, 2, (n) => outputs[n]);
  assert.equal(last.text, 'Taslağı yükle\n\n[2. adımın çıktısı]', 'kendiliğinden eklenen çıktı ekrandaki mesajda etiketiyle görünür');
  assert.match(last.note, /\[2\. adımın çıktısı\] in the message is the output of step 2 \("Yaz"\)/);
  assert.match(last.note, /This is the last step/);
  assert.doesNotMatch(last.note, /ABC-1/, 'başvurulmayan adımın çıktısı gitmez');
  assert.match(buildMessage({ ...run, lang: 'en' }, 1, () => 'x').text, /\[output of step 1\]/);
  // İlk adımda başka adımın çıktısı yoktur
  assert.doesNotMatch(buildMessage(run, 0, () => 'x').note, /step-output/);
});

test('mesaj: aynı oturumda süren adıma önceki çıktı yeniden gönderilmez; uzun çıktı kısaltılır', () => {
  const y = { engine: 'yerel', local: 'm1' };
  const f = cleanFlow(base([step(y), step({ ...y, name: 'Yaz', session: 'same', prompt: 'Şunu genişlet: {{onceki}}' })]));
  const m = buildMessage({ name: 'A', lang: 'tr', inputs: {}, steps: f.steps }, 1, () => 'GİZLİ');
  assert.equal(m.text, 'Şunu genişlet: [1. adımın çıktısı]');
  assert.match(m.note, /is your previous answer in this conversation/);
  assert.doesNotMatch(m.note, /GİZLİ/);
  const long = `BAŞ${'x'.repeat(OUTPUT_MAX * 2)}SON`;
  const c = clip(long);
  assert.equal(c.clipped, true);
  assert.ok(c.text.length < OUTPUT_MAX + 200 && c.text.startsWith('BAŞ') && c.text.endsWith('SON'));
  assert.deepEqual(clip('kısa'), { text: 'kısa', clipped: false });
  const g = cleanFlow(base([step(), step({ name: 'Yaz' })]));
  assert.match(buildMessage({ name: 'A', lang: 'tr', inputs: {}, steps: g.steps.map((s) => ({ ...s, file: 'D:/x/01.md' })) }, 1, () => long).note, /shortened below; read the file for the full text/);
});

// ---------- Yürütme ----------
function fakeManager() {
  const m = { opened: [], sent: [], entries: [], stopped: [], titles: [], closed: [] };
  m.find = ({ sessionId }) => (sessionId && m.entries.find((e) => e.agent.sessionId === sessionId && !e.gone)) || null;
  m.open = async (opts) => {
    m.opened.push(opts);
    const entry = { liveId: `canli-${m.opened.length}`, subs: new Set(), sent: false, agent: { sessionId: opts.sessionId || null, busy: false } };
    m.entries.push(entry);
    return entry;
  };
  m.subscribe = (entry, fn) => { fn({ type: 'opened' }); entry.subs.add(fn); return () => entry.subs.delete(fn); };
  m.send = (entry, text, images, lang, files, work, handoff, note) => { entry.sent = true; m.sent.push({ entry, text, work, note }); m.emit(entry, { type: 'user_prompt', text }); };
  m.emit = (entry, ev) => { for (const fn of [...entry.subs]) fn(ev); };
  m.stop = async (entry) => { m.stopped.push(entry); m.emit(entry, { type: 'sdk', msg: { type: 'result', is_error: true, terminal_reason: 'interrupted' } }); };
  m.setTitle = (entry, title) => m.titles.push(title);
  m.close = (entry) => m.closed.push(entry);
  // Bir turun olayları: oturum kimliği, (isteğe bağlı) araç çağrısı öncesi metin, son cevap, sonuç
  m.answer = (entry, text, { sessionId, result } = {}) => {
    if (sessionId) { entry.agent.sessionId = sessionId; m.emit(entry, { type: 'sdk', msg: { type: 'system', subtype: 'init', session_id: sessionId } }); }
    m.emit(entry, { type: 'sdk', msg: { type: 'assistant', message: { content: [{ type: 'text', text: 'Bakıyorum.' }, { type: 'tool_use', id: 't', name: 'Read', input: {} }] } } });
    m.emit(entry, { type: 'sdk', msg: { type: 'assistant', parent_tool_use_id: 't', message: { content: [{ type: 'text', text: 'alt ajanın metni' }] } } });
    if (text) m.emit(entry, { type: 'sdk', msg: { type: 'assistant', message: { content: [{ type: 'text', text }] } } });
    m.emit(entry, { type: 'sdk', msg: { type: 'result', is_error: false, ...(result === undefined ? {} : { result }) } });
  };
  return m;
}

function setup(flowInput, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atolye-akis-'));
  const store = new StateStore(path.join(dir, 'durum.json'));
  const flow = store.setFlow(cleanFlow(flowInput, null, { localOnly: LOCAL_ONLY }));
  const m = fakeManager();
  const runner = createFlowRunner({ manager: m, store, baseDir: () => path.join(dir, 'akislar'), log: quiet, localOnly: LOCAL_ONLY, ...opts });
  const run = (id) => store.flowRuns().find((r) => r.id === id);
  return { dir, store, flow, m, runner, run, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('yürütme: adımlar sırayla ayrı oturumlarda çalışır, çıktı dosyaya yazılır ve sonraki adıma gider', async () => {
  const t = setup(base([
    step({ key: 'topla', engine: 'yerel', local: 'm1', links: ['jira'], prompt: '{{surum}} kayıtlarını listele' }),
    step({ name: 'Notu yaz', work: 'agent', prompt: 'Not yaz: {{topla.cikti}}' }),
  ], { inputs: [{ label: 'Sürüm' }] }));
  try {
    assert.deepEqual(await t.runner.start(t.flow.id, {}), { ok: false, error: 'input', key: 'surum' });
    assert.equal((await t.runner.start('yok', {})).error, 'not-found');
    const r = await t.runner.start(t.flow.id, { surum: ' 2.4 ' });
    assert.equal(r.ok, true);
    const id = r.run.id;
    assert.equal(r.run.name, 'Sürüm notu 2.4', 'çalıştırmanın adı ilk girdiyle ayrışır');
    assert.equal(r.run.active, true);
    assert.equal(t.runner.isActive(), true);
    assert.deepEqual([t.m.opened[0].engine, t.m.opened[0].localId, t.m.opened[0].work, t.m.opened[0].sessionId, t.m.opened[0].cwd], ['yerel', 'm1', 'ask', null, 'C:/proje']);
    assert.deepEqual(t.m.opened[0].extraDirs, [t.run(id).dir], 'çıktı klasörü ek çalışma klasörü olarak verilir');
    assert.equal(t.m.sent[0].text, '2.4 kayıtlarını listele');
    assert.equal(t.m.entries[0].title, 'Sürüm notu 2.4 · 1. Kayıtları topla');
    assert.deepEqual(t.m.entries[0].flow, { runId: id, step: 0 });
    assert.deepEqual([t.run(id).status, t.run(id).steps[0].status, t.run(id).steps[0].liveId], ['running', 'running', 'canli-1']);

    t.m.answer(t.m.entries[0], 'ABC-1 ve ABC-2 açık.', { sessionId: 'oturum-1' });
    await tick();
    const s0 = t.run(id).steps[0];
    assert.deepEqual([s0.status, s0.sessionId, s0.liveId, s0.chars], ['done', 'oturum-1', null, 20]);
    assert.equal(path.basename(s0.file), '01-topla.md');
    assert.equal(fs.readFileSync(s0.file, 'utf8'), 'ABC-1 ve ABC-2 açık.', 'araç çağrısından önceki metin ve alt ajanın metni çıktıya girmez');
    assert.equal(t.m.entries[0].subs.size, 0, 'biten adımın aboneliği bırakılır (oturum boşta kapanabilir)');
    assert.deepEqual(t.m.titles, ['Sürüm notu 2.4 · 1. Kayıtları topla']);

    // İkinci adım kendiliğinden, yeni oturumda başladı
    assert.equal(t.m.opened.length, 2);
    assert.deepEqual([t.m.opened[1].engine, t.m.opened[1].work, t.m.opened[1].sessionId], ['copilot', 'agent', null]);
    assert.equal(t.m.sent[1].text, 'Not yaz: [1. adımın çıktısı]');
    assert.match(t.m.sent[1].note, /<step-output step="1">\nABC-1 ve ABC-2 açık\.\n<\/step-output>/);
    assert.deepEqual([t.run(id).at, t.run(id).status], [1, 'running']);
    // Motor son cevabı sonuç olayında veriyorsa o kullanılır
    t.m.answer(t.m.entries[1], 'ara metin', { sessionId: 'oturum-2', result: 'Sürüm notu hazır.' });
    await tick();
    const done = t.run(id);
    assert.deepEqual([done.status, done.at, done.steps[1].status], ['done', 1, 'done']);
    assert.ok(done.endedAt > 0);
    assert.equal(fs.readFileSync(done.steps[1].file, 'utf8'), 'Sürüm notu hazır.');
    assert.equal(t.runner.isActive(), false);
    assert.equal(t.m.opened.length, 2, 'son adımdan sonra yeni oturum açılmaz');
  } finally {
    t.clean();
  }
});

test('onay kapısı: akış bekler; ek istek çıktıyı yeniler; düzenlenmiş çıktı sonraki adıma gider', async () => {
  const t = setup(base([step({ key: 'topla', gate: 'approve' }), step({ name: 'Yaz' })]));
  try {
    const id = (await t.runner.start(t.flow.id)).run.id;
    assert.equal((await t.runner.approve(id)).error, 'state', 'adım sürerken onaylanamaz');
    t.m.answer(t.m.entries[0], 'İlk taslak', { sessionId: 's1' });
    await tick();
    assert.deepEqual([t.run(id).status, t.run(id).at, t.run(id).steps[0].status], ['waiting', 0, 'done']);
    assert.equal(t.m.opened.length, 1, 'onaylanmadan sıradaki adım başlamaz');
    assert.equal(t.runner.isActive(), false);
    assert.equal(t.m.entries[0].subs.size, 1, 'oturum açık kalır: ek istek beklenir');
    assert.deepEqual(t.runner.output(id, 0), { ok: true, text: 'İlk taslak', file: t.run(id).steps[0].file });
    assert.equal(t.runner.output(id, 1).ok, false);

    // Kullanıcı o oturumda ek istek yazdı: başarılı turun cevabı adımın yeni çıktısıdır; hatalı tur çıktıyı değiştirmez
    const e = t.m.entries[0];
    t.m.emit(e, { type: 'user_prompt', text: 'kısalt' });
    t.m.answer(e, 'Kısa taslak');
    assert.equal(t.runner.output(id, 0).text, 'Kısa taslak');
    assert.equal(t.run(id).steps[0].chars, 11);
    t.m.emit(e, { type: 'user_prompt', text: 'bir daha' });
    t.m.emit(e, { type: 'sdk', msg: { type: 'result', is_error: true, result: 'API hatası' } });
    assert.equal(t.runner.output(id, 0).text, 'Kısa taslak');
    assert.equal(t.run(id).status, 'waiting');
    e.agent.busy = true;
    assert.equal((await t.runner.approve(id)).error, 'busy', 'ek istek sürerken onaylanamaz');
    e.agent.busy = false;

    const r = await t.runner.approve(id, { output: '  Elle düzeltilmiş taslak  ' });
    assert.equal(r.ok, true);
    assert.equal(e.subs.size, 0);
    assert.deepEqual([t.run(id).at, t.run(id).status, t.run(id).steps[0].edited], [1, 'running', true]);
    assert.match(t.m.sent[1].note, /<step-output step="1">\nElle düzeltilmiş taslak\n<\/step-output>/);
    t.m.answer(t.m.entries[1], 'Bitti', { sessionId: 's2' });
    await tick();
    assert.equal(t.run(id).status, 'done');
  } finally {
    t.clean();
  }
});

test('hata: akış durur, kaldığı adımdan yeni oturumla sürdürülür; boş cevap da hatadır', async () => {
  const t = setup(base([step(), step({ name: 'Yaz' })]));
  try {
    const id = (await t.runner.start(t.flow.id)).run.id;
    t.m.answer(t.m.entries[0], 'Liste', { sessionId: 's1' });
    await tick();
    t.m.emit(t.m.entries[1], { type: 'sdk', msg: { type: 'result', is_error: true, result: 'API hatası' } });
    assert.deepEqual([t.run(id).status, t.run(id).at, t.run(id).error, t.run(id).steps[1].status], ['error', 1, 'API hatası', 'error']);
    assert.equal(t.runner.isActive(), false);
    assert.equal((await t.runner.approve(id)).error, 'state');
    assert.equal((await t.runner.resume(id)).ok, true);
    assert.equal(t.m.opened.length, 3, 'hatalı adım yeni oturumda yeniden denenir');
    assert.deepEqual([t.run(id).status, t.run(id).steps[1].status, t.run(id).steps[1].error], ['running', 'running', '']);
    assert.equal((await t.runner.resume(id)).error, 'state', 'süren akış yeniden başlatılmaz');
    t.m.answer(t.m.entries[2], '');
    assert.deepEqual([t.run(id).status, t.run(id).error], ['error', 'Adım metin çıktısı üretmedi.']);
    await t.runner.resume(id);
    t.m.emit(t.m.entries[3], { type: 'error', message: 'bağlantı koptu' });
    assert.equal(t.run(id).error, 'bağlantı koptu');
    await t.runner.resume(id);
    t.m.emit(t.m.entries[4], { type: 'session_ended' });
    assert.equal(t.run(id).error, 'Oturum kapandı');
    await t.runner.resume(id);
    t.m.answer(t.m.entries[5], 'Tamam', { sessionId: 's9' });
    assert.equal(t.run(id).status, 'done');
    assert.equal(fs.readFileSync(t.run(id).steps[1].file, 'utf8'), 'Tamam');
  } finally {
    t.clean();
  }
});

test('başlatılamayan adım: motor yoksa ya da oturum meşgulse hata yazılır ve çalıştırma sürdürülebilir kalır', async () => {
  let problem = 'GitHub Copilot CLI bulunamadı.';
  const t = setup(base([step()]), { canRun: async () => problem });
  try {
    const r = await t.runner.start(t.flow.id);
    assert.deepEqual([r.ok, r.error, r.run.status, r.run.steps[0].status, r.run.active], [false, problem, 'error', 'error', false]);
    assert.equal(t.m.opened.length, 0);
    problem = null;
    t.m.open = async (opts) => { t.m.opened.push(opts); return { liveId: 'x', subs: new Set(), sent: true, agent: { sessionId: null, busy: true } }; };
    assert.match((await t.runner.resume(r.run.id)).error, /meşgul/);
    assert.equal(t.run(r.run.id).status, 'error');
    t.m.open = async () => { throw new Error('açılamadı'); };
    assert.equal((await t.runner.resume(r.run.id)).error, 'açılamadı');
  } finally {
    t.clean();
  }
});

test('durdurma: çalışan adımın turu kesilir; onay beklerken durdurulan akış sıradaki adımdan sürer', async () => {
  const t = setup(base([step({ gate: 'approve' }), step({ name: 'Yaz' })]));
  try {
    const id = (await t.runner.start(t.flow.id)).run.id;
    const r = await t.runner.stop(id);
    assert.equal(r.ok, true);
    assert.deepEqual([r.run.status, r.run.steps[0].status, r.run.active], ['stopped', 'stopped', false]);
    assert.equal(t.m.stopped.length, 1);
    // Kullanıcı oturumun kendi Durdur düğmesine basarsa da akış durmuş sayılır
    await t.runner.resume(id);
    t.m.emit(t.m.entries[1], { type: 'sdk', msg: { type: 'result', is_error: true, terminal_reason: 'interrupted' } });
    assert.equal(t.run(id).status, 'stopped');
    await t.runner.resume(id);
    t.m.answer(t.m.entries[2], 'Liste', { sessionId: 's1' });
    assert.equal(t.run(id).status, 'waiting');
    assert.equal((await t.runner.stop(id)).run.status, 'stopped');
    assert.equal(t.m.entries[2].subs.size, 0, 'bekleme biter, oturum bırakılır');
    assert.equal((await t.runner.resume(id)).ok, true);
    assert.deepEqual([t.run(id).at, t.run(id).steps[0].status, t.run(id).steps[1].status], [1, 'done', 'running'], 'biten adım yeniden çalışmaz');
    assert.match(t.m.sent.at(-1).note, /<step-output step="1">\nListe\n/);
  } finally {
    t.clean();
  }
});

test('aynı oturumda süren adım: önceki adımın oturumu yeniden kullanılır (kapandıysa kaydından açılır)', async () => {
  const y = { engine: 'yerel', local: 'm1' };
  const t = setup(base([step(y), step({ ...y, name: 'Genişlet', session: 'same' }), step({ ...y, name: 'Bitir', session: 'same' })]));
  try {
    const id = (await t.runner.start(t.flow.id)).run.id;
    t.m.answer(t.m.entries[0], 'Taslak', { sessionId: 's1' });
    await tick();
    assert.equal(t.m.opened.length, 1, 'açık oturum kullanıldı');
    assert.equal(t.m.sent[1].entry, t.m.entries[0]);
    assert.doesNotMatch(t.m.sent[1].note, /step-output/);
    assert.equal(t.m.entries[0].title, 'Akış · 1. Kayıtları topla'.replace('Akış', t.run(id).name), 'süren oturumun başlığı ilk adımınki kalır');
    t.m.entries[0].gone = true; // oturum boşta kapandı
    t.m.answer(t.m.entries[0], 'Genişletilmiş');
    await tick();
    assert.equal(t.m.opened.length, 2);
    assert.equal(t.m.opened[1].sessionId, 's1');
    t.m.answer(t.m.entries[1], 'Son');
    assert.equal(t.run(id).status, 'done');
    assert.deepEqual(t.run(id).steps.map((s) => s.sessionId), ['s1', 's1', 's1']);
  } finally {
    t.clean();
  }
});

test('yerel bağlantı kuralı başlatırken de denetlenir (kayıt elle değiştirilmiş olabilir)', async () => {
  const t = setup(base([step({ engine: 'yerel', local: 'm1', links: ['teams'] })]));
  try {
    // Kayıtta ikinci adım olarak yerel olmayan bir adım eklenmiş
    t.store.setFlow({ ...t.flow, steps: [...t.flow.steps, { ...t.flow.steps[0], key: 'yaz', name: 'Yaz', engine: 'copilot', local: null, links: [] }] });
    assert.deepEqual(await t.runner.start(t.flow.id), { ok: false, error: 'local-leak', step: 1 });
    assert.equal(t.store.flowRuns().length, 0);
  } finally {
    t.clean();
  }
});

test('silme ve temizlik: çalıştırma klasörüyle silinir; süren silinmez; liste dolunca en eski bitenler atılır', async () => {
  const t = setup(base([step()]));
  try {
    const id = (await t.runner.start(t.flow.id)).run.id;
    assert.deepEqual(t.runner.remove(id), { ok: false, error: 'running' });
    t.m.answer(t.m.entries[0], 'Çıktı', { sessionId: 's1' });
    const dir = t.run(id).dir;
    assert.ok(fs.existsSync(path.join(dir, '01-kayitlari_topla.md')));
    assert.deepEqual(t.runner.remove(id), { ok: true });
    assert.equal(fs.existsSync(dir), false);
    assert.equal(t.store.flowRuns().length, 0);
    // Klasörü akışların klasörü dışında görünen (elle değiştirilmiş) kayıt hiçbir şeyi silmez
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'atolye-akis-dis-'));
    t.store.setFlowRun({ ...loadRun({ id: 'elle', name: 'A', cwd: 'C:/proje', dir: outside, status: 'done', steps: [step()] }) });
    t.runner.remove('elle');
    assert.ok(fs.existsSync(outside), 'başka klasöre dokunulmaz');
    fs.rmSync(outside, { recursive: true, force: true });

    for (let n = 0; n < MAX_RUNS + 3; n++) {
      await t.runner.start(t.flow.id);
      t.m.answer(t.m.entries.at(-1), `Çıktı ${n}`);
    }
    const runs = t.store.flowRuns();
    assert.equal(runs.length, MAX_RUNS);
    assert.equal(fs.readdirSync(path.join(t.dir, 'akislar')).length, MAX_RUNS, 'atılan çalıştırmaların klasörleri de silinir');
    assert.equal(fs.readFileSync(runs.at(-1).steps[0].file, 'utf8'), `Çıktı ${MAX_RUNS + 2}`);
  } finally {
    t.clean();
  }
});

test('depo: akışlar ve çalıştırmalar diske yazılır, yeniden açılınca yarım kalan "interrupted" görünür', async () => {
  const t = setup(base([step(), step({ name: 'Yaz' })]));
  try {
    const seen = [];
    t.store.onChange((s) => seen.push(s.flowRuns.length));
    const id = (await t.runner.start(t.flow.id)).run.id;
    assert.ok(seen.length > 0, 'her adım değişikliği açık sekmelere duyurulur');
    const again = new StateStore(path.join(t.dir, 'durum.json'));
    assert.deepEqual(again.flows(), [t.flow]);
    assert.deepEqual(again.flowRuns().map((r) => [r.id, r.status, r.steps[0].status]), [[id, 'interrupted', 'interrupted']]);
    // Süren akışın kaydı, durumun yeniden düzeltildiği yerde (eski tarayıcı listesini içe alma) bozulmaz
    t.store.importLocal({ projects: ['C:/baska'], collapsed: [] });
    assert.equal(t.run(id).status, 'running');
    t.store.deleteFlow(t.flow.id);
    assert.equal(t.store.flows().length, 0);
    assert.equal(t.run(id).status, 'running', 'akış silinse de süren çalıştırma kendi kopyasıyla sürer');
  } finally {
    t.clean();
  }
});
