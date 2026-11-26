// Atölye yerel motoru: MCP istemcisi (Outlook, Teams, Jira, tarayıcı vb. araç sunucuları).
// Desteklenen bağlantılar: stdio (satır satır JSON-RPC) ve HTTP (streamable: JSON ya da SSE yanıt).
// Araçlar modele "mcp__<sunucu>__<araç>" adıyla verilir.
import { spawn } from 'node:child_process';
import { sseEvents } from './model.js';

const PROTOCOL = '2025-06-18';
const CLIENT = { name: 'atolye-yerel-motor', version: '1.0.0' };
const TIMEOUT_MS = 60_000;

export const mcpToolName = (server, tool) => `mcp__${server}__${tool}`;
export function parseMcpToolName(name) {
  const m = /^mcp__(.+?)__(.+)$/.exec(String(name));
  return m ? { server: m[1], tool: m[2] } : null;
}

class StdioTransport {
  constructor({ command, args = [], env = {}, cwd, baseEnv }) {
    this.child = spawn(command, args, { cwd, env: { ...(baseEnv || process.env), ...env }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' && !/\.(exe|com)$/i.test(command) });
    this.onMessage = () => {};
    this.onClose = () => {};
    let buf = '';
    this.child.stdout.on('data', (d) => {
      buf += d.toString();
      let at;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at).trim();
        buf = buf.slice(at + 1);
        if (!line) continue;
        try { this.onMessage(JSON.parse(line)); } catch { /* JSON olmayan satır (günlük) yok sayılır */ }
      }
    });
    this.child.stderr.on('data', () => {});
    this.child.on('error', (err) => this.onClose(err));
    this.child.on('close', () => this.onClose(new Error('MCP sunucusu kapandı')));
  }

  send(msg) { this.child.stdin.write(`${JSON.stringify(msg)}\n`); }
  close() { try { this.child.stdin.end(); this.child.kill(); } catch { /* yoksay */ } }
}

class HttpTransport {
  constructor({ url, headers = {} }, fetchImpl = fetch) {
    this.url = url;
    this.headers = headers;
    this.fetch = fetchImpl;
    this.sessionId = null;
    this.onMessage = () => {};
    this.onClose = () => {};
  }

  async send(msg) {
    const res = await this.fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': PROTOCOL, ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}), ...this.headers },
      body: JSON.stringify(msg),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (!res.ok) {
      if (msg.id !== undefined) this.onMessage({ jsonrpc: '2.0', id: msg.id, error: { code: res.status, message: `HTTP ${res.status}` } });
      return;
    }
    if (res.status === 202 || msg.id === undefined) return;
    if (String(res.headers.get('content-type') || '').includes('text/event-stream')) {
      for await (const ev of sseEvents(res.body)) this.onMessage(ev);
    } else {
      const text = await res.text();
      if (text) this.onMessage(JSON.parse(text));
    }
  }

  close() {}
}

export class McpClient {
  constructor(name, config, { cwd, fetchImpl, baseEnv } = {}) {
    this.name = name;
    this.config = config;
    this.cwd = cwd;
    this.baseEnv = baseEnv; // oturumun ortamı (yerel oturum işaretleri sunucuya geçer), sunucunun env'i üstüne eklenir
    this.fetchImpl = fetchImpl;
    this.nextId = 1;
    this.pending = new Map();
    this.tools = [];
    this.status = 'pending';
    this.error = '';
  }

  #transport() {
    const type = this.config.type || (this.config.url ? 'http' : 'stdio');
    if (type === 'stdio') return new StdioTransport({ ...this.config, cwd: this.cwd, baseEnv: this.baseEnv });
    if (type === 'http' || type === 'streamable-http') return new HttpTransport(this.config, this.fetchImpl);
    throw new Error(`desteklenmeyen MCP bağlantı türü: ${type}`);
  }

  async connect() {
    try {
      this.t = this.#transport();
      this.t.onMessage = (m) => this.#handle(m);
      this.t.onClose = (err) => { for (const p of this.pending.values()) p.reject(err); this.pending.clear(); if (this.status === 'connected') this.status = 'failed'; };
      const init = await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: CLIENT });
      this.capabilities = init?.capabilities || {};
      await this.notify('notifications/initialized');
      const list = await this.request('tools/list', {});
      this.tools = Array.isArray(list?.tools) ? list.tools : [];
      this.status = 'connected';
    } catch (err) {
      this.status = 'failed';
      this.error = String(err?.message || err);
      this.close();
    }
    return this;
  }

  #handle(m) {
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'MCP hatası')); else p.resolve(m.result);
      return;
    }
    // Sunucudan gelen istekler: ping yanıtlanır, desteklenmeyenler hata ile geri çevrilir
    if (m.id !== undefined && m.method) {
      const reply = m.method === 'ping' ? { jsonrpc: '2.0', id: m.id, result: {} }
        : m.method === 'roots/list' ? { jsonrpc: '2.0', id: m.id, result: { roots: this.cwd ? [{ uri: `file:///${this.cwd.replace(/\\/g, '/').replace(/^\//, '')}` }] : [] } }
          : { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'desteklenmiyor' } };
      Promise.resolve(this.t.send(reply)).catch(() => {});
    }
  }

  request(method, params, timeoutMs = TIMEOUT_MS) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`MCP isteği zaman aşımına uğradı: ${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      Promise.resolve(this.t.send({ jsonrpc: '2.0', id, method, params })).catch((err) => { this.pending.get(id)?.reject(err); this.pending.delete(id); });
    });
  }

  notify(method, params) { return Promise.resolve(this.t.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })); }

  /** Araç çağrısı: { content, is_error } (içerik MCP blokları: text/image) */
  async call(tool, args, timeoutMs = 10 * 60_000) {
    try {
      const r = await this.request('tools/call', { name: tool, arguments: args || {} }, timeoutMs);
      const content = (Array.isArray(r?.content) ? r.content : []).map((c) => (c.type === 'image' ? { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } } : { type: 'text', text: c.type === 'text' ? c.text : JSON.stringify(c) }));
      return { content: content.length ? content : [{ type: 'text', text: '(boş yanıt)' }], is_error: Boolean(r?.isError) };
    } catch (err) {
      return { content: String(err?.message || err), is_error: true };
    }
  }

  /** Sunucu kaynak (resources) sunuyor mu */
  get hasResources() { return this.status === 'connected' && Boolean(this.capabilities?.resources); }

  async listResources() {
    const r = await this.request('resources/list', {});
    return Array.isArray(r?.resources) ? r.resources : [];
  }

  /** Kaynağın metni (ikili içerik yalnızca türüyle belirtilir) */
  async readResource(uri) {
    const r = await this.request('resources/read', { uri });
    return (r?.contents || []).map((c) => (typeof c.text === 'string' ? c.text : `(ikili içerik: ${c.mimeType || 'bilinmiyor'}, ${String(c.blob || '').length} karakter base64)`)).join('\n\n');
  }

  close() { try { this.t?.close(); } catch { /* yoksay */ } }
}

export const RESOURCE_TOOLS = [
  {
    name: 'ListMcpResources',
    description: 'Bağlantı (MCP) sunucularının sunduğu kaynakları (belge, kayıt, şema vb.) listeler. server verilirse yalnızca o sunucu.',
    input_schema: { type: 'object', properties: { server: { type: 'string' } } },
  },
  {
    name: 'ReadMcpResource',
    description: 'Bir bağlantı sunucusundaki kaynağı uri ile okur.',
    input_schema: { type: 'object', properties: { server: { type: 'string' }, uri: { type: 'string' } }, required: ['server', 'uri'] },
  },
];

/** Bütün sunuculara bağlanır (paralel); bağlanamayan sunucu oturumu durdurmaz, durumu "failed" olur */
export async function connectAll(servers = {}, opts = {}) {
  const clients = Object.entries(servers).map(([name, cfg]) => new McpClient(name, cfg, opts));
  await Promise.all(clients.map((c) => c.connect()));
  return clients;
}

/** Modele verilecek MCP araç tanımları */
export function mcpToolDefinitions(clients) {
  return clients.filter((c) => c.status === 'connected').flatMap((c) => c.tools.map((t) => ({
    name: mcpToolName(c.name, t.name),
    description: String(t.description || '').slice(0, 2000),
    input_schema: t.inputSchema && typeof t.inputSchema === 'object' ? t.inputSchema : { type: 'object', properties: {} },
  })));
}
