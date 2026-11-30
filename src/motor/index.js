// Atölye yerel motoru (Store sürümü): Claude Agent SDK'nın yerine geçen, yerel dil modeliyle çalışan ajan döngüsü.
// Atölye'nin kullandığı arayüzü sağlar: query() akışı ve denetim çağrıları, listSessions / getSessionMessages /
// deleteSession / renameSession. Mesaj biçimleri Atölye arayüzünün okuduğu biçimdir (init, stream_event, assistant,
// user araç sonucu, result).
//
// Model bağlantısı oturumun ortamından gelir (Atölye'nin settings.js localEnv'i): ANTHROPIC_BASE_URL (model sunucusu ya
// da Atölye'nin OpenAI köprüsü) ve ANTHROPIC_AUTH_TOKEN. Motor genel bir istemcidir: kullanıcının Ayarlar > Yerel LLM'de
// kendisinin eklediği ya da içe aktardığı herhangi bir Anthropic Messages / OpenAI uyumlu sunucuya bağlanır. Hiçbir hizmet
// için hazır ayar, ad ya da giriş akışı içermez; abonelik giriş bilgilerini (ör. ~/.claude) okumaz. Yerel oturum işareti
// (ATOLYE_YEREL_OTURUM=1) olmadan oturum açılmaz: kullanıcının tanımladığı bir bağlantı olmadan hiçbir yere bağlanılmaz.
//
// Sağlamlık: ağ/sunucu hatalarında yeniden deneme, takılan isteğe zaman aşımı, bozuk ya da metne yazılmış araç
// çağrılarının onarımı, aynı çağrıyı tekrarlama koruması, çıktı sınırında devam, bağlam dolarken eski araç çıktılarını
// kısaltma ve sıkıştırma. Başarım: okuma araçları ve alt ajanlar aynı istekte birlikte (paralel) çalışır.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EDIT_TOOLS, isDangerous, pickShell, READ_ONLY_TOOLS, resolveIn, runTool, toolDefinitions } from './araclar.js';
import { loadAgents } from './ajanlar.js';
import { BackgroundShells } from './arkaplan.js';
import { detectContext } from './baglam.js';
import { loadHooks, runHooks } from './kancalar.js';
import { compactText, SessionFile, storeDir } from './kayit.js';
import { expandCommand, loadCommands } from './komutlar.js';
import { connectAll, mcpToolDefinitions, parseMcpToolName, RESOURCE_TOOLS } from './mcp.js';
import { AUTH_MODES, createMessage, parseCustomHeaders, retryable } from './model.js';
import { agFetch } from '../ag.js';
import { Checkpoints } from './noktalar.js';
import { extractTextToolCalls, normalizeCall } from './onarim.js';
import { atolyeDir, engineConfig, mcpServers, permissionRules, ruleMatches, shortSystemPrompt, systemPrompt } from './sistem.js';
import { searchConfig } from './web.js';

export { deleteSession, getSessionMessages, listSessions, renameSession } from './kayit.js';

const MAX_TOKENS = Number(process.env.ATOLYE_MOTOR_CIKTI) || 16_384;
const MAX_TURNS = 200;
const MAX_RETRIES = Number.isFinite(Number(process.env.ATOLYE_MOTOR_DENEME)) && process.env.ATOLYE_MOTOR_DENEME !== '' ? Number(process.env.ATOLYE_MOTOR_DENEME) : 3;
const PARALLEL = 4;
const ALL_SOURCES = ['user', 'project', 'local'];
const PATH_TOOLS = { Read: 'file_path', Write: 'file_path', Edit: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path', LS: 'path', Glob: 'path', Grep: 'path' };
// Kısa kipte (küçük pencereli modeller) verilen araçlar
const SHORT_TOOLS = new Set(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'LS', 'TodoWrite', 'AskUserQuestion', 'ExitPlanMode']);
const EFFORTS = ['low', 'medium', 'high'];
const THINK_BUDGET = { low: 2048, medium: 8192, high: 16_384 };
/** Atölye'nin düşünme seviyeleri (xhigh, max dahil) → yerel modellerin anladığı üç seviye */
const normalizeEffort = (e) => (EFFORTS.includes(e) ? e : e === 'xhigh' || e === 'max' ? 'high' : null);

export class NoLocalModelError extends Error {}
class LoopError extends Error {}

/** Oturumun model bağlantısı: kullanıcının Ayarlar > Yerel LLM'de tanımladığı bağlantı; yoksa hata */
export function connection(env) {
  if (env.ATOLYE_YEREL_OTURUM !== '1' || !env.ANTHROPIC_BASE_URL) {
    throw new NoLocalModelError('Model bağlantısı yok. Ayarlar > Yerel LLM bölümünden bir model bağlantısı ekleyin ya da içe aktarın.');
  }
  try { new URL(env.ANTHROPIC_BASE_URL); } catch { throw new NoLocalModelError(`Model adresi geçersiz: ${env.ANTHROPIC_BASE_URL}`); }
  return { baseUrl: env.ANTHROPIC_BASE_URL, token: env.ANTHROPIC_AUTH_TOKEN || env.ANTHROPIC_API_KEY || '' };
}

/** Bekleyen tüketiciye mesaj ileten basit kuyruk */
class Channel {
  constructor(onReturn) { this.items = []; this.waiter = null; this.done = false; this.error = null; this.onReturn = onReturn; }
  push(item) { if (this.done) return; this.items.push(item); this.#wake(); }
  end() { this.done = true; this.#wake(); }
  fail(err) { this.error = err; this.end(); }
  #wake() { const w = this.waiter; this.waiter = null; w?.(); }
  [Symbol.asyncIterator]() {
    return {
      next: async () => {
        for (;;) {
          if (this.items.length) return { value: this.items.shift(), done: false };
          if (this.done) { if (this.error) { const e = this.error; this.error = null; throw e; } return { value: undefined, done: true }; }
          await new Promise((r) => (this.waiter = r));
        }
      },
      return: async () => { this.onReturn?.(); this.end(); return { value: undefined, done: true }; },
    };
  }
}

const textOf = (content) => (typeof content === 'string' ? content : (content || []).filter((b) => b?.type === 'text').map((b) => b.text).join(''));
const asBlocks = (content) => (typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : []);
const abortError = () => Object.assign(new Error('durduruldu'), { name: 'AbortError' });
const reminder = (text) => ({ type: 'text', text: `<system-reminder>${text}</system-reminder>` });
/**
 * Kayıttan sürdürülen konuşmanın eski turlarındaki düşünme blokları çıkarılır: imzalı düşünme yalnızca onu üreten
 * sağlayıcıda geçerlidir; oturum başka bir modelle sürdürülürse (ör. Claude gateway'inden yerel modele) istek reddedilir.
 * Önceki turların düşünmesi modele zaten gerekmez (Anthropic de eski turlardakini yok sayar).
 */
function withoutThinking(messages) {
  return messages.map((m) => {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) return m;
    const content = m.content.filter((b) => b?.type !== 'thinking' && b?.type !== 'redacted_thinking');
    if (content.length === m.content.length) return m;
    return { ...m, content: content.length ? content : [{ type: 'text', text: '…' }] };
  });
}
const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(abortError()); return; }
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); reject(abortError()); }, { once: true });
});

/** Kullanıcı tarafına ekler; art arda iki kullanıcı mesajı birleştirilir (API sırayı ister) */
function pushUser(messages, content) {
  const last = messages[messages.length - 1];
  if (last?.role === 'user') last.content = [...asBlocks(last.content), ...asBlocks(content)];
  else messages.push({ role: 'user', content: asBlocks(content) });
}

/** Araç sonucuna metin ekler (sonuç düz metin ya da blok dizisi olabilir) */
const appendText = (content, text) => (Array.isArray(content) ? [...content, { type: 'text', text }] : `${content}${text}`);

/** En çok `limit` işi aynı anda çalıştırır, sonuçları sırayla döndürür */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; out[i] = await fn(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Kabaca token sayısı (sunucu kullanım bilgisi göndermezse): metin ~3.5 karakter/token, resim ~1600 token */
export function estimateTokens(messages) {
  let chars = 0;
  let images = 0;
  const visit = (c) => {
    if (typeof c === 'string') { chars += c.length; return; }
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (!b) continue;
      if (b.type === 'image') images++;
      else if (b.type === 'text') chars += (b.text || '').length;
      else if (b.type === 'thinking') chars += (b.thinking || '').length;
      else if (b.type === 'tool_use') chars += JSON.stringify(b.input || {}).length + 30;
      else if (b.type === 'tool_result') visit(b.content);
    }
  };
  for (const m of messages) visit(m.content);
  return Math.ceil(chars / 3.5) + images * 1600;
}

const TRIM_MARK = '[eski araç çıktısı kısaltıldı';
/**
 * Bağlam dolmaya başlarken son mesajlar dışındaki uzun araç çıktılarını ve resimleri kısaltır (yalnızca modele giden
 * konuşmada; kayıt dosyası tam kalır). Sıkıştırmadan önceki ucuz adımdır.
 */
export function trimOldToolResults(messages, keepLast = 6) {
  let changed = 0;
  const shorten = (s) => (s.length > 2000 && !s.includes(TRIM_MARK) ? `${s.slice(0, 800)}\n… ${TRIM_MARK}: ${s.length} karakter]` : s);
  for (let i = 0; i < messages.length - keepLast; i++) {
    const m = messages[i];
    if (!Array.isArray(m.content)) continue;
    m.content = m.content.map((b) => {
      if (b?.type === 'image') { changed++; return { type: 'text', text: '[eski resim kaldırıldı]' }; }
      if (b?.type !== 'tool_result') return b;
      if (typeof b.content === 'string') { const s = shorten(b.content); if (s !== b.content) changed++; return { ...b, content: s }; }
      if (Array.isArray(b.content)) {
        const c = b.content.map((x) => {
          if (x?.type === 'image') { changed++; return { type: 'text', text: '[eski resim kaldırıldı]' }; }
          if (x?.type === 'text') { const s = shorten(x.text || ''); if (s !== x.text) changed++; return { ...x, text: s }; }
          return x;
        });
        return { ...b, content: c };
      }
      return b;
    });
  }
  return changed;
}

function taskTool(agents) {
  const list = [...agents.values()].map((a) => `- ${a.name}: ${a.description || '(açıklama yok)'}`).join('\n');
  return {
    name: 'Task',
    description: 'Bir alt görevi ayrı bir alt ajana verir: alt ajan kendi konuşmasıyla araçları kullanır ve bitince rapor döner. Geniş arama, çok dosya okuma ya da bağımsız bir işi ana konuşmayı doldurmadan yaptırmak için kullan; birbirinden bağımsız birkaç Task aynı mesajda verilirse aynı anda çalışır. prompt: görevin eksiksiz tarifi (alt ajan bu konuşmayı görmez); description: 3-5 kelimelik özet.'
      + (list ? ` subagent_type ile özel ajan seçilebilir:\n${list}` : ''),
    input_schema: { type: 'object', properties: { description: { type: 'string' }, prompt: { type: 'string' }, subagent_type: { type: 'string' } }, required: ['description', 'prompt'] },
  };
}

const ASK_TOOL = {
  name: 'AskUserQuestion',
  description: 'Kullanıcıya seçenekli soru sorar ve yanıtını bekler. Her soru: question, header (kısa etiket), options [{ label, description }], multiSelect.',
  input_schema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        items: {
          type: 'object',
          properties: { question: { type: 'string' }, header: { type: 'string' }, multiSelect: { type: 'boolean' }, options: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, description: { type: 'string' } }, required: ['label'] } } },
          required: ['question', 'options'],
        },
      },
    },
    required: ['questions'],
  },
};
const PLAN_TOOL = {
  name: 'ExitPlanMode',
  description: 'Plan kipinde hazırladığın planı (Markdown) kullanıcının onayına sunar. Onaylanırsa uygulamaya geçebilirsin.',
  input_schema: { type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'] },
};
const MEMORY_TOOL = {
  name: 'SaveMemory',
  description: 'Kullanıcının bütün oturumlarda hatırlanmasını istediği kalıcı bir bilgiyi ya da tercihi kaydeder (~/.atolye/AGENTS.md). Yalnızca kullanıcı açıkça "hatırla", "bundan sonra hep…" gibi bir şey istediğinde kullan. fact: tek cümle.',
  input_schema: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] },
};
const SUBAGENT_NOTE = '# Alt ajan\nSen ana ajanın verdiği tek bir görevi yapan bir alt ajansın. Kullanıcı ara adımlarını görmez ve sana soru soramazsın. Görevi araçlarla bitir, sonra ana ajana bulduklarını ve yaptıklarını eksiksiz ama kısa bir raporla yaz (dosya yolları, önemli sonuçlar, yapılamayanlar).';

class Query {
  constructor(prompt, options = {}) {
    this.options = options;
    this.env = { ...process.env, ...(options.env || {}) };
    try { Object.assign(this.env, JSON.parse(options.extraArgs?.settings || '{}').env || {}); } catch { /* geçersiz ayar yok sayılır */ }
    this.cwd = options.cwd || process.cwd();
    this.roots = [this.cwd, ...(Array.isArray(options.additionalDirectories) ? options.additionalDirectories : [])].map((d) => path.resolve(d));
    this.sessionId = options.resume || crypto.randomUUID();
    this.model = options.model || this.env.ANTHROPIC_MODEL || '';
    this.defaultModel = this.model;
    this.mode = options.permissionMode || 'default';
    this.sources = Array.isArray(options.settingSources) ? options.settingSources : ALL_SOURCES;
    this.noTools = Array.isArray(options.tools) && options.tools.length === 0;
    this.maxTurns = Number(options.maxTurns) || MAX_TURNS;
    this.persist = options.persistSession !== false;
    this.shell = pickShell(this.env);
    this.shells = new BackgroundShells({ onChange: () => this.#emitTasks() });
    this.subagents = new Map(); // süren alt ajanlar: tool_use kimliği → { description, subagent_type }
    this.config = engineConfig(this.env);
    this.toolCtx = { cwd: this.cwd, env: this.env, shell: this.shell, todos: [], shells: this.shells, search: searchConfig(this.env), checks: this.config.checks };
    this.hooks = this.noTools ? {} : loadHooks(this.env);
    this.agents = this.noTools ? new Map() : loadAgents(this.cwd, this.env);
    this.commands = this.noTools ? new Map() : loadCommands(this.cwd, this.env);
    this.effort = normalizeEffort(options.effort);
    this.effortOff = false; // sunucu düşünme ayarını reddettiyse bu oturumda bir daha gönderilmez
    this.authMode = 'both'; // anahtar başlığı; sunucu 401 dönerse tek başlık denenir (bkz. model.js authHeaders)
    this.ids = []; // this.messages ile hizalı kayıt kimlikleri (geri sarma için)
    this.turnStarts = new Map(); // tur başındaki kayıt kimliği → o turun geri alma noktası
    this.checkpoints = new Checkpoints(this.persist ? path.join(storeDir(), `${this.sessionId}.noktalar`) : null);
    this.pendingNotes = []; // bir sonraki kullanıcı mesajına eklenecek notlar (ör. /geri-al)
    this.messages = [];
    this.mcp = [];
    this.usage = { inputTokens: 0, outputTokens: 0 };
    this.lastInput = 0;
    this.closed = false;
    this.turn = null; // { ac: AbortController, interrupted }
    this.closeWaiters = [];
    this.out = new Channel(() => this.close());
    this.run(prompt).catch((err) => this.out.fail(err)).finally(() => { this.#shutdown(); this.out.end(); });
  }

  [Symbol.asyncIterator]() { return this.out[Symbol.asyncIterator](); }

  #emit(msg) { this.out.push({ ...msg, session_id: this.sessionId, uuid: msg.uuid || crypto.randomUUID() }); }

  /** Bağlam penceresi: elle verilen (ortam ya da motor.json) > sunucudan öğrenilen > varsayılan */
  get contextLimit() { return this.config.context || this.detectedContext || 128_000; }
  /** Kısa kip: küçük modeller için kısa yönerge ve az araç (motor.json kisaKip; otomatik: pencere ≤ 24k) */
  get shortMode() { return this.config.shortMode === true || (this.config.shortMode === 'auto' && this.contextLimit <= 24_576); }
  /** Yanıt sınırı: küçük pencerede pencerenin dörtte birini geçmez (yoksa istek sığmaz) */
  get maxOutput() { return Math.min(MAX_TOKENS, Math.max(1024, Math.floor(this.contextLimit / 4))); }

  async run(prompt) {
    this.conn = connection(this.env);
    if (this.persist) {
      this.file = new SessionFile(this.sessionId, { cwd: this.cwd });
      if (this.options.resume && this.file.exists()) { this.messages = withoutThinking(this.file.conversation()); this.ids = this.file.ids; }
    }
    if (!this.noTools) {
      // Bağlantı sunucuları ve bağlam penceresi aynı anda (açılış beklemesi kısalsın)
      const servers = mcpServers(this.cwd, this.sources, this.env);
      const [clients, ctx] = await Promise.all([
        connectAll(servers, { cwd: this.cwd, baseEnv: this.env }),
        detectContext({ url: this.env.ATOLYE_YEREL_ADRES || this.conn.baseUrl, model: this.model, env: this.env, manualContext: this.config.context }).catch(() => 0),
      ]);
      this.mcp = clients;
      this.detectedContext = ctx;
    }
    if (this.closed) return;
    this.rules = permissionRules(this.cwd, this.sources, this.env);
    this.#emit({
      type: 'system', subtype: 'init', cwd: this.cwd, model: this.model, permissionMode: this.mode,
      tools: this.#tools().map((t) => t.name), mcp_servers: this.mcp.map((c) => ({ name: c.name, status: c.status === 'connected' ? 'connected' : 'failed' })),
      slash_commands: ['compact', 'geri-al', 'geri-sar', ...this.commands.keys()], agents: [...this.agents.keys()], apiKeySource: 'none', output_style: 'default',
    });
    if (this.shortMode && this.config.shortMode === 'auto') {
      this.#emit({ type: 'system', subtype: 'local_command_output', content: `Not: bağlam penceresi küçük (${this.contextLimit} token) olduğu için kısa kip açık: yönerge kısaltıldı, yalnızca temel araçlar verildi. Kapatmak için ~/.atolye/motor.json içine "kisaKip": false yazın.` });
    }
    if (this.detectedContext && this.detectedContext < 16_384) {
      this.#emit({ type: 'system', subtype: 'local_command_output', content: `Uyarı: model sunucusu bu modelde yalnızca ${this.detectedContext} token bağlam kullanıyor. Araç tanımları ve yönergeler buna zor sığar; model konuşmanın başını unutabilir. Ollama kullanıyorsanız bağlamı büyütün (ör. OLLAMA_CONTEXT_LENGTH=32768 ortam değişkeni ya da modelde num_ctx).` });
    }
    const input = typeof prompt === 'string'
      ? [{ type: 'user', message: { role: 'user', content: prompt } }][Symbol.iterator]()
      : prompt[Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([input.next(), new Promise((r) => this.closeWaiters.push(() => r({ done: true })))]);
      if (next.done || this.closed) break;
      if (next.value?.type !== 'user') continue;
      await this.#userTurn(next.value);
      if (this.closed) break;
    }
  }

  #tools() {
    if (this.noTools) return [];
    const all = [
      ...toolDefinitions(this.shell, { search: Boolean(this.toolCtx.search) }), taskTool(this.agents), ASK_TOOL, MEMORY_TOOL,
      ...(this.mode === 'plan' ? [PLAN_TOOL] : []),
      ...(this.mcp.some((c) => c.hasResources) ? RESOURCE_TOOLS : []),
      ...mcpToolDefinitions(this.mcp),
    ];
    if (!this.shortMode) return all;
    // Kısa kip: temel araçlar ve bağlantı araçları; açıklamalar ilk cümleye kısaltılır (her istekte token tasarrufu)
    const first = (d) => { const s = String(d || ''); const i = s.search(/\.\s/); return i > 0 ? s.slice(0, i + 1) : s.slice(0, 200); };
    return all.filter((t) => SHORT_TOOLS.has(t.name) || t.name.startsWith('mcp__')).map((t) => ({ ...t, description: first(t.description) }));
  }

  /** Alt ajanın araçları: alt ajan açamaz, kullanıcıya soru soramaz, plan sunamaz, hafızaya yazamaz */
  #subagentTools() { return this.#tools().filter((t) => !['Task', 'AskUserQuestion', 'ExitPlanMode', 'SaveMemory'].includes(t.name)); }

  #record(type, message, parent = null, uuid = crypto.randomUUID()) {
    this.file?.appendMessage({ type, uuid, message, parent_tool_use_id: parent });
    // Ana konuşmada kimlikler this.messages ile hizalı tutulur (birleşen kullanıcı mesajı son girdiye eklenir)
    if (!parent) { if (this.ids.length < this.messages.length) this.ids.push([uuid]); else this.ids[this.ids.length - 1]?.push(uuid); }
    return uuid;
  }

  #hookOpts() { return { cwd: this.cwd, env: this.env, shell: this.shell, signal: this.turn?.ac.signal }; }

  /** Arka plandaki komutlar ve alt ajanlar (Atölye'nin "arka planda" göstergesi) */
  #emitTasks() {
    if (this.closed) return;
    const tasks = [
      ...this.shells.running(),
      ...[...this.subagents].map(([id, a]) => ({ task_id: id, task_type: 'local_agent', subagent_type: a.subagent_type, description: a.description })),
    ];
    this.#emit({ type: 'system', subtype: 'background_tasks_changed', tasks });
  }

  async #userTurn(userMsg) {
    const started = Date.now();
    let content = userMsg.message?.content ?? '';
    const text = textOf(content).trim();
    this.turn = { ac: new AbortController(), interrupted: false };
    this.#emit({ type: 'system', subtype: 'session_state_changed', state: 'running' });
    try {
      if (/^\/compact(\s|$)/.test(text)) {
        await this.#compact('manual', text.slice(8).trim());
        this.#result({ started, turns: 0, text: '' });
        return;
      }
      if (/^\/geri-(al|sar)(\s|$)/.test(text)) {
        const out = text.startsWith('/geri-sar') ? this.#rewind() : this.#undo();
        this.#emit({ type: 'system', subtype: 'local_command_output', content: out });
        this.#result({ started, turns: 0, text: out });
        return;
      }
      // Kullanıcının kendi komutu: "/ad argümanlar" → komut dosyasındaki istem (görüntüde komut adı kalır)
      const cmd = expandCommand(text, this.commands);
      if (cmd) {
        const images = asBlocks(content).filter((b) => b.type !== 'text');
        content = [...images, { type: 'text', text: `<command-name>/${cmd.name}</command-name><command-args>${cmd.args}</command-args>\n${cmd.text}` }];
      }
      const hook = await runHooks(this.hooks, 'UserPromptSubmit', { session_id: this.sessionId, cwd: this.cwd, prompt: text }, this.#hookOpts());
      if (hook.block) { this.#result({ started, error: new Error(`Mesaj bir kanca tarafından engellendi: ${hook.reason}`) }); return; }
      const notes = [this.shells.takeNotes(), ...this.pendingNotes.splice(0), hook.context ? `<system-reminder>${hook.context}</system-reminder>` : ''].filter(Boolean);
      if (notes.length) content = [...asBlocks(content), { type: 'text', text: notes.join('\n') }];
      this.checkpoints.begin();
      // Her tur ayrı bir kullanıcı mesajıyla başlasın (geri sarma tam o noktadan kesebilsin): önceki tur yanıtsız kaldıysa
      // ya da konuşma özetle başlıyorsa araya kısa bir yanıt konur
      if (this.messages[this.messages.length - 1]?.role === 'user') {
        const summaryOnly = this.messages.length === 1 && !this.ids[0]?.length;
        const filler = { role: 'assistant', content: [{ type: 'text', text: summaryOnly ? 'Özetten devam ediyorum.' : '(Önceki tur yarıda kaldı.)' }] };
        this.messages.push(filler);
        this.#record('assistant', filler);
      }
      pushUser(this.messages, content);
      const startId = this.#record('user', { role: 'user', content });
      this.turnStarts.set(startId, this.checkpoints.current);
      let r = await this.#agentLoop({ messages: this.messages, compact: true });
      // Stop kancaları: tur bitti ama kanca (ör. testler) devam istedi → geri bildirimle sürer (en çok 3 kez)
      for (let i = 0; i < 3 && !r.subtype && this.hooks.Stop?.length; i++) {
        const stop = await runHooks(this.hooks, 'Stop', { session_id: this.sessionId, cwd: this.cwd }, this.#hookOpts());
        if (!stop.block) break;
        const fb = [reminder(`Tur bitti ama bir Stop kancası devam etmeni istedi:\n${stop.reason}`)];
        pushUser(this.messages, fb);
        this.#record('user', { role: 'user', content: fb });
        const r2 = await this.#agentLoop({ messages: this.messages, compact: true });
        r = { turns: r.turns + r2.turns, text: r2.text || r.text, subtype: r2.subtype };
      }
      this.#result({ started, turns: r.turns, text: r.text, subtype: r.subtype });
    } catch (err) {
      if (this.turn.interrupted || err?.name === 'AbortError') this.#result({ started, interrupted: true });
      else this.#result({ started, error: err });
    } finally {
      this.turn = null;
      this.#emit({ type: 'system', subtype: 'session_state_changed', state: 'idle' });
    }
  }

  /**
   * Ajan döngüsü: model → araç çağrıları → sonuçlar → model…, araç çağrısı kalmayınca biter. Ana oturum (parent: null)
   * ve alt ajan (parent: Task çağrısının kimliği) aynı döngüyü kullanır; alt ajanın mesajları parent_tool_use_id taşır.
   */
  async #agentLoop({ messages, parent = null, system, tools, maxTurns = this.maxTurns, compact = false, model }) {
    let turns = 0;
    let lastText = '';
    let continuations = 0;
    const recent = []; // döngü koruması için son çağrıların imzaları
    for (;;) {
      if (turns >= maxTurns) return { turns, text: lastText, subtype: 'error_max_turns' };
      turns++;
      if (!parent) {
        if (this.#contextTokens(messages) > this.contextLimit * 0.5) trimOldToolResults(messages);
        if (compact && this.#contextTokens(messages) > this.contextLimit * 0.8 && this.messages.length > 2) { await this.#compact('auto'); messages = this.messages; }
      }
      const assistant = await this.#callModel({ messages, parent, system, tools: tools ?? this.#tools(), model });
      if (this.turn.interrupted) throw abortError();
      if (!assistant.content.length) return { turns, text: lastText }; // boş yanıt: konuşmaya boş mesaj eklenmez
      messages.push({ role: 'assistant', content: assistant.content });
      this.#record('assistant', { role: 'assistant', content: assistant.content, id: assistant.id, model: assistant.model }, parent);
      const t = textOf(assistant.content);
      if (t) lastText = t;
      const calls = assistant.content.filter((b) => b.type === 'tool_use');
      if (!calls.length || this.noTools) {
        // Çıktı sınırında kesilen yanıt: model kaldığı yerden devam eder (en çok 3 kez)
        if (assistant.stop_reason === 'max_tokens' && !this.noTools && continuations++ < 3) {
          const note = [reminder('Çıktı sınırına ulaşıldı. Kaldığın yerden, tekrar etmeden devam et.')];
          pushUser(messages, note);
          this.#record('user', { role: 'user', content: note }, parent);
          continue;
        }
        return { turns, text: lastText };
      }
      const { results, stop } = await this.#executeCalls(calls, parent, recent, assistant.stop_reason === 'max_tokens');
      const notes = parent ? '' : this.shells.takeNotes();
      const content = notes ? [...results, { type: 'text', text: notes }] : results;
      pushUser(messages, content);
      const uuid = this.#record('user', { role: 'user', content }, parent);
      this.#emit({ type: 'user', uuid, message: { role: 'user', content: results }, parent_tool_use_id: parent });
      if (stop === 'loop') throw new LoopError('Model aynı adımı tekrarlayıp duruyor; tur durduruldu. İsteği farklı anlatmayı ya da başka bir model seçmeyi deneyin.');
      if (stop || this.turn.interrupted) throw abortError();
    }
  }

  /** Okuma araçları (çalışma alanı içinde) ve alt ajanlar aynı anda çalışabilir; onay isteyenler sırayla */
  #parallelSafe(call) {
    return call.name === 'Task' || (READ_ONLY_TOOLS.has(call.name) && !this.#outside(call.name, call.input));
  }

  async #executeCalls(calls, parent, recent, truncated) {
    const results = new Array(calls.length);
    let stop = false;
    for (let i = 0; i < calls.length;) {
      if (stop || this.turn.interrupted) {
        results[i] = { content: 'Kullanıcı durdurdu.', is_error: true };
        i++;
        continue;
      }
      let j = i + 1;
      if (this.#parallelSafe(calls[i])) while (j < calls.length && this.#parallelSafe(calls[j])) j++;
      const group = calls.slice(i, j);
      const out = group.length > 1
        ? await mapLimit(group, PARALLEL, (c) => this.#guardedCall(c, parent, recent, truncated))
        : [await this.#guardedCall(group[0], parent, recent, truncated)];
      out.forEach((r, k) => {
        results[i + k] = r;
        if (r.interrupt) stop = true;
        if (r.loop) stop = 'loop';
      });
      i = j;
    }
    return {
      stop,
      results: results.map((r, k) => ({ type: 'tool_result', tool_use_id: calls[k].id, content: r.content, ...(r.is_error ? { is_error: true } : {}) })),
    };
  }

  /** Döngü koruması ve kesik girdi denetimiyle araç çağrısı */
  async #guardedCall(call, parent, recent, truncated) {
    const sig = `${call.name}:${JSON.stringify(call.input ?? {})}`;
    recent.push(sig);
    let same = 0;
    for (let k = recent.length - 1; k >= 0 && recent[k] === sig; k--) same++;
    if (same >= 6) return { content: 'Aynı çağrı çok kez tekrarlandı; tur durduruluyor.', is_error: true, loop: true };
    if (same >= 3) return { content: `Bu aracı aynı girdiyle üst üste ${same}. kez çağırdın; sonuç değişmeyecek. Farklı bir yol dene ya da kullanıcıya durumu yaz.`, is_error: true };
    if (call.input?.__bozuk_girdi !== undefined) {
      return truncated
        ? { content: 'Araç girdisi çıktı sınırında kesildi. Daha küçük parçalarla yaz (ör. önce Write ile kısa bir iskelet, sonra Edit ile bölüm bölüm).', is_error: true }
        : { content: 'Araç girdisi geçerli JSON değil; çağrıyı düzeltip yeniden deneyin.', is_error: true };
    }
    return this.#runCall(call, parent);
  }

  /** Task aracı: görevi kendi konuşmasıyla çalışan bir alt ajana verir, son yanıtını sonuç olarak döndürür */
  async #runSubagent(call, input) {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) return { content: 'Task için prompt gerekli.', is_error: true };
    const type = String(input.subagent_type || 'general-purpose');
    const agent = this.agents.get(type);
    if (!agent && type !== 'general-purpose') {
      return { content: `Böyle bir alt ajan yok: ${type}. Kullanılabilenler: general-purpose${this.agents.size ? `, ${[...this.agents.keys()].join(', ')}` : ''}.`, is_error: true };
    }
    let tools = this.#subagentTools();
    const matches = (t, x) => t.name === x || (x.endsWith('*') && t.name.startsWith(x.slice(0, -1))) || t.name.startsWith(`mcp__${x}__`);
    if (agent?.tools) tools = tools.filter((t) => agent.tools.some((x) => matches(t, x)));
    if (agent?.disallowedTools?.length) tools = tools.filter((t) => !agent.disallowedTools.some((x) => matches(t, x)));
    const system = [this.#systemPrompt(), agent ? `# Alt ajan: ${agent.name}\n${agent.prompt}` : '', SUBAGENT_NOTE].filter(Boolean).join('\n\n');
    this.subagents.set(call.id, { description: String(input.description || 'Alt görev').slice(0, 200), subagent_type: type });
    this.#emitTasks();
    try {
      const r = await this.#agentLoop({ messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }], parent: call.id, system, tools, maxTurns: agent?.maxTurns || 100, model: this.#agentModel(agent?.model) });
      const text = r.text.trim() || 'Alt ajan bir rapor yazmadı.';
      return { content: r.subtype === 'error_max_turns' ? `${text}\n\n(Alt ajan tur sınırına ulaştı.)` : text };
    } catch (err) {
      if (err?.name === 'AbortError' || this.turn?.interrupted) throw err;
      return { content: `Alt ajan tamamlanamadı: ${err?.message || err}`, is_error: true };
    } finally {
      this.subagents.delete(call.id);
      this.#emitTasks();
    }
  }

  /** Alt ajan modeli: "kucuk"/"small"/"fast"/"haiku" → motor.json'daki küçük model; boş → oturumun modeli */
  #agentModel(name) {
    if (!name) return undefined;
    if (/^(kucuk|küçük|small|fast|haiku)$/i.test(name)) return this.config.smallModel || undefined;
    return name;
  }

  #systemPrompt() {
    const append = typeof this.options.systemPrompt === 'string' ? this.options.systemPrompt : this.options.systemPrompt?.append;
    if (this.shortMode) return shortSystemPrompt({ cwd: this.cwd, shell: this.shell, append, env: this.env });
    return systemPrompt({
      cwd: this.cwd, shell: this.shell, sources: this.sources, extraDirs: this.options.additionalDirectories || [], planMode: this.mode === 'plan',
      append: typeof this.options.systemPrompt === 'string' ? this.options.systemPrompt : this.options.systemPrompt?.append, env: this.env,
    });
  }

  #contextTokens(messages) { return Math.max(this.lastInput, estimateTokens(messages)); }

  async #callModel({ tools = this.#tools(), system, messages = this.messages, parent = null, emit = true, model } = {}) {
    const stream = emit && !parent;
    const body = {
      model: model || this.model,
      max_tokens: this.maxOutput,
      system: system ?? (this.noTools && !this.options.systemPrompt ? undefined : this.#systemPrompt()),
      messages,
      ...(tools.length ? { tools } : {}),
    };
    // Düşünme seviyesi: OpenAI uyumlu sunucuya (köprü üzerinden) reasoning_effort, Anthropic uyumluya thinking bütçesi
    const effort = emit && !this.effortOff ? this.effort : null;
    if (effort) {
      if (this.env.ATOLYE_YEREL_TUR === 'openai') body.reasoning_effort = effort;
      else {
        body.thinking = { type: 'enabled', budget_tokens: Math.min(THINK_BUDGET[effort], Math.floor(this.contextLimit / 4)) };
        body.max_tokens = Math.max(body.max_tokens, body.thinking.budget_tokens + 1024);
      }
    }
    const known = new Set(tools.map((t) => t.name));
    for (let attempt = 1; ; attempt++) {
      const id = `msg_${crypto.randomUUID().replace(/-/g, '')}`;
      let msgId = id;
      let streamed = false;
      try {
        const message = await createMessage({
          baseUrl: this.conn.baseUrl, token: this.conn.token, body, signal: this.turn?.ac.signal, auth: this.authMode,
          // Gateway'in ek başlıkları ve bekleme süresi (Claude ayarlarındaki ANTHROPIC_CUSTOM_HEADERS / API_TIMEOUT_MS)
          headers: parseCustomHeaders(this.env.ATOLYE_MOTOR_BASLIKLAR),
          // Şirket proxy'si (Atölye'nin ayarı ya da HTTPS_PROXY); NO_PROXY'deki yerel sunuculara doğrudan
          fetchImpl: (u, o) => agFetch(u, o, this.env),
          ...(Number(this.env.ATOLYE_MOTOR_BEKLEME) > 0 ? { idleMs: Number(this.env.ATOLYE_MOTOR_BEKLEME) } : {}),
          onEvent: (ev) => {
            if (ev.type === 'content_block_delta') streamed = true;
            if (!stream || !this.options.includePartialMessages) return;
            if (ev.type === 'message_start') { msgId = ev.message?.id || id; ev = { ...ev, message: { ...ev.message, id: msgId } }; }
            this.#emit({ type: 'stream_event', event: ev, parent_tool_use_id: null });
          },
        });
        return this.#finishMessage(message, { msgId, stream, parent, emit, known, model: body.model });
      } catch (err) {
        if (err?.name === 'AbortError' || this.turn?.interrupted) throw err;
        // Kimlik reddedildi: anahtarı tek başlıkla dene (x-api-key, sonra Bearer); hiçbiri olmazsa hata kullanıcıya gider
        if (err?.status === 401 && this.conn.token && !streamed) {
          const next = AUTH_MODES[AUTH_MODES.indexOf(this.authMode) + 1];
          if (next) { this.authMode = next; continue; }
          this.authMode = 'both';
        }
        // Sunucu düşünme ayarını tanımıyorsa ayarsız yeniden dene ve bu oturumda bir daha gönderme
        if ((body.thinking || body.reasoning_effort) && err?.status >= 400 && err?.status < 500 && err.status !== 401 && !streamed) {
          delete body.thinking;
          delete body.reasoning_effort;
          body.max_tokens = this.maxOutput;
          this.effortOff = true;
          continue;
        }
        // Yeniden deneme: yalnızca henüz metin akmadıysa (yarım yanıt arayüzde iki kez görünmesin)
        if (retryable(err) && !streamed && attempt <= MAX_RETRIES) {
          const delay = err.retryAfter ?? Math.round(Math.min(30_000, 1000 * 2 ** (attempt - 1)) * (1 + Math.random() * 0.2));
          if (emit) this.#emit({ type: 'system', subtype: 'api_retry', attempt, max_retries: MAX_RETRIES, retry_delay_ms: delay, error_status: err.status ?? null, error: String(err.message || err) });
          await sleep(delay, this.turn?.ac.signal);
          continue;
        }
        const code = err?.cause?.code;
        throw code ? Object.assign(new Error(`Model sunucusuna bağlanılamadı (${code}): ${this.conn.baseUrl}`), { cause: err }) : err;
      }
    }
  }

  /** Yanıtı düzeltir (araç adı/alanları, metne yazılmış çağrılar), kullanım bilgisini işler ve arayüze verir */
  #finishMessage(message, { msgId, stream, parent, emit, known, model }) {
    let content = (message.content || []).filter((b) => b.type !== 'text' || b.text);
    content = content.map((b) => {
      if (b.type !== 'tool_use') return b;
      const n = normalizeCall(b.name, b.input, known);
      return n.fixed ? { ...b, name: n.name, input: n.input } : b;
    });
    let stopReason = message.stop_reason;
    if (known.size && !content.some((b) => b.type === 'tool_use')) {
      const text = textOf(content);
      const ex = text ? extractTextToolCalls(text, known) : { calls: [] };
      if (ex.calls.length) {
        content = [...content.filter((b) => b.type !== 'text'), ...(ex.text ? [{ type: 'text', text: ex.text }] : []), ...ex.calls];
        stopReason = 'tool_use';
      }
    }
    const out = { ...message, id: stream ? msgId : (message.id || msgId), content, stop_reason: stopReason, model: message.model || model };
    const u = message.usage || {};
    this.usage.inputTokens += u.input_tokens || 0;
    this.usage.outputTokens += u.output_tokens || 0;
    // ana konuşmanın bağlam doluluğu (sunucu bildirmezse tahmin, bkz. #contextTokens)
    if (!parent && emit) this.lastInput = u.input_tokens ? u.input_tokens + (u.output_tokens || 0) : 0;
    if (emit) this.#emit({ type: 'assistant', message: out, parent_tool_use_id: parent });
    return out;
  }

  /** Çalışma alanının (cwd ve ek klasörler) dışındaki ilk yol; hepsi içerideyse null */
  #outside(name, input) {
    const field = PATH_TOOLS[name];
    if (!field) return null;
    const p = input?.[field];
    if (!p && field === 'path') return null; // varsayılan: çalışma klasörü
    if (!p) return null;
    const abs = resolveIn(this.cwd, p);
    const inside = this.roots.some((r) => { const rel = path.relative(r, abs); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); });
    return inside ? null : abs;
  }

  /** Tek araç çağrısı: izin, kancalar, geri alma noktası, çalıştırma ve sonuç */
  async #runCall(call, parent = null) {
    const name = call.name;
    let input = call.input && typeof call.input === 'object' ? call.input : {};
    const verdict = await this.#permission(name, input, call.id);
    if (verdict.behavior !== 'allow') return { content: verdict.message || 'Kullanıcı bu işleme izin vermedi.', is_error: true, interrupt: verdict.interrupt };
    input = verdict.updatedInput || input;
    if (name === 'AskUserQuestion') {
      const answers = input.answers || {};
      const lines = Object.entries(answers).map(([q, a]) => `- ${q}: ${a}`);
      return { content: lines.length ? `Kullanıcının yanıtları:\n${lines.join('\n')}` : 'Kullanıcı yanıt vermedi.' };
    }
    if (name === 'ExitPlanMode') return { content: 'Kullanıcı planı onayladı. Artık uygulamaya geçebilirsin.' };
    if (name === 'Task') return parent ? { content: 'Alt ajan başka alt ajan açamaz.', is_error: true } : this.#runSubagent(call, input);
    const pre = await runHooks(this.hooks, 'PreToolUse', { session_id: this.sessionId, cwd: this.cwd, tool_name: name, tool_input: input }, this.#hookOpts());
    if (pre.block) return { content: `Bir kanca bu işlemi engelledi: ${pre.reason}`, is_error: true };
    let warn = '';
    if (EDIT_TOOLS.has(name) && input.file_path && !this.checkpoints.before(resolveIn(this.cwd, input.file_path))) warn = '\n(Not: dosya çok büyük olduğu için /geri-al ile geri alınamaz.)';
    let r;
    if (name === 'SaveMemory') r = this.#saveMemory(input);
    else if (name === 'ListMcpResources' || name === 'ReadMcpResource') r = await this.#resources(name, input);
    else {
      const mcp = parseMcpToolName(name);
      if (mcp) {
        const client = this.mcp.find((c) => c.name === mcp.server && c.status === 'connected');
        r = client ? await client.call(mcp.tool, input) : { content: `Bağlantı sunucusu çalışmıyor: ${mcp.server}`, is_error: true };
      } else {
        r = await runTool(name, input, { ...this.toolCtx, signal: this.turn?.ac.signal });
        if (name === 'TodoWrite') this.toolCtx.todos = input.todos || [];
      }
    }
    if (warn && !r.is_error) r = { ...r, content: appendText(r.content, warn) };
    if (this.hooks.PostToolUse?.length) {
      const resp = typeof r.content === 'string' ? r.content : textOf(r.content);
      const post = await runHooks(this.hooks, 'PostToolUse', { session_id: this.sessionId, cwd: this.cwd, tool_name: name, tool_input: input, tool_response: resp.slice(0, 20_000) }, this.#hookOpts());
      if (post.block) r = { ...r, content: appendText(r.content, `\n\n[Kanca geri bildirimi]\n${post.reason}`) };
    }
    return r;
  }

  async #resources(name, { server, uri }) {
    const clients = this.mcp.filter((c) => c.hasResources && (!server || c.name === server));
    if (!clients.length) return { content: server ? `Kaynak sunan böyle bir bağlantı yok: ${server}` : 'Kaynak sunan bağlantı yok.', is_error: true };
    try {
      if (name === 'ReadMcpResource') return { content: (await clients[0].readResource(String(uri))) || '(boş)' };
      const rows = [];
      for (const c of clients) for (const r of await c.listResources()) rows.push(`- [${c.name}] ${r.uri}${r.name ? ` — ${r.name}` : ''}${r.description ? `: ${r.description}` : ''}`);
      return { content: rows.length ? rows.join('\n') : 'Kaynak yok.' };
    } catch (err) {
      return { content: String(err?.message || err), is_error: true };
    }
  }

  #saveMemory({ fact }) {
    const line = String(fact || '').replace(/\s+/g, ' ').trim();
    if (!line) return { content: 'Kaydedilecek bilgi boş.', is_error: true };
    const file = path.join(atolyeDir(this.env), 'AGENTS.md');
    let text = '';
    try { text = fs.readFileSync(file, 'utf8'); } catch { /* yeni dosya */ }
    if (text.includes(`- ${line}`)) return { content: 'Bu bilgi zaten kayıtlı.' };
    const head = '## Hafıza (Atölye\'nin kaydettikleri)';
    text = text.includes(head) ? text.replace(head, `${head}\n- ${line}`) : `${text.trimEnd()}${text.trim() ? '\n\n' : ''}${head}\n- ${line}\n`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return { content: `Kaydedildi (${file}). Yeni oturumlarda geçerli olur.` };
  }

  /** İzin: kipler, çalışma alanı ve ayar kuralları; gerekirse Atölye'ye (canUseTool) sorulur */
  async #permission(name, input, toolUseID) {
    const allow = { behavior: 'allow', updatedInput: input };
    if (this.rules.deny.some((r) => ruleMatches(r, name, input))) return { behavior: 'deny', message: 'Bu işlem ayarlardaki izin kurallarıyla yasaklanmış.' };
    if (this.mode === 'plan' && EDIT_TOOLS.has(name)) return { behavior: 'deny', message: 'Plan kipindesin: dosya değiştirme. Önce planı ExitPlanMode ile onaya sun.' };
    const outside = this.#outside(name, input);
    // Yıkıcı olabilecek komut (kök/ev klasörünü silme, zorla push…): atlama kipinde ve izin kurallarında bile sorulur
    const danger = this.config.dangerGuard && (name === 'Bash') && isDangerous(input.command);
    const mustAsk = name === 'AskUserQuestion' || name === 'ExitPlanMode' || danger;
    if (!mustAsk) {
      if (this.mode === 'bypassPermissions') return allow;
      if (name === 'Task' || name === 'ListMcpResources' || name === 'ReadMcpResource') return allow; // alt ajanın araçları ayrıca izne tabidir
      if (!outside) {
        if (READ_ONLY_TOOLS.has(name)) return allow;
        if (this.mode === 'acceptEdits' && EDIT_TOOLS.has(name)) return allow;
      }
      if (this.rules.allow.some((r) => ruleMatches(r, name, input))) return allow;
    }
    if (typeof this.options.canUseTool !== 'function') return mustAsk || outside ? { behavior: 'deny', message: danger ? 'Yıkıcı olabilecek komut onaysız çalıştırılmaz.' : mustAsk ? 'Soru sorulamıyor.' : `Çalışma klasörü dışında: ${outside}` } : allow;
    try {
      const reason = danger ? { decisionReason: 'Yıkıcı olabilecek komut' } : outside ? { blockedPath: outside, decisionReason: 'Çalışma klasörünün dışında' } : {};
      const ctx = { signal: this.turn?.ac.signal, toolUseID, suggestions: [], ...reason };
      const r = await this.options.canUseTool(name, input, ctx);
      return r || { behavior: 'deny', message: 'Yanıt yok.' };
    } catch (err) {
      return { behavior: 'deny', message: String(err?.message || err) };
    }
  }

  /** /geri-sar: son kullanıcı turunu (istek + yanıtlar) konuşmadan çıkarır, o turun dosya değişikliklerini geri alır */
  #rewind() {
    let b = -1;
    for (let k = this.messages.length - 1; k >= 0; k--) {
      const m = this.messages[k];
      if (m.role !== 'user' || !this.ids[k]?.length) continue;
      const blocks = asBlocks(m.content);
      if (blocks.some((x) => x.type === 'tool_result')) continue;
      if (blocks.some((x) => x.type === 'text' && !x.text.startsWith('<system-reminder>'))) { b = k; break; }
    }
    if (b < 0) return 'Geri sarılacak tur yok.';
    const removed = this.ids.slice(b).flat();
    const n = this.turnStarts.get(this.ids[b][0]);
    const files = n ? this.checkpoints.undoTurn(n) : null;
    this.messages.splice(b);
    this.ids.splice(b);
    this.file?.appendRewind(removed);
    this.lastInput = 0;
    const list = files?.files?.length ? files.files.map((f) => `- ${f.file} (${f.action})`).join('\n') : '';
    this.pendingNotes.push(`<system-reminder>Kullanıcı son turu geri sardı: o turdaki istek ve yanıtlar konuşmadan çıkarıldı${list ? `, dosya değişiklikleri geri alındı:\n${list}` : '.'}</system-reminder>`);
    return `Son tur konuşmadan çıkarıldı (${removed.length} kayıt).${list ? `\nDosya değişiklikleri de geri alındı:\n${list}` : n === undefined ? '\nOturum yeniden açıldığı için o turun dosyaları izlenemiyor; gerekirse /geri-al kullanın.' : ''}`;
  }

  #undo() {
    const r = this.checkpoints.undoLast();
    if (!r || !r.files.length) return 'Geri alınacak dosya değişikliği yok (komutların yaptığı değişiklikler izlenmez).';
    const list = r.files.map((f) => `- ${f.file} (${f.action})`).join('\n');
    this.pendingNotes.push(`<system-reminder>Kullanıcı /geri-al ile son turdaki dosya değişikliklerini geri aldı; bu dosyalar o turdan önceki hâlinde:\n${list}</system-reminder>`);
    return `Son turdaki dosya değişiklikleri geri alındı:\n${list}`;
  }

  /** Konuşmayı modelin yazdığı özetle değiştirir; kayıt dosyasında geçmiş kalır */
  async #compact(trigger, focus = '') {
    if (this.messages.length < 2) return;
    this.#emit({ type: 'system', subtype: 'status', status: 'compacting' });
    const pre = this.#contextTokens(this.messages);
    const request = [
      'Summarize the conversation so far so that the work can continue from the summary alone. Include: the user\'s goals and',
      'requests, decisions made, files read or changed (with paths), commands run and their important results, open problems,',
      'and the next steps. Write it in the language of the conversation. Reply with the summary only.',
      focus ? `Pay special attention to: ${focus}` : '',
    ].filter(Boolean).join(' ');
    const messages = structuredClone(this.messages);
    trimOldToolResults(messages, 2); // özet isteği de bağlama sığsın
    if (messages[messages.length - 1]?.role === 'user') messages.push({ role: 'assistant', content: [{ type: 'text', text: '…' }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: request }] });
    // Özeti varsa küçük model yazar (yan iş); olmazsa asıl model
    const ask = (model) => this.#callModel({ tools: [], system: 'You write precise summaries of coding sessions.', messages, emit: false, model });
    let reply;
    if (this.config.smallModel && this.config.smallModel !== this.model) {
      try { reply = await ask(this.config.smallModel); } catch (err) { if (err?.name === 'AbortError') throw err; }
    }
    if (!textOf(reply?.content).trim()) reply = await ask();
    const summary = textOf(reply.content).trim();
    this.#emit({ type: 'system', subtype: 'status', status: null });
    if (!summary) throw new Error('Model özet yazmadı; konuşma sıkıştırılamadı.');
    this.file?.appendCompact(summary);
    this.messages = [{ role: 'user', content: [{ type: 'text', text: compactText(summary) }] }];
    this.ids = [[]];
    this.lastInput = 0;
    this.#emit({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger, pre_tokens: pre } });
  }

  #result({ started, turns = 0, text = '', error, interrupted = false, subtype }) {
    const failed = Boolean(error) || interrupted;
    this.#emit({
      type: 'result',
      subtype: subtype || (failed ? 'error_during_execution' : 'success'),
      is_error: failed || Boolean(subtype && subtype !== 'success'),
      result: error ? String(error.message || error) : text,
      ...(error ? { errors: [String(error.message || error)] } : {}),
      ...(interrupted ? { terminal_reason: 'interrupted' } : {}),
      duration_ms: Date.now() - started,
      duration_api_ms: Date.now() - started,
      num_turns: turns,
      total_cost_usd: 0,
      usage: { input_tokens: this.usage.inputTokens, output_tokens: this.usage.outputTokens },
      modelUsage: { [this.model || 'yerel']: { inputTokens: this.usage.inputTokens, outputTokens: this.usage.outputTokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0 } },
    });
  }

  // ---------- Atölye'nin çağırdığı denetimler ----------
  async interrupt() {
    if (!this.turn) return;
    this.turn.interrupted = true;
    this.turn.ac.abort();
  }

  async setPermissionMode(mode) { this.mode = mode || 'default'; }
  async setModel(model) { this.model = model || this.defaultModel; }
  /** Atölye'nin düşünme seviyesi ayarı (effortLevel: low…max ya da null) */
  async applyFlagSettings({ effortLevel } = {}) {
    this.effort = normalizeEffort(effortLevel);
    if (this.effort) this.effortOff = false;
  }
  async supportedModels() {
    // Kayıt birden çok model taşıyorsa (ör. Claude gateway'i) hepsi seçicide; oturum içinde değiştirilebilir
    let list = [];
    try { list = JSON.parse(this.env.ATOLYE_YEREL_MODELLER || '[]'); } catch { list = []; }
    const all = [...new Set([...(this.model ? [this.model] : []), ...list.filter((m) => typeof m === 'string' && m)])];
    return all.map((m) => ({ value: m, displayName: m, description: 'Yerel model', supportsEffort: true, supportedEffortLevels: EFFORTS }));
  }
  async supportedCommands() {
    return [
      { name: 'compact', description: 'Konuşmayı özetleyip bağlamı boşaltır', argumentHint: '[odak]' },
      { name: 'geri-al', description: 'Son turdaki dosya değişikliklerini geri alır (komutların yaptıkları hariç)', argumentHint: '' },
      { name: 'geri-sar', description: 'Son turu konuşmadan çıkarır ve o turun dosya değişikliklerini geri alır', argumentHint: '' },
      ...[...this.commands.values()].map((c) => ({ name: c.name, description: c.description, argumentHint: c.argumentHint })),
    ];
  }
  /** Arka plandaki tek bir komutu durdurur (alt ajanlar oturumu durdurmakla biter) */
  async stopTask(id) { this.shells.kill(String(id)); }

  async getContextUsage() {
    const max = this.contextLimit;
    const used = Math.min(this.#contextTokens(this.messages), max);
    return {
      model: this.model, maxTokens: max, rawMaxTokens: max, totalTokens: used, percentage: Math.round((used / max) * 100),
      categories: [{ name: 'Konuşma', tokens: used, kind: 'used' }, { name: 'Boş', tokens: max - used, kind: 'free' }],
      isAutoCompactEnabled: true, autoCompactThreshold: Math.round(max * 0.8), memoryFiles: [], mcpTools: [],
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.turn) { this.turn.interrupted = true; this.turn.ac.abort(); }
    for (const w of this.closeWaiters.splice(0)) w();
    this.#shutdown();
    this.out.end();
  }

  #shutdown() {
    this.shells.closeAll();
    for (const c of this.mcp) c.close();
    this.mcp = [];
  }
}

/** Claude Agent SDK'daki query() ile aynı çağrı biçimi */
export function query({ prompt, options } = {}) {
  return new Query(prompt, options);
}
