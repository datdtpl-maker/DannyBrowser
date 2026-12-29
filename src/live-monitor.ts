// TypeScript (Node.js ESM, Windows) — Live Multi-Screen Preview & Traffic/SEO Analytics Aggregator

import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getForegroundPage, listRunningSessions } from './browser-manager.js';
import { getSetting, listProfiles } from './db.js';
import { getTelegramStatus } from './telegram-controller.js';

const KEY_DERMA_DIR = 'C:\\Users\\Admin\\Desktop\\key_derma';

type CachedShot = { dataUrl: string; capturedAt: number; title: string; url: string };
const shotCache = new Map<number, CachedShot>();

/**
 * Deletes stale DannyBrowser rank-qa output JSON files so every new pump run starts cleanly at 0
 * and NEVER mixes statistics from previous runs or deleted profiles.
 */
export function clearStaleRankOutputFiles(keepNewerThanMs = 0): number {
  if (!existsSync(KEY_DERMA_DIR)) return 0;
  let removed = 0;
  const files = readdirSync(KEY_DERMA_DIR).filter((f) => /^(danny-rank-qa-output|rank-qa-output)-p\d+\.json$/i.test(f));
  for (const f of files) {
    const full = join(KEY_DERMA_DIR, f);
    try {
      if (keepNewerThanMs > 0) {
        const mtime = statSync(full).mtimeMs;
        if (mtime >= keepNewerThanMs) continue;
      }
      rmSync(full, { force: true });
      removed++;
    } catch {}
  }
  return removed;
}

function formatChannelKeyword(siteObj: any): string {
  const kw = String(siteObj?.keyword || '').trim();
  if (kw) return kw.slice(0, 65);
  const ch = String(siteObj?.trafficChannel || '').toLowerCase();
  if (ch === 'direct_brand' || ch.includes('direct')) {
    const rawUrl = String(siteObj?.siteAudit?.startUrl || siteObj?.finalUrl || '').trim();
    if (rawUrl) {
      try {
        const u = new URL(rawUrl);
        const pathPart = u.pathname.replace(/\/+$/, '');
        if (pathPart && pathPart !== '/') {
          const slug = decodeURIComponent(pathPart.split('/').pop() || pathPart).slice(0, 48);
          return `[Direct] ${slug}`;
        }
      } catch {}
    }
    return '[Direct] Truy cập trực tiếp';
  }
  return '—';
}

async function captureThrottledShot(profileId: number): Promise<CachedShot | null> {
  const cached = shotCache.get(profileId);
  if (cached && Date.now() - cached.capturedAt < 2200) {
    return cached;
  }
  const fg = await getForegroundPage(profileId);
  if (!fg || fg.page.isClosed()) return null;
  const { page, tabIndex, tabCount } = fg;

  const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> =>
    Promise.race([p.catch(() => fallback), new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms))]);

  try {
    // Capture live compositor frame directly via CDP (never freezes waiting on Playwright fonts/animations!)
    let b64 = '';
    const cdp = await withTimeout(page.context().newCDPSession(page), 1200, null as any);
    if (cdp) {
      try {
        const res = await withTimeout(
          cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 48, fromSurface: true }),
          2000,
          null as any,
        );
        if (res?.data) b64 = String(res.data);
      } finally {
        await cdp.detach().catch(() => {});
      }
    }
    if (!b64) {
      const buf = await withTimeout(page.screenshot({ type: 'jpeg', quality: 45, timeout: 1800 }), 2000, null as Buffer | null);
      if (buf) b64 = buf.toString('base64');
    }

    const title = await withTimeout(page.title(), 900, '');
    const url = page.url();
    if (!b64) return cached || null;
    const tabPrefix = tabCount > 1 ? `[Tab ${tabIndex + 1}/${tabCount}] ` : '';
    const next: CachedShot = {
      dataUrl: `data:image/jpeg;base64,${b64}`,
      capturedAt: Date.now(),
      title: `${tabPrefix}${String(title || url || '').slice(0, 74)}`,
      url: String(url || '').slice(0, 140),
    };
    shotCache.set(profileId, next);
    return next;
  } catch {
    return cached || null;
  }
}

export type TrafficStatRow = {
  profileId: number;
  updatedAt: string;
  dermaChannel: string;
  dermaKeyword: string;
  dermaRank: number;
  dermaPages: number;
  pharmaChannel: string;
  pharmaKeyword: string;
  pharmaRank: number;
  pharmaPages: number;
};

function readRecentTrafficStats(): {
  rows: TrafficStatRow[];
  totals: {
    profilesReported: number;
    dermaPages: number;
    pharmaPages: number;
    dermaSerpHits: number;
    pharmaSerpHits: number;
  };
} {
  const rows: TrafficStatRow[] = [];
  let dermaPages = 0;
  let pharmaPages = 0;
  let dermaSerpHits = 0;
  let pharmaSerpHits = 0;

  if (existsSync(KEY_DERMA_DIR)) {
    const validProfileIds = new Set(listProfiles().map((p) => p.id));
    const sessionStartMs = Number(getSetting('pump_session_started_at_ms', '0')) || 0;
    const files = readdirSync(KEY_DERMA_DIR).filter((f) => /^(danny-rank-qa-output|rank-qa-output)-p\d+\.json$/i.test(f));
    const seen = new Map<number, { mtime: number; path: string }>();
    for (const f of files) {
      const m = f.match(/-p(\d+)\.json$/i);
      if (!m) continue;
      const pid = Number(m[1]);
      if (!validProfileIds.has(pid)) continue;
      const full = join(KEY_DERMA_DIR, f);
      try {
        const mtime = statSync(full).mtimeMs;
        if (sessionStartMs > 0 && mtime < sessionStartMs) continue;
        const prev = seen.get(pid);
        if (!prev || mtime > prev.mtime) seen.set(pid, { mtime, path: full });
      } catch {}
    }

    for (const [pid, info] of seen.entries()) {
      try {
        const j = JSON.parse(readFileSync(info.path, 'utf8'));
        const dp = Number(j?.derma?.siteAudit?.visitedPages?.length || j?.derma?.pagesVisited || j?.derma?.pages || 0);
        const pp = Number(j?.pharma?.siteAudit?.visitedPages?.length || j?.pharma?.pagesVisited || j?.pharma?.pages || 0);
        const dr = Number(j?.derma?.googleRank || 0);
        const pr = Number(j?.pharma?.googleRank || 0);
        dermaPages += dp;
        pharmaPages += pp;
        if (dr > 0) dermaSerpHits++;
        if (pr > 0) pharmaSerpHits++;
        rows.push({
          profileId: pid,
          updatedAt: new Date(info.mtime).toISOString(),
          dermaChannel: String(j?.derma?.trafficChannel || '—'),
          dermaKeyword: formatChannelKeyword(j?.derma),
          dermaRank: dr,
          dermaPages: dp,
          pharmaChannel: String(j?.pharma?.trafficChannel || '—'),
          pharmaKeyword: formatChannelKeyword(j?.pharma),
          pharmaRank: pr,
          pharmaPages: pp,
        });
      } catch {}
    }
  }

  rows.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  return {
    rows: rows.slice(0, 30),
    totals: {
      profilesReported: rows.length,
      dermaPages,
      pharmaPages,
      dermaSerpHits,
      pharmaSerpHits,
    },
  };
}

export async function getLiveMonitorSnapshot(includeScreenshots = true) {
  const running = listRunningSessions();
  const screens = await Promise.all(
    running.map(async (s) => {
      const shot = includeScreenshots ? await captureThrottledShot(s.profileId) : null;
      return {
        profileId: s.profileId,
        profileName: s.profileName,
        cdpPort: s.cdpPort,
        pid: s.pid,
        startedAt: s.startedAt,
        url: shot?.url || s.url || 'about:blank',
        title: shot?.title || `Profile ${s.profileName}`,
        screenshot: shot?.dataUrl || '',
      };
    }),
  );

  // Prune stale cache entries
  const activeIds = new Set(running.map((r) => r.profileId));
  for (const k of shotCache.keys()) {
    if (!activeIds.has(k)) shotCache.delete(k);
  }

  return {
    timestamp: new Date().toISOString(),
    runningCount: running.length,
    telegram: getTelegramStatus(),
    screens,
    traffic: readRecentTrafficStats(),
  };
}
