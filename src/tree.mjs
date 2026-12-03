/**
 * Human-readable archive tree for the full panel.
 *
 * The manifest lists the content files but deliberately omits the three
 * top-level files (it describes itself before they are packed). Keep the
 * mapping here so the server and the UI use the same Chinese labels.
 */

const TOP_LEVEL = [
  ['manifest.json', 'manifest', '清单文件：记录每个文件的路径、大小与 SHA-256'],
  ['README.txt', 'readme', '人读说明：创建时间、备份范围与排除项'],
  ['RESTORE-POINT.json', 'point', '还原点元数据：会话、插件、工作区与统计'],
];

const KIND_DESCRIPTIONS = {
  manifest: '清单文件：记录每个文件的路径、大小与 SHA-256',
  readme: '人读说明：创建时间、备份范围与排除项',
  point: '还原点元数据：会话、插件、工作区与统计',
  session: '会话原始日志（zstd 压缩）',
  guide: '还原引导：会话来源、工作区与恢复步骤',
  attachment: '会话附件对象',
  config: 'DSH 配置文件（不含账户与凭据）',
  state: 'DSH 界面或状态数据',
  registry: '工作区与会话注册表快照',
  plugin_package: '第三方插件离线安装包（.tgz）',
};

function describeDir(rel) {
  if (rel === 'sessions') return '会话目录：按项目分组，每个会话一个 Session ID 子目录';
  if (/^sessions\/[^/]+$/u.test(rel)) return '项目分组：由会话工作目录生成';
  if (/^sessions\/[^/]+\/[^/]+$/u.test(rel)) return '单个会话目录：原始日志 + 两份还原引导';
  if (rel === 'attachments') return '附件目录：会话引用的附件对象';
  if (/^attachments\/[^/]+$/u.test(rel)) return '附件对象分片目录';
  if (rel === 'profiles') return 'DSH profile 目录：配置、插件列表与界面状态';
  if (/^profiles\/[^/]+$/u.test(rel)) return 'DSH profile：该配置档的配置与插件状态';
  if (rel === 'storages' || /\/storages$/u.test(rel)) return 'DSH 状态存储：界面与会话状态';
  if (rel === 'registry') return '工作区注册表目录';
  if (rel === 'plugin-packages') return '第三方插件离线安装包目录';
  return '目录';
}

function describeFile(row) {
  const base = row.rel.split('/').pop() ?? row.rel;
  if (row.kind === 'guide') {
    return base.endsWith('.json')
      ? '机器可读还原引导：会话来源、工作区与恢复步骤'
      : '人读还原引导：逐项说明如何恢复该会话';
  }
  if (KIND_DESCRIPTIONS[row.kind] !== undefined) return KIND_DESCRIPTIONS[row.kind];
  if (base === 'package.json') return 'DSH profile 的插件声明与版本信息';
  if (base === 'cordis.patch.yml') return 'DSH 插件启用/参数补丁';
  return row.reason ? `备份文件：${row.reason}` : '备份文件';
}

function fileSize(row, sizeByRel) {
  if (sizeByRel.has(row.rel)) return sizeByRel.get(row.rel);
  return typeof row.size === 'number' ? row.size : null;
}

function finalize(node) {
  if (node.type === 'file') return;
  let bytes = 0;
  let known = false;
  for (const child of node.children.values()) {
    finalize(child);
    if (typeof child.bytes === 'number') {
      bytes += child.bytes;
      known = true;
    }
    node.files += child.files;
  }
  node.bytes = known ? bytes : null;
  node.children = [...node.children.values()].sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

/**
 * @param {{files?: Array<{rel: string, kind?: string, size?: number, reason?: string}>}} manifest
 * @param {object} [point]
 * @param {Array<{name: string, data: Buffer}>} [entries] exact sizes when available
 * @returns {{name: string, path: string, type: string, description: string, bytes: number|null, files: number, children: Array}}
 */
export function buildPointTree(manifest, point = {}, entries = null) {
  const sizeByRel = new Map();
  for (const entry of entries ?? []) {
    if (typeof entry?.name === 'string' && entry?.data !== undefined) {
      sizeByRel.set(entry.name, entry.data.length);
    }
  }

  const rows = [...(manifest?.files ?? [])];
  const seen = new Set(rows.map((row) => row.rel));
  for (const [rel, kind, description] of TOP_LEVEL) {
    if (!seen.has(rel)) rows.push({ rel, kind, size: sizeByRel.get(rel) ?? null, description });
  }

  const root = {
    name: '还原点根目录',
    path: '',
    type: 'dir',
    description: `整个还原点压缩包${point?.kind ? `（${point.kind === 'auto' ? '自动' : point.kind === 'imported' ? '导入' : '手动'}）` : ''}`,
    bytes: null,
    files: 0,
    children: new Map(),
  };

  for (const row of rows) {
    if (typeof row?.rel !== 'string' || row.rel === '') continue;
    const segments = row.rel.split('/').filter(Boolean);
    let parent = root;
    let current = '';
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      current = current === '' ? segment : `${current}/${segment}`;
      const isFile = index === segments.length - 1;
      let node = parent.children.get(segment);
      if (node === undefined) {
        node = {
          name: segment,
          path: current,
          type: isFile ? 'file' : 'dir',
          description: isFile ? describeFile(row) : describeDir(current),
          bytes: isFile ? fileSize(row, sizeByRel) : null,
          files: isFile ? 1 : 0,
          ...(isFile ? { kind: row.kind ?? 'file' } : { children: new Map() }),
        };
        parent.children.set(segment, node);
      }
      parent = node;
    }
  }

  finalize(root);
  return root;
}

/** Flatten a built tree for a simple indented list. */
export function flattenTree(root) {
  const rows = [];
  const walk = (node, depth) => {
    rows.push({ ...node, depth, children: undefined });
    for (const child of node.children ?? []) walk(child, depth + 1);
  };
  walk(root, 0);
  return rows;
}
