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

function atomicWriteBuffer(filePath: string, data: Buffer | string): void {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${base}.${process.pid}.${atomicSeq++}.bvtmp`);
  fs.writeFileSync(tmp, data);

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

/**
 * Non-destructive save: writes vault.json, boards/<id>.json, guides/*.md, tables/*.json,
 * and text files under files/** without ever deleting pre-existing user files on disk.
 */
export function saveVaultSnapshotNonDestructive(vaultRoot: string, snapshot: VaultSnapshot): void {
  for (const sub of ['boards', 'guides', 'tables', 'files', 'assets/images']) {
    fs.mkdirSync(path.join(vaultRoot, sub), { recursive: true });
  }

  const meta: VaultMetaDisk = {
    version: snapshot.version,
    vaultName: snapshot.vaultName,
    theme: snapshot.theme,
    activeBoardId: snapshot.activeBoardId,
    boards: snapshot.boards,
  };
  atomicWriteBuffer(path.join(vaultRoot, 'vault.json'), JSON.stringify(meta, null, 2) + '\n');

  const cardsByBoard = new Map<string, BentoCard[]>();
  for (const b of snapshot.boards) cardsByBoard.set(b.id, []);

  for (const card of snapshot.cards) {
    const stripped = structuredClone(card);
    if (stripped.type === 'guide') {
      for (const guide of stripped.data.guides) {
        const rel = normalizeRelPath(guide.filePath);
        guide.filePath = rel;
        const diskPath = safeJoin(vaultRoot, rel);
        const existing = fs.existsSync(diskPath) ? fs.readFileSync(diskPath, 'utf8') : null;
        if (existing !== guide.markdown) {
          atomicWriteBuffer(diskPath, guide.markdown);
        }
        guide.markdown = '';
      }
    } else if (stripped.type === 'cheatsheet') {
      const rel = normalizeRelPath(stripped.data.tablePath);
      stripped.data.tablePath = rel;
      const diskPath = safeJoin(vaultRoot, rel);
      const tablePayload: TableDiskFile = {
        viewMode: stripped.data.viewMode,
        columns: stripped.data.columns,
        rows: stripped.data.rows,
      };
      const json = JSON.stringify(tablePayload, null, 2) + '\n';
      const existing = fs.existsSync(diskPath) ? fs.readFileSync(diskPath, 'utf8') : null;
      if (existing !== json) {
        atomicWriteBuffer(diskPath, json);
      }
      stripped.data.rows = [];
    } else if (stripped.type === 'fileVault') {
      stripped.data.folderPath = normalizeRelPath(stripped.data.folderPath);
      for (const f of stripped.data.files) {
        const rel = normalizeRelPath(f.relativePath);
        f.relativePath = rel;
        if (
          typeof f.textContent === 'string' &&
          isEditableTextCategory(f.category) &&
          f.syncState !== 'remote-only'
        ) {
          const diskPath = safeJoin(vaultRoot, rel);
          const existing = fs.existsSync(diskPath) ? fs.readFileSync(diskPath, 'utf8') : null;
          if (existing !== f.textContent) {
            atomicWriteBuffer(diskPath, f.textContent);
          }
          f.sizeBytes = Buffer.byteLength(f.textContent, 'utf8');
        }
        delete f.textContent;
        delete f.previewDataUrl;
        delete f.binaryBase64;
      }
    }

    const bucket = cardsByBoard.get(stripped.boardId) ?? [];
    bucket.push(stripped);
    cardsByBoard.set(stripped.boardId, bucket);
  }

  for (const [boardId, boardCards] of cardsByBoard.entries()) {
    const safeBoardId = validateSafeBoardId(boardId);
    const boardPath = path.join(vaultRoot, 'boards', `${safeBoardId}.json`);
    const payload: BoardDiskFile = { boardId, cards: boardCards };
    const json = JSON.stringify(payload, null, 2) + '\n';
    const existing = fs.existsSync(boardPath) ? fs.readFileSync(boardPath, 'utf8') : null;
    if (existing !== json) {
      atomicWriteBuffer(boardPath, json);
    }
  }
}

export class VaultAgentCore {
  public readonly vaultRoot: string;

  constructor(overridePath?: string) {
    this.vaultRoot = resolveVaultRoot(overridePath);
  }

  private load(): VaultSnapshot {
    return loadVaultSnapshotFromDisk(this.vaultRoot);
  }

  private save(snapshot: VaultSnapshot): void {
    saveVaultSnapshotNonDestructive(this.vaultRoot, snapshot);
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

  public importLocalFile(input: {
    cardId: string;
    sourcePath: string;
    targetName?: string;
    note?: string;
    tags?: string[];
    pinnedTop?: boolean;
    pinnedOffline?: boolean;
  }) {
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
    const relPath = normalizeRelPath(`${card.data.folderPath}/${cleanName}`);
    const dest = safeJoin(this.vaultRoot, relPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);

    const stat = fs.statSync(dest);
    const ext = getFileExtension(cleanName);
    const category = classifyFileByExtension(cleanName);
    const now = nowIso();

    const existing = card.data.files.find(
      (f) => f.name.toLowerCase() === cleanName.toLowerCase(),
    );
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
      this.save(snap);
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
    this.save(snap);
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
