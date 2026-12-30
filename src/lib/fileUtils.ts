import type {
  FileCategory,
  FileSortMode,
  GuideItem,
  LinkedFileRef,
  VaultFileItem,
  VaultSnapshot,
} from '@/types/vault';

const CONFIG_EXTS = new Set([
  'json',
  'jsonc',
  'yaml',
  'yml',
  'ini',
  'conf',
  'cfg',
  'toml',
  'env',
  'properties',
]);
const CODE_EXTS = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'py',
  'rs',
  'go',
  'sh',
  'bash',
  'ps1',
  'bat',
  'cmd',
  'c',
  'cpp',
  'h',
  'hpp',
  'xml',
  'html',
  'css',
  'sql',
  'lua',
  'dockerfile',
]);
const TEXT_EXTS = new Set(['txt', 'md', 'markdown', 'log', 'tsv']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'bmp', 'avif']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'flac', 'm4a', 'aac']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'm4v']);
const WORD_EXTS = new Set(['docx', 'doc']);
const EXCEL_EXTS = new Set(['xlsx', 'xls', 'ods']);

const FILE_LINK_PREFIX = '#bentovault-file/';

export function getFileExtension(filename: string): string {
  const trimmed = filename.trim();
  const base = trimmed.split('/').pop()?.split('\\').pop() ?? trimmed;
  if (base.startsWith('.') && base.indexOf('.', 1) === -1) {
    return base.slice(1).toLowerCase();
  }
  const idx = base.lastIndexOf('.');
  if (idx <= 0) return '';
  return base.slice(idx + 1).toLowerCase();
}

export function classifyFileByExtension(filename: string): FileCategory {
  const ext = getFileExtension(filename);
  if (ext === 'csv') return 'csv';
  if (CONFIG_EXTS.has(ext)) return 'config';
  if (CODE_EXTS.has(ext)) return 'code';
  if (TEXT_EXTS.has(ext)) return 'text';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (ext === 'pdf') return 'pdf';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (WORD_EXTS.has(ext)) return 'word';
  if (EXCEL_EXTS.has(ext)) return 'excel';
  return 'binary';
}

export function inferMimeType(ext: string): string {
  const map: Record<string, string> = {
    json: 'application/json',
    yaml: 'application/x-yaml',
    yml: 'application/x-yaml',
    csv: 'text/csv',
    md: 'text/markdown',
    txt: 'text/plain',
    ini: 'text/plain',
    conf: 'text/plain',
    toml: 'text/plain',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    zip: 'application/zip',
    gz: 'application/gzip',
  };
  return map[ext] ?? 'application/octet-stream';
}

export function isEditableTextCategory(category: FileCategory): boolean {
  return category === 'config' || category === 'csv' || category === 'code' || category === 'text';
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIdx]}`;
}

export function getCategoryLabel(category: FileCategory): string {
  switch (category) {
    case 'config':
      return '参数配置';
    case 'csv':
      return '数据表 CSV';
    case 'code':
      return '脚本/代码';
    case 'text':
      return '纯文本';
    case 'image':
      return '图片';
    case 'pdf':
      return 'PDF 文档';
    case 'audio':
      return '音频';
    case 'video':
      return '视频';
    case 'word':
      return 'Word 文档';
    case 'excel':
      return 'Excel 表格';
    case 'binary':
      return '二进制/归档';
  }
}

export function formatFileLinkHref(cardId: string, fileId: string): string {
  return `${FILE_LINK_PREFIX}${encodeURIComponent(cardId)}/${encodeURIComponent(fileId)}`;
}

export function parseFileLinkHref(href: string | null | undefined): LinkedFileRef | null {
  if (!href || !href.startsWith(FILE_LINK_PREFIX)) return null;
  const rest = href.slice(FILE_LINK_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return null;
  try {
    const cardId = decodeURIComponent(rest.slice(0, slash));
    const fileId = decodeURIComponent(rest.slice(slash + 1));
    if (!cardId || !fileId) return null;
    return { cardId, fileId };
  } catch {
    return null;
  }
}

export function sortVaultFiles(
  files: VaultFileItem[],
  mode: FileSortMode = 'frequent',
): VaultFileItem[] {
  const ts = (iso?: string) => (iso ? Date.parse(iso) || 0 : 0);
  return [...files].sort((a, b) => {
    const pinDiff = Number(!!b.pinnedTop) - Number(!!a.pinnedTop);
    if (pinDiff !== 0) return pinDiff;

    if (mode === 'name') {
      return a.name.localeCompare(b.name, 'zh-CN');
    }

    if (mode === 'recent') {
      const recentDiff =
        ts(b.lastOpenedAt ?? b.updatedAt) - ts(a.lastOpenedAt ?? a.updatedAt);
      if (recentDiff !== 0) return recentDiff;
      const freqDiff = (b.openCount ?? 0) - (a.openCount ?? 0);
      if (freqDiff !== 0) return freqDiff;
      return a.name.localeCompare(b.name, 'zh-CN');
    }

    // Default: 'frequent' (openCount desc -> lastOpenedAt desc -> updatedAt desc -> name asc)
    const freqDiff = (b.openCount ?? 0) - (a.openCount ?? 0);
    if (freqDiff !== 0) return freqDiff;
    const openedDiff = ts(b.lastOpenedAt) - ts(a.lastOpenedAt);
    if (openedDiff !== 0) return openedDiff;
    const updatedDiff = ts(b.updatedAt) - ts(a.updatedAt);
    if (updatedDiff !== 0) return updatedDiff;
    return a.name.localeCompare(b.name, 'zh-CN');
  });
}

export function filterVaultFiles(files: VaultFileItem[], rawQuery: string): VaultFileItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return files;
  const tokens = q.split(/\s+/).filter(Boolean);
  return files.filter((f) => {
    const hay = [
      f.name,
      f.note,
      f.extension,
      getCategoryLabel(f.category),
      f.relativePath,
      ...f.tags,
    ]
      .join(' ')
      .toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export function filterGuides(guides: GuideItem[], rawQuery: string): GuideItem[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return guides;
  const tokens = q.split(/\s+/).filter(Boolean);
  return guides.filter((g) => {
    const hay = [g.title, g.summary, g.filePath, ...g.tags].join(' ').toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
}

export interface VaultFileCatalogEntry {
  boardId: string;
  boardName: string;
  cardId: string;
  cardTitle: string;
  file: VaultFileItem;
}

export function collectAllVaultFiles(snapshot: VaultSnapshot): VaultFileCatalogEntry[] {
  const boardNames = new Map(snapshot.boards.map((b) => [b.id, b.name]));
  const result: VaultFileCatalogEntry[] = [];
  for (const card of snapshot.cards) {
    if (card.type !== 'fileVault') continue;
    const boardName = boardNames.get(card.boardId) ?? '未分类看板';
    for (const file of sortVaultFiles(card.data.files, card.data.sortMode ?? 'frequent')) {
      result.push({
        boardId: card.boardId,
        boardName,
        cardId: card.id,
        cardTitle: card.title,
        file,
      });
    }
  }
  return result;
}

export interface LinkedGuideBackref {
  boardId: string;
  boardName: string;
  cardId: string;
  cardTitle: string;
  guide: GuideItem;
}

export function findGuidesLinkingFile(
  snapshot: VaultSnapshot,
  cardId: string,
  fileId: string,
): LinkedGuideBackref[] {
  const boardNames = new Map(snapshot.boards.map((b) => [b.id, b.name]));
  const out: LinkedGuideBackref[] = [];
  for (const card of snapshot.cards) {
    if (card.type !== 'guide') continue;
    const boardName = boardNames.get(card.boardId) ?? '未分类看板';
    for (const guide of card.data.guides) {
      if (guide.linkedFiles?.some((ref) => ref.cardId === cardId && ref.fileId === fileId)) {
        out.push({
          boardId: card.boardId,
          boardName,
          cardId: card.id,
          cardTitle: card.title,
          guide,
        });
      }
    }
  }
  return out;
}

export interface IniKeyValueRow {
  section: string;
  key: string;
  value: string;
}

/**
 * Parses INI / CONF / ENV / PROPERTIES text into flat structured rows
 * so users can inspect & one-click copy values cleanly in table mode.
 */
export function parseIniLikeConfig(text: string): IniKeyValueRow[] {
  const rows: IniKeyValueRow[] = [];
  let section = '默认';
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim() || '默认';
      continue;
    }
    const eqIndex = line.indexOf('=');
    const colonIndex = line.indexOf(':');
    const sep = eqIndex >= 0 ? eqIndex : colonIndex;
    if (sep > 0) {
      const key = line.slice(0, sep).trim();
      const value = line.slice(sep + 1).trim();
      if (key) {
        rows.push({ section, key, value });
      }
    }
  }
  return rows;
}

/**
 * Flattens nested JSON/YAML objects into dot-path key/value pairs for quick parameter table view.
 */
export function flattenObjectToRows(
  input: unknown,
  prefix = '',
): Array<{ path: string; value: string; type: string }> {
  const out: Array<{ path: string; value: string; type: string }> = [];
  if (input === null || input === undefined) {
    return [{ path: prefix || 'root', value: String(input), type: 'null' }];
  }
  if (Array.isArray(input)) {
    if (input.length === 0) {
      out.push({ path: prefix || 'root', value: '[]', type: 'array' });
      return out;
    }
    input.forEach((item, index) => {
      const nextPrefix = prefix ? `${prefix}[${index}]` : `[${index}]`;
      if (item !== null && typeof item === 'object') {
        out.push(...flattenObjectToRows(item, nextPrefix));
      } else {
        out.push({ path: nextPrefix, value: String(item), type: typeof item });
      }
    });
    return out;
  }
  if (typeof input === 'object') {
    const entries = Object.entries(input as Record<string, unknown>);
    if (entries.length === 0) {
      out.push({ path: prefix || 'root', value: '{}', type: 'object' });
      return out;
    }
    for (const [key, val] of entries) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      if (val !== null && typeof val === 'object') {
        out.push(...flattenObjectToRows(val, nextPrefix));
      } else {
        out.push({ path: nextPrefix, value: String(val), type: val === null ? 'null' : typeof val });
      }
    }
    return out;
  }
  return [{ path: prefix || 'root', value: String(input), type: typeof input }];
}
