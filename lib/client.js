window.__ModuleLoader__.load({
  id: '@twinsearth/timemachine-dsh-plugin',
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });

    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useMemo, useRef, useState } = React;

    const PREFIX = '/api/twinsearth/timemachine';
    const STYLE_ID = 'timemachine-dsh-style';
    const PANEL_ID = 'timemachine';
    const SIDEBAR_AUTO_HIDE_MS = 10_000;
    const CAPTION_DISCOVERY_MS = 30_000;

    async function request(path, init = {}) {
      const response = await fetch(PREFIX + path, {
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...(init.headers ?? {}) },
        ...init,
      });
      let body;
      try {
        body = await response.json();
      } catch {
        body = { ok: false, reason_code: 'TIMEMACHINE_BAD_RESPONSE', detail: `HTTP ${response.status}` };
      }
      if (!response.ok || body?.ok === false) {
        const error = new Error(body?.detail ?? body?.reason_code ?? `HTTP ${response.status}`);
        error.payload = body;
        throw error;
      }
      return body;
    }

    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return value;
      return date.toLocaleString('zh-CN', { hour12: false });
    }

    function formatBytes(value) {
      const bytes = Number(value);
      if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
      if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
      if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
      if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
      return `${bytes} B`;
    }

    function countText(point) {
      const counts = point?.counts ?? point?.point?.counts ?? {};
      return `会话 ${counts.sessions ?? 0} · 配置 ${counts.config ?? 0} · 状态 ${counts.state ?? 0} · 插件 ${counts.plugins ?? 0}`;
    }

    function pointKindLabel(value) {
      const kind = typeof value === 'string' ? value : value?.point?.kind ?? value?.kind;
      return kind === 'auto' ? '自动' : kind === 'imported' ? '导入' : '手动';
    }

    function allPointRows(status) {
      const rows = [];
      for (const kind of ['manual', 'auto', 'imported']) {
        for (const row of status?.stores?.[kind]?.points ?? []) {
          if (row?.ok !== false && typeof row.file === 'string') rows.push({ ...row, store_kind: kind });
        }
      }
      rows.sort((a, b) => String(b?.point?.created_at ?? '').localeCompare(String(a?.point?.created_at ?? '')));
      return rows;
    }

    function defaultFolderFile(status) {
      return allPointRows(status)[0]?.file ?? null;
    }

    function isTreePathOpen(path, openPath) {
      if (path === '') return true;
      return typeof openPath === 'string' && (openPath === path || openPath.startsWith(`${path}/`));
    }

    function baseName(file) {
      const parts = String(file ?? '').split(/[\\/]/u);
      return parts[parts.length - 1] || '还原点';
    }

    function platformName(platform = null) {
      return platform ?? (typeof navigator === 'undefined'
        ? ''
        : `${navigator.userAgentData?.platform ?? ''} ${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`);
    }

    function isMacPlatform(platform = null) {
      return /mac|darwin/iu.test(String(platformName(platform)));
    }

    function sidebarLabel(platform = null) {
      return isMacPlatform(platform) ? '时间机器' : '一键还原点';
    }

    function panelTitle(platform = null) {
      return isMacPlatform(platform) ? 'DeepSeekHarness：时间机器' : 'DeepSeekHarness：一键还原点';
    }

    function latestLocalPoint(status) {
      const points = [
        ...(status?.stores?.manual?.points ?? []),
        ...(status?.stores?.auto?.points ?? []),
      ].filter((point) => typeof point?.file === 'string' && point.ok !== false);
      points.sort((a, b) => String(b?.point?.created_at ?? '').localeCompare(String(a?.point?.created_at ?? '')));
      return points[0] ?? null;
    }

    async function pickDirectory() {
      const api = typeof window === 'undefined' ? null : window.__DSH_DIRECTORY_PICKER__;
      if (api === null || api === undefined || typeof api.pick !== 'function') return null;
      try { return await api.pick(); } catch { return null; }
    }

    function pickFile() {
      return new Promise((resolve) => {
        if (typeof document === 'undefined') return resolve(null);
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.zst,.tar.zst,application/zstd,application/octet-stream';
        input.style.display = 'none';
        (document.body ?? document.documentElement).appendChild(input);
        let settled = false;
        const finish = (value) => {
          if (settled) return;
          settled = true;
          input.remove();
          resolve(value);
        };
        input.addEventListener('change', () => {
          const file = input.files?.[0] ?? null;
          if (file === null) return finish(null);
          const paths = typeof window === 'undefined' ? null : window.__DSH_HOST_PATHS__;
          const absolute = paths !== null && paths !== undefined && typeof paths.pathFor === 'function'
            ? paths.pathFor(file)
            : (typeof file.path === 'string' ? file.path : null);
          finish(typeof absolute === 'string' && absolute !== '' ? absolute : null);
        }, { once: true });
        input.addEventListener('cancel', () => finish(null), { once: true });
        input.click();
        window.setTimeout(() => finish(null), 120_000);
      });
    }

    function injectStyle(doc) {
      if (doc === null || doc === undefined || doc.getElementById === undefined) return null;
      if (doc.getElementById(STYLE_ID) !== null) return null;
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `
.tm-root{color:var(--dsh-text-primary,#1f2329);font:13px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;display:flex;flex-direction:column;gap:12px;min-width:0}
.tm-page{height:100%;min-height:0;display:flex;justify-content:center;padding:18px 20px;box-sizing:border-box}
.tm-pageScroll{width:100%;max-width:1080px;height:100%;max-height:calc(100vh - 36px);min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;scrollbar-width:thin;scrollbar-color:#9ca3af transparent;padding-right:8px;box-sizing:border-box;border-radius:8px}
.tm-pageScroll:focus-visible{outline:2px solid rgba(37,99,235,.35);outline-offset:2px}
.tm-pageScroll::-webkit-scrollbar{width:10px;height:10px}
.tm-pageScroll::-webkit-scrollbar-track{background:transparent}
.tm-pageScroll::-webkit-scrollbar-thumb{background:#b6bcc6;border-radius:999px;border:2px solid transparent;background-clip:content-box;min-height:36px}
.tm-pageScroll::-webkit-scrollbar-thumb:hover{background:#8b93a1;background-clip:content-box}
.tm-pageBody{min-width:0}
.tm-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}
.tm-headRight{display:flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-left:auto;min-width:0}
.tm-headActions{flex-wrap:nowrap}
.tm-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.tm-pill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--dsh-border,#e5e7eb);background:var(--dsh-bg-primary,#fff);border-radius:999px;padding:5px 10px;font-size:12px;line-height:1;white-space:nowrap;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.tm-version{font-weight:650;color:var(--dsh-text-primary,#111827)}
.tm-metrics{color:var(--dsh-text-secondary,#4b5563);font-variant-numeric:tabular-nums}
.tm-metrics b{color:var(--dsh-text-primary,#111827);font-weight:650}
.tm-metricsSep{color:var(--dsh-text-tertiary,#9ca3af);margin:0 1px}
.tm-dot{width:7px;height:7px;border-radius:999px;background:#9ca3af;display:inline-block;flex:none}
.tm-dot.online{background:#22c55e;box-shadow:0 0 0 2px rgba(34,197,94,.16)}
.tm-title{font-size:17px;font-weight:650;letter-spacing:.01em;margin:0}
.tm-sub{color:var(--dsh-text-secondary,#6b7280);font-size:12px;margin-top:4px;word-break:break-all}
.tm-card{background:var(--dsh-bg-primary,#fff);border:1px solid var(--dsh-border,#e5e7eb);border-radius:12px;padding:14px;box-shadow:0 1px 2px rgba(0,0,0,.03)}
.tm-cardTitle{font-weight:600;font-size:13px;margin:0 0 10px;display:flex;align-items:center;gap:8px;justify-content:space-between;flex-wrap:wrap}
.tm-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tm-grow{flex:1;min-width:160px}
.tm-muted{color:var(--dsh-text-secondary,#6b7280);font-size:12px}
.tm-mono{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px;word-break:break-all}
.tm-tag{display:inline-flex;align-items:center;gap:4px;padding:2px 7px;border-radius:999px;background:var(--dsh-bg-secondary,#f3f4f6);color:var(--dsh-text-secondary,#4b5563);font-size:11px;white-space:nowrap}
.tm-tag.ok{background:#e8f7ee;color:#177245}
.tm-tag.warn{background:#fff4e5;color:#9a5b00}
.tm-tag.bad{background:#fef2f2;color:#991b1b}
.tm-btn{appearance:none;border:1px solid var(--dsh-border,#d1d5db);background:var(--dsh-bg-primary,#fff);color:inherit;border-radius:8px;padding:6px 11px;font-size:12px;cursor:pointer;line-height:1.3}
.tm-btn:hover:not(:disabled){border-color:#9ca3af;background:var(--dsh-bg-secondary,#f9fafb)}
.tm-btn:disabled{opacity:.5;cursor:not-allowed}
.tm-btn.primary{background:#2563eb;border-color:#2563eb;color:#fff;font-weight:600}
.tm-btn.primary:hover:not(:disabled){background:#1d4ed8;border-color:#1d4ed8}
.tm-btn.success{background:#15803d;border-color:#15803d;color:#fff;font-weight:600}
.tm-btn.success:hover:not(:disabled){background:#166534;border-color:#166534}
.tm-btn.danger{background:#b91c1c;border-color:#b91c1c;color:#fff}
.tm-btn.danger:hover:not(:disabled){background:#991b1b;border-color:#991b1b}
.tm-btn.ghost{border-color:transparent;background:transparent;padding:4px 6px}
.tm-btn.ghost:hover:not(:disabled){background:var(--dsh-bg-secondary,#f3f4f6)}
.tm-input{border:1px solid var(--dsh-border,#d1d5db);background:var(--dsh-bg-primary,#fff);color:inherit;border-radius:8px;padding:6px 9px;font-size:12px;min-width:0}
.tm-input:focus{outline:2px solid rgba(37,99,235,.25);border-color:#2563eb}
.tm-check{display:flex;align-items:flex-start;gap:8px;padding:8px 10px;border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;background:var(--dsh-bg-secondary,#fafafa);cursor:pointer;flex:1;min-width:180px}
.tm-check input{margin-top:2px;accent-color:#2563eb}
.tm-check b{font-size:12px;display:block;margin-bottom:2px}
.tm-check span{color:var(--dsh-text-secondary,#6b7280);font-size:11px}
.tm-tabs{display:flex;gap:4px;padding:3px;background:var(--dsh-bg-secondary,#f3f4f6);border-radius:9px;width:max-content;max-width:100%;flex-wrap:wrap}
.tm-tab{border:0;background:transparent;color:var(--dsh-text-secondary,#4b5563);border-radius:7px;padding:5px 10px;font-size:12px;cursor:pointer}
.tm-tab.active{background:var(--dsh-bg-primary,#fff);color:inherit;box-shadow:0 1px 2px rgba(0,0,0,.08);font-weight:600}
.tm-list{display:flex;flex-direction:column;gap:8px}
.tm-point{border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:6px;background:var(--dsh-bg-primary,#fff)}
.tm-pointTop{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tm-pointTime{font-weight:600;font-size:12px}
.tm-pointMeta{color:var(--dsh-text-secondary,#6b7280);font-size:11px;display:flex;gap:10px;flex-wrap:wrap}
.tm-pointActions{display:flex;gap:6px;margin-left:auto;flex-wrap:wrap}
.tm-empty{border:1px dashed var(--dsh-border,#d1d5db);border-radius:10px;padding:20px;text-align:center;color:var(--dsh-text-secondary,#6b7280);font-size:12px}
.tm-banner{border-radius:10px;padding:9px 12px;font-size:12px;display:flex;align-items:flex-start;justify-content:space-between;gap:10px}
.tm-banner.error{background:#fef2f2;border:1px solid #fecaca;color:#991b1b}
.tm-banner.warn{background:#fffbeb;border:1px solid #fcd34d;color:#92400e}
.tm-banner.success{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46}
.tm-banner.info{background:#eff6ff;border:1px solid #bfdbfe;color:#1e40af}
.tm-input-error{border-color:#dc2626!important;background:#fef2f2!important;color:#991b1b!important}
.tm-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(120px,1fr));gap:8px}
.tm-kv{border:1px solid var(--dsh-border,#e5e7eb);border-radius:9px;padding:8px 10px;background:var(--dsh-bg-secondary,#fafafa)}
.tm-kv b{display:block;font-size:15px;line-height:1.2;margin-bottom:2px}
.tm-kv span{font-size:11px;color:var(--dsh-text-secondary,#6b7280)}
.tm-details{border:1px solid var(--dsh-border,#e5e7eb);border-radius:10px;padding:0 12px;background:var(--dsh-bg-secondary,#fafafa)}
.tm-details summary{cursor:pointer;padding:9px 0;font-size:12px;font-weight:600;color:var(--dsh-text-secondary,#4b5563)}
.tm-detailsBody{padding:0 0 10px;font-size:11px;color:var(--dsh-text-secondary,#6b7280);line-height:1.6;display:flex;flex-direction:column;gap:8px}
.tm-plugin{display:flex;align-items:center;gap:8px;padding:5px 0;border-top:1px dashed var(--dsh-border,#e5e7eb);flex-wrap:wrap}
.tm-plugin:first-child{border-top:0}
.tm-yaml{margin:0;padding:8px;background:#0f172a;color:#e2e8f0;border-radius:8px;font:11px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word}
.tm-folderSelect{min-width:260px;flex:1}
.tm-tree{margin-top:10px;padding-top:6px;border-top:1px solid var(--dsh-border,#e5e7eb);display:flex;flex-direction:column;gap:1px}
.tm-treeHead{display:grid;grid-template-columns:minmax(150px,.9fr) minmax(160px,1.1fr);gap:8px;padding:0 0 5px 22px;color:var(--dsh-text-secondary,#6b7280);font-size:10px}
.tm-treeRow{display:grid;grid-template-columns:14px minmax(150px,.9fr) minmax(160px,1.1fr);gap:8px;align-items:start;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:4px 0;font:inherit;font-size:11px;border-radius:6px}
.tm-treeRow.dir{cursor:pointer}
.tm-treeRow.dir:hover{background:var(--dsh-bg-secondary,#f9fafb)}
.tm-treeGlyph{color:var(--dsh-text-secondary,#6b7280);font-size:10px;line-height:1.7;user-select:none}
.tm-treeName{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all;min-width:0}
.tm-treeDesc{color:var(--dsh-text-secondary,#6b7280);line-height:1.55;min-width:0}
.tm-treeSize{display:inline-block;margin-left:6px;color:var(--dsh-text-secondary,#9ca3af);white-space:nowrap}
.tm-point.selected{border-color:#2563eb;box-shadow:0 0 0 1px rgba(37,99,235,.18)}
.tm-modalMask{position:fixed;inset:0;background:rgba(15,23,42,.45);z-index:1000;display:flex;align-items:center;justify-content:center;padding:18px}
.tm-modal{background:var(--dsh-bg-primary,#fff);color:var(--dsh-text-primary,#111827);border-radius:14px;max-width:680px;width:100%;max-height:86vh;overflow:auto;padding:18px;box-shadow:0 20px 60px rgba(0,0,0,.25);display:flex;flex-direction:column;gap:12px}
.tm-modal h3{margin:0;font-size:15px}
.tm-modal ul{margin:0;padding-left:18px;font-size:12px;color:var(--dsh-text-secondary,#4b5563);line-height:1.7}
.tm-modal .tm-row{justify-content:flex-end}
.tm-icon{width:18px;height:18px;display:block}
.tm-sessionRow{display:flex;gap:8px;align-items:center;padding:4px 0;border-top:1px dashed var(--dsh-border,#e5e7eb);font-size:11px;flex-wrap:wrap}
.tm-sessionRow:first-child{border-top:0}
.tm-sessionId{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;word-break:break-all}
@media (max-width:760px){.tm-headRight{width:100%;justify-content:flex-start;margin-left:0}.tm-headActions{flex-wrap:wrap}}
@media (max-width:640px){.tm-pointActions{margin-left:0}.tm-card{padding:12px}.tm-treeHead{display:none}.tm-treeRow{grid-template-columns:14px minmax(0,1fr);row-gap:2px}.tm-treeDesc{grid-column:2;font-size:11px}}
`;
      (doc.head ?? doc.documentElement).appendChild(style);
      return () => {
        try { style.remove(); } catch { /* already gone */ }
      };
    }

    function Banner({ kind = 'info', title, detail, onClose }) {
      if (title === null || title === undefined || title === '') return null;
      return h('div', { className: `tm-banner ${kind}` }, [
        h('span', { key: 't' }, [h('b', { key: 'b' }, title), detail ? h('div', { key: 'd', className: 'tm-muted' }, detail) : null]),
        onClose ? h('button', { key: 'x', type: 'button', className: 'tm-btn ghost', onClick: onClose, 'aria-label': '关闭' }, '×') : null,
      ]);
    }

    function useStatus() {
      const [status, setStatus] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState(null);
      const mounted = useRef(true);
      const refresh = useCallback(async () => {
        setLoading(true);
        try {
          const next = await request('/status');
          if (mounted.current) {
            setStatus(next);
            setError(null);
          }
          return next;
        } catch (caught) {
          if (mounted.current) setError(caught.payload ?? { reason_code: 'TIMEMACHINE_STATUS_FAILED', detail: caught.message });
          return null;
        } finally {
          if (mounted.current) setLoading(false);
        }
      }, []);
      useEffect(() => {
        mounted.current = true;
        void refresh();
        return () => { mounted.current = false; };
      }, [refresh]);
      return { status, loading, error, refresh, setError };
    }

    function useStats() {
      const [stats, setStats] = useState(null);
      const mounted = useRef(true);
      const refresh = useCallback(async () => {
        try {
          const next = await request('/stats');
          if (mounted.current) setStats(next);
          return next;
        } catch (caught) {
          if (mounted.current) {
            setStats(caught.payload ?? {
              ok: false,
              online: null,
              sevenDay: null,
              installs: null,
            });
          }
          return null;
        }
      }, []);
      useEffect(() => {
        mounted.current = true;
        void refresh();
        const timer = setInterval(() => { void refresh(); }, 60_000);
        return () => {
          mounted.current = false;
          clearInterval(timer);
        };
      }, [refresh]);
      return stats;
    }

    function HeaderBadges({ status, stats }) {
      const version = typeof status?.version === 'string' && status.version !== '' ? status.version : '…';
      const numeric = (value) => (value === null || value === undefined || value === ''
        ? null
        : (Number.isFinite(Number(value)) ? Number(value) : null));
      const online = numeric(stats?.online);
      const sevenDay = numeric(stats?.sevenDay);
      const installs = numeric(stats?.installs);
      const live = stats?.ok !== false && online !== null;
      return h('div', { className: 'tm-badges', 'data-tm-badges': 'true' }, [
        h('span', {
          key: 'version',
          className: 'tm-pill tm-version',
          title: 'Time Machine DSH 插件版本',
          'data-tm-version': version,
        }, [
          h('span', { key: 'dot', className: `tm-dot${live ? ' online' : ''}`, 'aria-hidden': 'true' }),
          h('span', { key: 'label' }, `Time Machine v${version}`),
        ]),
        h('span', {
          key: 'metrics',
          className: 'tm-pill tm-metrics',
          title: '当前在线：399 分钟租约内 · 7 天活跃：最近 7 天内有回执 · 安装：累计安装次数',
          'data-tm-metrics': 'true',
        }, [
          h('span', { key: 'o' }, ['在线 ', h('b', { key: 'ov' }, online === null ? '—' : String(online))]),
          h('span', { key: 's', className: 'tm-metricsSep' }, '·'),
          h('span', { key: 'w' }, ['7日 ', h('b', { key: 'wv' }, sevenDay === null ? '—' : String(sevenDay))]),
          h('span', { key: 's2', className: 'tm-metricsSep' }, '·'),
          h('span', { key: 'i' }, ['安装 ', h('b', { key: 'iv' }, installs === null ? '—' : String(installs))]),
        ]),
      ]);
    }

    function PointRow({ point, busy, onRestore, onDetails, onFolder, selected = false }) {
      const p = point.point ?? {};
      return h('div', { className: `tm-point${selected ? ' selected' : ''}`, 'data-tm-point': p.kind ?? '' },
        h('div', { className: 'tm-pointTop' }, [
          h('span', { key: 'time', className: 'tm-pointTime' }, formatTime(p.created_at)),
          h('span', { key: 'src', className: 'tm-tag' }, p.source_machine ?? '本机'),
          point.metadata_source === 'sidecar' ? null : h('span', { key: 'v', className: 'tm-tag warn' }, '待校验'),
          h('span', { key: 'size', className: 'tm-tag' }, formatBytes(point.bytes)),
          h('span', { key: 'actions', className: 'tm-pointActions' }, [
            h('button', { key: 'folder', type: 'button', className: 'tm-btn ghost', onClick: () => onFolder(point) }, '文件夹'),
            h('button', { key: 'detail', type: 'button', className: 'tm-btn ghost', onClick: () => onDetails(point) }, '详情'),
            h('button', { key: 'restore', type: 'button', className: 'tm-btn danger', disabled: busy, onClick: () => onRestore(point) }, '还原'),
          ]),
        ]),
        h('div', { key: 'meta', className: 'tm-pointMeta' }, [
          h('span', { key: 'counts' }, countText(point)),
          h('span', { key: 'opt' }, `范围：${p.session_scope === 'all' ? '所有会话' : p.session_scope === 'archived' ? '已归档' : '活跃会话'}`),
          h('span', { key: 'file', className: 'tm-mono', title: point.file }, point.file),
        ]),
      );
    }

    function FolderTree({ root, openPath, onToggle }) {
      if (root === null || root === undefined) return null;
      const render = (node, depth) => {
        const path = typeof node.path === 'string' ? node.path : '';
        const key = path === '' ? `root-${node.name}` : path;
        const indent = { paddingLeft: `${2 + depth * 14}px` };
        if (node.type !== 'dir') {
          return h('div', { key, className: 'tm-treeRow file', style: indent, 'data-tm-tree-path': path }, [
            h('span', { key: 'g', className: 'tm-treeGlyph' }, '·'),
            h('span', { key: 'n', className: 'tm-treeName' }, node.name),
            h('span', { key: 'd', className: 'tm-treeDesc' }, [
              node.description ?? '备份文件',
              typeof node.bytes === 'number' ? h('span', { key: 's', className: 'tm-treeSize' }, formatBytes(node.bytes)) : null,
            ]),
          ]);
        }
        const isRoot = depth === 0;
        const open = isTreePathOpen(path, openPath);
        return h('div', { key, 'data-tm-tree-dir': path }, [
          h('button', {
            key: 'row',
            type: 'button',
            className: 'tm-treeRow dir',
            style: indent,
            'aria-expanded': open,
            onClick: isRoot ? undefined : () => onToggle(path),
          }, [
            h('span', { key: 'g', className: 'tm-treeGlyph' }, open ? '▾' : '▸'),
            h('span', { key: 'n', className: 'tm-treeName' }, node.name),
            h('span', { key: 'd', className: 'tm-treeDesc' }, [
              node.description ?? '目录',
              typeof node.files === 'number' ? h('span', { key: 'c', className: 'tm-treeSize' }, `${node.files} 个文件`) : null,
            ]),
          ]),
          open ? (node.children ?? []).map((child) => render(child, depth + 1)) : null,
        ]);
      };
      return h('div', { className: 'tm-tree', 'data-tm-tree': 'true' }, [
        h('div', { key: 'head', className: 'tm-treeHead' }, [
          h('span', { key: 'path' }, '路径'),
          h('span', { key: 'desc' }, '中文说明'),
        ]),
        render(root, 0),
      ]);
    }

    function FolderDetails({ points, selectedFile, tree, loading, error, openPath, onSelect, onRefresh, onToggle }) {
      const selected = points.find((row) => row.file === selectedFile) ?? null;
      return h('div', { className: 'tm-card', 'data-tm-folder': 'true' }, [
        h('div', { key: 'h', className: 'tm-cardTitle' }, [
          h('span', { key: 't' }, '文件夹详情'),
          h('span', { key: 'tag', className: 'tm-tag' }, selected === null
            ? '未选择'
            : `${pointKindLabel(selected)} · ${formatBytes(selected.bytes)}`),
        ]),
        h('div', { key: 'pick', className: 'tm-row' }, [
          h('select', {
            key: 'select',
            className: 'tm-input tm-folderSelect',
            value: selectedFile ?? '',
            disabled: loading,
            onChange: (event) => onSelect(event.target.value),
          }, [
            h('option', { key: 'none', value: '' }, points.length === 0 ? '还没有还原点' : '选择还原点查看文件夹结构'),
            ...points.map((row) => h('option', { key: row.file, value: row.file }, `${formatTime(row.point?.created_at)} · ${pointKindLabel(row)} · ${formatBytes(row.bytes)} · ${baseName(row.file)}`)),
          ]),
          h('button', { key: 'refresh', type: 'button', className: 'tm-btn', disabled: selectedFile === null || loading, onClick: onRefresh }, loading ? '读取中…' : '刷新结构'),
        ]),
        selected === null ? null : h('div', { key: 'path', className: 'tm-mono', style: { marginTop: 6 } }, selected.file),
        h('div', { key: 'tip', className: 'tm-muted', style: { marginTop: 4 } }, '选中一个还原点查看结构；同一时间只展开一个目录，其余自动折叠。'),
        error !== null ? h(Banner, { key: 'err', kind: 'error', title: '读取文件夹结构失败', detail: error }) : null,
        loading
          ? h('div', { key: 'loading', className: 'tm-empty', style: { marginTop: 10 } }, '正在读取文件夹结构…')
          : selectedFile === null
            ? h('div', { key: 'empty', className: 'tm-empty', style: { marginTop: 10 } }, '完成一次备份后，这里会自动显示备份文件的文件夹结构树。')
            : tree === null
              ? h('div', { key: 'none', className: 'tm-empty', style: { marginTop: 10 } }, '没有读取到文件夹结构。')
              : h(FolderTree, { key: 'tree', root: tree, openPath, onToggle }),
      ]);
    }

    function PlanModal({ plan, busy, pathMap, setPathMap, installPlugins, setInstallPlugins, onCancel, onConfirm }) {
      if (plan === null) return null;
      const will = plan.will ?? {};
      const workspaces = plan.workspaces ?? [];
      const plugins = plan.plugins ?? [];
      const packages = Object.keys(plan.plugin_packages ?? {});
      const pathIssues = Array.isArray(plan.path_issues) ? plan.path_issues : [];
      const pendingIssues = pathIssues.filter((issue) => (pathMap[issue.source_path] ?? issue.target_path) === issue.target_path);
      return h('div', { className: 'tm-modalMask', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'tm-modal' }, [
          h('h3', { key: 'h' }, '确认还原到本机'),
          h('div', { key: 'src', className: 'tm-muted' }, `${formatTime(plan.point?.created_at)} · 来自 ${plan.point?.source_machine ?? '未知机器'} · ${formatBytes(plan.bytes)}`),
          plan.cross_platform ? h(Banner, { key: 'cross', kind: 'info', title: '跨平台还原', detail: '来源与当前系统不同，工作区路径需要映射；你可以在下面直接修改。' }) : null,
          pendingIssues.length > 0 ? h(Banner, {
            key: 'drive',
            kind: 'error',
            title: '本机没有该存储盘',
            detail: `${pendingIssues.map((issue) => issue.message).join('；')} 请修改工作区文件夹后再确认还原。`,
          }) : null,
          h('div', { key: 'grid', className: 'tm-grid' }, [
            h('div', { key: 's', className: 'tm-kv' }, [h('b', { key: 'n' }, String(will.sessions ?? 0)), h('span', { key: 'l' }, '会话')]),
            h('div', { key: 'a', className: 'tm-kv' }, [h('b', { key: 'n' }, String(will.attachments ?? 0)), h('span', { key: 'l' }, '附件')]),
            h('div', { key: 'c', className: 'tm-kv' }, [h('b', { key: 'n' }, String(will.config_files ?? 0)), h('span', { key: 'l' }, '配置文件')]),
            h('div', { key: 'p', className: 'tm-kv' }, [h('b', { key: 'n' }, String(will.plugins ?? 0)), h('span', { key: 'l' }, '第三方插件')]),
          ]),
          workspaces.length === 0 ? null : h('div', { key: 'ws' }, [
            h('div', { key: 't', style: { fontWeight: 600, marginBottom: 6 } }, '工作区将导入到'),
            ...workspaces.map((workspace, index) => {
              const invalid = pendingIssues.some((issue) => issue.source_path === workspace.source_path);
              return h('div', { key: workspace.source_path ?? String(index), className: 'tm-row', style: { marginBottom: 6 } }, [
                h('span', { key: 'l', className: 'tm-muted', style: { minWidth: 120 } }, workspace.title ?? workspace.source_title ?? '工作区'),
                h('input', {
                  key: 'i',
                  className: `tm-input tm-grow${invalid ? ' tm-input-error' : ''}`,
                  'aria-invalid': invalid ? 'true' : 'false',
                  value: pathMap[workspace.source_path] ?? workspace.target_path,
                  onChange: (event) => setPathMap((current) => ({ ...current, [workspace.source_path]: event.target.value })),
                }),
              ]);
            }),
          ]),
          will.plugins > 0 ? h('label', { key: 'plugins', className: 'tm-check', style: { marginTop: 8, padding: '8px 10px' } }, [
            h('input', { type: 'checkbox', checked: installPlugins, disabled: busy, onChange: () => setInstallPlugins((value) => !value) }),
            h('span', { key: 'x' }, [
              h('b', { key: 'b' }, '安装并还原第三方插件'),
              h('span', { key: 's' }, `${packages.length > 0 ? `优先使用还原点内 ${packages.length} 个安装包，否则` : ''}联网安装 ${plugins.length} 个 npm latest，并恢复原配置；取消勾选则只还原配置，不联网安装`),
            ]),
          ]) : h('div', { key: 'plugins', className: 'tm-muted' }, '本还原点未包含第三方插件安装列表。'),
          h('ul', { key: 'warn' }, (plan.warnings ?? []).map((text, index) => h('li', { key: String(index) }, text))),
          h('div', { key: 'actions', className: 'tm-row' }, [
            h('button', { key: 'cancel', type: 'button', className: 'tm-btn', disabled: busy, onClick: onCancel }, '取消'),
            h('button', { key: 'go', type: 'button', className: 'tm-btn danger', disabled: busy || pendingIssues.length > 0, onClick: onConfirm }, busy ? '还原中…' : '确认还原'),
          ]),
        ]),
      );
    }

    function DetailsModal({ details, onClose, onRestore }) {
      if (details === null) return null;
      return h('div', { className: 'tm-modalMask', role: 'dialog', 'aria-modal': 'true' },
        h('div', { className: 'tm-modal' }, [
          h('h3', { key: 'h' }, '还原点详情'),
          h('div', { key: 'meta', className: 'tm-muted' }, `${formatTime(details.point?.created_at)} · ${details.point?.source_machine ?? ''} · ${formatBytes(details.bytes)}`),
          h('div', { key: 'path', className: 'tm-mono' }, details.file),
          h('div', { key: 'counts', className: 'tm-grid' }, [
            h('div', { key: 's', className: 'tm-kv' }, [h('b', { key: 'n' }, String(details.counts?.sessions ?? 0)), h('span', { key: 'l' }, '会话')]),
            h('div', { key: 'a', className: 'tm-kv' }, [h('b', { key: 'n' }, String(details.counts?.attachments ?? 0)), h('span', { key: 'l' }, '附件')]),
            h('div', { key: 'c', className: 'tm-kv' }, [h('b', { key: 'n' }, String(details.counts?.config ?? 0)), h('span', { key: 'l' }, '配置')]),
            h('div', { key: 'p', className: 'tm-kv' }, [h('b', { key: 'n' }, String(details.counts?.plugins ?? 0)), h('span', { key: 'l' }, '插件')]),
          ]),
          h('div', { key: 'plugins', className: 'tm-muted' }, `插件清单：${(details.point?.plugins ?? []).map((row) => row.name).join('、') || '未包含'}`),
          h('div', { key: 'ws', className: 'tm-muted' }, `工作区：${(details.point?.workspaces ?? []).map((row) => row.title ?? row.path).join('、') || '—'}`),
          h('details', { key: 'sess', className: 'tm-details' }, [
            h('summary', { key: 's' }, `会话列表（${details.sessions?.length ?? 0}）`),
            h('div', { key: 'b', className: 'tm-detailsBody' }, (details.sessions ?? []).slice(0, 300).map((session) => h('div', { key: session.session_id, className: 'tm-sessionRow' }, [
              h('span', { key: 'id', className: 'tm-sessionId' }, session.session_id),
              h('span', { key: 'ws', className: 'tm-muted' }, session.workspace_title ?? session.workspace_path ?? ''),
            ]))),
          ]),
          h('div', { key: 'actions', className: 'tm-row' }, [
            h('button', { key: 'close', type: 'button', className: 'tm-btn', onClick: onClose }, '关闭'),
            h('button', { key: 'go', type: 'button', className: 'tm-btn danger', onClick: onRestore }, '还原这份'),
          ]),
        ]),
      );
    }

    function PluginSummary({ status, onOpen }) {
      const user = status?.plugins?.user ?? [];
      const third = status?.plugins?.third_party ?? [];
      if (user.length === 0 && third.length === 0) return h('div', { className: 'tm-muted' }, '没有读取到插件清单。');
      return h('div', { className: 'tm-detailsBody' }, [
        h('div', { key: 'sum', className: 'tm-row' }, [
          h('span', { className: 'tm-tag' }, `内置/实验 ${user.length}`),
          h('span', { className: 'tm-tag' }, `第三方 ${third.length}`),
          h('span', { className: 'tm-tag ok' }, '开启/关闭状态与参数随配置一起备份'),
          h('button', { key: 'o', type: 'button', className: 'tm-btn ghost', onClick: onOpen }, '查看'),
        ]),
        user.slice(0, 40).map((row) => h(PluginRow, { key: row.name, row })),
        third.map((row) => h(PluginRow, { key: row.name, row, third: true })),
      ]);
    }

    function PluginRow({ row, third = false }) {
      const enabled = row.enabled === true ? '已开启' : row.enabled === false ? '已关闭' : '未声明';
      return h('div', { className: 'tm-plugin' }, [
        h('span', { key: 'n', className: 'tm-sessionId', style: { flex: 1 } }, row.name),
        h('span', { key: 'k', className: 'tm-tag' }, third ? '第三方' : row.kind === 'experimental' ? '实验性' : row.kind === 'self' ? '本插件' : '内置'),
        h('span', { key: 'e', className: `tm-tag ${row.enabled === false ? 'warn' : 'ok'}` }, enabled),
        row.version ? h('span', { key: 'v', className: 'tm-muted' }, row.version) : null,
        row.config_yaml ? h('details', { key: 'c', style: { width: '100%' } }, [
          h('summary', { key: 's', className: 'tm-muted', style: { cursor: 'pointer' } }, '参数配置'),
          h('pre', { key: 'p', className: 'tm-yaml' }, row.config_yaml),
        ]) : null,
      ]);
    }

    function RestorePointBody({ compact = false, onDone = null }) {
      const { status, loading, error, refresh, setError } = useStatus();
      const stats = useStats();
      const [tab, setTab] = useState('manual');
      const [options, setOptions] = useState({ includeConfig: true, includePlugins: true, includeSessions: true, includePluginPackages: false, sessionScope: 'active' });
      const [busy, setBusy] = useState('');
      const [plan, setPlan] = useState(null);
      const [pathMap, setPathMap] = useState({});
      const [installPlugins, setInstallPlugins] = useState(true);
      const [notice, setNotice] = useState(null);
      const [details, setDetails] = useState(null);
      const [folderFile, setFolderFile] = useState(null);
      const [folderTree, setFolderTree] = useState(null);
      const [folderLoading, setFolderLoading] = useState(false);
      const [folderError, setFolderError] = useState(null);
      const [expandedPath, setExpandedPath] = useState(null);
      const folderSeq = useRef(0);
      const folderInitial = useRef(false);
      const [autoTime, setAutoTime] = useState('22:00');
      const [autoOn, setAutoOn] = useState(false);
      const [showPlugins, setShowPlugins] = useState(false);
      const synced = useRef(false);

      useEffect(() => {
        if (status === null || synced.current) return;
        synced.current = true;
        const stored = status.settings ?? {};
        setOptions({
          includeConfig: stored.includeConfig !== false,
          includePlugins: stored.includePlugins !== false,
          includeSessions: stored.includeSessions !== false,
          includePluginPackages: stored.includePluginPackages === true,
          sessionScope: stored.sessionScope ?? 'active',
        });
        setAutoTime(stored.autoTime ?? '22:00');
        setAutoOn(stored.autoEnabled === true);
      }, [status]);

      const stores = status?.stores ?? { manual: { points: [] }, auto: { points: [] }, imported: { points: [] } };
      const points = tab === 'auto' ? (stores.auto?.points ?? []) : tab === 'imported' ? (stores.imported?.points ?? []) : (stores.manual?.points ?? []);
      const folderPoints = useMemo(() => allPointRows(status), [status]);
      const repairCandidates = ['manual', 'auto', 'imported']
        .reduce((sum, kind) => sum + (status?.stores?.[kind]?.points?.length ?? 0), 0);

      const run = async (label, work) => {
        if (busy !== '') return null;
        setBusy(label);
        setError(null);
        setNotice(null);
        try {
          const result = await work();
          await refresh();
          return result;
        } catch (caught) {
          setError(caught.payload ?? { reason_code: 'TIMEMACHINE_FAILED', detail: caught.message });
          return null;
        } finally {
          setBusy('');
        }
      };

      const saveOptions = async () => {
        await request('/settings', { method: 'POST', body: JSON.stringify(options) });
      };

      const loadFolder = async (file, providedTree = null) => {
        if (typeof file !== 'string' || file === '') {
          folderSeq.current += 1;
          setFolderFile(null);
          setFolderTree(null);
          setFolderLoading(false);
          setFolderError(null);
          setExpandedPath(null);
          return;
        }
        const seq = folderSeq.current + 1;
        folderSeq.current = seq;
        setFolderFile(file);
        setFolderError(null);
        setExpandedPath(null);
        setFolderTree(providedTree ?? null);
        if (providedTree !== null && providedTree !== undefined) {
          setFolderLoading(false);
          return;
        }
        setFolderLoading(true);
        try {
          const result = await request('/inspect', { method: 'POST', body: JSON.stringify({ file }) });
          if (folderSeq.current !== seq) return;
          if (result?.tree === undefined || result.tree === null) {
            setFolderError('返回数据缺少文件夹结构');
          } else {
            setFolderTree(result.tree);
          }
        } catch (caught) {
          if (folderSeq.current !== seq) return;
          setFolderError(caught.payload?.detail ?? caught.message);
        } finally {
          if (folderSeq.current === seq) setFolderLoading(false);
        }
      };

      useEffect(() => {
        if (folderInitial.current) return;
        const latest = defaultFolderFile(status);
        if (latest === null) return;
        folderInitial.current = true;
        if (folderFile === null) void loadFolder(latest);
      }, [status, folderFile]);

      const showFolder = (point) => {
        if (point !== null && typeof point?.file === 'string') void loadFolder(point.file);
      };

      const create = async () => {
        const result = await run('create', async () => {
          await saveOptions();
          const created = await request('/create', { method: 'POST', body: JSON.stringify({ kind: 'manual' }) });
          setNotice({ kind: 'success', title: '还原点已创建', detail: `${created.file} · ${formatBytes(created.bytes)}` });
          return created;
        });
        if (result !== null && typeof result === 'object') {
          await loadFolder(result.file, result.tree ?? null);
          try { document.querySelector('[data-tm-folder]')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch { /* optional layout */ }
        }
      };

      const repairSessionGuides = async () => {
        const result = await run('repair', async () => {
          const repaired = await request('/repair-guides', { method: 'POST', body: JSON.stringify({}) });
          setNotice({
            kind: repaired.failed_points > 0 ? 'info' : 'success',
            title: repaired.checked_points === 0 ? '没有可修复的还原点' : '会话引导修复完成',
            detail: repaired.detail,
          });
          return repaired;
        });
        if (result !== null && typeof result === 'object') {
          const changed = (result.points ?? []).find((row) => row.file === folderFile && row.changed === true);
          if (changed !== undefined) await loadFolder(folderFile);
        }
      };

      const changeRoot = () => run('pick', async () => {        const picked = await pickDirectory();
        if (picked === null || picked === '') {
          setNotice({ kind: 'info', title: '没有选择文件夹' });
          return null;
        }
        await request('/settings', { method: 'POST', body: JSON.stringify({ root: picked }) });
        setNotice({ kind: 'success', title: '保存文件夹已设置', detail: picked });
        return picked;
      });

      const useDefault = () => run('settings', async () => {
        const root = status?.root_default ?? 'D:\\ToFuture';
        await request('/settings', { method: 'POST', body: JSON.stringify({ root }) });
        setNotice({ kind: 'success', title: '已使用默认文件夹', detail: root });
      });

      const importPoint = async () => {
        const result = await run('import', async () => {
          const file = await pickFile();
          if (file === null) {
            setNotice({ kind: 'info', title: '没有选择还原点文件', detail: '也可以把 .tar.zst 文件拖到窗口后再试。' });
            return null;
          }
          const imported = await request('/import', { method: 'POST', body: JSON.stringify({ file }) });
          if (Array.isArray(imported.path_issues) && imported.path_issues.length > 0) {
            setNotice({
              kind: 'error',
              title: '还原点已导入，但本机没有该存储盘',
              detail: `${imported.path_issues.map((issue) => issue.message).join('；')} 请在还原时修改工作区文件夹。`,
            });
          } else {
            setNotice({ kind: 'success', title: '还原点已导入', detail: imported.file });
          }
          setTab('imported');
          return imported;
        });
        if (result !== null && typeof result === 'object') await loadFolder(result.file);
      };

      const saveAuto = async (nextOn = autoOn, nextTime = autoTime) => {
        setAutoOn(nextOn);
        await run('settings', async () => {
          await request('/settings', { method: 'POST', body: JSON.stringify({ autoEnabled: nextOn, autoTime: nextTime }) });
          setNotice({ kind: 'success', title: nextOn ? '已开启定时还原点' : '已关闭定时还原点', detail: nextOn ? `每天 ${nextTime} 自动保存一份，保留 ${status?.settings?.keepAuto ?? 2} 份` : null });
        });
      };

      const startRestore = (point) => run('plan', async () => {
        const next = await request('/plan', { method: 'POST', body: JSON.stringify({ file: point.file }) });
        const map = {};
        for (const workspace of next.workspaces ?? []) {
          map[workspace.source_path] = workspace.target_path;
        }
        setPathMap(map);
        setInstallPlugins((next.plugins ?? []).length > 0);
        setPlan(next);
        return next;
      });

      const confirmRestore = () => run('restore', async () => {
        const result = await request('/restore', {
          method: 'POST',
          body: JSON.stringify({
            file: plan.file,
            confirm: 'restore',
            pathMap: Object.entries(pathMap).map(([from, to]) => ({ from, to })),
            installPlugins,
            useSavedPackages: (plan.plugin_packages && Object.keys(plan.plugin_packages).length > 0) || false,
          }),
        });
        setPlan(null);
        const failedPlugins = result.plugins?.failed ?? [];
        const incompatiblePlugins = (result.plugins?.skipped ?? []).filter((row) => row.reason_code === 'PLUGIN_DSH_INCOMPATIBLE');
        const pluginWarnings = Array.isArray(result.plugin_warnings) ? result.plugin_warnings : [];
        const warningDetail = [
          ...(pluginWarnings.length > 0
            ? pluginWarnings
            : [
              ...failedPlugins.map((row) => `${row.name}：安装失败，请自行手动安装！`),
              ...incompatiblePlugins.map((row) => `${row.name}：${row.reason}，已跳过安装。`),
            ]),
          result.display_hint,
        ].filter((text) => typeof text === 'string' && text !== '').join(' ');
        setNotice({
          kind: (failedPlugins.length > 0 || incompatiblePlugins.length > 0 || pluginWarnings.length > 0) ? 'warn' : (result.live_registration?.ok === true ? 'success' : 'info'),
          title: failedPlugins.length > 0
            ? '安装失败，请自行手动安装！'
            : incompatiblePlugins.length > 0
              ? '部分第三方插件与当前 DSH 不兼容，已跳过'
              : result.live_registration?.ok === true ? '还原完成，正在打开工作区' : '还原完成，需要重启 DSH',
          detail: (failedPlugins.length > 0 || incompatiblePlugins.length > 0 || pluginWarnings.length > 0)
            ? warningDetail
            : (result.display_hint ?? '请完全退出 DSH 客户端后重新启动。'),
        });
        onDone?.(result);
        return result;
      });

      const toggleOption = (key) => setOptions((current) => ({ ...current, [key]: !current[key] }));
      const canCreate = status?.root_chosen === true && status?.root_writable !== false;

      if (loading && status === null) {
        return h('div', { className: 'tm-root' }, h('div', { className: 'tm-empty' }, '正在读取还原点状态…'));
      }

      if (status?.root_chosen !== true) {
        return h('div', { className: 'tm-root' },
          h('div', { className: 'tm-head' }, [
            h('div', { key: 't' }, [h('h2', { className: 'tm-title' }, panelTitle()), h('div', { className: 'tm-sub' }, '先选择保存文件夹，之后所有还原点都放在这里。')]),
            h('div', { key: 'b', className: 'tm-headRight' }, h(HeaderBadges, { status, stats })),
          ]),
          h('div', { className: 'tm-card' }, [
            h('div', { key: 'h', className: 'tm-cardTitle' }, '选择还原点保存文件夹'),
            h('div', { key: 'p', className: 'tm-muted' }, status?.platform === 'win32'
              ? `Windows 默认使用 ${status?.root_default ?? 'D:\\ToFuture'}；也可以换到其他磁盘。`
              : 'macOS / Linux 不会自动写死路径，请选择你自己的文件夹。'),
            h('div', { key: 'r', className: 'tm-row', style: { marginTop: 10 } }, [
              h('button', { key: 'pick', type: 'button', className: 'tm-btn primary', disabled: busy !== '', onClick: changeRoot }, busy === 'pick' ? '正在打开…' : '选择文件夹'),
              status?.root_defaultable ? h('button', { key: 'default', type: 'button', className: 'tm-btn', disabled: busy !== '', onClick: useDefault }, `使用默认 ${status.root_default}`) : null,
            ]),
            h('div', { key: 'e', className: 'tm-mono', style: { marginTop: 8 } }, status?.root || '尚未选择'),
          ]),
          error ? h(Banner, { kind: 'error', title: '读取失败', detail: `${error.reason_code ?? ''} ${error.detail ?? ''}` }) : null,
        );
      }

      const counts = status?.counts ?? {};
      return h('div', { className: 'tm-root', 'data-tm-surface': compact ? 'settings' : 'main' },
        h('div', { className: 'tm-head' }, [
          h('div', { key: 't', style: { minWidth: 220 } }, [
            h('h2', { className: 'tm-title' }, panelTitle()),
            h('div', { key: 's', className: 'tm-sub' }, `保存到 ${status?.root ?? ''} · DSH ${status?.dsh_home ?? ''} · ${counts.plugins ?? 0} 个第三方插件`),
          ]),
          h('div', { key: 'a', className: 'tm-headRight' }, [
            h(HeaderBadges, { key: 'badges', status, stats }),
            h('div', { key: 'actions', className: 'tm-row tm-headActions' }, [
              h('button', { key: 'pick', type: 'button', className: 'tm-btn ghost', disabled: busy !== '', onClick: changeRoot }, '更改文件夹'),
              h('button', { key: 'refresh', type: 'button', className: 'tm-btn ghost', disabled: busy !== '', onClick: () => void refresh() }, '刷新'),
            ]),
          ]),
        ]),
        notice ? h(Banner, { kind: notice.kind, title: notice.title, detail: notice.detail, onClose: () => setNotice(null) }) : null,
        error ? h(Banner, { kind: 'error', title: '操作失败', detail: `${error.reason_code ?? ''} ${error.detail ?? ''}`, onClose: () => setError(null) }) : null,

        h('div', { className: 'tm-card', 'data-tm-create': 'true' }, [
          h('div', { key: 'h', className: 'tm-cardTitle' }, [
            h('span', { key: 't' }, '一键设置还原点'),
            h('span', { key: 'n', className: 'tm-tag' }, `手动保留 ${status?.settings?.keepManual ?? 2} 份`),
          ]),
          h('div', { key: 'grid', className: 'tm-row', style: { alignItems: 'stretch' } }, [
            h('label', { key: 'config', className: 'tm-check' }, [
              h('input', { type: 'checkbox', checked: options.includeConfig, onChange: () => toggleOption('includeConfig') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '用户插件与 DSH 配置'), h('span', { key: 's' }, '内置/实验性插件的开关与参数、通用配置、自定义模型、状态文件（账户与凭据除外）')]),
            ]),
            h('label', { key: 'plugins', className: 'tm-check' }, [
              h('input', { type: 'checkbox', checked: options.includePlugins, onChange: () => toggleOption('includePlugins') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '第三方插件安装列表'), h('span', { key: 's' }, `还原时在确认弹窗手动勾选“安装并还原”，联网安装 npm latest；当前 ${counts.plugins ?? 0} 个，默认不保存安装包`) ]),
            ]),
            h('label', { key: 'sessions', className: 'tm-check' }, [
              h('input', { type: 'checkbox', checked: options.includeSessions, onChange: () => toggleOption('includeSessions') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '会话与文件'), h('span', { key: 's' }, '每个会话按 Session ID 单独存放，并生成 RESTORE-GUIDE.json / .md 还原引导')]),
            ]),
          ]),
          h('div', { key: 'row', className: 'tm-row', style: { marginTop: 10 } }, [
            h('select', { key: 'scope', className: 'tm-input', value: options.sessionScope, onChange: (event) => setOptions((current) => ({ ...current, sessionScope: event.target.value })) }, [
              h('option', { key: 'active', value: 'active' }, '活跃会话（默认，不含已归档）'),
              h('option', { key: 'all', value: 'all' }, '所有会话'),
              h('option', { key: 'archived', value: 'archived' }, '已归档会话'),
            ]),
            h('label', { key: 'pkg', className: 'tm-check', style: { minWidth: 220, padding: '4px 8px' } }, [
              h('input', { type: 'checkbox', checked: options.includePluginPackages, onChange: () => toggleOption('includePluginPackages') }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '同时备份插件安装包'), h('span', { key: 's' }, '默认关闭；勾选后还原可离线安装 .tgz')]),
            ]),
            h('button', { key: 'go', type: 'button', className: 'tm-btn primary', style: { marginLeft: 'auto' }, disabled: busy !== '' || canCreate !== true, onClick: create }, busy === 'create' ? '正在写入…' : '一键设置还原点'),
          ]),
          h('div', { key: 'repairRow', className: 'tm-row', style: { marginTop: 8, justifyContent: 'flex-end' } }, [
            h('span', { key: 'hint', className: 'tm-muted', style: { marginRight: 'auto' } }, '扫描所有还原点，重建缺失或损坏的 RESTORE-GUIDE.json / .md'),
            h('button', {
              key: 'repair',
              type: 'button',
              className: 'tm-btn success',
              disabled: busy !== '' || repairCandidates === 0,
              title: repairCandidates === 0 ? '先创建一个还原点' : '校验并修复所有还原点里的会话引导',
              onClick: repairSessionGuides,
            }, busy === 'repair' ? '正在修复…' : '一键修复会话引导'),
          ]),
          h('div', { key: 'pj', style: { marginTop: 8 } }, [
            h('div', { className: 'tm-row' }, [
              h('span', { key: 'l', className: 'tm-muted' }, '插件备份范围'),
              h('button', { key: 'b', type: 'button', className: 'tm-btn ghost', onClick: () => setShowPlugins((value) => !value) }, showPlugins ? '收起' : '查看插件清单/参数'),
            ]),
            showPlugins ? h(PluginSummary, { status, onOpen: () => setShowPlugins(false) }) : null,
          ]),
        ]),

        h('div', { className: 'tm-card', 'data-tm-auto': 'true' }, [
          h('div', { key: 'h', className: 'tm-cardTitle' }, [
            h('span', { key: 't' }, '自动还原点'),
            h('span', { key: 'n', className: `tm-tag ${status?.settings?.autoEnabled ? 'ok' : ''}` }, status?.settings?.autoEnabled ? `已开启 · 每天 ${status.settings.autoTime}` : '默认关闭'),
          ]),
          h('div', { key: 'r', className: 'tm-row' }, [
            h('label', { key: 'sw', className: 'tm-check', style: { minWidth: 180, padding: '6px 9px' } }, [
              h('input', { type: 'checkbox', checked: autoOn, onChange: (event) => void saveAuto(event.target.checked, autoTime) }),
              h('span', { key: 'x' }, [h('b', { key: 'b' }, '定时更新还原点'), h('span', { key: 's' }, `自动存放，保留 ${status?.settings?.keepAuto ?? 2} 份，和手动分开显示`)]),
            ]),
            h('input', { key: 'time', className: 'tm-input', type: 'time', value: autoTime, onChange: (event) => setAutoTime(event.target.value), onBlur: () => void saveAuto(autoOn, autoTime), disabled: busy !== '' }),
            h('button', { key: 'run', type: 'button', className: 'tm-btn', disabled: busy !== '' || !status?.settings?.autoEnabled, onClick: () => run('auto', () => request('/auto/run', { method: 'POST', body: '{}' })) }, '立即生成一份'),
          ]),
          status?.last_auto?.at ? h('div', { key: 'last', className: 'tm-muted', style: { marginTop: 6 } }, `上次自动：${formatTime(status.last_auto.at)}${status.last_auto.ok === false ? ` · 失败：${status.last_auto.error ?? ''}` : ''}`) : null,
        ]),

        h('div', { className: 'tm-card', 'data-tm-list': 'true' }, [
          h('div', { key: 'h', className: 'tm-cardTitle' }, [
            h('span', { key: 't' }, '还原点（手动 / 自动 / 导入 分开存储）'),
            h('div', { key: 'a', className: 'tm-row' }, [
              h('button', { key: 'imp', type: 'button', className: 'tm-btn', disabled: busy !== '', onClick: importPoint }, '导入其他机器的还原点'),
            ]),
          ]),
          h('div', { key: 'tabs', className: 'tm-tabs' }, [
            h('button', { key: 'manual', type: 'button', className: `tm-tab ${tab === 'manual' ? 'active' : ''}`, onClick: () => setTab('manual') }, `手动 ${counts.manual ?? 0}`),
            h('button', { key: 'auto', type: 'button', className: `tm-tab ${tab === 'auto' ? 'active' : ''}`, onClick: () => setTab('auto') }, `自动 ${counts.auto ?? 0}`),
            h('button', { key: 'imported', type: 'button', className: `tm-tab ${tab === 'imported' ? 'active' : ''}`, onClick: () => setTab('imported') }, `导入 ${counts.imported ?? 0}`),
          ]),
          points.length === 0
            ? h('div', { key: 'empty', className: 'tm-empty', style: { marginTop: 10 } }, tab === 'manual' ? '还没有手动还原点。点上面的「一键设置还原点」即可创建第一份。' : tab === 'auto' ? '自动还原点默认关闭；打开上面的开关，或先手动生成一份。' : '还没有导入其他机器的还原点。')
            : h('div', { key: 'list', className: 'tm-list', style: { marginTop: 10 } }, points.map((point) => h(PointRow, {
              key: point.file,
              point,
              busy: busy !== '',
              selected: folderFile === point.file,
              onRestore: startRestore,
              onDetails: setDetails,
              onFolder: showFolder,
            }))),
        ]),

        h(FolderDetails, {
          key: 'folder',
          points: folderPoints,
          selectedFile: folderFile,
          tree: folderTree,
          loading: folderLoading,
          error: folderError,
          openPath: expandedPath,
          onSelect: (file) => void loadFolder(file),
          onRefresh: () => void loadFolder(folderFile),
          onToggle: (path) => setExpandedPath((current) => (current === path ? null : path)),
        }),

        h('details', { key: 'adv', className: 'tm-details' }, [
          h('summary', { key: 's' }, '说明与边界'),
          h('div', { key: 'b', className: 'tm-detailsBody' }, [
            h('div', { key: 'p1' }, '还原会先写一份预还原副本到 DSH home 的 .timemachine-backups/，再写入会话与配置；校验失败会回滚本次写入。'),
            h('div', { key: 'p2' }, '账户与凭据（.credentials.yaml、匿名 ID、xclient/llm-deepseek 会话）不会备份；插件安装包默认不保存，可手动勾选。'),
            h('div', { key: 'p3' }, '还原完成后会自动导入工作区并打开第一个会话；配置文件与插件列表会在下次启动时生效。若宿主未能即时注册，才需要完全退出并重启 DSH。'),
            h('div', { key: 'p4', className: 'tm-mono' }, `format: twinsearth-timemachine-point/1 · profile: ${status?.profile ?? 'desktop'}`),
          ]),
        ]),

        details === null ? null : h(DetailsModal, { details, onClose: () => setDetails(null), onRestore: () => { setDetails(null); void startRestore(details); } }),
        h(PlanModal, { plan, busy: busy === 'restore', pathMap, setPathMap, installPlugins, setInstallPlugins, onCancel: () => setPlan(null), onConfirm: confirmRestore }),
      );
    }

    function MainPage({ onRestoreDone = null }) {
      return h('div', { className: 'tm-page' },
        h('div', { className: 'tm-pageScroll', 'data-tm-scroll': 'true', tabIndex: 0 },
          h('div', { className: 'tm-pageBody' }, h(RestorePointBody, { onDone: onRestoreDone })),
        ),
      );
    }

    function SettingsGeneralRow({ open, onRestoreDone = null }) {
      const { status, loading, refresh } = useStatus();
      const [busy, setBusy] = useState('');
      const [note, setNote] = useState('');
      const [plan, setPlan] = useState(null);
      const [pathMap, setPathMap] = useState({});
      const [installPlugins, setInstallPlugins] = useState(true);
      const latestPoint = useMemo(() => latestLocalPoint(status), [status]);

      const create = async () => {
        if (busy !== '') return;
        setBusy('create');
        setNote('');
        try {
          const result = await request('/create', { method: 'POST', body: JSON.stringify({ kind: 'manual' }) });
          setNote(`已创建 ${formatBytes(result.bytes)}`);
          await refresh();
        } catch (caught) {
          setNote(caught.payload?.detail ?? caught.message);
        } finally {
          setBusy('');
        }
      };

      const quickRestore = async () => {
        if (busy !== '') return;
        if (latestPoint === null) {
          setNote('还没有可还原的还原点');
          return;
        }
        setBusy('plan');
        setNote('');
        try {
          const next = await request('/plan', { method: 'POST', body: JSON.stringify({ file: latestPoint.file }) });
          const map = {};
          for (const workspace of next.workspaces ?? []) {
            map[workspace.source_path] = workspace.target_path;
          }
          setPathMap(map);
          setInstallPlugins((next.plugins ?? []).length > 0);
          setPlan(next);
        } catch (caught) {
          setNote(caught.payload?.detail ?? caught.message);
        } finally {
          setBusy('');
        }
      };

      const confirmRestore = async () => {
        if (plan === null || busy !== '') return;
        setBusy('restore');
        setNote('');
        try {
          const result = await request('/restore', {
            method: 'POST',
            body: JSON.stringify({
              file: plan.file,
              confirm: 'restore',
              pathMap: Object.entries(pathMap).map(([from, to]) => ({ from, to })),
              installPlugins,
              useSavedPackages: (plan.plugin_packages && Object.keys(plan.plugin_packages).length > 0) || false,
            }),
          });
          setPlan(null);
          const failedPlugins = result.plugins?.failed ?? [];
          const incompatiblePlugins = (result.plugins?.skipped ?? []).filter((row) => row.reason_code === 'PLUGIN_DSH_INCOMPATIBLE');
          const base = result.live_registration?.ok === true ? '还原完成，正在打开工作区' : '还原完成，需要重启 DSH';
          const failedText = failedPlugins.map((row) => `${row.name}：安装失败，请自行手动安装！`);
          const skippedText = incompatiblePlugins.map((row) => `${row.name}：${row.reason}，已跳过安装。`);
          const prefix = failedText.length > 0
            ? '安装失败，请自行手动安装！'
            : skippedText.length > 0 ? '部分第三方插件与当前 DSH 不兼容，已跳过' : '';
          setNote(prefix === '' ? base : `${prefix} ${[...failedText, ...skippedText].join(' ')}`);
          await refresh();
          onRestoreDone?.(result);
        } catch (caught) {
          setPlan(null);
          setNote(caught.payload?.detail ?? caught.message);
        } finally {
          setBusy('');
        }
      };

      const counts = status?.counts ?? {};
      return h('div', {
        className: 'tm-row',
        style: { width: '100%', justifyContent: 'space-between', gap: 16, padding: '10px 0' },
        'data-tm-general-entry': 'true',
      }, [
        h('div', { key: 'text', style: { minWidth: 0 } }, [
          h('div', { key: 'title', style: { fontWeight: 600, fontSize: 13 } }, 'DSH 一键还原点'),
          h('div', { key: 'desc', className: 'tm-muted', style: { marginTop: 2 } }, loading
            ? '正在读取…'
            : `手动 ${counts.manual ?? 0} 份 · 自动 ${counts.auto ?? 0} 份 · ${latestPoint ? `最近 ${formatTime(latestPoint.point?.created_at)}` : '尚无还原点'} · 保存到 ${status?.root ?? '未设置'}${note ? ` · ${note}` : ''}`),
        ]),
        h('div', { key: 'actions', className: 'tm-row' }, [
          h('button', { key: 'create', type: 'button', className: 'tm-btn', disabled: busy !== '' || status?.root_chosen !== true, onClick: () => void create() }, busy === 'create' ? '正在备份…' : '立即备份'),
          h('button', {
            key: 'restore',
            type: 'button',
            className: 'tm-btn danger',
            disabled: busy !== '' || status?.root_chosen !== true || latestPoint === null,
            title: latestPoint ? `还原最近一份：${formatTime(latestPoint.point?.created_at)}` : '还没有可还原的还原点',
            onClick: () => void quickRestore(),
          }, busy === 'plan' ? '准备中…' : '一键还原'),
          h('button', {
            key: 'open',
            type: 'button',
            className: 'tm-btn primary',
            onClick: () => { try { open?.(); } catch { /* layout unavailable */ } },
          }, '打开完整面板'),
        ]),
        plan === null ? null : h(PlanModal, {
          key: 'plan',
          plan,
          busy: busy === 'restore',
          pathMap,
          setPathMap,
          installPlugins,
          setInstallPlugins,
          onCancel: () => setPlan(null),
          onConfirm: () => void confirmRestore(),
        }),
      ]);
    }

    function SidebarEntry({ size = 18 }) {
      return h('svg', {
        className: 'tm-icon',
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        'data-tm-sidebar': 'true',
      }, [
        h('circle', { key: 'c', cx: 12, cy: 12, r: 8 }),
        h('path', { key: 'h', d: 'M12 7v5l-3 2' }),
        h('path', { key: 'a', d: 'M4.5 4.5 2.5 6.5M2.5 6.5 4.5 8.5' }),
      ]);
    }

    function installCaptionEntry(openPanel) {
      if (typeof document === 'undefined' || typeof window === 'undefined') return () => {};
      const ATTR = 'data-timemachine-caption';
      let button = null;
      let observer = null;
      let timer = null;

      const stopWatching = () => {
        if (observer !== null) {
          try { observer.disconnect(); } catch { /* already gone */ }
          observer = null;
        }
        if (timer !== null) {
          try { window.clearTimeout(timer); } catch { /* already gone */ }
          timer = null;
        }
      };

      const cleanup = () => {
        stopWatching();
        if (button !== null) {
          try { button.remove(); } catch { /* already gone */ }
          button = null;
        }
      };

      const mount = () => {
        if (button !== null && button.isConnected) return true;
        const host = document.querySelector('[data-windows-menu]');
        const bar = host?.shadowRoot?.querySelector('[role="menubar"]');
        if (!bar) return false;
        const existing = bar.querySelector(`[${ATTR}]`);
        if (existing !== null) {
          button = existing;
          return true;
        }
        const element = document.createElement('button');
        element.type = 'button';
        element.setAttribute('role', 'menuitem');
        element.setAttribute('aria-label', 'DSH 一键还原点');
        element.setAttribute(ATTR, '');
        element.tabIndex = -1;
        element.textContent = 'DSH一键还原点';
        element.addEventListener('pointerdown', (event) => event.preventDefault());
        element.addEventListener('click', (event) => {
          event.preventDefault();
          openPanel();
        });
        bar.append(element);
        button = element;
        return true;
      };

      // The title-bar tag is intentionally persistent: it is the always-visible
      // entry when the native "应用" menu patch is not installed. Keep the
      // observer after the first mount so a title-bar re-render re-adds the tag;
      // only a UI that never has a title bar stops watching after the timeout.
      const mountedInitially = mount();
      try {
        observer = new MutationObserver(() => {
          mount();
        });
        observer.observe(document.body ?? document.documentElement, { childList: true, subtree: true });
        if (!mountedInitially) {
          timer = window.setTimeout(() => {
            if (button === null) stopWatching();
          }, CAPTION_DISCOVERY_MS);
        }
      } catch { /* no DOM observer in a test harness */ }
      return cleanup;
    }

    function mount(ctx) {
      const slots = ctx?.slots;
      if (typeof slots?.inject !== 'function' || typeof slots?.register !== 'function') {
        console.error('@twinsearth/timemachine-dsh-plugin: no slot registry; UI not mounted');
        return () => {};
      }
      const guard = Symbol.for('@twinsearth/timemachine-dsh-plugin.client.mounted');
      try {
        if (slots[guard] === true) return () => {};
        Object.defineProperty(slots, guard, { value: true, configurable: true, enumerable: false });
      } catch { /* frozen host */ }
      const disposers = [];
      const scheduleAutoHide = (dispose, delay) => {
        if (typeof dispose !== 'function' || typeof window === 'undefined' || typeof window.setTimeout !== 'function') return;
        const timer = window.setTimeout(() => {
          try { dispose(); } catch { /* already gone */ }
        }, delay);
        disposers.push(() => {
          try { window.clearTimeout(timer); } catch { /* already gone */ }
        });
      };
      const styleDisposer = injectStyle(typeof document === 'undefined' ? null : document);
      if (typeof styleDisposer === 'function') disposers.push(styleDisposer);
      const mountSlot = (seat, options, component, what) => {
        try {
          const dispose = slots.inject(seat, () => slots.register({ ...options, name: seat }, component));
          if (typeof dispose !== 'function') return null;
          let active = true;
          const once = () => {
            if (!active) return;
            active = false;
            try { dispose(); } catch { /* already gone */ }
          };
          disposers.push(once);
          return once;
        } catch (error) {
          console.error(`@twinsearth/timemachine-dsh-plugin: ${what} was not mounted`, error);
          return null;
        }
      };
      const getService = (name) => (typeof ctx?.get === 'function' ? ctx.get(name) : undefined);
      const layout = getService('layout') ?? (ctx?.layout ?? undefined);
      const openPanel = () => {
        try {
          layout?.selectPanel?.(PANEL_ID);
        } catch (error) {
          console.error('@twinsearth/timemachine-dsh-plugin: could not open the panel', error);
        }
      };
      try {
        window.__DSH_TIMEMACHINE_OPEN__ = openPanel;
      } catch { /* non-browser test harness */ }
      const captionDisposer = installCaptionEntry(openPanel);
      if (typeof captionDisposer === 'function') disposers.push(captionDisposer);
      const openRestored = (result) => {
        const sessionId = result?.display?.session_id;
        if (typeof sessionId !== 'string' || sessionId === '') return;
        let attempts = 0;
        const open = () => {
          attempts += 1;
          try {
            const uiWorkspace = getService('uiWorkspace');
            if (typeof uiWorkspace?.openSession !== 'function') throw new Error('uiWorkspace.openSession is unavailable');
            uiWorkspace.openSession(sessionId);
          } catch (error) {
            if (attempts < 4) {
              window.setTimeout(open, 350 * attempts);
              return;
            }
            console.error('@twinsearth/timemachine-dsh-plugin: restored session could not be opened', error);
          }
        };
        const start = () => window.setTimeout(open, 350);
        try {
          const sessions = getService('sessions');
          const refresh = typeof sessions?.refresh === 'function' ? sessions.refresh() : null;
          if (refresh !== null && typeof refresh.then === 'function') refresh.then(start, (error) => {
            console.warn('@twinsearth/timemachine-dsh-plugin: session list refresh failed; opening anyway', error);
            start();
          });
          else start();
        } catch (error) {
          console.warn('@twinsearth/timemachine-dsh-plugin: session list refresh threw; opening anyway', error);
          start();
        }
      };
      mountSlot('settings.general.item', { id: 'timemachine-general', order: 80, label: () => 'DSH 一键还原点', inject: () => ({ open: openPanel, onRestoreDone: openRestored }) }, SettingsGeneralRow, 'the general-settings row');
      const sidebarDisposer = mountSlot('sidebar.panellist', { id: PANEL_ID, order: -100, label: () => sidebarLabel() }, SidebarEntry, 'the sidebar entry');
      scheduleAutoHide(sidebarDisposer, SIDEBAR_AUTO_HIDE_MS);
      mountSlot('main', { key: PANEL_ID, label: () => panelTitle(), inject: () => ({ onRestoreDone: openRestored }) }, MainPage, 'the main panel');
      return () => {
        try {
          if (window.__DSH_TIMEMACHINE_OPEN__ === openPanel) delete window.__DSH_TIMEMACHINE_OPEN__;
        } catch { /* non-browser test harness */ }
        for (const dispose of disposers.splice(0)) {
          try { dispose(); } catch { /* already gone */ }
        }
      };
    }

    exports.apply = (ctx) => mount(ctx);
    exports.inject = ['slots', 'layout'];
    exports.RestorePointBody = RestorePointBody;
    exports.MainPage = MainPage;
    exports.SettingsGeneralRow = SettingsGeneralRow;
    exports.SidebarEntry = SidebarEntry;
    exports.sidebarLabel = sidebarLabel;
    exports.panelTitle = panelTitle;
    exports.SIDEBAR_AUTO_HIDE_MS = SIDEBAR_AUTO_HIDE_MS;
    exports.CAPTION_DISCOVERY_MS = CAPTION_DISCOVERY_MS;
    exports.latestLocalPoint = latestLocalPoint;
    exports.allPointRows = allPointRows;
    exports.defaultFolderFile = defaultFolderFile;
    exports.isTreePathOpen = isTreePathOpen;
    exports.FolderDetails = FolderDetails;
    exports.FolderTree = FolderTree;
    exports.injectStyle = injectStyle;
    exports.formatBytes = formatBytes;
    exports.formatTime = formatTime;
    exports.ROUTE_PREFIX = PREFIX;
    return exports;
  },
});
