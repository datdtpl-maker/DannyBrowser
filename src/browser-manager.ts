// TypeScript (Node.js ESM, Windows) — Isolated Chrome Anti-Detect Profile Launcher & CDP Session Manager

import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import {
  APP_ROOT,
  PROFILES_DATA_DIR,
  getDb,
  getProfile,
  getProxy,
  getSetting,
  listProxies,
  setSetting,
  updateProfile,
  type ProfileRow,
  type ProxyRow,
} from './db.js';
import {
  buildStealthInitScript,
  generateFingerprint,
  type FingerprintConfig,
} from './fingerprint.js';
import { prepareDannyUserDataForStandardChrome } from './omni-cookie-decryptor.js';
import { getExtensionPathsForProfile } from './extensions.js';
import { checkProfileCookieLiveHttp, registerLiveCookiePuller, setProfileLoginStatus } from './cookie-health.js';
import { checkProxyLive, startLocalProxyTunnel, type RunningProxyTunnel } from './proxy-tunnel.js';

export type ActiveBrowserSession = {
  profileId: number;
  profileName: string;
  cdpPort: number;
  wsEndpoint: string;
  pid: number;
  proc: ChildProcess;
  browser: Browser;
  context: BrowserContext;
  page: Page;
  tunnel: RunningProxyTunnel | null;
  fingerprint: FingerprintConfig;
  startedAt: string;
  cookieSyncTimer?: NodeJS.Timeout;
  lastActivePage?: Page;
};

const activeSessions = new Map<number, ActiveBrowserSession>();
const openingLocks = new Map<number, Promise<ActiveBrowserSession>>();

// XXProxy 90s auto-rotation cache + TCP health check for automatic Direct-Network fallback
type XxProxyApiItem = { id: number; ip?: string; httpProxy?: string | null; socksProxy?: string | null };
let xxProxyCache: { fetchedAt: number; items: XxProxyApiItem[] } | null = null;
const xxLastRotatedByPort = new Map<number, number>();
const XXPROXY_COOLDOWN_MS = 90_000;

function readEnvKeyFallback(key: string): string {
  const envVal = (process.env[key] || '').trim();
  if (envVal) return envVal;
  for (const p of [join(APP_ROOT, '.env'), 'C:\\Codex\\.env']) {
    if (!existsSync(p)) continue;
    try {
      const m = readFileSync(p, 'utf8').match(new RegExp(`^\\s*${key}\\s*=\\s*(.+)\\s*$`, 'm'));
      if (m) return m[1].trim().replace(/\r$/, '');
    } catch {}
  }
  return '';
}

function testTcpReachable(host: string, port: number, timeoutMs = 4500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean) => {
      sock.removeAllListeners();
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

/**
 * Syncs ALL active proxies from Danny's XXProxy API directly into DannyBrowser SQLite (`proxies` table)
 * with optional live TCP/HTTP verification, stale XXProxy cleanup, and automatic round-robin distribution to all profiles.
 */
export async function syncXxProxiesIntoDb(options?: {
  apiKey?: string;
  replaceExistingXx?: boolean;
  verifyLive?: boolean;
  autoDistribute?: boolean;
}): Promise<{
  ok: boolean;
  synced: number;
  aliveCount: number;
  deadCount: number;
  removedStale: number;
  distributedProfiles: number;
  total: number;
  error?: string;
}> {
  const providedKey = String(options?.apiKey || '').trim();
  if (providedKey) {
    setSetting('xxproxy_api_key', providedKey);
  }
  const apiKey = providedKey || getSetting('xxproxy_api_key', '').trim() || readEnvKeyFallback('XXPROXY_API_KEY');
  if (!apiKey) {
    return { ok: false, synced: 0, aliveCount: 0, deadCount: 0, removedStale: 0, distributedProfiles: 0, total: listProxies().length, error: 'Chưa nhập XXProxy API Key' };
  }
  try {
    const res = await fetch('https://app.xxproxy.com/api/public/proxies', {
      headers: { 'x-api-key': apiKey },
      signal: AbortSignal.timeout(15000),
    });
    const rawText = await res.text();
    let data: { success?: boolean; message?: string; proxies?: Array<XxProxyApiItem & { status?: string; name?: string }> } = {};
    try {
      data = JSON.parse(rawText);
    } catch {}
    if (!res.ok || !data.success || !Array.isArray(data.proxies)) {
      return {
        ok: false,
        synced: 0,
        aliveCount: 0,
        deadCount: 0,
        removedStale: 0,
        distributedProfiles: 0,
        total: listProxies().length,
        error: data.message ? `XXProxy HTTP ${res.status}: ${data.message}` : `XXProxy HTTP ${res.status}`,
      };
    }

    const activeItems = data.proxies
      .filter((it) => {
        const st = String(it.status || '').toLowerCase();
        return !st || st === 'active' || st === 'running' || st === 'online';
      })
      .sort((a, b) => a.id - b.id);

    xxProxyCache = { fetchedAt: Date.now(), items: activeItems };
    const db = getDb();
    const existing = listProxies();
    const byHostPort = new Map(existing.map((p) => [`${p.host.toLowerCase()}:${p.port}`, p]));
    const activeKeys = new Set<string>();
    const now = new Date().toISOString();
    const touchedIds: number[] = [];
    let synced = 0;

    for (const item of activeItems) {
      const ep = String(item.httpProxy || item.socksProxy || '').trim();
      const proto: 'http' | 'socks5' = item.httpProxy ? 'http' : 'socks5';
      const parts = ep.split(':');
      if (parts.length < 4) continue;
      const host = parts[0];
      const port = Number(parts[1]);
      const username = parts[2];
      const password = parts.slice(3).join(':');
      if (!host || !port) continue;

      const key = `${host.toLowerCase()}:${port}`;
      activeKeys.add(key);
      const match = byHostPort.get(key);
      const label = `XXProxy-${item.id}`;
      if (match) {
        db.prepare(
          `UPDATE proxies SET name = ?, protocol = ?, username = ?, password = ?, status = 'alive', last_ip = ?, last_checked_at = ? WHERE id = ?`,
        ).run(label, proto, username, password, String(item.ip || match.last_ip || ''), now, match.id);
        touchedIds.push(match.id);
      } else {
        const ins = db
          .prepare(
            `INSERT INTO proxies (name, protocol, host, port, username, password, change_ip_url, status, last_ip, country, latency_ms, last_checked_at, created_at)
             VALUES (?, ?, ?, ?, ?, ?, '', 'alive', ?, 'VN', 0, ?, ?)`,
          )
          .run(label, proto, host, port, username, password, String(item.ip || ''), now, now);
        touchedIds.push(Number(ins.lastInsertRowid));
      }
      synced++;
    }

    let removedStale = 0;
    if (options?.replaceExistingXx && activeKeys.size > 0) {
      for (const old of existing) {
        const isXx = old.host.toLowerCase().includes('xxproxycom') || old.name.toLowerCase().includes('xxproxy');
        const k = `${old.host.toLowerCase()}:${old.port}`;
        if (isXx && !activeKeys.has(k)) {
          db.prepare(`UPDATE profiles SET proxy_id = NULL WHERE proxy_id = ?`).run(old.id);
          db.prepare(`DELETE FROM proxies WHERE id = ?`).run(old.id);
          removedStale++;
        }
      }
    }

    let aliveCount = synced;
    let deadCount = 0;
    if (options?.verifyLive && touchedIds.length > 0) {
      aliveCount = 0;
      const checks = await Promise.all(
        touchedIds.map(async (id) => {
          const pr = getProxy(id);
          if (!pr) return { id, alive: false };
          const chk = await checkProxyLive(pr).catch(() => ({ alive: false, ip: '', country: '', latencyMs: 0 }));
          db.prepare(`UPDATE proxies SET status = ?, last_ip = ?, country = ?, latency_ms = ?, last_checked_at = ? WHERE id = ?`).run(
            chk.alive ? 'alive' : 'dead',
            chk.ip || pr.last_ip || '',
            chk.country || pr.country || 'VN',
            chk.latencyMs || 0,
            new Date().toISOString(),
            id,
          );
          return { id, alive: Boolean(chk.alive) };
        }),
      );
      aliveCount = checks.filter((c) => c.alive).length;
      deadCount = checks.length - aliveCount;
    }

    let distributedProfiles = 0;
    const aliveProxiesAfter = listProxies()
      .filter((p) => p.status === 'alive')
      .sort((a, b) => a.id - b.id);
    if (aliveProxiesAfter.length > 0) {
      const aliveIdSet = new Set(aliveProxiesAfter.map((p) => p.id));
      if (options?.autoDistribute) {
        const allProfs = db.prepare(`SELECT id FROM profiles ORDER BY id ASC`).all() as Array<{ id: number }>;
        for (let i = 0; i < allProfs.length; i++) {
          const px = aliveProxiesAfter[i % aliveProxiesAfter.length];
          db.prepare(`UPDATE profiles SET proxy_id = ? WHERE id = ?`).run(px.id, allProfs[i].id);
          distributedProfiles++;
        }
      } else {
        // Heal any profiles pointing to NULL or dead/deleted proxies without disturbing already-alive assignments
        const allProfs = db.prepare(`SELECT id, proxy_id FROM profiles ORDER BY id ASC`).all() as Array<{ id: number; proxy_id: number | null }>;
        for (let i = 0; i < allProfs.length; i++) {
          const curPid = allProfs[i].proxy_id;
          if (!curPid || !aliveIdSet.has(curPid)) {
            const px = aliveProxiesAfter[i % aliveProxiesAfter.length];
            db.prepare(`UPDATE profiles SET proxy_id = ? WHERE id = ?`).run(px.id, allProfs[i].id);
            distributedProfiles++;
          }
        }
      }
    }

    return { ok: true, synced, aliveCount, deadCount, removedStale, distributedProfiles, total: listProxies().length };
  } catch (err: any) {
    return {
      ok: false,
      synced: 0,
      aliveCount: 0,
      deadCount: 0,
      removedStale: 0,
      distributedProfiles: 0,
      total: listProxies().length,
      error: err?.message || String(err),
    };
  }
}

async function resolveProxyWithXxRotateAndFallback(proxy: ProxyRow): Promise<ProxyRow | null> {
  let effective: ProxyRow = { ...proxy };
  const isXx = effective.host.toLowerCase().includes('xxproxycom');
  const apiKey = getSetting('xxproxy_api_key', '').trim() || readEnvKeyFallback('XXPROXY_API_KEY');

  if (isXx && apiKey) {
    try {
      if (!xxProxyCache || Date.now() - xxProxyCache.fetchedAt > 45_000) {
        const res = await fetch('https://app.xxproxy.com/api/public/proxies', {
          headers: { 'x-api-key': apiKey },
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const data = (await res.json()) as { success?: boolean; proxies?: XxProxyApiItem[] };
          if (data.success && Array.isArray(data.proxies)) {
            xxProxyCache = { fetchedAt: Date.now(), items: data.proxies.sort((a, b) => a.id - b.id) };
          }
        }
      }
      const list = xxProxyCache?.items || [];
      const token = `:${effective.port}:`;
      const target = list.find((it) => (it.httpProxy || '').includes(token) || (it.socksProxy || '').includes(token));
      if (target) {
        const lastRot = xxLastRotatedByPort.get(effective.port) || 0;
        if (Date.now() - lastRot >= XXPROXY_COOLDOWN_MS) {
          const rotRes = await fetch(`https://app.xxproxy.com/api/public/proxies/${target.id}/rotate`, {
            method: 'POST',
            headers: { 'x-api-key': apiKey },
            signal: AbortSignal.timeout(12000),
          });
          if (rotRes.ok) {
            xxLastRotatedByPort.set(effective.port, Date.now());
            // 4G modem reconnects typically take 3-10s after IP rotation; wait before polling TCP
            await new Promise((r) => setTimeout(r, 4000));
            const freshRes = await fetch('https://app.xxproxy.com/api/public/proxies', {
              headers: { 'x-api-key': apiKey },
              signal: AbortSignal.timeout(12000),
            });
            if (freshRes.ok) {
              const freshData = (await freshRes.json()) as { success?: boolean; proxies?: XxProxyApiItem[] };
              if (freshData.success && Array.isArray(freshData.proxies)) {
                xxProxyCache = { fetchedAt: Date.now(), items: freshData.proxies.sort((a, b) => a.id - b.id) };
              }
            }
          }
        }
        const latest = (xxProxyCache?.items || []).find((it) => it.id === target.id) || target;
        const ep = String(effective.protocol === 'socks5' ? (latest.socksProxy || latest.httpProxy || '') : (latest.httpProxy || latest.socksProxy || '')).trim();
        const parts = ep.split(':');
        if (parts.length >= 4 && parts[0] && Number(parts[1]) > 0) {
          effective = { ...effective, host: parts[0], port: Number(parts[1]), username: parts[2], password: parts.slice(3).join(':') };
        }
      }
    } catch {
      // Proceed to TCP reachability retries below
    }
  }

  // Retry TCP reachability up to 4 times (4G IP rotate can briefly disconnect for 5-12s)
  for (let attempt = 0; attempt < 4; attempt++) {
    if (await testTcpReachable(effective.host, effective.port, 4000)) {
      return effective;
    }
    if (attempt < 3) await new Promise((r) => setTimeout(r, 2000));
  }

  // Before ever leaking to Direct machine network, fail over to another ALIVE proxy in DannyBrowser DB!
  const backupProxies = listProxies().filter((p) => p.id !== effective.id && p.status === 'alive');
  for (const alt of backupProxies) {
    if (await testTcpReachable(alt.host, alt.port, 3500)) {
      console.warn(`[proxy-failover] Proxy ${effective.host}:${effective.port} unreachable -> switched cleanly to alive Proxy#${alt.id} (${alt.host}:${alt.port})`);
      return alt;
    }
  }

  console.warn(`[proxy-fallback] Proxy ${effective.host}:${effective.port} & all backup proxies unreachable -> falling back to Direct machine network`);
  return null;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForCdpEndpoint(port: number, timeoutMs = 20000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const json = (await res.json()) as { webSocketDebuggerUrl?: string };
        if (json.webSocketDebuggerUrl) return json.webSocketDebuggerUrl;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Chrome CDP port ${port} không phản hồi sau ${timeoutMs}ms`);
}

function parseProfileFingerprint(profile: ProfileRow): FingerprintConfig {
  try {
    const parsed = JSON.parse(profile.fingerprint_json) as Partial<FingerprintConfig>;
    return generateFingerprint(profile.os || 'windows', parsed);
  } catch {
    return generateFingerprint(profile.os || 'windows');
  }
}

function computeWindowRect(slotIdx: number, mode: string, fp: FingerprintConfig): { x: number; y: number; w: number; h: number } {
  if (mode === 'hidden') {
    return { x: -3200, y: -3200, w: fp.isMobile ? 430 : 1280, h: fp.isMobile ? 900 : 800 };
  }
  if (fp.isMobile) {
    const col = slotIdx % 4;
    const row = Math.floor(slotIdx / 4) % 2;
    return { x: 20 + col * 435, y: 20 + row * 480, w: 420, h: 860 };
  }
  if (mode === 'tile') {
    const cols = 3;
    const w = 630;
    const h = 500;
    const col = slotIdx % cols;
    const row = Math.floor(slotIdx / cols) % 2;
    return { x: 10 + col * (w + 8), y: 10 + row * (h + 8), w, h };
  }
  return { x: 40 + (slotIdx % 6) * 32, y: 40 + (slotIdx % 6) * 28, w: 1280, h: 820 };
}

const HIDE_TASKBAR_PS1 = join(APP_ROOT, 'data', 'hide-taskbar.ps1');

function ensureHideTaskbarScript(): string {
  if (!existsSync(HIDE_TASKBAR_PS1)) {
    mkdirSync(join(APP_ROOT, 'data'), { recursive: true });
    const ps = [
      'param([int]$TargetPid)',
      'Add-Type -TypeDefinition @"',
      'using System;',
      'using System.Runtime.InteropServices;',
      'public static class DannyWinHide {',
      '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);',
      '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);',
      '  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
      '  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);',
      '  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);',
      '  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);',
      '  public static void HideFromTaskbar(uint pid) {',
      '    EnumWindows((hWnd, lParam) => {',
      '      uint wPid; GetWindowThreadProcessId(hWnd, out wPid);',
      '      if (wPid == pid && IsWindowVisible(hWnd)) {',
      '        long ex = GetWindowLongPtr(hWnd, -20).ToInt64();',
      '        long next = (ex | 0x00000080L) & ~0x00040000L;',
      '        if (next != ex) {',
      '          ShowWindow(hWnd, 0);',
      '          SetWindowLongPtr(hWnd, -20, new IntPtr(next));',
      '          ShowWindow(hWnd, 4);',
      '        }',
      '      }',
      '      return true;',
      '    }, IntPtr.Zero);',
      '  }',
      '}',
      '"@',
      '[DannyWinHide]::HideFromTaskbar([uint32]$TargetPid)',
    ].join('\r\n');
    writeFileSync(HIDE_TASKBAR_PS1, ps, 'utf8');
  }
  return HIDE_TASKBAR_PS1;
}

function killOrphanChromeForProfile(profileId: number): void {
  if (process.platform !== 'win32' || !profileId) return;
  try {
    const marker = `profile_${profileId}\\user-data`;
    const ps = `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${marker}*' -and $_.CommandLine -notlike '*--type=*' } | ForEach-Object { & "$env:SystemRoot\\System32\\taskkill.exe" /PID $_.ProcessId /T /F 2>$null | Out-Null }`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', ps], {
      windowsHide: true,
      timeout: 7000,
      stdio: 'ignore',
    });
  } catch {}
}

function hideChromeWindowFromTaskbar(pid: number): void {
  if (process.platform !== 'win32' || !pid || pid <= 0) return;
  try {
    const scriptPath = ensureHideTaskbarScript();
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, String(pid)],
      { windowsHide: true, timeout: 6000 },
      () => {},
    );
  } catch {}
}

async function applyCdpOverrides(page: Page, fp: FingerprintConfig, windowMode = 'tile'): Promise<void> {
  try {
    const cdp = await page.context().newCDPSession(page);
    // CRITICAL FOR GOOGLE SEARCH CONSOLE (GSC) TRUST:
    // NEVER call Network.setUserAgentOverride on desktop Chrome — calling it without full metadata wipes Sec-CH-UA & brands=[]!
    // Only override UA on mobile emulation WITH complete genuine "Google Chrome" userAgentMetadata.
    if (fp.isMobile) {
      const major = String(fp.chromeMajor || '141');
      await cdp
        .send('Network.setUserAgentOverride', {
          userAgent: fp.userAgent,
          acceptLanguage: fp.languages.join(','),
          platform: fp.platform || 'Linux armv8l',
          userAgentMetadata: {
            brands: [
              { brand: 'Google Chrome', version: major },
              { brand: 'Not/A)Brand', version: '8' },
              { brand: 'Chromium', version: major },
            ],
            fullVersionList: [
              { brand: 'Google Chrome', version: `${major}.0.0.0` },
              { brand: 'Not/A)Brand', version: '8.0.0.0' },
              { brand: 'Chromium', version: `${major}.0.0.0` },
            ],
            fullVersion: `${major}.0.0.0`,
            platform: 'Android',
            platformVersion: '14.0.0',
            architecture: '',
            model: 'Pixel 8',
            mobile: true,
          },
        })
        .catch(() => {});
    }
    await cdp.send('Emulation.setTimezoneOverride', { timezoneId: fp.timezone }).catch(() => {});
    await cdp.send('Emulation.setLocaleOverride', { locale: fp.locale }).catch(() => {});
    if (fp.geolocation && typeof fp.geolocation.latitude === 'number') {
      await cdp
        .send('Emulation.setGeolocationOverride', {
          latitude: fp.geolocation.latitude,
          longitude: fp.geolocation.longitude,
          accuracy: fp.geolocation.accuracy || 50,
        })
        .catch(() => {});
    }
    if (fp.isMobile) {
      await cdp
        .send('Emulation.setDeviceMetricsOverride', {
          width: fp.screenWidth,
          height: fp.screenHeight,
          deviceScaleFactor: fp.deviceScaleFactor,
          mobile: true,
        })
        .catch(() => {});
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: fp.maxTouchPoints || 5 }).catch(() => {});
    } else if (windowMode === 'hidden') {
      // Prevent Windows 11 from clamping off-screen hidden windows to narrow mobile width (~480px)
      // Use crisp 1366x768 desktop viewport (~40% less framebuffer RAM than 1920x1080 while keeping 100% desktop layout)
      await cdp
        .send('Emulation.setDeviceMetricsOverride', {
          width: 1366,
          height: 768,
          deviceScaleFactor: 1,
          mobile: false,
        })
        .catch(() => {});
    }
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: buildStealthInitScript(fp) }).catch(() => {});
  } catch {}
}

async function readAllCookiesViaCdp(context: BrowserContext, page: Page): Promise<any[]> {
  try {
    const cdp = await context.newCDPSession(page);
    try {
      const resp = (await cdp.send('Network.getAllCookies')) as { cookies?: any[] };
      if (Array.isArray(resp?.cookies)) {
        return resp.cookies.map((c) => {
          const item: Record<string, unknown> = {
            name: String(c.name || ''),
            value: String(c.value ?? ''),
            domain: String(c.domain || ''),
            path: String(c.path || '/'),
            expires: typeof c.expires === 'number' && c.expires > 0 ? Math.floor(c.expires) : -1,
            httpOnly: Boolean(c.httpOnly),
            secure: Boolean(c.secure),
          };
          // Preserve exact sameSite (omit when Chromium reports unspecified)
          if (c.sameSite === 'Strict') item.sameSite = 'Strict';
          else if (c.sameSite === 'Lax') item.sameSite = 'Lax';
          else if (c.sameSite === 'None' && c.secure) item.sameSite = 'None';
          return item;
        });
      }
    } finally {
      await cdp.detach().catch(() => {});
    }
  } catch {}
  return await context.cookies().catch(() => []);
}

async function injectCookiesViaCdp(context: BrowserContext, page: Page, cookies: any[]): Promise<number> {
  if (!Array.isArray(cookies) || cookies.length === 0) return 0;
  const sanitized = cookies
    .filter((c) => c && typeof c.name === 'string' && c.name.length > 0 && typeof c.domain === 'string' && c.domain.length > 0)
    .map((c) => {
      const rawDomain = String(c.domain).trim();
      const isHostPrefix = c.name.startsWith('__Host-');
      const isHostOnly = isHostPrefix || !rawDomain.startsWith('.');
      const cleanHost = rawDomain.replace(/^\.+/, '');
      const isSecure = Boolean(c.secure) || isHostPrefix || c.name.startsWith('__Secure-');
      const path = isHostPrefix ? '/' : (c.path || '/');
      const scheme = isSecure ? 'https' : 'http';
      const payload: Record<string, unknown> = {
        name: c.name,
        value: String(c.value ?? ''),
        url: `${scheme}://${cleanHost}${path.startsWith('/') ? path : '/' + path}`,
        path,
        httpOnly: Boolean(c.httpOnly),
        secure: isSecure,
      };
      if (c.sameSite === 'Strict') payload.sameSite = 'Strict';
      else if (c.sameSite === 'Lax') payload.sameSite = 'Lax';
      else if (c.sameSite === 'None' && isSecure) payload.sameSite = 'None';
      // RFC 6265bis: ONLY pass `domain` for domain-wide cookies (leading dot); omit `domain` for HostOnly (__Host-*, LSID, OSID)!
      if (!isHostOnly) {
        payload.domain = rawDomain;
      }
      if (typeof c.expires === 'number' && Number.isFinite(c.expires) && c.expires > 0) {
        payload.expires = Math.min(Math.floor(c.expires), 2366841600);
      }
      return payload;
    });

  let injected = 0;
  const cdp = await context.newCDPSession(page);
  try {
    const CHUNK = 150;
    for (let i = 0; i < sanitized.length; i += CHUNK) {
      const batch = sanitized.slice(i, i + CHUNK);
      try {
        await cdp.send('Network.setCookies', { cookies: batch as any });
        injected += batch.length;
      } catch {
        // Fallback per-cookie so 1 malformed cookie never blocks the other 149
        for (const item of batch) {
          try {
            const r = (await cdp.send('Network.setCookie', item as any)) as { success?: boolean };
            if (r?.success !== false) injected++;
          } catch {}
        }
      }
    }
  } finally {
    await cdp.detach().catch(() => {});
  }
  return injected;
}

async function syncLiveCookiesToDb(
  profileId: number,
  context: BrowserContext,
  page: Page,
  triggerHealthCheck = false,
): Promise<boolean> {
  try {
    const targetPage = !page.isClosed() ? page : context.pages().find((p) => !p.isClosed());
    if (!targetPage) return false;
    const liveCookies = await readAllCookiesViaCdp(context, targetPage);
    if (liveCookies.length === 0) return false;

    const prof = getProfile(profileId);
    let existingArr: any[] = [];
    try {
      const arr = JSON.parse(prof?.cookies_json || '[]');
      if (Array.isArray(arr)) existingArr = arr;
    } catch {}

    const existingHasGoogle = existingArr.some(
      (c) => String(c.domain || '').includes('google.com') && (c.name === 'SID' || c.name === '__Secure-1PSID'),
    );
    const liveHasGoogle = liveCookies.some(
      (c) => String(c.domain || '').includes('google.com') && (c.name === 'SID' || c.name === '__Secure-1PSID'),
    );

    const safeToOverwrite =
      (existingArr.length === 0 || liveCookies.length >= Math.floor(existingArr.length * 0.4) || liveHasGoogle) &&
      (!existingHasGoogle || liveHasGoogle);

    if (!safeToOverwrite) return false;

    const prevJson = prof?.cookies_json || '[]';
    const nextJson = JSON.stringify(liveCookies);
    const changed = nextJson !== prevJson;
    if (changed) {
      updateProfile(profileId, { cookies_json: nextJson });
    }
    if (triggerHealthCheck || (changed && liveHasGoogle && String((prof as any)?.login_status || '') !== 'logged_in')) {
      void checkProfileCookieLiveHttp(profileId, { skipLivePull: true }).catch(() => {});
    }
    return changed;
  } catch {
    return false;
  }
}

registerLiveCookiePuller(async (profileId: number) => {
  const sess = activeSessions.get(profileId);
  if (!sess || !sess.browser.isConnected()) return null;
  const activeP = sess.context.pages().find((p) => !p.isClosed()) || sess.page;
  if (!activeP || activeP.isClosed()) return null;
  await syncLiveCookiesToDb(profileId, sess.context, activeP, false);
  const fresh = getProfile(profileId);
  try {
    const arr = JSON.parse(fresh?.cookies_json || '[]');
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
});

export type NetworkOverride = { mode: 'proxy'; proxyId: number } | { mode: 'direct' };

export async function openProfile(
  profileId: number,
  options?: {
    windowMode?: 'tile' | 'normal' | 'hidden';
    skipStartupUrl?: boolean;
    networkOverride?: NetworkOverride;
    useSystemChrome?: boolean;
  },
): Promise<ActiveBrowserSession> {
  const existing = activeSessions.get(profileId);
  if (existing && existing.browser.isConnected()) {
    return existing;
  }

  const inflight = openingLocks.get(profileId);
  if (inflight) return inflight;

  const promise = (async () => {
    const profile = getProfile(profileId);
    if (!profile) throw new Error(`Không tìm thấy Profile ID ${profileId}`);

    const browserDir = join(APP_ROOT, 'browser');
    const standaloneCandidates = [
      join(browserDir, 'chromium-141', 'Chrome-bin', 'chrome.exe'),
    ];
    const configuredPath = getSetting('chrome_path', '').trim();
    const isUngoogled = /ungoogled-chromium/i.test(configuredPath);
    const isConfiguredStandalone =
      configuredPath &&
      !isUngoogled &&
      configuredPath.toLowerCase().startsWith(browserDir.toLowerCase()) &&
      existsSync(configuredPath);

    // STRICT ENGINE LOCK (GSC <a ping> & Cookie v10 Integrity):
    // 1. NEVER use System Google Chrome (v20 App-Bound Encryption -> revokes SIDCC!).
    // 2. NEVER use Ungoogled-Chromium (hard-disables HTML5 <a ping="/url?..."> -> GSC counts 0 clicks!).
    // Always lock to DannyBrowser's standalone Anti-Detect Chromium (pingFired=true, webdriver=false, v10 DPAPI).
    const lockedStandalonePath =
      (isConfiguredStandalone ? configuredPath : '') ||
      standaloneCandidates.find((p) => existsSync(p)) ||
      '';
    if (!lockedStandalonePath) {
      throw new Error(`Không tìm thấy nhân Anti-Detect Chromium (có hỗ trợ <a ping> GSC) trong "${browserDir}".`);
    }
    if (!isConfiguredStandalone) {
      setSetting('chrome_path', lockedStandalonePath);
      setSetting('active_chrome_version', '141.0.7390.125');
    }
    const chromePath = lockedStandalonePath;

    const fp = parseProfileFingerprint(profile);
    // Always keep runtime fingerprint chromeMajor & UA aligned with the currently active Chromium kernel
    const activeMajor = String(getSetting('active_chrome_version', '')).match(/^(\d+)/)?.[1];
    if (activeMajor && fp.chromeMajor !== activeMajor) {
      fp.chromeMajor = activeMajor;
      if (fp.userAgent) {
        fp.userAgent = fp.userAgent.replace(/Chrome\/\d+\.\d+\.\d+\.\d+/g, `Chrome/${activeMajor}.0.0.0`);
      }
    }
    const profileRoot = join(PROFILES_DATA_DIR, `profile_${profile.id}`);
    const userDataDir = join(profileRoot, 'user-data');
    mkdirSync(userDataDir, { recursive: true });
    // Sweep any orphan zombie Chrome still holding this profile's OS lock before spawning a fresh instance
    killOrphanChromeForProfile(profile.id);
    // Clear stale DevTools/Lock files left by any previously terminated Chrome so retries never hang on CDP startup
    for (const stale of ['DevToolsActivePort', 'SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
      try {
        rmSync(join(userDataDir, stale), { force: true });
      } catch {}
    }
    // Ensure incompatible Omnilogin "omni" os_crypt key is cleared BEFORE launching standalone Chromium so new Cookies DB saves cleanly
    prepareDannyUserDataForStandardChrome(userDataDir);

    // Optional local Auth-Proxy tunnel with XXProxy 90s auto-rotate & automatic Direct fallback if expired
    // Supports per-run networkOverride (for 10-thread hybrid Proxy + Direct distribution without mutating profile DB)
    let tunnel: RunningProxyTunnel | null = null;
    const netOvr = options?.networkOverride;
    const effectiveProxyId =
      netOvr?.mode === 'direct'
        ? null
        : netOvr?.mode === 'proxy'
        ? netOvr.proxyId
        : profile.proxy_id;

    if (effectiveProxyId) {
      const proxy = getProxy(effectiveProxyId);
      if (proxy) {
        const resolved = await resolveProxyWithXxRotateAndFallback(proxy);
        if (resolved) {
          tunnel = await startLocalProxyTunnel(resolved);
        }
      }
    }

    const cdpPort = await getFreePort();
    // Always launch real visible on-screen windows (headless: false, NEVER off-screen -3200,-3200 or --headless=new)
    const requestedMode = options?.windowMode || getSetting('window_mode', 'tile');
    const mode = requestedMode === 'hidden' ? 'tile' : requestedMode;
    const rect = computeWindowRect(activeSessions.size, mode, fp);
    const disabledFeatures = 'FlashDeprecationWarning,EnablePasswordsAccountStorage,CalculateNativeWinOcclusion,OptimizationHints';

    const args = [
      `--user-data-dir=${userDataDir}`,
      '--profile-directory=Default',
      `--remote-debugging-port=${cdpPort}`,
      `--remote-debugging-address=127.0.0.1`,
      `--lang=${fp.locale}`,
      `--window-position=${rect.x},${rect.y}`,
      `--window-size=${rect.w},${rect.h}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--password-store=basic',
      '--use-mock-keychain',
      '--hide-crash-restore-bubble',
      '--disable-infobars',
      `--disable-features=${disabledFeatures}`,
      '--disable-background-mode',
      '--disable-timer-throttling',
      '--disable-render-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-external-intent-requests',
      '--disable-ipc-flooding-protection',
      '--disable-notifications',
      '--deny-permission-prompts',
      '--disable-sync',
      '--disable-default-apps',
      '--disable-component-update',
      '--disable-crash-reporter',
      '--noerrdialogs',
      '--mute-audio',
      '--disable-background-media-suspend',
    ];

    if (fp.webrtcMode === 'disable_non_proxied_udp') {
      args.push(
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
        '--webrtc-ip-handling-policy=disable_non_proxied_udp',
      );
    }

    if (tunnel) {
      args.push(`--proxy-server=${tunnel.proxyUrl}`, '--proxy-bypass-list=<-loopback>');
    }

    // Load enabled user extensions (Global or attached to this profile) — omitted when none so zero extension warning bar!
    const extPaths = getExtensionPathsForProfile(profile.id);
    if (extPaths.length > 0) {
      args.push(`--load-extension=${extPaths.join(',')}`);
    }

    args.push('about:blank');

    const proc = spawn(chromePath, args, {
      detached: false,
      stdio: 'ignore',
      windowsHide: false,
    });

    try {
      const wsEndpoint = await waitForCdpEndpoint(cdpPort, 22000);
      const browser = await chromium.connectOverCDP(wsEndpoint);
      const context = browser.contexts()[0] || (await browser.newContext());
      const stealthScript = buildStealthInitScript(fp);
      await context.addInitScript(stealthScript).catch(() => {});

      const page = context.pages()[0] || (await context.newPage());
      await applyCdpOverrides(page, fp, mode);

      // Debounced auto-save + INSTANT auto-detection of Google Phone Verification even during manual login!
      let navSyncTimer: NodeJS.Timeout | null = null;
      const scheduleAuthCookieSync = (p: Page) => {
        p.on('framenavigated', (frame) => {
          if (frame !== p.mainFrame()) return;
          const activeSess = activeSessions.get(profile.id);
          if (activeSess) activeSess.lastActivePage = p;
          const u = frame.url();
          // Instant detection when manual login hits Google phone verification, device prompt, passkey, or bad account
          if (/accounts\.google\.com\/.*(challenge\/iap|challenge\/ipp|idvreenable|speedbump\/idv)/i.test(u)) {
            setProfileLoginStatus(profile.id, 'need_phone');
          } else if (/accounts\.google\.com\/.*(challenge\/dp|challenge\/az)/i.test(u)) {
            setProfileLoginStatus(profile.id, 'need_device');
          } else if (/accounts\.google\.com\/.*(challenge\/pk|challenge\/sk)/i.test(u)) {
            setProfileLoginStatus(profile.id, 'dead_account', 'Yêu cầu Passkey');
          } else if (/accounts\.google\.com\/.*challenge\/ootp/i.test(u)) {
            setProfileLoginStatus(profile.id, 'dead_account', 'Lỗi mail khôi phục');
          } else if (/^https:\/\/accounts\.google\.com\//i.test(u)) {
            // Also check after 1.5s if page renders wrong password, not-found/disabled, or mandatory phone input
            setTimeout(() => {
              if (!activeSessions.has(profile.id) || p.isClosed()) return;
              void p
                .evaluate(() => {
                  const txt = (document.body?.innerText || '').toLowerCase();
                  if (txt.includes('wrong password') || txt.includes('mật khẩu không chính xác')) {
                    return 'wrong_pass';
                  }
                  if (
                    txt.includes("couldn't find this account") ||
                    txt.includes("couldn't find your google account") ||
                    txt.includes('không tìm thấy tài khoản này') ||
                    txt.includes('không tìm thấy tài khoản google') ||
                    txt.includes('your account has been disabled') ||
                    txt.includes('tài khoản của bạn đã bị vô hiệu hóa')
                  ) {
                    return 'dead_account';
                  }
                  const hasTel = Boolean(document.querySelector('input[type="tel"], #phoneNumberId, input[name="phoneNumber"]'));
                  if (!hasTel) return '';
                  const btns = Array.from(document.querySelectorAll('button, a')).map((b) => (b.textContent || '').trim().toLowerCase());
                  const hasSkip = btns.some((t) => t === 'skip' || t === 'not now' || t === 'bỏ qua' || t === 'để sau');
                  return !hasSkip ? 'need_phone' : '';
                })
                .then((detected) => {
                  if (detected === 'wrong_pass') setProfileLoginStatus(profile.id, 'dead_account', 'Sai mật khẩu');
                  else if (detected === 'dead_account') setProfileLoginStatus(profile.id, 'dead_account', 'Không tồn tại / Khóa');
                  else if (detected === 'need_phone') setProfileLoginStatus(profile.id, 'need_phone');
                })
                .catch(() => {});
            }, 1500);
          }

          if (/^https:\/\/(www\.google\.com|mail\.google\.com|myaccount\.google\.com|accounts\.google\.com|www\.youtube\.com)/i.test(u)) {
            if (navSyncTimer) clearTimeout(navSyncTimer);
            navSyncTimer = setTimeout(() => {
              if (!activeSessions.has(profile.id)) return;
              void syncLiveCookiesToDb(profile.id, context, p, true);
            }, 2200);
          }
        });
      };
      scheduleAuthCookieSync(page);

      // Automatically apply CDP overrides & live cookie auto-save to every new tab opened manually or by scripts
      context.on('page', (newPage) => {
        const activeSess = activeSessions.get(profile.id);
        if (activeSess) activeSess.lastActivePage = newPage;
        void applyCdpOverrides(newPage, fp, mode);
        scheduleAuthCookieSync(newPage);
      });

      // Restore saved cookies if Chromium's live cookie jar is missing them or missing Google auth cookies
      try {
        const savedCookies = JSON.parse(profile.cookies_json || '[]');
        if (Array.isArray(savedCookies) && savedCookies.length > 0) {
          const liveCookies = await readAllCookiesViaCdp(context, page);
          const hasLiveGoogleAuth = liveCookies.some(
            (c) => String(c.domain || '').includes('google.com') && (c.name === 'SID' || c.name === '__Secure-1PSID'),
          );
          const hasSavedGoogleAuth = savedCookies.some(
            (c: any) => String(c.domain || '').includes('google.com') && (c.name === 'SID' || c.name === '__Secure-1PSID'),
          );
          if (liveCookies.length < Math.min(100, Math.floor(savedCookies.length * 0.4)) || (hasSavedGoogleAuth && !hasLiveGoogleAuth)) {
            await injectCookiesViaCdp(context, page, savedCookies);
          }
        }
      } catch {}

      const session: ActiveBrowserSession = {
        profileId: profile.id,
        profileName: profile.name,
        cdpPort,
        wsEndpoint,
        pid: proc.pid || 0,
        proc,
        browser,
        context,
        page,
        tunnel,
        fingerprint: fp,
        startedAt: new Date().toISOString(),
      };

      activeSessions.set(profile.id, session);
      updateProfile(profile.id, { status: 'running', last_opened_at: session.startedAt });

      // Periodically sync live cookies every 5s while open so manual login saves immediately & closing Chrome via X never loses cookies!
      session.cookieSyncTimer = setInterval(() => {
        if (!activeSessions.has(profile.id) || !browser.isConnected()) return;
        const activeP = context.pages().find((p) => !p.isClosed()) || page;
        void syncLiveCookiesToDb(profile.id, context, activeP, false);
      }, 5_000);

      const taskkillExe = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
      const killProcessTree = (pid: number) => {
        if (!pid || pid <= 0) return;
        if (process.platform === 'win32') {
          execFile(taskkillExe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      };

      const cleanup = async () => {
        if (!activeSessions.has(profile.id)) return;
        if (session.cookieSyncTimer) clearInterval(session.cookieSyncTimer);
        if (navSyncTimer) clearTimeout(navSyncTimer);
        activeSessions.delete(profile.id);
        updateProfile(profile.id, { status: 'stopped' });
        if (tunnel) await tunnel.close().catch(() => {});
        // Prevent zombie Chrome trees on Windows if CDP disconnects while browser process stays alive
        if (proc.exitCode === null && !proc.killed && proc.pid) {
          setTimeout(() => {
            if (proc.exitCode === null && proc.pid) killProcessTree(proc.pid);
          }, 2000);
        }
        // Re-check saved cookie status right after Chrome closes via X button
        void checkProfileCookieLiveHttp(profile.id).catch(() => {});
      };

      browser.once('disconnected', () => {
        void cleanup();
      });
      proc.once('exit', () => {
        void cleanup();
      });

      if (!options?.skipStartupUrl && profile.startup_url && /^https?:\/\//i.test(profile.startup_url)) {
        void page.goto(profile.startup_url, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }

      return session;
    } catch (err) {
      try {
        if (process.platform === 'win32' && proc.pid && proc.pid > 0) {
          const taskkillExe = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
          execFile(taskkillExe, ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
        } else {
          proc.kill('SIGKILL');
        }
      } catch {}
      if (tunnel) await tunnel.close().catch(() => {});
      throw err;
    }
  })();

  openingLocks.set(profileId, promise);
  try {
    return await promise;
  } finally {
    openingLocks.delete(profileId);
  }
}

export async function closeProfile(profileId: number): Promise<boolean> {
  const sess = activeSessions.get(profileId);
  if (!sess) {
    killOrphanChromeForProfile(profileId);
    updateProfile(profileId, { status: 'stopped' });
    return false;
  }
  if (sess.cookieSyncTimer) clearInterval(sess.cookieSyncTimer);
  activeSessions.delete(profileId);
  const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
    Promise.race([p, new Promise<null>((resolve) => setTimeout(() => resolve(null), ms))]);

  try {
    await withTimeout(syncLiveCookiesToDb(profileId, sess.context, sess.page, false), 3500);
    updateProfile(profileId, { status: 'stopped' });
  } catch {
    updateProfile(profileId, { status: 'stopped' });
  }
  // Graceful Chromium shutdown via CDP Browser.close (hard-capped at 3s so hung tabs never block a worker!)
  try {
    const activeP = sess.context.pages().find((p) => !p.isClosed()) || sess.page;
    const cdp = await withTimeout(sess.context.newCDPSession(activeP), 2500);
    if (cdp) {
      await withTimeout(cdp.send('Browser.close').catch(() => {}), 2500);
    } else {
      await withTimeout(sess.browser.close().catch(() => {}), 2500);
    }
  } catch {
    await withTimeout(sess.browser.close().catch(() => {}), 2500);
  }
  await new Promise<void>((resolve) => {
    if (sess.proc.exitCode !== null) return resolve();
    const taskkillExe = process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'taskkill.exe') : 'taskkill.exe';
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && sess.pid > 0) {
          execFile(taskkillExe, ['/PID', String(sess.pid), '/T', '/F'], { windowsHide: true }, () => resolve());
          return;
        }
        if (!sess.proc.killed) sess.proc.kill('SIGKILL');
      } catch {}
      resolve();
    }, 3500);
    sess.proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (sess.tunnel) {
    await sess.tunnel.close().catch(() => {});
  }
  // Instantly re-verify Google cookie status in background (~300ms) so UI flips to "Đã login" right after Danny finishes logging in
  void checkProfileCookieLiveHttp(profileId).catch(() => {});
  return true;
}

export async function closeAllProfiles(): Promise<number> {
  const ids = Array.from(activeSessions.keys());
  await Promise.all(ids.map((id) => closeProfile(id)));
  return ids.length;
}

export function getSession(profileId: number): ActiveBrowserSession | null {
  const s = activeSessions.get(profileId);
  if (!s || !s.browser.isConnected()) return null;
  return s;
}

export function getActivePage(profileId: number): Page | null {
  const s = getSession(profileId);
  if (!s) return null;
  const pages = s.context.pages().filter((p) => !p.isClosed());
  if (s.lastActivePage && !s.lastActivePage.isClosed() && pages.includes(s.lastActivePage)) {
    return s.lastActivePage;
  }
  return pages[pages.length - 1] || s.page;
}

/**
 * Resolves the ACTUAL currently visible/focused foreground tab of a running profile
 * so Live Monitor NEVER gets stuck showing an inactive background tab!
 */
export async function getForegroundPage(profileId: number): Promise<{ page: Page; tabIndex: number; tabCount: number } | null> {
  const s = getSession(profileId);
  if (!s) return null;
  const pages = s.context.pages().filter((p) => !p.isClosed());
  if (pages.length === 0) return null;
  if (pages.length === 1) return { page: pages[0], tabIndex: 0, tabCount: 1 };

  const probes = await Promise.all(
    pages.map(async (p, idx) => {
      try {
        const st = await Promise.race([
          p.evaluate(() => ({
            visible: document.visibilityState === 'visible',
            focused: document.hasFocus(),
            url: location.href,
          })),
          new Promise<{ visible: boolean; focused: boolean; url: string }>((r) =>
            setTimeout(() => r({ visible: false, focused: false, url: p.url() }), 450),
          ),
        ]);
        return { p, idx, ...st };
      } catch {
        return { p, idx, visible: false, focused: false, url: '' };
      }
    }),
  );

  // Priority: focused+visible > visible (non-blank) > any visible > lastActivePage > newest tab
  const pick =
    probes.find((x) => x.focused && x.visible) ||
    probes.find((x) => x.visible && x.url && x.url !== 'about:blank') ||
    probes.find((x) => x.visible) ||
    probes.find((x) => s.lastActivePage && x.p === s.lastActivePage) ||
    probes[probes.length - 1];

  return pick ? { page: pick.p, tabIndex: pick.idx, tabCount: pages.length } : null;
}

export function listRunningSessions() {
  return Array.from(activeSessions.values()).map((s) => ({
    profileId: s.profileId,
    profileName: s.profileName,
    cdpPort: s.cdpPort,
    wsEndpoint: s.wsEndpoint,
    pid: s.pid,
    startedAt: s.startedAt,
    url: (() => {
      try {
        const p = getActivePage(s.profileId);
        return p ? p.url() : '';
      } catch {
        return '';
      }
    })(),
  }));
}

export async function getProfileCookies(profileId: number) {
  const sess = getSession(profileId);
  if (sess) {
    const cookies = await readAllCookiesViaCdp(sess.context, sess.page);
    if (cookies.length > 0) {
      updateProfile(profileId, { cookies_json: JSON.stringify(cookies) });
      return cookies;
    }
  }
  const prof = getProfile(profileId);
  try {
    return JSON.parse(prof?.cookies_json || '[]');
  } catch {
    return [];
  }
}

export async function setProfileCookies(profileId: number, cookies: any[]) {
  updateProfile(profileId, { cookies_json: JSON.stringify(cookies) });
  const sess = getSession(profileId);
  if (sess && Array.isArray(cookies) && cookies.length > 0) {
    await injectCookiesViaCdp(sess.context, sess.page, cookies);
  }
}

export async function getDomSnapshot(profileId: number) {
  const page = getActivePage(profileId);
  if (!page) throw new Error(`Profile ${profileId} chưa mở trình duyệt`);
  return await page.evaluate(() => {
    const interactive = Array.from(
      document.querySelectorAll('a[href], button, input, textarea, select, [role="button"], [role="tab"]'),
    )
      .slice(0, 80)
      .map((el, idx) => {
        const r = el.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) return null;
        return {
          idx,
          tag: el.tagName.toLowerCase(),
          id: el.id || undefined,
          name: el.getAttribute('name') || undefined,
          type: el.getAttribute('type') || undefined,
          text: (el.textContent || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 80),
          href: el.getAttribute('href')?.slice(0, 140) || undefined,
          placeholder: el.getAttribute('placeholder') || undefined,
        };
      })
      .filter(Boolean);

    return {
      url: window.location.href,
      title: document.title,
      textPreview: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000),
      interactiveCount: interactive.length,
      interactive,
    };
  });
}

export function deleteProfileDataDir(profileId: number): void {
  const dir = join(PROFILES_DATA_DIR, `profile_${profileId}`);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}
