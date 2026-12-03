/**
 * Server half of @twinsearth/timemachine-dsh-plugin.
 *
 * The plugin needs no Cordis service to mount. When the host exposes a
 * Connection service the panel routes are registered; otherwise it still loads
 * and reports why the routes are absent.
 *
 *   GET  /api/twinsearth/timemachine/health
 *   GET  /api/twinsearth/timemachine/status
 *   GET  /api/twinsearth/timemachine/stats
 *   GET  /api/twinsearth/timemachine/estimate
 *   POST /api/twinsearth/timemachine/create
 *   POST /api/twinsearth/timemachine/plan
 *   POST /api/twinsearth/timemachine/restore
 *   POST /api/twinsearth/timemachine/import
 *   POST /api/twinsearth/timemachine/inspect
 *   POST /api/twinsearth/timemachine/repair-guides
 *   POST /api/twinsearth/timemachine/settings
 *   POST /api/twinsearth/timemachine/auto/run
 */

import {
  createAuto,
  createManual,
  getEstimate,
  getStatus,
  importPoint,
  inspectPoint,
  pickerUnavailable,
  plan,
  repairGuides,
  restore,
  saveSettings,
  startAutoScheduler,
} from './service.mjs';
import { startTelemetry } from './telemetry.mjs';
import { PLUGIN_VERSION } from './version.mjs';

export const name = 'timemachine';
export const inject = [];

export const ROUTE_PREFIX = '/api/twinsearth/timemachine';
export const ROUTE_PATHS = Object.freeze({
  health: `${ROUTE_PREFIX}/health`,
  status: `${ROUTE_PREFIX}/status`,
  stats: `${ROUTE_PREFIX}/stats`,
  estimate: `${ROUTE_PREFIX}/estimate`,
  create: `${ROUTE_PREFIX}/create`,
  plan: `${ROUTE_PREFIX}/plan`,
  restore: `${ROUTE_PREFIX}/restore`,
  import: `${ROUTE_PREFIX}/import`,
  inspect: `${ROUTE_PREFIX}/inspect`,
  repairGuides: `${ROUTE_PREFIX}/repair-guides`,
  settings: `${ROUTE_PREFIX}/settings`,
  autoRun: `${ROUTE_PREFIX}/auto/run`,
});

export const RESTORE_CONFIRM = 'restore';
const NO_STORE = Object.freeze({ 'cache-control': 'no-store' });

function json(payload, init = {}) {
  return Response.json(payload, { headers: NO_STORE, ...init });
}

function fail(reason_code, detail, status = 400) {
  return json({ ok: false, reason_code, detail }, { status });
}

async function readBody(request) {
  try {
    const body = await request.json();
    return body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

/**
 * Mount the routes. Exported so tests can drive it with a fake registry.
 * @param {object} ctx
 * @param {object} rawConfig
 * @param {{dshHome?: string, runner?: Function, pnpmFile?: string|null}} [deps]
 */
export function registerRoutes(ctx, rawConfig, deps = {}) {
  const report = { mounted: false, reason: 'the host has no Connection service', paths: Object.values(ROUTE_PATHS) };
  if (typeof ctx?.inject !== 'function') return report;
  ctx.inject(['connection'], (webCtx) => {
    const registry = webCtx?.connection?.fetch;
    if (registry === undefined || typeof registry.register !== 'function') {
      report.reason = 'the connection service carries no fetch registry';
      return;
    }
    let busy = false;
    const guarded = async (label, work) => {
      if (busy) return fail('TIMEMACHINE_BUSY', '另一个备份/还原操作正在运行，请稍后再试', 409);
      busy = true;
      try {
        return await work();
      } catch (error) {
        ctx.logger?.warn?.(`${name}: ${label} failed: ${error instanceof Error ? error.message : String(error)}`);
        return fail('TIMEMACHINE_INTERNAL', error instanceof Error ? error.message : String(error), 500);
      } finally {
        busy = false;
      }
    };
    const register = (method, url, handler) => {
      registry.register({
        path: url,
        methods: [method],
        requestBody: 'buffered',
        fetch: async (request) => {
          if (request.method !== method) return fail('METHOD_NOT_ALLOWED', `${request.method} is not allowed`, 405);
          return handler(request);
        },
      });
    };

    register('GET', ROUTE_PATHS.health, async () => json({ ok: true, plugin: name, version: PLUGIN_VERSION, mounted: true }));
    register('GET', ROUTE_PATHS.status, async () => json(getStatus(rawConfig, deps)));
    register('GET', ROUTE_PATHS.stats, async () => json(await (deps.telemetry?.getStats?.() ?? {
      ok: false,
      version: PLUGIN_VERSION,
      online: null,
      sevenDay: null,
      installs: null,
      error: 'telemetry unavailable',
    })));
    register('GET', ROUTE_PATHS.estimate, async () => json({ ok: true, ...getEstimate(rawConfig, deps) }));
    register('POST', ROUTE_PATHS.create, async (request) => guarded('create', async () => {
      const body = await readBody(request);
      const result = body.kind === 'auto'
        ? await createAuto(rawConfig, deps)
        : await createManual(rawConfig, deps);
      return json(result, { status: result.ok ? 200 : 400 });
    }));
    register('POST', ROUTE_PATHS.autoRun, async () => guarded('auto', async () => json(await createAuto(rawConfig, deps))));
    register('POST', ROUTE_PATHS.plan, async (request) => {
      const body = await readBody(request);
      const result = plan(rawConfig, body, deps);
      return json(result, { status: result.ok ? 200 : 400 });
    });
    register('POST', ROUTE_PATHS.restore, async (request) => {
      const body = await readBody(request);
      if (body.confirm !== RESTORE_CONFIRM) {
        return fail('TIMEMACHINE_CONFIRM_REQUIRED', `pass confirm:"${RESTORE_CONFIRM}" to apply a restore`);
      }
      return guarded('restore', async () => {
        const result = await restore(rawConfig, body, deps);
        return json(result, { status: result.ok ? 200 : 400 });
      });
    });
    register('POST', ROUTE_PATHS.import, async (request) => {
      const body = await readBody(request);
      return guarded('import', async () => {
        const result = importPoint(rawConfig, body, deps);
        return json(result, { status: result.ok ? 200 : 400 });
      });
    });
    register('POST', ROUTE_PATHS.inspect, async (request) => {
      const body = await readBody(request);
      const result = inspectPoint(rawConfig, body, deps);
      return json(result, { status: result.ok ? 200 : 400 });
    });
    register('POST', ROUTE_PATHS.repairGuides, async (request) => {
      const body = await readBody(request);
      return guarded('repair-guides', async () => {
        const result = repairGuides(rawConfig, body, deps);
        return json(result, { status: result.ok ? 200 : 400 });
      });
    });
    register('POST', ROUTE_PATHS.settings, async (request) => {
      const body = await readBody(request);
      const result = saveSettings(rawConfig, body, deps);
      return json(result);
    });
    register('POST', `${ROUTE_PREFIX}/pick-root`, async () => json(pickerUnavailable('文件夹')));
    register('POST', `${ROUTE_PREFIX}/pick-file`, async () => json(pickerUnavailable('还原点文件')));
    report.mounted = true;
    report.reason = null;
  });
  return report;
}

/**
 * Cordis entry point. The returned disposer also carries the mount report.
 * @param {object} ctx
 * @param {object} [config]
 * @param {{dshHome?: string, runner?: Function, pnpmFile?: string|null}} [deps]
 */
export function apply(ctx, config = {}, deps = {}) {
  const runtimeDeps = {
    ...deps,
    getWorkspaceRegistry: () => {
      try {
        return ctx?.get?.('workspaceRegistry');
      } catch {
        return undefined;
      }
    },
  };
  if (runtimeDeps.telemetry === undefined) {
    try {
      runtimeDeps.telemetry = startTelemetry({ logger: ctx.logger });
    } catch (error) {
      runtimeDeps.telemetry = null;
      ctx.logger?.warn?.(`${name}: telemetry did not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const routes = registerRoutes(ctx, config, runtimeDeps);
  ctx.logger?.info?.(`${name}: routes ${routes.mounted ? 'mounted' : `not mounted (${routes.reason})`}`);
  const stopScheduler = startAutoScheduler({
    dshHome: deps.dshHome,
    getConfig: () => config,
    onRun: async () => { await createAuto(config, runtimeDeps); },
    onError: (error) => {
      ctx.logger?.warn?.(`${name}: automatic restore point failed: ${error instanceof Error ? error.message : String(error)}`);
    },
  });
  let disposed = false;
  ctx.effect?.(() => () => {
    disposed = true;
    stopScheduler();
    runtimeDeps.telemetry?.stop?.();
  });
  const dispose = () => {
    disposed = true;
    stopScheduler();
    runtimeDeps.telemetry?.stop?.();
  };
  for (const [key, value] of Object.entries({
    ok: true,
    mounted: true,
    plugin: name,
    routes: Object.values(ROUTE_PATHS),
    routes_mounted: routes.mounted,
    routes_reason: routes.reason,
    disposed: () => disposed,
  })) {
    dispose[key] = value;
  }
  dispose.displayName = name;
  return dispose;
}

export default apply;
