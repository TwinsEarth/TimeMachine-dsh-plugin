/**
 * Node entry for Cordis. The implementation lives in `src/` so the package
 * remains readable when installed under a DSH profile.
 */
export { apply, default, inject, name, registerRoutes, ROUTE_PATHS, ROUTE_PREFIX, RESTORE_CONFIRM } from '../src/plugin.mjs';
