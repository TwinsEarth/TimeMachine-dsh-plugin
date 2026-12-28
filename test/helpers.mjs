import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { compressFrame } from '../src/archive/zstd.mjs';
import { sessionDir } from '../src/util/paths.mjs';

export function makeTemp(prefix = 'timemachine-test-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return {
    dir,
    remove() {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

export function writeSession(home, cwd, id, events = []) {
  const file = path.join(sessionDir(home, cwd, id), 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const header = JSON.stringify({
    type: 'session',
    version: 4,
    id,
    createdAt: Date.now(),
    cwd,
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'default',
  });
  const chunks = [compressFrame(Buffer.from(`${header}\n`, 'utf8'))];
  for (const event of events) chunks.push(compressFrame(Buffer.from(`${JSON.stringify(event)}\n`, 'utf8')));
  fs.writeFileSync(file, Buffer.concat(chunks));
  return file;
}

export function writeProfile(home, profile = 'desktop', options = {}) {
  const dir = path.join(home, 'profiles', profile);
  fs.mkdirSync(dir, { recursive: true });
  const plugins = options.plugins ?? [
    '@deepseek-ai/dsh-base',
    '@deepseek-ai/dsh-experimental-auto-review',
    '@twinsearth/dsh-2xray',
    'dshmarket',
  ];
  const packageJson = {
    name: 'dsh-profile',
    private: true,
    dsh: { profile: { bundles: plugins } },
    dependencies: Object.fromEntries(plugins.map((name) => [name, '1.0.0'])),
  };
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify(packageJson, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: ui-theme',
    '  config:',
    '    fontSize: 16',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ark:',
    '        model: deepseek-v4.1-flash',
    '- id: dshmarket',
    '  name: dshmarket',
    '  disabled: false',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'cordis.yml'), '[]\n');
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - '.'\n");
  fs.writeFileSync(path.join(dir, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return dir;
}

export function writeRegistry(home, workspaces) {
  const ids = workspaces.map((row) => row.id);
  const document = {
    unit: { name: 'workspace', version: 2 },
    global: {
      initialized: true,
      defaultWorkspaceId: ids[0] ?? null,
      workspaceIds: ids,
      archivedSessionIds: workspaces.flatMap((row) => row.archived ?? []),
      pinnedSessionIds: workspaces.flatMap((row) => row.pinned ?? []),
    },
    tables: {
      workspaces: Object.fromEntries(workspaces.map((row) => [row.id, {
        path: row.path,
        title: row.title,
        sessionIds: row.sessionIds,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }])),
    },
  };
  const file = path.join(home, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
  return file;
}

/** Workspace domain version 3 (DSH 0.4.0+): directories live in `tables.environments`. */
export function writeRegistryV3(home, workspaces) {
  const ids = workspaces.map((row) => row.id);
  const environmentIdFor = (row) => row.environmentId ?? `env-${row.id}`;
  const document = {
    unit: { name: 'workspace', version: 3 },
    global: {
      initialized: true,
      ...(ids.length > 0 ? { defaultWorkspaceId: ids[0] } : {}),
      workspaceIds: ids,
      archivedSessionIds: workspaces.flatMap((row) => row.archived ?? []),
      pinnedSessionIds: workspaces.flatMap((row) => row.pinned ?? []),
    },
    tables: {
      workspaces: Object.fromEntries(workspaces.map((row) => [row.id, {
        title: row.title,
        defaultEnvironmentId: environmentIdFor(row),
        sessionIds: row.sessionIds,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }])),
      environments: Object.fromEntries(workspaces.map((row) => [environmentIdFor(row), {
        resources: Array.isArray(row.resources) ? row.resources : [{ kind: 'dir', path: row.path }],
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      }])),
    },
  };
  const file = path.join(home, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(document, null, 2)}\n`);
  return file;
}

export function writeState(home, name, value) {
  const file = path.join(home, 'storages', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

export function writeAttachment(home, name, content = 'attachment') {
  const file = path.join(home, 'attachments', 'v1', 'objects', name.slice(0, 2), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function makeHome(options = {}) {
  const temp = makeTemp();
  const home = temp.dir;
  const profile = options.profile ?? 'desktop';
  const workspacePath = options.workspacePath ?? path.join(home, 'workspace');
  const workspaceId = options.workspaceId ?? '11111111-1111-4111-8111-111111111111';
  const sessionA = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
  const sessionB = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
  writeProfile(home, profile, options);
  writeSession(home, workspacePath, sessionA, [
    { type: 'message', role: 'user', text: 'hello' },
    { type: 'message', role: 'assistant', text: 'world' },
  ]);
  writeSession(home, workspacePath, sessionB, [{ type: 'message', role: 'user', text: 'archived' }]);
  writeRegistry(home, [{
    id: workspaceId,
    path: workspacePath,
    title: 'Test Workspace',
    sessionIds: [sessionA, sessionB],
    archived: [sessionB],
  }]);
  writeState(home, 'ui.json', { theme: 'dark', fontSize: 16 });
  writeAttachment(home, 'ab'.repeat(32), 'attachment-bytes');
  return { temp, home, profile, workspacePath, workspaceId, sessionA, sessionB };
}
