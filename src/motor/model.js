// Atölye yerel motoru: model istemcisi.
// Anthropic Messages API biçiminde konuşan bir sunucuya (yerel Anthropic uyumlu sunucu ya da Atölye'nin OpenAI köprüsü,
// bkz. src/kopru.js) akışlı istek gönderir. Sunucudan gelen SSE olayları olduğu gibi dışarı verilir (arayüzdeki canlı
// yazım için) ve sonunda birleştirilmiş asistan mesajı döner.

import { repairJson } from './onarim.js';

const VERSION = '2023-06-01';
/** Sunucudan hiç veri gelmeden geçebilecek en uzun süre (yerel model ilk yanıtı geç verebilir) */
const IDLE_MS = Number(process.env.ATOLYE_MOTOR_BEKLEME) || 300_000;
const RETRY_STATUS = new Set([408, 409, 425, 429, 500, 502, 503, 504, 529]);
const RETRY_CODES = /ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|UND_ERR|socket hang up|other side closed/i;

/** Yeniden denemeye değer bir hata mı (ağ kesintisi, aşırı yük, sunucu hatası, yanıt gelmemesi) */
export function retryable(err) {
  if (!err || err.name === 'AbortError') return false;
  if (err.idle) return true;
  if (err.status) return RETRY_STATUS.has(err.status);
  return RETRY_CODES.test(`${err.message} ${err.cause?.code || ''} ${err.cause?.message || ''}`);
}

/** "event: x\ndata: {...}\n\n" akışını olay nesnelerine çevirir */
export async function* sseEvents(body) {
  const decoder = new TextDecoder();
  let buf = '';
  for await (const chunk of body) {
    buf += decoder.decode(chunk, { stream: true });
    let at;
    while ((at = buf.search(/\r?\n\r?\n/)) >= 0) {
      const raw = buf.slice(0, at);
      buf = buf.slice(at).replace(/^\r?\n\r?\n/, '');
      const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
      if (!data || data === '[DONE]') continue;
      try { yield JSON.parse(data); } catch { /* bozuk satır yok sayılır */ }
    }
  }
}

/**
 * Akış olaylarından asistan mesajını kurar. Metin, düşünme ve araç çağrısı blokları; araç girdisi parça parça gelen
 * JSON'dan birleştirilir.
 */
export class MessageBuilder {
  constructor() {
    this.message = null;
    this.partial = new Map(); // blok sırası → biriken araç girdisi metni
  }

  add(ev) {
    switch (ev.type) {
      case 'message_start':
        this.message = { ...ev.message, content: [] };
        break;
      case 'content_block_start':
        this.#msg().content[ev.index] = structuredClone(ev.content_block);
        if (ev.content_block.type === 'tool_use') this.partial.set(ev.index, '');
        break;
      case 'content_block_delta': {
        const b = this.#msg().content[ev.index];
        const d = ev.delta || {};
        if (!b) break;
        if (d.type === 'text_delta') b.text = (b.text || '') + d.text;
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = d.signature;
        else if (d.type === 'input_json_delta') this.partial.set(ev.index, (this.partial.get(ev.index) || '') + d.partial_json);
        break;
      }
      case 'content_block_stop': {
        const b = this.#msg().content[ev.index];
        if (b?.type === 'tool_use' && this.partial.has(ev.index)) {
          const text = this.partial.get(ev.index);
          b.input = text ? (repairJson(text) ?? { __bozuk_girdi: text }) : (b.input || {});
          this.partial.delete(ev.index);
        }
        break;
      }
      case 'message_delta':
        Object.assign(this.#msg(), ev.delta || {});
        if (ev.usage) this.#msg().usage = { ...(this.#msg().usage || {}), ...ev.usage };
        break;
      default:
        break;
    }
  }

  #msg() {
    if (!this.message) this.message = { type: 'message', role: 'assistant', content: [] };
    return this.message;
  }

  result() {
    const m = this.#msg();
    return { ...m, content: m.content.filter(Boolean) };
  }
}

export class ModelError extends Error {
  constructor(message, { status, body, retryAfter, idle } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter; // sunucunun önerdiği bekleme (ms)
    this.idle = idle; // sunucu yanıt vermedi
  }
}

/**
 * Tek bir model isteği. onEvent her SSE olayıyla çağrılır; dönen değer birleştirilmiş asistan mesajıdır.
 * Sunucu akış desteklemiyorsa (JSON döndürürse) mesaj doğrudan kullanılır.
 */
/**
 * Anahtar başlığı. Sunucular farklı bekler: kimi x-api-key, kimi Authorization: Bearer. Varsayılan ikisi birden; sunucu
 * 401 dönerse motor tek başlıkla yeniden dener ve çalışanı oturum boyunca kullanır (bkz. index.js #callModel).
 */
export const AUTH_MODES = ['both', 'x-api-key', 'bearer'];
export function authHeaders(token, mode = 'both') {
  if (!token) return {};
  if (mode === 'x-api-key') return { 'x-api-key': token };
  if (mode === 'bearer') return { authorization: `Bearer ${token}` };
  return { 'x-api-key': token, authorization: `Bearer ${token}` };
}

/**
 * Gateway'in istediği ek başlıklar: Claude Code'un ANTHROPIC_CUSTOM_HEADERS biçimi (satır başına "Ad: değer").
 * Geçersiz satırlar atlanır; içerik ve yetki başlıklarının üstüne yazılamaz.
 */
export function parseCustomHeaders(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const name = line.slice(0, i).trim();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) || /^(content-type|content-length|host|x-api-key|authorization|anthropic-version)$/i.test(name)) continue;
    out[name] = line.slice(i + 1).trim();
  }
  return out;
}

export async function createMessage({ baseUrl, token, body, signal, onEvent = () => {}, fetchImpl = fetch, idleMs = IDLE_MS, auth = 'both', headers = {} }) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/v1/messages`;
  // Bekleme bekçisi: sunucu idleMs boyunca hiç veri göndermezse istek kesilir (takılan yerel sunucu oturumu kilitlemesin)
  const idle = new AbortController();
  let idleHit = false;
  let timer = null;
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { idleHit = true; idle.abort(); }, idleMs); };
  const sig = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  const idleError = () => new ModelError(`Model sunucusu ${Math.round(idleMs / 1000)} saniye yanıt vermedi`, { idle: true });
  arm();
  try {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        signal: sig,
        headers: {
          ...headers,
          'content-type': 'application/json',
          'anthropic-version': VERSION,
          ...authHeaders(token, auth),
        },
        body: JSON.stringify({ ...body, stream: true }),
      });
    } catch (err) {
      if (idleHit) throw idleError();
      throw err;
    }
    arm();
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text;
      try { detail = JSON.parse(text)?.error?.message || text; } catch { /* düz metin */ }
      const ra = Number(res.headers?.get?.('retry-after'));
      throw new ModelError(`Model sunucusu ${res.status} döndürdü${detail ? `: ${String(detail).slice(0, 500)}` : ''}`, { status: res.status, body: text, retryAfter: Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined });
    }
    if (!String(res.headers.get('content-type') || '').includes('text/event-stream')) {
      const json = await res.json();
      if (json?.type === 'error') throw new ModelError(json.error?.message || 'Model sunucusu hata döndürdü', { body: json, status: json.error?.type === 'overloaded_error' ? 529 : undefined });
      return json;
    }
    const builder = new MessageBuilder();
    try {
      for await (const ev of sseEvents(res.body)) {
        arm();
        if (ev.type === 'error') throw new ModelError(ev.error?.message || 'Model sunucusu akış sırasında hata döndürdü', { body: ev, status: ev.error?.type === 'overloaded_error' ? 529 : undefined });
        builder.add(ev);
        onEvent(ev);
      }
    } catch (err) {
      if (idleHit) throw idleError();
      throw err;
    }
    return builder.result();
  } finally {
    clearTimeout(timer);
  }
}
