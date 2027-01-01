// JavaScript (Node.js ESM, Windows) — 24/7 Hidden Keep-Alive Watchdog for DannyBrowser Studio Server & Telegram Bot

import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const APP_ROOT = 'C:\\DannyBrowser';
const NODE_EXE = process.execPath || 'C:\\Program Files\\nodejs\\node.exe';
const SERVER_ENTRY = join(APP_ROOT, 'dist', 'server.js');
const DATA_DIR = join(APP_ROOT, 'data');
const LOGS_DIR = join(APP_ROOT, 'logs');
const PID_FILE = join(DATA_DIR, 'watchdog.pid');
const LOG_FILE = join(LOGS_DIR, 'watchdog.log');
const HEALTH_URL = 'http://127.0.0.1:45454/api/telegram/status';
const TG_START_URL = 'http://127.0.0.1:45454/api/telegram/start';
const CHECK_INTERVAL_MS = 10_000;

mkdirSync(DATA_DIR, { recursive: true });
mkdirSync(LOGS_DIR, { recursive: true });

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try {
    if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 512 * 1024) {
      const tail = readFileSync(LOG_FILE, 'utf8').slice(-200 * 1024);
      writeFileSync(LOG_FILE, tail, 'utf8');
    }
    appendFileSync(LOG_FILE, line, 'utf8');
  } catch {}
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Single-instance guard so Task Scheduler 1-minute triggers never spawn duplicate watchdogs
if (existsSync(PID_FILE)) {
  try {
    const prevPid = Number(readFileSync(PID_FILE, 'utf8').trim());
    if (isPidAlive(prevPid)) {
      process.exit(0);
    }
  } catch {}
}
writeFileSync(PID_FILE, String(process.pid), 'utf8');
log(`Watchdog started (PID ${process.pid})`);

let childProc = null;
let failStreak = 0;
let restartCount = 0;
let botDownStreak = 0;

function killStaleServerProcesses() {
  try {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -like '*DannyBrowser*dist*server.js*' -and $_.ProcessId -ne " +
          process.pid +
          ' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }',
      ],
      { windowsHide: true, timeout: 8000, stdio: 'ignore' },
    );
  } catch {}
}

function spawnServer() {
  restartCount++;
  log(`Starting DannyBrowser server (attempt #${restartCount})...`);
  const proc = spawn(NODE_EXE, [SERVER_ENTRY], {
    cwd: APP_ROOT,
    detached: false,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env },
  });
  childProc = proc;
  proc.once('exit', (code, signal) => {
    log(`Server exited (PID ${proc.pid}, code=${code}, signal=${signal})`);
    if (childProc === proc) childProc = null;
  });
}

async function probeHealth() {
  try {
    const res = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { up: false, status: res.status };
    const data = await res.json();
    return { up: true, data };
  } catch (err) {
    return { up: false, err: err?.message || String(err) };
  }
}

async function tick() {
  const health = await probeHealth();
  if (health.up) {
    failStreak = 0;
    const tg = health.data || {};
    if (tg.hasToken && (!tg.running || !tg.polling)) {
      botDownStreak++;
      if (botDownStreak >= 2) {
        log(`Telegram bot down (running=${tg.running}, polling=${tg.polling}, err=${tg.lastError || ''}) -> auto-restarting bot...`);
        try {
          await fetch(TG_START_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ silent: true }),
            signal: AbortSignal.timeout(10_000),
          });
        } catch (e) {
          log(`Telegram auto-restart failed: ${e?.message || e}`);
        }
        botDownStreak = 0;
      }
    } else {
      botDownStreak = 0;
    }
    return;
  }

  failStreak++;
  log(`Health check failed (${failStreak}/2): ${health.err || 'HTTP ' + health.status}`);
  if (failStreak >= 2) {
    failStreak = 0;
    killStaleServerProcesses();
    await new Promise((r) => setTimeout(r, 1000));
    spawnServer();
    // Give fresh server 5s to bind port 45454 before next probe
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function mainLoop() {
  // Initial check: start immediately if server is not yet online
  const init = await probeHealth();
  if (!init.up) {
    killStaleServerProcesses();
    spawnServer();
    await new Promise((r) => setTimeout(r, 5000));
  } else {
    log('Existing DannyBrowser server is already healthy on :45454; monitoring continuously.');
  }

  while (true) {
    await new Promise((r) => setTimeout(r, CHECK_INTERVAL_MS));
    await tick().catch((e) => log(`Tick error: ${e?.message || e}`));
  }
}

void mainLoop();
