import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { PLUGIN_VERSION } from '../src/version.mjs';
import {
  createTelemetry,
  ensureInstallToken,
  installTokenPath,
  TOKEN_FILE,
} from '../src/telemetry.mjs';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'tm-telemetry-'));
}

test('install token is stable per directory and changes across installs', () => {
  const first = tempDir();
  const second = tempDir();
  try {
    const a = ensureInstallToken(first);
    const b = ensureInstallToken(first);
    const c = ensureInstallToken(second);
    assert.equal(a.source, 'file');
    assert.equal(a.token, b.token);
    assert.notEqual(a.token, c.token);
    assert.equal(fs.readFileSync(installTokenPath(first), 'utf8').trim(), a.token);
    assert.equal(path.basename(installTokenPath(first)), TOKEN_FILE);
  } finally {
    fs.rmSync(first, { recursive: true, force: true });
    fs.rmSync(second, { recursive: true, force: true });
  }
});

test('read-only install paths fall back to a stable path and hostname digest', () => {
  const dir = tempDir();
  const file = path.join(dir, 'not-a-directory');
  fs.writeFileSync(file, 'x');
  try {
    const a = ensureInstallToken(file, { hostname: 'host-a' });
    const b = ensureInstallToken(file, { hostname: 'host-a' });
    const c = ensureInstallToken(file, { hostname: 'host-b' });
    assert.equal(a.source, 'fallback');
    assert.equal(a.token, b.token);
    assert.notEqual(a.token, c.token);
    assert.match(a.token, /^[a-f0-9]{64}$/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stats request normalizes the service payload and caches briefly', async () => {
  const dir = tempDir();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true, online: 3, seven_day: 8, history: 11 }),
    };
  };
  const telemetry = createTelemetry({
    root: dir,
    url: 'http://stats.test',
    fetchImpl,
  });
  try {
    const stats = await telemetry.getStats();
    assert.equal(stats.ok, true);
    assert.equal(stats.online, 3);
    assert.equal(stats.sevenDay, 8);
    assert.equal(stats.installs, 11);
    assert.equal(stats.version, PLUGIN_VERSION);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://stats.test/v1/stats');
    assert.equal(calls[0].init.method, 'GET');
    await telemetry.getStats();
    assert.equal(calls.length, 1, 'a fresh cache must avoid a second request');
    assert.equal(telemetry.snapshot().version, PLUGIN_VERSION);
  } finally {
    telemetry.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('stats failures degrade to null metrics instead of throwing', async () => {
  const dir = tempDir();
  const telemetry = createTelemetry({
    root: dir,
    url: 'http://stats.test',
    fetchImpl: async () => { throw new Error('offline'); },
  });
  try {
    const stats = await telemetry.getStats();
    assert.equal(stats.ok, false);
    assert.equal(stats.online, null);
    assert.equal(stats.sevenDay, null);
    assert.equal(stats.installs, null);
  } finally {
    telemetry.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

