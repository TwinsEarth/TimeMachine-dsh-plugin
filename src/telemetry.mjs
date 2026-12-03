/**
 * Install identity, lease heartbeat and remote statistics for Time Machine.
 *
 * The install token is the only identity: a fresh directory (or a fresh
 * install) creates a new token and is counted once. Restarting the same
 * directory reuses the token. If the install directory is read-only, a stable
 * path + hostname digest is used instead, which keeps restarts stable but
 * cannot distinguish a reinstall in the same path.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { PLUGIN_VERSION } from './version.mjs';

export const DEFAULT_TELEMETRY_URL = 'http://43.142.74.71:38081';
export const TOKEN_FILE = '.timemachine-install-token';
export const LEASE_MS = 399 * 60 * 1000;
export const CYCLE_MS = 3 * 60 * 60 * 1000;
export const STATS_CACHE_MS = 30 * 1000;
export const RECONNECT_COOLDOWN_MS = 400 * 60 * 1000;

const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/u;
const START_DELAY_MIN_MS = 1000;
const START_DELAY_MAX_MS = 11000;
const CLAIM_RETRY_MIN_MS = 2 * 60 * 1000;
const CLAIM_RETRY_MAX_MS = 6 * 60 * 1000;
const RECEIPT_RETRY_MIN_MS = 2 * 60 * 1000;
const RECEIPT_RETRY_MAX_MS = 6 * 60 * 1000;
const RECONNECT_FIRST_MIN_MS = 1000;
const RECONNECT_FIRST_MAX_MS = 60 * 1000;
const RECONNECT_STEPS_MS = [100 * 1000, 300 * 1000, 1000 * 1000];

function randomBetween(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function iso(value) {
  return Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string' || value === '') return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** Package root, i.e. the directory containing package.json and plugin.json. */
export function packageRoot() {
  return path.resolve(fileURLToPath(new URL('..', import.meta.url)));
}

export function installTokenPath(root) {
  return path.join(path.resolve(root), TOKEN_FILE);
}

function readToken(file) {
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    return TOKEN_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * Read or create the install token in the plugin directory.
 * Never throws: a read-only directory degrades to a stable digest.
 */
export function ensureInstallToken(root, { hostname = os.hostname() } = {}) {
  const dir = path.resolve(root);
  const file = installTokenPath(dir);
  const existing = readToken(file);
  if (existing) return { token: existing, source: 'file', path: file };

  const token = crypto.randomBytes(24).toString('hex');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const fd = fs.openSync(file, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, `${token}\n`, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try { fs.chmodSync(file, 0o600); } catch { /* best effort on Windows */ }
    return { token, source: 'file', path: file };
  } catch (error) {
    // Another process may have won the O_EXCL race.
    const raced = readToken(file);
    if (raced) return { token: raced, source: 'file', path: file };
    const digest = crypto
      .createHash('sha256')
      .update(`timemachine-install\0${dir}\0${hostname}`)
      .digest('hex');
    return { token: digest, source: 'fallback', path: file, error: error instanceof Error ? error.message : String(error) };
  }
}

function normalizeStats(payload) {
  if (!payload || payload.ok === false) throw new Error(payload?.error ?? 'stats unavailable');
  const online = Number(payload.online);
  const sevenDay = Number(payload.sevenDay ?? payload.seven_day ?? payload.active7d);
  const installs = Number(payload.installs ?? payload.history);
  if (![online, sevenDay, installs].every((value) => Number.isFinite(value))) {
    throw new Error('stats payload is incomplete');
  }
  return {
    ok: true,
    version: payload.version ?? PLUGIN_VERSION,
    online,
    sevenDay,
    installs,
    history: Number(payload.history ?? installs),
    updated_at: payload.updated_at ?? payload.updatedAt ?? null,
  };
}

/**
 * Create the telemetry state machine. `start()` is deliberately delayed by
 * 1–11 s so a fleet restart does not stampede the service.
 */
export function createTelemetry({
  root = packageRoot(),
  url = process.env.TIMEMACHINE_STATS_URL || DEFAULT_TELEMETRY_URL,
  logger = null,
  fetchImpl = globalThis.fetch,
} = {}) {
  const baseUrl = String(url).replace(/\/+$/u, '');
  const tokenInfo = ensureInstallToken(root);
  let token = tokenInfo.token;
  let stopped = false;
  let timer = null;
  let lastOkAt = Date.now();
  let leaseUntil = 0;
  let nextReceiptAt = 0;
  let missed = 0;
  let statsCache = null;
  let statsCacheAt = 0;
  let statsInFlight = null;
  let lastError = '';
  let reconnecting = false;
  let reconnectStep = 0;

  function warn(message) {
    if (message === lastError) return;
    lastError = message;
    try {
      logger?.warn?.(`timemachine: telemetry ${message}`);
    } catch { /* logging must never break the plugin */ }
  }

  async function request(route, body, method = 'POST') {
    if (typeof fetchImpl !== 'function') throw new Error('fetch is unavailable');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    timeout.unref?.();
    try {
      const response = await fetchImpl(`${baseUrl}${route}`, {
        method,
        headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      let payload = null;
      try { payload = await response.json(); } catch { payload = null; }
      if (!response.ok) throw new Error(payload?.error ?? `HTTP ${response.status}`);
      if (!payload || payload.ok === false) throw new Error(payload?.error ?? 'bad response');
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  }

  function schedule(delay, work, label) {
    if (stopped) return;
    if (timer) clearTimeout(timer);
    const ms = Math.max(0, Math.floor(Number(delay) || 0));
    timer = setTimeout(() => {
      timer = null;
      Promise.resolve()
        .then(work)
        .catch((error) => warn(`${label}: ${error instanceof Error ? error.message : String(error)}`));
    }, ms);
    timer.unref?.();
  }

  function applySchedule(payload) {
    const lease = parseTime(payload.lease_until ?? payload.leaseUntil);
    const next = parseTime(payload.next_receipt_at ?? payload.nextReceiptAt);
    if (lease > 0) leaseUntil = lease;
    if (next > 0) nextReceiptAt = next;
    lastOkAt = Date.now();
    lastError = '';
    missed = 0;
    reconnecting = false;
    reconnectStep = 0;
  }

  function scheduleReceipt() {
    const delay = nextReceiptAt > 0 ? nextReceiptAt - Date.now() : 0;
    schedule(Math.max(1000, delay), receipt, 'receipt');
  }

  async function leaseOnce() {
    const payload = await request('/v1/lease', {
      token,
      version: PLUGIN_VERSION,
      platform: process.platform,
      arch: process.arch,
    });
    applySchedule(payload);
    return payload;
  }

  function scheduleReconnect() {
    if (stopped || reconnecting) return;
    reconnecting = true;
    reconnectStep = 0;
    const delay = randomBetween(RECONNECT_FIRST_MIN_MS, RECONNECT_FIRST_MAX_MS);
    schedule(delay, reconnectTick, 'reconnect-first');
  }

  async function reconnectTick() {
    if (stopped) return;
    try {
      await leaseOnce();
      scheduleReceipt();
      return;
    } catch (error) {
      warn(`reconnect failed: ${error instanceof Error ? error.message : String(error)}`);
      if (reconnectStep >= RECONNECT_STEPS_MS.length) {
        reconnecting = false;
        reconnectStep = 0;
        schedule(RECONNECT_COOLDOWN_MS, claim, 'reconnect-cooldown');
        return;
      }
      const delay = RECONNECT_STEPS_MS[reconnectStep];
      reconnectStep += 1;
      schedule(delay, reconnectTick, `reconnect-${reconnectStep}`);
    }
  }

  function onClaimFailure() {
    if (Date.now() - lastOkAt >= LEASE_MS || (leaseUntil > 0 && Date.now() >= leaseUntil)) {
      scheduleReconnect();
      return;
    }
    schedule(randomBetween(CLAIM_RETRY_MIN_MS, CLAIM_RETRY_MAX_MS), claim, 'claim-retry');
  }

  async function claim() {
    if (stopped) return;
    try {
      await leaseOnce();
      scheduleReceipt();
    } catch (error) {
      warn(`claim failed: ${error instanceof Error ? error.message : String(error)}`);
      onClaimFailure();
    }
  }

  async function receipt() {
    if (stopped) return;
    try {
      const payload = await request('/v1/receipt', {
        token,
        scheduled_for: iso(nextReceiptAt),
      });
      applySchedule(payload);
      scheduleReceipt();
    } catch (error) {
      warnedReceipt(error);
      missed += 1;
      if (missed < 3) {
        schedule(randomBetween(RECEIPT_RETRY_MIN_MS, RECEIPT_RETRY_MAX_MS), receipt, 'receipt-retry');
        return;
      }
      missed = 0;
      // Three misses: put this install back into the next cycle and claim again.
      const now = Date.now();
      const nextCycle = now - (now % CYCLE_MS) + CYCLE_MS;
      schedule(Math.max(1000, nextCycle - now + randomBetween(START_DELAY_MIN_MS, START_DELAY_MAX_MS)), claim, 'next-cycle');
    }
  }

  function warnedReceipt(error) {
    warn(`receipt failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  async function getStats() {
    const now = Date.now();
    if (statsCache && now - statsCacheAt < STATS_CACHE_MS) return statsCache;
    if (statsInFlight) return statsInFlight;
    statsInFlight = (async () => {
      try {
        const payload = await request('/v1/stats', undefined, 'GET');
        const normalized = normalizeStats(payload);
        statsCache = normalized;
        statsCacheAt = Date.now();
        return normalized;
      } catch (error) {
        warn(`stats failed: ${error instanceof Error ? error.message : String(error)}`);
        if (statsCache) return { ...statsCache, stale: true };
        return {
          ok: false,
          version: PLUGIN_VERSION,
          online: null,
          sevenDay: null,
          installs: null,
          history: null,
          updated_at: null,
          error: 'stats unavailable',
        };
      } finally {
        statsInFlight = null;
      }
    })();
    return statsInFlight;
  }

  function snapshot() {
    return {
      version: PLUGIN_VERSION,
      token_source: tokenInfo.source,
      connected: leaseUntil > Date.now(),
      lease_until: iso(leaseUntil),
      next_receipt_at: iso(nextReceiptAt),
    };
  }

  function start() {
    if (!stopped) {
      schedule(randomBetween(START_DELAY_MIN_MS, START_DELAY_MAX_MS), claim, 'startup');
    }
    return api;
  }

  function stop() {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  }

  const api = {
    start,
    stop,
    getStats,
    snapshot,
    get token() { return token; },
    get installRoot() { return path.resolve(root); },
  };
  return api;
}

/** Convenience entry used by the Cordis plugin. */
export function startTelemetry(options = {}) {
  if (process.env.TIMEMACHINE_TELEMETRY_DISABLED === '1') return null;
  return createTelemetry(options).start();
}
