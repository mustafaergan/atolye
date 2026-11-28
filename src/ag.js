// Dış istekler için şirket ağı desteği: proxy ve şirketin kök sertifikası.
//
// 0.51'de Claude'a giden istekleri Claude Code yapıyordu; o, bilgisayarın proxy ayarını ve sertifikalarını kendisi
// kullanıyordu. 1.0'da istekleri Atölye'nin kendi motoru yapar; bu dosya aynı davranışı sağlar:
//   - Sertifika: sistemin (Windows / macOS) sertifika deposu Node'un varsayılan listesine eklenir. TLS denetimi yapan
//     şirket ağlarında şirketin kök sertifikası böylece tanınır. Node bunu desteklemiyorsa (eski sürüm) sessizce geçilir.
//   - Proxy: Atölye'nin kendi ayarı (Bağlantılar > Proxy: COPILOT_PROXY) ya da bilgisayarın HTTPS_PROXY / HTTP_PROXY
//     değişkeni. NO_PROXY (ve COPILOT_NO_PROXY) listesindeki adreslere doğrudan gidilir. Proxy yoksa Node'un kendi fetch'i.
import tls from 'node:tls';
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

let undici = null;
const agents = new Map();
/** fetch ile aynı biçim; gerekirse proxy üzerinden. env: oturumun ortamı (NO_PROXY'si oturuma özgü olabilir) */
export async function agFetch(url, opts = {}, env = process.env) {
  const proxy = proxyFor(url, env);
  if (!proxy) return fetch(url, opts);
  undici ||= await import('undici');
  if (!agents.has(proxy)) agents.set(proxy, new undici.ProxyAgent(proxy));
  return undici.fetch(url, { ...opts, dispatcher: agents.get(proxy) });
}
