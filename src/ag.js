// Dış istekler için şirket ağı desteği: proxy ve şirketin kök sertifikası.
//
// 0.51'de Claude'a giden istekleri Claude Code yapıyordu; o, bilgisayarın proxy ayarını ve sertifikalarını kendisi
// kullanıyordu. 1.0'da istekleri Atölye'nin kendi motoru yapar; bu dosya aynı davranışı sağlar:
//   - Sertifika: sistemin (Windows / macOS) sertifika deposu Node'un varsayılan listesine eklenir. TLS denetimi yapan
//     şirket ağlarında şirketin kök sertifikası böylece tanınır. Node bunu desteklemiyorsa (eski sürüm) sessizce geçilir.
//   - Proxy: Atölye'nin kendi ayarı (Bağlantılar > Proxy: COPILOT_PROXY) ya da bilgisayarın HTTPS_PROXY / HTTP_PROXY
//     değişkeni. NO_PROXY (ve COPILOT_NO_PROXY) listesindeki adreslere doğrudan gidilir. Proxy yoksa Node'un kendi fetch'i.
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { Readable } from 'node:stream';
import { parseProxy, buildProxyUrl } from './proxy.js';

let systemCaApplied = false;
/** Sistem sertifikalarını Node'un varsayılan listesine ekler (bir kez; desteklenmiyorsa hiçbir şey yapmaz) */
export function useSystemCA() {
  if (systemCaApplied) return true;
  try {
    if (typeof tls.getCACertificates !== 'function' || typeof tls.setDefaultCACertificates !== 'function') return false;
    tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);
    systemCaApplied = true;
    return true;
  } catch { return false; }
}

/** NO_PROXY biçimi: virgülle ayrılmış adlar; "*" hepsi; ".sirket.com" ya da "sirket.com" alt alan adlarını da kapsar */
export function bypassed(host, list) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  for (const raw of String(list || '').split(',')) {
    const e = raw.trim().toLowerCase().replace(/:\d+$/, '');
    if (!e) continue;
    if (e === '*') return true;
    const base = e.replace(/^\*?\./, '');
    if (h === base || h.endsWith(`.${base}`)) return true;
  }
  return false;
}

/** Bu bilgisayar ya da yerel ağ: proxy'ye hiç gönderilmez (Ollama, LM Studio, iç ağdaki model sunucuları) */
export function isLocalHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h === '::1' || !h.includes('.') && !h.includes(':')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** Bu adrese giderken kullanılacak proxy adresi (yoksa null) */
export function proxyFor(url, env = process.env) {
  let host;
  try { host = new URL(url).hostname; } catch { return null; }
  // Testler yerel sahte sunucuya proxy üzerinden gidebilsin diye: ATOLYE_PROXY_YEREL=1
  if (isLocalHost(host) && env.ATOLYE_PROXY_YEREL !== '1') return null;
  const own = parseProxy(env.COPILOT_PROXY);
  const p = own || parseProxy(env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy);
  if (!p) return null;
  const noProxy = [env.NO_PROXY, env.no_proxy, own ? env.COPILOT_NO_PROXY : ''].filter(Boolean).join(',');
  if (bypassed(host, noProxy)) return null;
  return buildProxyUrl(p);
}

/** fetch ile aynı biçim; gerekirse proxy üzerinden. env: oturumun ortamı (NO_PROXY'si oturuma özgü olabilir) */
export async function agFetch(url, opts = {}, env = process.env) {
  const proxy = proxyFor(url, env);
  if (!proxy) return fetch(url, opts);
  return proxyFetch(url, opts, proxy);
}

// Proxy üzerinden istek, ek kütüphane olmadan (node:http CONNECT tüneli). Ek bir npm paketi gerekmesin diye:
// zip kurulumunda yeni bir paket, güncellemede şirket ağından npm indirmesi demektir (kapalıysa güncelleme takılır).
function proxyAuth(p) {
  if (!p.username) return null;
  return `Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}`;
}

function openTunnel(p, host, port, signal) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}` };
    const auth = proxyAuth(p);
    if (auth) headers['Proxy-Authorization'] = auth;
    const req = http.request({ host: p.hostname, port: Number(p.port) || 80, method: 'CONNECT', path: `${host}:${port}`, headers, signal });
    req.once('connect', (res, socket) => {
      // Tünel soketinin hatası (ağ koptu, proxy kapattı) dinleyicisiz kalırsa bütün sunucu düşer; hata isteğe yansır
      socket.on('error', () => {});
      socket.setKeepAlive?.(true, 30_000); // sessizce ölen bağlantı (proxy kesti) daha erken fark edilsin
      if (res.statusCode === 200) return resolve(socket);
      socket.destroy();
      reject(Object.assign(new Error(`Proxy bağlantıyı kabul etmedi (HTTP ${res.statusCode})`), { code: 'PROXY', status: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

export async function proxyFetch(url, opts = {}, proxy) {
  const u = new URL(url);
  const p = new URL(proxy);
  const signal = opts.signal || undefined;
  const headers = {};
  new Headers(opts.headers || {}).forEach((v, k) => { headers[k] = v; });
  let body = opts.body;
  if (body != null && typeof body !== 'string' && !(body instanceof Uint8Array)) {
    body = Buffer.from(await new Response(body).arrayBuffer());
  }
  if (body != null && headers['content-length'] == null) headers['content-length'] = String(Buffer.byteLength(body));
  const method = (opts.method || 'GET').toUpperCase();
  // http ve https adresleri CONNECT tüneliyle gider (önceki undici ProxyAgent davranışı)
  const secure = u.protocol === 'https:';
  const port = Number(u.port) || (secure ? 443 : 80);
  const socket = await openTunnel(p, u.hostname, port, signal);
  const req = (secure ? https : http).request({
    host: u.hostname, port, method, path: `${u.pathname}${u.search}`, headers, signal, agent: false,
    createConnection: () => {
      if (!secure) return socket;
      const t = tls.connect({ socket, servername: net.isIP(u.hostname) ? undefined : u.hostname });
      t.on('error', () => {}); // hata isteğe (req 'error') ve yanıt akışına yansır; burada süreci düşürmesin
      return t;
    },
  });
  return new Promise((resolve, reject) => {
    // "on": yanıt geldikten sonra akış sırasında gelen ikinci bir hata (bağlantı koptu) dinleyicisiz kalıp sunucuyu düşürmesin
    req.on('error', reject);
    req.once('response', (res) => {
      res.on('error', () => {}); // akışı okuyan taraf hatayı Readable.toWeb üzerinden alır
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const x of v) h.append(k, x); else if (v != null) h.set(k, String(v));
      }
      const empty = method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304;
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res), { status: res.statusCode, statusText: res.statusMessage || '', headers: h }));
    });
    if (body != null) req.write(body);
    req.end();
  });
}
