// "İlk repom": bir depoyu bilgisayara indirme (git clone) yardımcısı. Analistlerin terminale
// girmeden ilk depolarını indirebilmesi için. Bitbucket bağlıysa depo listesi ve giriş bilgisi
// oradan gelir; API anahtarı adrese ya da komut satırına yazılmaz (ortam değişkeniyle verilir).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { bitbucket, isCloud } from './atlassian.js';
import { pathEkle, pathiYenile } from './ortam.js';

const run = (cmd, args, opts) => new Promise((resolve) => {
  execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
});

export const defaultParent = () => path.join(os.homedir(), 'repos');

/** Git'in Windows kurulumunun yerleştiği bilinen klasörler (kurulumda "PATH'e ekle" seçilmemiş olabilir) */
export function gitDirs(env = process.env) {
  const p = path.win32;
  const roots = [env.ProgramFiles, env.ProgramW6432, env['ProgramFiles(x86)']].filter(Boolean).map((r) => p.join(r, 'Git', 'cmd'));
  if (env.LOCALAPPDATA) roots.push(p.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd')); // yönetici izni olmadan yapılan kurulum
  return [...new Set(roots)];
}

const askGit = async () => {
  const { err, stdout } = await run('git', ['--version'], { timeout: 10_000 });
  return err ? null : (stdout.match(/\d+\.\d+(\.\d+)?/)?.[0] || stdout.trim());
};

/**
 * Kurulu Git'in sürümü (yoksa null). Git, Atölye açıldıktan sonra kurulduysa çalışan sürecin PATH'inde yoktur (bkz.
 * ortam.js) ve "kurulu değil" görünürdü. Bulunamazsa önce Windows'un güncel PATH ayarına, sonra Git'in bilinen kurulum
 * klasörlerine bakılır; bulunan klasör PATH'e eklenir, sonraki git çağrıları (indirme, oturumlardaki komutlar) onu görür.
 */
export async function gitVersion() {
  let version = await askGit();
  if (version || process.platform !== 'win32') return version;
  if ((await pathiYenile()).length) version = await askGit();
  if (version) return version;
  const known = gitDirs().filter((d) => fs.existsSync(path.join(d, 'git.exe')));
  if (!pathEkle(known).length) return null;
  console.log(`[depo] Git PATH'te yok, kurulum klasöründe bulundu: ${known[0]}`);
  return askGit();
}

/** Depo adresinden klasör adı: .../scm/abc/depo-adi.git → depo-adi */
export function repoName(url) {
  const last = String(url).trim().replace(/[\\/]+$/, '').split(/[\\/:]/).pop() || '';
  return last.replace(/\.git$/i, '').replace(/[^\w.-]/g, '');
}

/** Yalnızca https/http/ssh depo adresleri; "-" ile başlayan (git seçeneği gibi görünen) değerler reddedilir */
export function validRepoUrl(url) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('-') || /\s/.test(u)) return false;
  return /^https?:\/\/[^/]+\/.+/i.test(u) || /^ssh:\/\/[^/]+\/.+/i.test(u) || /^[\w.-]+@[\w.-]+:.+/.test(u);
}

/** Adres bağlı Bitbucket sunucusundaysa giriş başlığı (Git'e ortam değişkeniyle verilir) */
export function authHeaderFor(url, cfg) {
  if (!cfg || !/^https?:/i.test(url)) return null;
  let host; let cfgHost;
  try { host = new URL(url).hostname.toLowerCase(); cfgHost = new URL(cfg.url).hostname.toLowerCase(); } catch { return null; }
  if (host !== cfgHost) return null;
  if (isCloud(cfg.url)) return `Authorization: Basic ${Buffer.from(`x-bitbucket-api-token-auth:${cfg.token}`).toString('base64')}`;
  return `Authorization: Bearer ${cfg.token}`;
}

/** Depoyu indirir: { ok: true, dir } ya da { ok: false, code, error } */
export async function cloneRepo({ url, parent, bitbucketCfg }) {
  const repoUrl = String(url || '').trim();
  if (!validRepoUrl(repoUrl)) return { ok: false, code: 'bad-url' };
  const name = repoName(repoUrl);
  if (!name) return { ok: false, code: 'bad-url' };
  if (!(await gitVersion())) return { ok: false, code: 'no-git' };
  const base = path.resolve(String(parent || '').trim() || defaultParent());
  const dir = path.join(base, name);
  if (fs.existsSync(dir)) return { ok: false, code: 'exists', dir };
  fs.mkdirSync(base, { recursive: true });

  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }; // konsoldan parola bekleyip takılmasın
  const header = authHeaderFor(repoUrl, bitbucketCfg);
  if (header) Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: header });
  const { err, stderr } = await run('git', ['clone', '--', repoUrl, dir], { env, timeout: 15 * 60_000, maxBuffer: 16 * 1024 * 1024 });
  if (err) {
    const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^(Cloning into|remote: (Counting|Compressing|Enumerating))/.test(l));
    return { ok: false, code: 'git', error: lines.slice(-4).join('\n').slice(0, 600) || String(err.message).slice(0, 300) };
  }
  return { ok: true, dir };
}

/** Bağlı Bitbucket'taki depolar (indirme adresleriyle) */
export async function listRepos(bitbucketCfg, project) {
  return bitbucket.repos(bitbucketCfg, { project });
}
