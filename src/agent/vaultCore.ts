import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyFileByExtension,
  collectAllVaultFiles,
  formatFileLinkHref,
  getFileExtension,
  isEditableTextCategory,
  sortVaultFiles,
} from '@/lib/fileUtils';
import { nextLayout } from '@/lib/layout';
import { LightweightSearchIndex } from '@/lib/searchIndex';
import { createId } from '@/lib/utils';
import type {
  BentoCard,
  Board,
  CardAccent,
  CheatsheetBentoCard,
  CheatsheetColumn,
  CheatsheetRow,
  FileVaultBentoCard,
  GuideBentoCard,
  GuideItem,
  LinkedFileRef,
  ModuleType,
  SearchFilters,
  SearchHit,
  ShortcutItem,
  ShortcutsBentoCard,
  VaultFileItem,
  VaultSnapshot,
} from '@/types/vault';

const TAURI_APP_ID = 'app.bentovault.desktop';
const MAX_READ_TEXT_BYTES = 5 * 1024 * 1024;

interface VaultMetaDisk {
  version: number;
  vaultName: string;
  theme: VaultSnapshot['theme'];
  activeBoardId: string;
  boards: Board[];
}

interface BoardDiskFile {
  boardId: string;
  cards: BentoCard[];
}

interface TableDiskFile {
  viewMode: 'table' | 'kv';
  columns: CheatsheetColumn[];
  rows: CheatsheetRow[];
}

interface DeviceConfigDisk {
  vaultRootPath?: string | null;
  deviceName?: string;
}

const nowIso = () => new Date().toISOString();

export function getDefaultDeviceConfigPath(): string {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, TAURI_APP_ID, 'device-config.json');
  }
  if (process.platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      TAURI_APP_ID,
      'device-config.json',
    );
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, TAURI_APP_ID, 'device-config.json');
}

/**
 * Resolves the active local plaintext vault directory in priority order:
 * 1. Explicit override path (--vault / tool argument)
 * 2. Environment variable BENTOVAULT_PATH
 * 3. Tauri app's device-config.json (`vaultRootPath`)
 */
export function resolveVaultRoot(overridePath?: string): string {
  const explicit = overridePath?.trim() || process.env.BENTOVAULT_PATH?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    if (!fs.existsSync(resolved)) {
      throw new Error(`指定的本地仓库目录不存在: ${resolved}`);
    }
    return resolved;
  }

  const cfgPath = getDefaultDeviceConfigPath();
  if (fs.existsSync(cfgPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as DeviceConfigDisk;
      if (cfg.vaultRootPath && fs.existsSync(cfg.vaultRootPath)) {
        return path.resolve(cfg.vaultRootPath);
      }
    } catch {
      // Fall through to helpful error
    }
  }

  throw new Error(
    `未找到 BentoVault 本地仓库路径。请先打开 BentoVault 客户端选择本地目录，或通过 --vault / 环境变量 BENTOVAULT_PATH 指定仓库路径（检查位置: ${cfgPath}）。`,
  );
}

export function normalizeRelPath(rel: string): string {
  const replaced = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!replaced) throw new Error('相对路径不能为空');
  const parts: string[] = [];
  for (const seg of replaced.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..' || /^[A-Za-z]:/.test(seg)) {
      throw new Error(`非法相对路径（禁止越权访问）: ${rel}`);
    }
    parts.push(seg);
  }
  if (!parts.length) throw new Error(`无效相对路径: ${rel}`);
  return parts.join('/');
}

export function safeJoin(root: string, rel: string): string {
  const norm = normalizeRelPath(rel);
  return path.join(root, ...norm.split('/'));
}

let atomicSeq = 0;

function sleepSyncMs(ms: number): void {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function validateSafeBoardId(boardId: string): string {
  const trimmed = boardId.trim();
  if (
    !trimmed ||
    trimmed.startsWith('.') ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes(':')
  ) {
    throw new Error(`非法看板 ID: ${boardId}`);
  }
  return trimmed;
}

// Shared with storage::acquire_vault_writer. A crashed writer leaves a visible lock,
// never steal it based solely on elapsed time (large imports can take minutes).
function withVaultWriter<T>(root: string, run: () => T): T {
  const dir = path.join(root, '.bentovault');
  fs.mkdirSync(dir, { recursive: true });
  const lock = path.join(dir, 'write.lock');
  let fd: number;
  try {
    fd = fs.openSync(lock, 'wx');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw new Error('仓库正在写入，请稍后重试。若应用异常退出，请确认所有写入进程已关闭后清理 ' + lock);
  }
  try {
    fs.writeFileSync(fd, String(process.pid));
    return run();
  } finally {
    fs.closeSync(fd);
    fs.unlinkSync(lock);
  }
}

function atomicWriteBuffer(filePath: string, data: Buffer | string, createOnly = false): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${base}.${process.pid}.${atomicSeq++}.bvtmp`);
  fs.writeFileSync(tmp, data, { flag: 'wx' });
  if (createOnly) {
    try {
      fs.copyFileSync(tmp, filePath, fs.constants.COPYFILE_EXCL);
    } finally {
      fs.unlinkSync(tmp);
    }
    return;
  }

  const retryDelays = [15, 30, 60, 100, 150];
  let attempt = 0;
  while (true) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable =
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY');
      if (retryable && attempt < retryDelays.length) {
        sleepSyncMs(retryDelays[attempt++]);
        continue;
      }
      try {
        fs.unlinkSync(tmp);
      } catch {
        // ignore cleanup failure
      }
      // Never delete or truncate destination file directly on replace failure
      throw err;
    }
  }
}

function slugifyFileName(title: string, fallbackPrefix: string): string {
  const cleaned = title
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return cleaned || createId(fallbackPrefix);
}

function inferMimeType(ext: string): string {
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

/**
 * Loads the transparent plaintext vault from disk with 1:1 compatibility with src-tauri/src/storage.rs.
 */
export function loadVaultSnapshotFromDisk(vaultRoot: string): VaultSnapshot {
  const metaPath = path.join(vaultRoot, 'vault.json');
  if (!fs.existsSync(metaPath)) {
    throw new Error(`目录中未找到 vault.json，请确认是否为有效的 BentoVault 仓库: ${vaultRoot}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as VaultMetaDisk;
  const cards: BentoCard[] = [];

  for (const board of meta.boards) {
    const safeBoardId = validateSafeBoardId(board.id);
    const boardPath = path.join(vaultRoot, 'boards', `${safeBoardId}.json`);
    if (!fs.existsSync(boardPath)) continue;
    const boardFile = JSON.parse(fs.readFileSync(boardPath, 'utf8')) as BoardDiskFile;
    for (const card of boardFile.cards) {
      if (card.type === 'guide') {
        for (const guide of card.data.guides) {
          const mdPath = safeJoin(vaultRoot, guide.filePath);
          if (fs.existsSync(mdPath)) {
            try {
              guide.markdown = fs.readFileSync(mdPath, 'utf8');
            } catch (err) {
              throw new Error(
                `无法读取攻略文件 (${guide.filePath}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      } else if (card.type === 'cheatsheet') {
        const tblPath = safeJoin(vaultRoot, card.data.tablePath);
        if (fs.existsSync(tblPath)) {
          let rawTbl: string;
          try {
            rawTbl = fs.readFileSync(tblPath, 'utf8');
          } catch (err) {
            throw new Error(
              `无法读取速查表文件 (${card.data.tablePath}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          try {
            const tbl = JSON.parse(rawTbl) as TableDiskFile;
            if (!Array.isArray(tbl.rows) || !Array.isArray(tbl.columns)) throw new Error('速查表结构不完整');
            card.data.viewMode = tbl.viewMode;
            card.data.columns = tbl.columns;
            card.data.rows = tbl.rows;
          } catch (err) {
            throw new Error(
              `速查表文件 JSON 损坏，已中止操作以防覆盖 (${card.data.tablePath}): ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      } else if (card.type === 'fileVault') {
        card.data.sortMode = card.data.sortMode ?? 'frequent';
        for (const f of card.data.files) {
          const diskPath = safeJoin(vaultRoot, f.relativePath);
          if (fs.existsSync(diskPath)) {
            const stat = fs.statSync(diskPath);
            f.sizeBytes = stat.size;
            if (f.syncState === 'remote-only') f.syncState = 'synced';
            if (isEditableTextCategory(f.category) && stat.size <= MAX_READ_TEXT_BYTES) {
              try {
                f.textContent = fs.readFileSync(diskPath, 'utf8');
              } catch (err) {
                throw new Error(
                  `无法读取参数文件 (${f.relativePath}): ${err instanceof Error ? err.message : String(err)}`,
                );
              }
            }
          }
        }
      }
      cards.push(card);
    }
  }

  return {
    version: meta.version || 1,
    vaultName: meta.vaultName || 'BentoVault',
    vaultRootPath: vaultRoot,
    theme: meta.theme || 'system',
    activeBoardId: meta.activeBoardId || meta.boards[0]?.id || '',
    boards: meta.boards,
    cards,
    webdav: {
      enabled: false,
      endpointUrl: '',
      remoteBasePath: '/BentoVault',
      username: '',
      password: '',
      autoSyncOnOpen: true,
      autoPushOnEdit: true,
      allowSelfSignedTls: false,
      largeFileThresholdMb: 100,
    },
    syncStatus: {
      kind: 'offline',
      lastSyncedAt: null,
      pendingUploads: 0,
      message: 'Agent 本地直写模式',
      conflicts: [],
    },
  };
}

function stripCardForBoardDisk(card: BentoCard): BentoCard {
  const stripped = structuredClone(card);
  if (stripped.type === 'guide') {
    for (const guide of stripped.data.guides) {
      guide.filePath = normalizeRelPath(guide.filePath);
      guide.markdown = '';
    }
  } else if (stripped.type === 'cheatsheet') {
    stripped.data.tablePath = normalizeRelPath(stripped.data.tablePath);
    stripped.data.rows = [];
  } else if (stripped.type === 'fileVault') {
    stripped.data.folderPath = normalizeRelPath(stripped.data.folderPath);
    for (const f of stripped.data.files) {
      f.relativePath = normalizeRelPath(f.relativePath);
      delete f.textContent;
      delete f.previewDataUrl;
      delete f.binaryBase64;
    }
  }
  return stripped;
}

function mergeChangedFields<T extends object>(base: T, incoming: T, disk: T): T {
  const result = structuredClone(disk);
  for (const key of Object.keys(incoming) as (keyof T)[]) {
    if (JSON.stringify(base[key]) !== JSON.stringify(incoming[key])) result[key] = incoming[key];
  }
  return result;
}

function mergeBoardCardsAgainstDisk(
  baseCards: BentoCard[],
  nextCards: BentoCard[],
  diskCards: BentoCard[],
): BentoCard[] {
  const baseMap = new Map(baseCards.map((c) => [c.id, stripCardForBoardDisk(c)]));
  const out = diskCards.map((c) => stripCardForBoardDisk(c));

  for (const ncRaw of nextCards) {
    const nc = stripCardForBoardDisk(ncRaw);
    const bc = baseMap.get(nc.id);
    if (!bc) {
      if (!out.some((c) => c.id === nc.id)) {
        out.push(nc);
      }
      continue;
    }
    if (JSON.stringify(nc) === JSON.stringify(bc)) {
      // Untouched by Agent -> keep whatever Desktop concurrently saved on disk
      continue;
    }
    const idx = out.findIndex((c) => c.id === nc.id);
    if (idx < 0) {
      out.push(nc);
      continue;
    }
    const dc = out[idx];
    if (JSON.stringify(dc) === JSON.stringify(bc)) {
      // Disk untouched -> write Agent's updated card cleanly
      out[idx] = nc;
      continue;
    }
    // Both Agent and Desktop changed the same card: merge items without clobbering sibling additions
    if (bc.type === 'guide' && nc.type === 'guide' && dc.type === 'guide') {
      const merged = structuredClone(dc);
      const bGuides = new Map(bc.data.guides.map((g) => [g.id, g]));
      for (const ng of nc.data.guides) {
        const bg = bGuides.get(ng.id);
        if (!bg) {
          if (!merged.data.guides.some((g) => g.id === ng.id)) merged.data.guides.push(ng);
        } else if (JSON.stringify(ng) !== JSON.stringify(bg)) {
          const gi = merged.data.guides.findIndex((g) => g.id === ng.id);
          if (gi >= 0) merged.data.guides[gi] = mergeChangedFields(bg, ng, merged.data.guides[gi]);
          else merged.data.guides.push(ng);
        }
      }
      out[idx] = merged;
    } else if (bc.type === 'fileVault' && nc.type === 'fileVault' && dc.type === 'fileVault') {
      const merged = structuredClone(dc);
      const bFiles = new Map(bc.data.files.map((f) => [f.id, f]));
      for (const nf of nc.data.files) {
        const bf = bFiles.get(nf.id);
        if (!bf) {
          if (!merged.data.files.some((f) => f.id === nf.id)) merged.data.files.push(nf);
        } else if (JSON.stringify(nf) !== JSON.stringify(bf)) {
          const fi = merged.data.files.findIndex((f) => f.id === nf.id);
          if (fi >= 0) merged.data.files[fi] = mergeChangedFields(bf, nf, merged.data.files[fi]);
          else merged.data.files.push(nf);
        }
      }
      out[idx] = merged;
    } else if (bc.type === 'shortcuts' && nc.type === 'shortcuts' && dc.type === 'shortcuts') {
      const merged = structuredClone(dc);
      const bItems = new Map(bc.data.items.map((i) => [i.id, i]));
      for (const ni of nc.data.items) {
        const bi = bItems.get(ni.id);
        if (!bi) {
          if (!merged.data.items.some((i) => i.id === ni.id)) merged.data.items.push(ni);
        } else if (JSON.stringify(ni) !== JSON.stringify(bi)) {
          const ii = merged.data.items.findIndex((i) => i.id === ni.id);
          if (ii >= 0) merged.data.items[ii] = ni;
          else merged.data.items.push(ni);
        }
      }
      out[idx] = merged;
    } else {
      out[idx] = nc;
    }
  }
  return out;
}

let agentConflictSeq = 0;

function buildAgentConflictRelPath(relPath: string): string {
  const ts = Date.now();
  const seq = ++agentConflictSeq;
  const dot = relPath.lastIndexOf('.');
  const slash = relPath.lastIndexOf('/');
  if (dot > slash && dot > 0) {
    return `${relPath.slice(0, dot)}.conflict-local-${ts}-${seq}${relPath.slice(dot)}`;
  }
  return `${relPath}.conflict-local-${ts}-${seq}`;
}

function mergeTableDiskFiles(
  baseTable: TableDiskFile,
  nextTable: TableDiskFile,
  diskTable: TableDiskFile,
): TableDiskFile {
  const out: TableDiskFile = {
    viewMode:
      nextTable.viewMode !== baseTable.viewMode ? nextTable.viewMode : diskTable.viewMode,
    columns:
      JSON.stringify(nextTable.columns) !== JSON.stringify(baseTable.columns)
        ? structuredClone(nextTable.columns)
        : structuredClone(diskTable.columns),
    rows: structuredClone(diskTable.rows),
  };

  const baseRowMap = new Map(baseTable.rows.map((r) => [r.id, r]));
  for (const nr of nextTable.rows) {
    const br = baseRowMap.get(nr.id);
    if (br && JSON.stringify(nr) === JSON.stringify(br)) {
      continue;
    }
    const idx = out.rows.findIndex((r) => r.id === nr.id);
    if (idx < 0) {
      out.rows.push(structuredClone(nr));
      continue;
    }
    const dr = out.rows[idx];
    if (br && JSON.stringify(dr) === JSON.stringify(br)) {
      out.rows[idx] = structuredClone(nr);
    } else if (JSON.stringify(dr) !== JSON.stringify(nr)) {
      // Both Desktop and Agent edited the exact same row differently -> preserve both rows
      out.rows[idx] = structuredClone(nr);
      out.rows.push({
        ...structuredClone(dr),
        id: `${dr.id}-conflict-${Date.now()}-${++agentConflictSeq}`,
      });
    }
  }
  return out;
}

/**
 * Non-destructive save: writes only files/boards actually modified relative to `baseline`
 * (or missing on disk), 3-way merges concurrent Desktop edits on tables/boards/vault.json,
 * saves a conflict copy if both sides modified the same text/guide body, and strictly aborts
 * if any existing JSON became corrupt on disk.
 */
export function saveVaultSnapshotNonDestructive(
  vaultRoot: string,
  snapshot: VaultSnapshot,
  baseline?: VaultSnapshot,
): void {
  withVaultWriter(vaultRoot, () => saveUnderLock(vaultRoot, snapshot, baseline));
}

function saveUnderLock(
  vaultRoot: string,
  snapshot: VaultSnapshot,
  baseline?: VaultSnapshot,
  publishImport?: () => void,
): void {
  // Validate all JSON and compute all merges before committing any body. The checked
  // version is the exact input to the merge, not another read after the merge.
  const pending = new Map<string, { expected: string | null; data: string }>();
  const read = (p: string) => fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null;
  function plan(p: string, expected: string | null, data: string) {
    if (pending.has(p)) throw new Error('同一批修改中存在重复路径，已停止写入 ' + p);
    if (expected !== data) pending.set(p, { expected, data });
  }

  for (const sub of ['boards', 'guides', 'tables', 'files', 'assets/images']) {
    fs.mkdirSync(path.join(vaultRoot, sub), { recursive: true });
  }

  // Index baseline content so untouched guides/tables/files are NEVER overwritten if Desktop edited them concurrently
  const baseGuidesByPath = new Map<string, string>();
  const baseTablesByPath = new Map<string, TableDiskFile>();
  const baseFilesByPath = new Map<string, string>();
  const baseCardsByBoard = new Map<string, BentoCard[]>();
  if (baseline) {
    for (const b of baseline.boards) baseCardsByBoard.set(b.id, []);
    for (const card of baseline.cards) {
      const bucket = baseCardsByBoard.get(card.boardId) ?? [];
      bucket.push(card);
      baseCardsByBoard.set(card.boardId, bucket);
      if (card.type === 'guide') {
        for (const g of card.data.guides) {
          baseGuidesByPath.set(normalizeRelPath(g.filePath), g.markdown);
        }
      } else if (card.type === 'cheatsheet') {
        baseTablesByPath.set(normalizeRelPath(card.data.tablePath), {
          viewMode: card.data.viewMode,
          columns: structuredClone(card.data.columns),
          rows: structuredClone(card.data.rows),
        });
      } else if (card.type === 'fileVault') {
        for (const f of card.data.files) {
          if (typeof f.textContent === 'string') {
            baseFilesByPath.set(normalizeRelPath(f.relativePath), f.textContent);
          }
        }
      }
    }
  }

  const metaPath = path.join(vaultRoot, 'vault.json');
  const metaChangedVsBase =
    !baseline ||
    !fs.existsSync(metaPath) ||
    baseline.version !== snapshot.version ||
    baseline.vaultName !== snapshot.vaultName ||
    baseline.theme !== snapshot.theme ||
    baseline.activeBoardId !== snapshot.activeBoardId ||
    JSON.stringify(baseline.boards) !== JSON.stringify(snapshot.boards);

  const existingMeta = read(metaPath);
  let diskMeta: VaultMetaDisk | undefined;
  if (baseline) {
    if (existingMeta === null) throw new Error('仓库缺少 vault.json，已停止写入');
    try {
      diskMeta = JSON.parse(existingMeta) as VaultMetaDisk;
      if (!Array.isArray(diskMeta.boards)) throw new Error('缺少看板列表');
    } catch (err) {
      throw new Error('重新读取 vault.json 损坏，已中止写入以防覆盖 ' + String(err));
    }
  }
  if (metaChangedVsBase) {
    let boardsToWrite = snapshot.boards;
    if (baseline && diskMeta) {
      const baseBoardIds = new Set(baseline.boards.map((b) => b.id));
      const nextBoardIds = new Set(snapshot.boards.map((b) => b.id));
      const mergedBoards = [...snapshot.boards];
      for (const db of diskMeta.boards ?? []) {
        if (!baseBoardIds.has(db.id) && !nextBoardIds.has(db.id)) {
          mergedBoards.push(db);
        }
      }
      boardsToWrite = mergedBoards;
    }
    const meta: VaultMetaDisk = {
      version: snapshot.version,
      vaultName: snapshot.vaultName,
      theme: snapshot.theme,
      activeBoardId: snapshot.activeBoardId,
      boards: boardsToWrite,
    };
    const metaJson = JSON.stringify(meta, null, 2) + '\n';
    plan(metaPath, existingMeta, metaJson);
  }

  const cardsByBoard = new Map<string, BentoCard[]>();
  for (const b of snapshot.boards) cardsByBoard.set(b.id, []);

  for (const card of snapshot.cards) {
    const stripped = structuredClone(card);
    if (stripped.type === 'guide') {
      const extraConflictGuides: GuideItem[] = [];
      for (const guide of stripped.data.guides) {
        const rel = normalizeRelPath(guide.filePath);
        guide.filePath = rel;
        const diskPath = safeJoin(vaultRoot, rel);
        const diskExists = fs.existsSync(diskPath);
        const baseContent = baseline !== undefined ? baseGuidesByPath.get(rel) : undefined;
        const unchangedFromBase = baseContent !== undefined && baseContent === guide.markdown;
        if (!diskExists || !unchangedFromBase) {
          const existing = diskExists ? fs.readFileSync(diskPath, 'utf8') : null;
          if (existing !== guide.markdown) {
            if (existing !== null && baseContent === undefined) {
              throw new Error('攻略路径已被占用，请换一个文件名 ' + rel);
            }
            if (existing !== null && existing !== baseContent) {
              // Both Desktop and Agent modified the SAME guide -> preserve Desktop's disk edit as a visible conflict copy
              const copyRel = buildAgentConflictRelPath(rel);
              plan(safeJoin(vaultRoot, copyRel), null, existing);
              extraConflictGuides.push({
                ...structuredClone(guide),
                id: `${guide.id}-conflict-${Date.now()}-${agentConflictSeq}`,
                title: `${guide.title}（并发编辑保留副本）`,
                filePath: copyRel,
                markdown: '',
                tags: Array.from(new Set([...guide.tags, '冲突副本'])),
              });
            }
            plan(diskPath, existing, guide.markdown);
          }
        }
        guide.markdown = '';
      }
      if (extraConflictGuides.length > 0) {
        stripped.data.guides.push(...extraConflictGuides);
      }
    } else if (stripped.type === 'cheatsheet') {
      const rel = normalizeRelPath(stripped.data.tablePath);
      stripped.data.tablePath = rel;
      const diskPath = safeJoin(vaultRoot, rel);
      const nextTable: TableDiskFile = {
        viewMode: stripped.data.viewMode,
        columns: stripped.data.columns,
        rows: stripped.data.rows,
      };
      const baseTable = baseline !== undefined ? baseTablesByPath.get(rel) : undefined;
      const nextJson = JSON.stringify(nextTable, null, 2) + '\n';
      const baseJson = baseTable ? JSON.stringify(baseTable, null, 2) + '\n' : null;
      const existing = read(diskPath);
      let diskTable: TableDiskFile | undefined;
      if (existing !== null) {
        if (!baseTable) throw new Error('速查表路径已被占用 ' + rel);
        try {
          diskTable = JSON.parse(existing) as TableDiskFile;
          if (!Array.isArray(diskTable.rows) || !Array.isArray(diskTable.columns)) throw new Error('速查表结构不完整');
        } catch (err) {
          throw new Error('重新读取速查表 JSON 损坏，已中止写入以防覆盖 ' + rel + ' ' + String(err));
        }
      }
      if (!diskTable || baseJson !== nextJson) {
        const finalTable = diskTable && baseTable ? mergeTableDiskFiles(baseTable, nextTable, diskTable) : nextTable;
        const finalJson = JSON.stringify(finalTable, null, 2) + '\n';
        plan(diskPath, existing, finalJson);
      }
      stripped.data.rows = [];
    } else if (stripped.type === 'fileVault') {
      stripped.data.folderPath = normalizeRelPath(stripped.data.folderPath);
      const extraConflictFiles: VaultFileItem[] = [];
      for (const f of stripped.data.files) {
        const rel = normalizeRelPath(f.relativePath);
        f.relativePath = rel;
        if (
          typeof f.textContent === 'string' &&
          isEditableTextCategory(f.category) &&
          f.syncState !== 'remote-only'
        ) {
          const diskPath = safeJoin(vaultRoot, rel);
          const diskExists = fs.existsSync(diskPath);
          const baseContent = baseline !== undefined ? baseFilesByPath.get(rel) : undefined;
          const unchangedFromBase = baseContent !== undefined && baseContent === f.textContent;
          if (!diskExists || !unchangedFromBase) {
            const existing = diskExists ? fs.readFileSync(diskPath, 'utf8') : null;
            if (existing !== f.textContent) {
              if (existing !== null && baseContent === undefined) {
                throw new Error('文件已存在且缺少可验证的原始正文，请改名或先重新加载 ' + rel);
              }
              if (existing !== null && existing !== baseContent) {
                const copyRel = buildAgentConflictRelPath(rel);
                const copyName = copyRel.split('/').pop() || f.name;
                plan(safeJoin(vaultRoot, copyRel), null, existing);
                extraConflictFiles.push({
                  ...structuredClone(f),
                  id: `${f.id}-conflict-${Date.now()}-${agentConflictSeq}`,
                  name: copyName,
                  relativePath: copyRel,
                  sizeBytes: Buffer.byteLength(existing, 'utf8'),
                  note: `并发编辑保留的桌面副本（原文件 ${f.name}）`,
                  tags: Array.from(new Set([...f.tags, '冲突副本'])),
                  textContent: undefined,
                  previewDataUrl: undefined,
                  binaryBase64: undefined,
                });
              }
              plan(diskPath, existing, f.textContent);
            }
            f.sizeBytes = Buffer.byteLength(f.textContent, 'utf8');
          } else if (diskExists) {
            f.sizeBytes = fs.statSync(diskPath).size;
          }
        }
        delete f.textContent;
        delete f.previewDataUrl;
        delete f.binaryBase64;
      }
      if (extraConflictFiles.length > 0) {
        stripped.data.files.push(...extraConflictFiles);
      }
    }

    const bucket = cardsByBoard.get(stripped.boardId) ?? [];
    bucket.push(stripped);
    cardsByBoard.set(stripped.boardId, bucket);
  }

  for (const [boardId, boardCards] of cardsByBoard.entries()) {
    const safeBoardId = validateSafeBoardId(boardId);
    const boardPath = path.join(vaultRoot, 'boards', `${safeBoardId}.json`);
    const existing = read(boardPath);
    const diskExists = existing !== null;
    const baseCards = baseCardsByBoard.get(boardId) ?? [];
    const baseStripped = baseCards.map(stripCardForBoardDisk);
    const boardChangedVsBase =
      !baseline ||
      !diskExists ||
      !baseCardsByBoard.has(boardId) ||
      JSON.stringify(baseStripped) !== JSON.stringify(boardCards);

    let finalCards = boardCards;
    if (baseline && existing !== null) {
      let diskBoard: BoardDiskFile;
      try {
        diskBoard = JSON.parse(existing) as BoardDiskFile;
        if (!Array.isArray(diskBoard.cards) || diskBoard.boardId !== boardId) throw new Error('看板结构不匹配');
      } catch (err) {
        throw new Error(
          `重新读取看板文件 JSON 损坏，已中止写入以防覆盖 (boards/${safeBoardId}.json): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (!boardChangedVsBase) continue;
      finalCards = mergeBoardCardsAgainstDisk(baseCards, boardCards, diskBoard.cards);
    }

    const payload: BoardDiskFile = { boardId, cards: finalCards };
    const json = JSON.stringify(payload, null, 2) + '\n';
    plan(boardPath, existing, json);
  }

  function verify(p: string, expected: string | null) {
    if (read(p) !== expected) throw new Error('文件在提交前发生变化，已停止写入，请重新加载后重试 ' + p);
  }
  for (const [p, { expected }] of pending) verify(p, expected);
  publishImport?.();
  // Publish the board list only after all referenced files and boards exist.
  const ordered = [...pending].sort(([a], [b]) => Number(a === metaPath) - Number(b === metaPath));
  for (const [p, { expected, data }] of ordered) {
    verify(p, expected);
    atomicWriteBuffer(p, data, expected === null);
  }
}

type ImportLocalFileInput = {
  cardId: string;
  sourcePath: string;
  targetName?: string;
  note?: string;
  tags?: string[];
  pinnedTop?: boolean;
  pinnedOffline?: boolean;
};

export class VaultAgentCore {
  public readonly vaultRoot: string;
  private loadedBaseline: VaultSnapshot | null = null;

  constructor(overridePath?: string) {
    this.vaultRoot = resolveVaultRoot(overridePath);
  }

  private load(): VaultSnapshot {
    const snap = loadVaultSnapshotFromDisk(this.vaultRoot);
    this.loadedBaseline = structuredClone(snap);
    return snap;
  }

  private save(snapshot: VaultSnapshot): void {
    saveVaultSnapshotNonDestructive(this.vaultRoot, snapshot, this.loadedBaseline ?? undefined);
    this.loadedBaseline = null;
  }

  public getVaultInfo() {
    const snap = this.load();
    const index = new LightweightSearchIndex(snap);
    return {
      vaultName: snap.vaultName,
      vaultRootPath: this.vaultRoot,
      safetyPolicy: 'read-write-no-delete (Agent 默认禁止物理删除已有文件与看板)',
      boardCount: snap.boards.length,
      cardCount: snap.cards.length,
      tags: index.getAllTags(),
      boards: snap.boards
        .slice()
        .sort((a, b) => a.order - b.order)
        .map((b) => ({
          id: b.id,
          name: b.name,
          icon: b.icon,
          description: b.description ?? '',
          cards: snap.cards
            .filter((c) => c.boardId === b.id)
            .map((c) => ({
              id: c.id,
              type: c.type,
              title: c.title,
              itemCount:
                c.type === 'guide'
                  ? c.data.guides.length
                  : c.type === 'fileVault'
                    ? c.data.files.length
                    : c.type === 'cheatsheet'
                      ? c.data.rows.length
                      : c.data.items.length,
            })),
        })),
    };
  }

  public searchVault(
    query: string,
    filters: SearchFilters = {},
    limit = 30,
  ): { total: number; hits: SearchHit[] } {
    const snap = this.load();
    const index = new LightweightSearchIndex(snap);
    const hits = index.search(query, filters, limit);
    return { total: hits.length, hits };
  }

  public listBoards() {
    return this.getVaultInfo().boards;
  }

  public createBoard(input: { name: string; icon?: string; description?: string }): Board {
    const name = input.name.trim();
    if (!name) throw new Error('看板名称不能为空');
    const snap = this.load();
    const maxOrder = snap.boards.reduce((m, b) => Math.max(m, b.order), -1);
    const board: Board = {
      id: createId('board'),
      name,
      icon: input.icon?.trim() || 'LayoutGrid',
      description: input.description?.trim() || undefined,
      order: maxOrder + 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    snap.boards.push(board);
    this.save(snap);
    return board;
  }

  public createCard(input: {
    boardId: string;
    type: ModuleType;
    title: string;
    subtitle?: string;
    icon?: string;
    accent?: CardAccent;
    tags?: string[];
    columns?: CheatsheetColumn[];
  }): BentoCard {
    const title = input.title.trim();
    if (!title) throw new Error('模块标题不能为空');
    const snap = this.load();
    if (!snap.boards.some((b) => b.id === input.boardId)) {
      throw new Error(`找不到看板: ${input.boardId}`);
    }
    const boardCards = snap.cards.filter((c) => c.boardId === input.boardId);
    const defaultSize: Record<ModuleType, [number, number]> = {
      guide: [6, 3],
      fileVault: [6, 3],
      cheatsheet: [6, 3],
      shortcuts: [5, 3],
    };
    const [w, h] = defaultSize[input.type];
    const layout = nextLayout(boardCards, w, h);
    const id = createId('card');
    const now = nowIso();
    const defaults: Record<ModuleType, { icon: string; accent: CardAccent }> = {
      guide: { icon: 'BookOpen', accent: 'indigo' },
      fileVault: { icon: 'FolderKanban', accent: 'sky' },
      cheatsheet: { icon: 'TableProperties', accent: 'emerald' },
      shortcuts: { icon: 'Zap', accent: 'amber' },
    };
    const base = {
      id,
      boardId: input.boardId,
      title,
      subtitle: input.subtitle?.trim() || undefined,
      icon: input.icon?.trim() || defaults[input.type].icon,
      accent: input.accent || defaults[input.type].accent,
      tags: input.tags ?? [],
      createdAt: now,
      updatedAt: now,
      desktopLayout: layout.desktopLayout,
      mobileLayout: layout.mobileLayout,
    };

    let card: BentoCard;
    if (input.type === 'guide') {
      card = { ...base, type: 'guide', data: { guides: [] } };
    } else if (input.type === 'fileVault') {
      card = {
        ...base,
        type: 'fileVault',
        data: { folderPath: `files/${slugifyFileName(title, 'vault')}-${id.slice(-4)}`, sortMode: 'frequent', files: [] },
      };
    } else if (input.type === 'cheatsheet') {
      const cols =
        input.columns && input.columns.length > 0
          ? input.columns
          : [
              { id: 'name', label: '名称' },
              { id: 'value', label: '参数值', copyable: true, monospace: true },
              { id: 'note', label: '说明' },
            ];
      card = {
        ...base,
        type: 'cheatsheet',
        data: {
          tablePath: `tables/${id}.json`,
          viewMode: 'table',
          columns: cols,
          rows: [],
        },
      };
    } else {
      card = { ...base, type: 'shortcuts', data: { items: [] } };
    }

    snap.cards.push(card);
    this.save(snap);
    return card;
  }

  public readGuide(input: { cardId?: string; guideId?: string; filePath?: string }) {
    const snap = this.load();
    const catalog = collectAllVaultFiles(snap);
    for (const card of snap.cards) {
      if (card.type !== 'guide') continue;
      if (input.cardId && card.id !== input.cardId) continue;
      for (const guide of card.data.guides) {
        const match =
          (input.guideId && guide.id === input.guideId) ||
          (input.filePath && normalizeRelPath(guide.filePath) === normalizeRelPath(input.filePath));
        if (match) {
          const resolvedLinkedFiles = (guide.linkedFiles ?? []).map((ref) => {
            const hit = catalog.find((e) => e.cardId === ref.cardId && e.file.id === ref.fileId);
            return {
              ...ref,
              name: hit?.file.name ?? null,
              relativePath: hit?.file.relativePath ?? null,
              boardName: hit?.boardName ?? null,
            };
          });
          return {
            boardId: card.boardId,
            cardId: card.id,
            cardTitle: card.title,
            guide,
            resolvedLinkedFiles,
          };
        }
      }
    }
    throw new Error('未找到匹配的攻略笔记');
  }

  public upsertGuide(input: {
    cardId: string;
    guideId?: string;
    title: string;
    summary?: string;
    tags?: string[];
    markdown: string;
    append?: boolean;
    linkedFiles?: LinkedFileRef[];
    fileName?: string;
  }) {
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is GuideBentoCard => c.id === input.cardId && c.type === 'guide',
    );
    if (!card) throw new Error(`找不到攻略模块卡片: ${input.cardId}`);

    const existing = input.guideId
      ? card.data.guides.find((g) => g.id === input.guideId)
      : undefined;
    const now = nowIso();

    if (existing) {
      existing.title = input.title.trim() || existing.title;
      if (input.summary !== undefined) existing.summary = input.summary;
      if (input.tags !== undefined) existing.tags = input.tags;
      if (input.linkedFiles !== undefined) existing.linkedFiles = input.linkedFiles;
      existing.markdown = input.append
        ? `${existing.markdown.trimEnd()}\n\n${input.markdown}`
        : input.markdown;
      existing.updatedAt = now;
      card.updatedAt = now;
      card.data.activeGuideId = existing.id;
      this.save(snap);
      return { action: 'updated' as const, cardId: card.id, guide: existing };
    }

    const id = createId('guide');
    const rawName = input.fileName?.trim() || slugifyFileName(input.title, 'guide');
    const mdName = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
    let filePath = normalizeRelPath(`guides/${mdName}`);
    if (card.data.guides.some((g) => g.filePath === filePath) || fs.existsSync(safeJoin(this.vaultRoot, filePath))) {
      filePath = normalizeRelPath(`guides/${rawName.replace(/\.md$/i, '')}-${id.slice(-4)}.md`);
    }

    const created: GuideItem = {
      id,
      title: input.title.trim(),
      filePath,
      summary: input.summary?.trim() ?? '',
      tags: input.tags ?? [],
      markdown: input.markdown,
      linkedFiles: input.linkedFiles ?? [],
      updatedAt: now,
    };
    card.data.guides.unshift(created);
    card.data.activeGuideId = created.id;
    card.updatedAt = now;
    this.save(snap);
    return { action: 'created' as const, cardId: card.id, guide: created };
  }

  public linkFilesToGuide(input: {
    cardId: string;
    guideId: string;
    fileRefs: LinkedFileRef[];
    insertInlineLinks?: boolean;
  }) {
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is GuideBentoCard => c.id === input.cardId && c.type === 'guide',
    );
    if (!card) throw new Error(`找不到攻略模块卡片: ${input.cardId}`);
    const guide = card.data.guides.find((g) => g.id === input.guideId);
    if (!guide) throw new Error(`找不到攻略笔记: ${input.guideId}`);

    const catalog = collectAllVaultFiles(snap);
    const currentLinks = guide.linkedFiles ? [...guide.linkedFiles] : [];
    const addedNames: string[] = [];

    for (const ref of input.fileRefs) {
      const target = catalog.find((e) => e.cardId === ref.cardId && e.file.id === ref.fileId);
      if (!target) {
        throw new Error(`找不到要关联的文件: cardId=${ref.cardId}, fileId=${ref.fileId}`);
      }
      if (!currentLinks.some((l) => l.cardId === ref.cardId && l.fileId === ref.fileId)) {
        currentLinks.push({ cardId: ref.cardId, fileId: ref.fileId });
        addedNames.push(target.file.name);
      }
      if (input.insertInlineLinks) {
        const href = formatFileLinkHref(ref.cardId, ref.fileId);
        if (!guide.markdown.includes(href)) {
          guide.markdown = `${guide.markdown.trimEnd()}\n\n- 关联文件：[📎 ${target.file.name}](${href})\n`;
        }
      }
    }

    guide.linkedFiles = currentLinks;
    guide.updatedAt = nowIso();
    card.updatedAt = guide.updatedAt;
    this.save(snap);
    return { guideId: guide.id, linkedCount: currentLinks.length, addedNames };
  }

  public readFile(input: { cardId?: string; fileId?: string; relativePath?: string }) {
    const snap = this.load();
    for (const card of snap.cards) {
      if (card.type !== 'fileVault') continue;
      if (input.cardId && card.id !== input.cardId) continue;
      for (const file of card.data.files) {
        const match =
          (input.fileId && file.id === input.fileId) ||
          (input.relativePath &&
            normalizeRelPath(file.relativePath) === normalizeRelPath(input.relativePath));
        if (match) {
          return {
            boardId: card.boardId,
            cardId: card.id,
            cardTitle: card.title,
            file,
          };
        }
      }
    }
    throw new Error('未找到匹配的参数/归档文件');
  }

  public upsertTextFile(input: {
    cardId: string;
    name: string;
    content: string;
    note?: string;
    tags?: string[];
    pinnedTop?: boolean;
    pinnedOffline?: boolean;
  }) {
    const cleanName = path.basename(input.name.trim());
    if (!cleanName) throw new Error('文件名不能为空');
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is FileVaultBentoCard => c.id === input.cardId && c.type === 'fileVault',
    );
    if (!card) throw new Error(`找不到文件归档模块: ${input.cardId}`);

    const ext = getFileExtension(cleanName);
    const category = classifyFileByExtension(cleanName);
    if (!isEditableTextCategory(category)) {
      throw new Error(`「${cleanName}」不是文本/参数类文件，请使用 file_import_local 导入二进制或办公文件`);
    }

    const now = nowIso();
    const sizeBytes = Buffer.byteLength(input.content, 'utf8');
    const existing = card.data.files.find(
      (f) => f.name.toLowerCase() === cleanName.toLowerCase(),
    );

    if (existing) {
      existing.textContent = input.content;
      existing.sizeBytes = sizeBytes;
      if (input.note !== undefined) existing.note = input.note;
      if (input.tags !== undefined) existing.tags = input.tags;
      if (input.pinnedTop !== undefined) existing.pinnedTop = input.pinnedTop;
      if (input.pinnedOffline !== undefined) existing.pinnedOffline = input.pinnedOffline;
      existing.syncState = 'local-modified';
      existing.updatedAt = now;
      card.updatedAt = now;
      this.save(snap);
      return { action: 'updated' as const, cardId: card.id, file: { ...existing, textContent: undefined } };
    }

    const relPath = normalizeRelPath(`${card.data.folderPath}/${cleanName}`);
    if (fs.existsSync(safeJoin(this.vaultRoot, relPath))) {
      throw new Error('目标文件已存在但未登记，请先更换文件名 ' + relPath);
    }
    const created: VaultFileItem = {
      id: createId('file'),
      name: cleanName,
      relativePath: relPath,
      extension: ext,
      category,
      mimeType: inferMimeType(ext),
      sizeBytes,
      note: input.note?.trim() ?? '',
      tags: input.tags ?? [],
      updatedAt: now,
      syncState: 'synced',
      pinnedOffline: input.pinnedOffline ?? true,
      pinnedTop: input.pinnedTop ?? false,
      openCount: 0,
      textContent: input.content,
    };
    card.data.files.unshift(created);
    card.data.files = sortVaultFiles(card.data.files, card.data.sortMode ?? 'frequent');
    card.updatedAt = now;
    this.save(snap);
    return { action: 'created' as const, cardId: card.id, file: { ...created, textContent: undefined } };
  }

  public importLocalFile(input: ImportLocalFileInput) {
    return withVaultWriter(this.vaultRoot, () => this.importUnderLock(input));
  }

  private importUnderLock(input: ImportLocalFileInput) {
    const src = path.resolve(input.sourcePath);
    if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
      throw new Error(`源本地文件不存在: ${src}`);
    }
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is FileVaultBentoCard => c.id === input.cardId && c.type === 'fileVault',
    );
    if (!card) throw new Error(`找不到文件归档模块: ${input.cardId}`);

    const cleanName = path.basename((input.targetName || path.basename(src)).trim());
    const existing = card.data.files.find(
      (f) => f.name.toLowerCase() === cleanName.toLowerCase(),
    );
    const relPath = normalizeRelPath(existing?.relativePath ?? `${card.data.folderPath}/${cleanName}`);
    const dest = safeJoin(this.vaultRoot, relPath);
    const stat = fs.statSync(src);
    const previous = fs.statSync(dest, { bigint: true, throwIfNoEntry: false });
    if (previous && !existing) throw new Error('目标文件已存在但未登记，请先更换文件名 ' + relPath);
    const publish = () => {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      if (!previous) {
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
        return;
      }
      const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.${process.pid}.${atomicSeq++}.bvtmp`);
      fs.copyFileSync(src, tmp, fs.constants.COPYFILE_EXCL);
      try {
        const live = fs.statSync(dest, { bigint: true });
        if (live.ino !== previous.ino || live.size !== previous.size ||
            live.mtimeNs !== previous.mtimeNs || live.ctimeNs !== previous.ctimeNs) {
          throw new Error('导入期间目标文件已变化，请重新加载 ' + relPath);
        }
        fs.renameSync(tmp, dest);
      } finally {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      }
    };
    const ext = getFileExtension(cleanName);
    const category = classifyFileByExtension(cleanName);
    const now = nowIso();
    if (existing) {
      existing.relativePath = relPath;
      existing.sizeBytes = stat.size;
      existing.extension = ext;
      existing.category = category;
      existing.mimeType = inferMimeType(ext);
      if (input.note !== undefined) existing.note = input.note;
      if (input.tags !== undefined) existing.tags = input.tags;
      if (input.pinnedTop !== undefined) existing.pinnedTop = input.pinnedTop;
      if (input.pinnedOffline !== undefined) existing.pinnedOffline = input.pinnedOffline;
      existing.syncState = 'local-modified';
      existing.updatedAt = now;
      // Clear stale cached textContent so save() never overwrites the newly imported file with old text
      delete existing.textContent;
      delete existing.previewDataUrl;
      delete existing.binaryBase64;
      card.updatedAt = now;
      saveUnderLock(this.vaultRoot, snap, this.loadedBaseline ?? undefined, publish);
      this.loadedBaseline = null;
      return { action: 'updated' as const, cardId: card.id, file: existing };
    }

    const created: VaultFileItem = {
      id: createId('file'),
      name: cleanName,
      relativePath: relPath,
      extension: ext,
      category,
      mimeType: inferMimeType(ext),
      sizeBytes: stat.size,
      note: input.note?.trim() ?? '',
      tags: input.tags ?? [],
      updatedAt: now,
      syncState: 'synced',
      pinnedOffline: input.pinnedOffline ?? false,
      pinnedTop: input.pinnedTop ?? false,
      openCount: 0,
    };
    card.data.files.unshift(created);
    card.updatedAt = now;
    saveUnderLock(this.vaultRoot, snap, this.loadedBaseline ?? undefined, publish);
    this.loadedBaseline = null;
    return { action: 'created' as const, cardId: card.id, file: created };
  }

  public upsertCheatsheetRows(input: {
    cardId: string;
    addColumns?: CheatsheetColumn[];
    rows: Array<{ id?: string; cells: Record<string, string>; note?: string; tags?: string[] }>;
  }) {
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is CheatsheetBentoCard => c.id === input.cardId && c.type === 'cheatsheet',
    );
    if (!card) throw new Error(`找不到速查表模块: ${input.cardId}`);

    if (input.addColumns?.length) {
      for (const col of input.addColumns) {
        if (!card.data.columns.some((c) => c.id === col.id)) {
          card.data.columns.push(col);
        }
      }
    }

    let createdCount = 0;
    let updatedCount = 0;
    for (const r of input.rows) {
      const existing = r.id ? card.data.rows.find((row) => row.id === r.id) : undefined;
      if (existing) {
        existing.cells = { ...existing.cells, ...r.cells };
        if (r.note !== undefined) existing.note = r.note;
        if (r.tags !== undefined) existing.tags = r.tags;
        updatedCount += 1;
      } else {
        const nextRow: CheatsheetRow = {
          id: r.id || createId('row'),
          cells: r.cells,
          note: r.note,
          tags: r.tags,
        };
        card.data.rows.push(nextRow);
        createdCount += 1;
      }
    }

    card.updatedAt = nowIso();
    this.save(snap);
    return {
      cardId: card.id,
      tablePath: card.data.tablePath,
      createdCount,
      updatedCount,
      totalRows: card.data.rows.length,
    };
  }

  public addShortcut(input: {
    cardId: string;
    kind: 'url' | 'snippet';
    label: string;
    value: string;
    note?: string;
    icon?: string;
    tags?: string[];
  }) {
    if (!input.label.trim() || !input.value.trim()) {
      throw new Error('快捷项名称与内容不能为空');
    }
    if (input.kind === 'url' && !/^https?:\/\//i.test(input.value.trim())) {
      throw new Error('书签网址必须以 http:// 或 https:// 开头');
    }
    const snap = this.load();
    const card = snap.cards.find(
      (c): c is ShortcutsBentoCard => c.id === input.cardId && c.type === 'shortcuts',
    );
    if (!card) throw new Error(`找不到快捷指令模块: ${input.cardId}`);

    const item: ShortcutItem = {
      id: createId('shortcut'),
      kind: input.kind,
      label: input.label.trim(),
      value: input.value.trim(),
      note: input.note?.trim() || undefined,
      icon: input.icon?.trim() || undefined,
      tags: input.tags,
    };
    card.data.items.push(item);
    card.updatedAt = nowIso();
    this.save(snap);
    return { cardId: card.id, item, totalItems: card.data.items.length };
  }
}
