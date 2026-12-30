import type { BentoCard, VaultFileItem, VaultSnapshot } from '@/types/vault';

export interface MergeResult {
  merged: VaultSnapshot;
  conflictCardIds: string[];
}

// A Tauri round trip can reorder properties (notably table cells) and
// serialize absent optional properties as null. Neither is an edit.
function stableJson(value: unknown): string {
  return JSON.stringify(value, (_, field) => {
    if (field == null) return undefined;
    if (typeof field !== 'object' || Array.isArray(field)) return field;
    return Object.fromEntries(Object.keys(field).sort().map((key) => [key, field[key]]));
  });
}

/**
 * 3-way merges user edits made while a WebDAV sync was in flight (`base -> local`)
 * onto the newly pulled disk snapshot (`remote`), so neither remote downloads nor
 * concurrent local edits are lost.
 */
export function mergeConcurrentLocalEdits(
  base: VaultSnapshot,
  local: VaultSnapshot,
  remote: VaultSnapshot,
): MergeResult {
  const merged = structuredClone(remote);
  const conflictCardIds: string[] = [];

  if (local.theme !== base.theme) merged.theme = local.theme;
  if (local.activeBoardId !== base.activeBoardId) merged.activeBoardId = local.activeBoardId;
  if (stableJson(local.webdav) !== stableJson(base.webdav)) {
    merged.webdav = structuredClone(local.webdav);
  }

  // Merge boards
  const baseBoards = new Map(base.boards.map((b) => [b.id, b]));
  const localBoards = new Map(local.boards.map((b) => [b.id, b]));
  const remoteBoards = new Map(merged.boards.map((b) => [b.id, b]));

  for (const lb of local.boards) {
    const bb = baseBoards.get(lb.id);
    if (!bb) {
      if (!remoteBoards.has(lb.id)) {
        merged.boards.push(structuredClone(lb));
        remoteBoards.set(lb.id, lb);
      }
    } else if (stableJson(lb) !== stableJson(bb)) {
      const idx = merged.boards.findIndex((b) => b.id === lb.id);
      if (idx >= 0) merged.boards[idx] = structuredClone(lb);
    }
  }
  for (const bb of base.boards) {
    if (!localBoards.has(bb.id)) {
      const rb = remoteBoards.get(bb.id);
      if (rb && stableJson(rb) === stableJson(bb)) {
        merged.boards = merged.boards.filter((b) => b.id !== bb.id);
      }
    }
  }

  // Merge cards (with item-level merge inside guide and fileVault cards)
  const baseCards = new Map(base.cards.map((c) => [c.id, c]));
  const localCards = new Map(local.cards.map((c) => [c.id, c]));
  const remoteCards = new Map(merged.cards.map((c) => [c.id, c]));

  for (const lc of local.cards) {
    const bc = baseCards.get(lc.id);
    if (!bc) {
      if (!remoteCards.has(lc.id)) {
        merged.cards.push(structuredClone(lc));
        remoteCards.set(lc.id, lc);
      }
      continue;
    }
    if (stableJson(lc) === stableJson(bc)) {
      // Untouched locally during sync -> keep remote version verbatim
      continue;
    }

    const rIdx = merged.cards.findIndex((c) => c.id === lc.id);
    const rc = rIdx >= 0 ? merged.cards[rIdx] : undefined;
    if (!rc && lc.type === 'fileVault' && bc.type === 'fileVault' &&
        withoutAccessStats(lc) === withoutAccessStats(bc)) continue;
    if (!rc || stableJson(rc) === stableJson(bc)) {
      // Untouched remotely -> apply local edits cleanly
      if (rIdx >= 0) merged.cards[rIdx] = structuredClone(lc);
      else merged.cards.push(structuredClone(lc));
      continue;
    }

    // Both local and remote changed the same card: merge at guide / file item granularity
    const combined = mergeSameCard(bc, lc, rc, conflictCardIds);
    merged.cards[rIdx] = combined;
  }

  for (const bc of base.cards) {
    if (!localCards.has(bc.id)) {
      const rc = remoteCards.get(bc.id);
      if (rc && (stableJson(rc) === stableJson(bc) ||
        (rc.type === 'fileVault' && bc.type === 'fileVault' && withoutAccessStats(rc) === withoutAccessStats(bc)))) {
        merged.cards = merged.cards.filter((c) => c.id !== bc.id);
      }
    }
  }

  // Ensure no surviving card is orphaned from a remotely deleted parent board (P0-D)
  const mergedBoardIds = new Set(merged.boards.map((b) => b.id));
  for (const card of merged.cards) {
    if (!mergedBoardIds.has(card.boardId)) {
      const restored =
        localBoards.get(card.boardId) ?? baseBoards.get(card.boardId);
      if (restored) {
        merged.boards.push(structuredClone(restored));
        mergedBoardIds.add(restored.id);
      }
    }
  }
  if (merged.boards.length > 0 && !mergedBoardIds.has(merged.activeBoardId)) {
    merged.activeBoardId = merged.boards[0].id;
  }

  // Ensure vault-wide uniqueness of guide filePaths and fileVault relativePaths (P0-D)
  const seenGuidePaths = new Set<string>();
  const seenFilePaths = new Set<string>();
  // A remote-only object's download key is its actual path on WebDAV.
  // Reserve those paths before renaming any colliding local attachments.
  const remoteOnlyPaths = new Set(merged.cards.flatMap(card =>
    card.type === 'fileVault'
      ? card.data.files.filter(f => f.syncState === 'remote-only').map(f => pathKey(f.relativePath))
      : [],
  ));
  for (const card of merged.cards) {
    if (card.type === 'guide') {
      for (const g of card.data.guides) {
        const norm = g.filePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        if (seenGuidePaths.has(norm)) {
          g.filePath = buildLocalConflictPath(g.filePath);
          conflictCardIds.push(card.id);
        }
        seenGuidePaths.add(g.filePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase());
      }
    } else if (card.type === 'fileVault') {
      for (const f of card.data.files) {
        const norm = pathKey(f.relativePath);
        if (seenFilePaths.has(norm) || (remoteOnlyPaths.has(norm) && f.syncState !== 'remote-only')) {
          relocateConflictFile(f);
          conflictCardIds.push(card.id);
        }
        seenFilePaths.add(pathKey(f.relativePath));
      }
    }
  }

  return { merged, conflictCardIds: Array.from(new Set(conflictCardIds)) };
}

function applyChangedCardMeta(base: BentoCard, local: BentoCard, out: BentoCard): void {
  if (local.title !== base.title) out.title = local.title;
  if (local.subtitle !== base.subtitle) out.subtitle = local.subtitle;
  if (local.icon !== base.icon) out.icon = local.icon;
  if (local.accent !== base.accent) out.accent = local.accent;
  if (stableJson(local.tags) !== stableJson(base.tags)) out.tags = structuredClone(local.tags);
  if (stableJson(local.desktopLayout) !== stableJson(base.desktopLayout)) {
    out.desktopLayout = structuredClone(local.desktopLayout);
  }
  if (stableJson(local.mobileLayout) !== stableJson(base.mobileLayout)) {
    out.mobileLayout = structuredClone(local.mobileLayout);
  }
}

let conflictCopySeq = 0;

function buildLocalConflictPath(relPath: string): string {
  const ts = Date.now();
  const seq = ++conflictCopySeq;
  const dot = relPath.lastIndexOf('.');
  const slash = relPath.lastIndexOf('/');
  if (dot > slash && dot > 0) {
    return `${relPath.slice(0, dot)}.conflict-remote-${ts}-${seq}${relPath.slice(dot)}`;
  }
  return `${relPath}.conflict-remote-${ts}-${seq}`;
}

function withoutAccessStats(value: BentoCard | VaultFileItem): string {
  const strip = ({ openCount: _count, lastOpenedAt: _time, ...file }: VaultFileItem) => file;
  if ('relativePath' in value) return stableJson(strip(value));
  if (value.type !== 'fileVault') return stableJson(value);
  return stableJson({
    ...value,
    data: { ...value.data, sortMode: value.data.sortMode ?? 'frequent', files: value.data.files.map(strip) },
  });
}

function pathKey(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

function needsDiskCopy(file: VaultFileItem): boolean {
  return file.syncState !== 'remote-only' &&
    file.textContent == null && file.binaryBase64 == null && file.previewDataUrl == null;
}

function relocateConflictFile(file: VaultFileItem): void {
  if (needsDiskCopy(file)) file.conflictSourceRelativePath ??= file.relativePath;
  file.relativePath = buildLocalConflictPath(file.relativePath);
  file.name = file.relativePath.split('/').pop() || file.name;
}

function mergeSameCard(
  base: BentoCard,
  local: BentoCard,
  remote: BentoCard,
  conflictCardIds: string[],
): BentoCard {
  if (base.type === 'guide' && local.type === 'guide' && remote.type === 'guide') {
    const out = structuredClone(remote);
    applyChangedCardMeta(base, local, out);
    if (local.data.activeGuideId !== base.data.activeGuideId) {
      out.data.activeGuideId = local.data.activeGuideId;
    }
    const baseMap = new Map(base.data.guides.map((g) => [g.id, g]));
    const localMap = new Map(local.data.guides.map((g) => [g.id, g]));
    const remoteMap = new Map(out.data.guides.map((g) => [g.id, g]));

    for (const lg of local.data.guides) {
      const bg = baseMap.get(lg.id);
      if (!bg) {
        if (!remoteMap.has(lg.id)) {
          const added = structuredClone(lg);
          const normPath = added.filePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
          if (
            out.data.guides.some(
              (existing) =>
                existing.filePath.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase() ===
                normPath,
            )
          ) {
            added.filePath = buildLocalConflictPath(added.filePath);
            conflictCardIds.push(local.id);
          }
          out.data.guides.push(added);
        }
        continue;
      }
      if (stableJson(lg) === stableJson(bg)) continue;

      const idx = out.data.guides.findIndex((g) => g.id === lg.id);
      const rg = idx >= 0 ? out.data.guides[idx] : undefined;
      if (!rg || stableJson(rg) === stableJson(bg)) {
        if (idx >= 0) out.data.guides[idx] = structuredClone(lg);
        else out.data.guides.push(structuredClone(lg));
        continue;
      }

      // Field-level merge: metadata vs markdown body
      const mergedGuide = structuredClone(rg);
      if (lg.title !== bg.title) mergedGuide.title = lg.title;
      if (lg.summary !== bg.summary) mergedGuide.summary = lg.summary;
      if (stableJson(lg.tags) !== stableJson(bg.tags)) mergedGuide.tags = structuredClone(lg.tags);
      if (stableJson(lg.linkedFiles) !== stableJson(bg.linkedFiles)) {
        mergedGuide.linkedFiles = structuredClone(lg.linkedFiles);
      }

      const localBodyChanged = lg.markdown !== bg.markdown;
      const remoteBodyChanged = rg.markdown !== bg.markdown;
      if (localBodyChanged && !remoteBodyChanged) {
        mergedGuide.markdown = lg.markdown;
        mergedGuide.updatedAt = lg.updatedAt;
      } else if (localBodyChanged && remoteBodyChanged && lg.markdown !== rg.markdown) {
        // Persist BOTH bodies cleanly: keep local in primary, save remote as a visible conflict copy
        mergedGuide.markdown = lg.markdown;
        mergedGuide.updatedAt = lg.updatedAt;
        const copyPath = buildLocalConflictPath(rg.filePath);
        out.data.guides.push({
          ...structuredClone(rg),
          id: `${rg.id}-conflict-${Date.now()}-${conflictCopySeq}`,
          title: `${rg.title}（远端同步冲突副本）`,
          filePath: copyPath,
          tags: Array.from(new Set([...rg.tags, '冲突副本', 'WebDAV'])),
        });
        conflictCardIds.push(local.id);
      }
      out.data.guides[idx] = mergedGuide;
    }
    for (const bg of base.data.guides) {
      if (!localMap.has(bg.id)) {
        const rg = remoteMap.get(bg.id);
        if (rg && stableJson(rg) === stableJson(bg)) {
          out.data.guides = out.data.guides.filter((g) => g.id !== bg.id);
        }
      }
    }
    if (out.data.activeGuideId && !out.data.guides.some((g) => g.id === out.data.activeGuideId)) {
      out.data.activeGuideId = out.data.guides[0]?.id;
    }
    return out;
  }

  if (base.type === 'fileVault' && local.type === 'fileVault' && remote.type === 'fileVault') {
    const out = structuredClone(remote);
    applyChangedCardMeta(base, local, out);
    if (local.data.sortMode !== base.data.sortMode) {
      out.data.sortMode = local.data.sortMode;
    }
    const baseMap = new Map(base.data.files.map((f) => [f.id, f]));
    const localMap = new Map(local.data.files.map((f) => [f.id, f]));
    const remoteMap = new Map(out.data.files.map((f) => [f.id, f]));

    for (const lf of local.data.files) {
      const bf = baseMap.get(lf.id);
      if (!bf) {
        if (!remoteMap.has(lf.id)) {
          out.data.files.push(structuredClone(lf));
        }
        continue;
      }
      if (stableJson(lf) === stableJson(bf)) continue;

      const idx = out.data.files.findIndex((f) => f.id === lf.id);
      const rf = idx >= 0 ? out.data.files[idx] : undefined;
      if (!rf && withoutAccessStats(lf) === withoutAccessStats(bf)) continue;
      if (!rf || stableJson(rf) === stableJson(bf)) {
        if (idx >= 0) out.data.files[idx] = structuredClone(lf);
        else out.data.files.push(structuredClone(lf));
        continue;
      }

      // Field-level merge: separate access/display metadata from actual file body (`textContent` etc.)
      // so merely opening a file during sync (updating openCount/lastOpenedAt) NEVER overwrites remote body!
      const mergedFile = structuredClone(rf);
      if (lf.note !== bf.note) mergedFile.note = lf.note;
      if (lf.pinnedTop !== bf.pinnedTop) mergedFile.pinnedTop = lf.pinnedTop;
      if (lf.pinnedOffline !== bf.pinnedOffline) mergedFile.pinnedOffline = lf.pinnedOffline;
      if (stableJson(lf.tags) !== stableJson(bf.tags)) mergedFile.tags = structuredClone(lf.tags);
      if ((lf.openCount ?? 0) !== (bf.openCount ?? 0)) {
        const delta = Math.max(0, (lf.openCount ?? 0) - (bf.openCount ?? 0));
        mergedFile.openCount = Math.max(lf.openCount ?? 0, (rf.openCount ?? 0) + delta);
      }
      if (lf.lastOpenedAt !== bf.lastOpenedAt && lf.lastOpenedAt) {
        mergedFile.lastOpenedAt =
          !rf.lastOpenedAt || lf.lastOpenedAt > rf.lastOpenedAt ? lf.lastOpenedAt : rf.lastOpenedAt;
      }

      const localBodyChanged =
        lf.textContent !== bf.textContent ||
        lf.binaryBase64 !== bf.binaryBase64 ||
        lf.previewDataUrl !== bf.previewDataUrl;
      const remoteBodyChanged =
        rf.textContent !== bf.textContent ||
        rf.binaryBase64 !== bf.binaryBase64 ||
        rf.previewDataUrl !== bf.previewDataUrl ||
        rf.sizeBytes !== bf.sizeBytes;

      if (localBodyChanged && !remoteBodyChanged) {
        mergedFile.textContent = lf.textContent;
        mergedFile.binaryBase64 = lf.binaryBase64;
        mergedFile.previewDataUrl = lf.previewDataUrl;
        mergedFile.sizeBytes = lf.sizeBytes;
        mergedFile.syncState = lf.syncState;
        mergedFile.updatedAt = lf.updatedAt;
      } else if (
        localBodyChanged &&
        remoteBodyChanged &&
        (lf.textContent !== rf.textContent || lf.binaryBase64 !== rf.binaryBase64 ||
          lf.previewDataUrl !== rf.previewDataUrl)
      ) {
        if (rf.syncState === 'remote-only') {
          // The cloud object cannot be renamed until downloaded. Keep its real
          // path and write the local edit as a separately addressable copy.
          const localCopy = structuredClone(lf);
          relocateConflictFile(localCopy);
          localCopy.id = `${lf.id}-conflict-${Date.now()}-${conflictCopySeq}`;
          localCopy.tags = Array.from(new Set([...lf.tags, '冲突副本']));
          out.data.files.push(localCopy);
          out.data.files[idx] = mergedFile;
          conflictCardIds.push(local.id);
          continue;
        }
        // Both sides changed file body -> keep local primary AND persist remote body as conflict copy
        mergedFile.textContent = lf.textContent;
        mergedFile.binaryBase64 = lf.binaryBase64;
        mergedFile.previewDataUrl = lf.previewDataUrl;
        mergedFile.sizeBytes = lf.sizeBytes;
        mergedFile.syncState = lf.syncState;
        mergedFile.updatedAt = lf.updatedAt;
        const copyPath = buildLocalConflictPath(rf.relativePath);
        const copyName = copyPath.split('/').pop() || rf.name;
        const remoteNeedsDiskCopy = needsDiskCopy(rf);
        out.data.files.push({
          ...structuredClone(rf),
          id: `${rf.id}-conflict-${Date.now()}-${conflictCopySeq}`,
          name: copyName,
          relativePath: copyPath,
          note: `同步期间并发修改保留的远端副本（原文件 ${rf.name}）`,
          tags: Array.from(new Set([...rf.tags, '冲突副本', 'WebDAV'])),
          syncState: 'synced',
          ...(remoteNeedsDiskCopy ? { conflictSourceRelativePath: rf.relativePath } : {}),
        });
        conflictCardIds.push(local.id);
      }
      out.data.files[idx] = mergedFile;
    }
    for (const bf of base.data.files) {
      if (!localMap.has(bf.id)) {
        const rf = remoteMap.get(bf.id);
        if (rf && withoutAccessStats(rf) === withoutAccessStats(bf)) {
          out.data.files = out.data.files.filter((f) => f.id !== bf.id);
        }
      }
    }
    return out;
  }

  if (base.type === 'cheatsheet' && local.type === 'cheatsheet' && remote.type === 'cheatsheet') {
    const out = structuredClone(remote);
    applyChangedCardMeta(base, local, out);
    if (stableJson(local.data) === stableJson(base.data)) {
      return out;
    }
    if (local.data.viewMode !== base.data.viewMode) out.data.viewMode = local.data.viewMode;
    if (stableJson(local.data.columns) !== stableJson(base.data.columns)) {
      out.data.columns = structuredClone(local.data.columns);
    }
    const baseRows = new Map(base.data.rows.map((r) => [r.id, r]));
    const localRows = new Map(local.data.rows.map((r) => [r.id, r]));
    const remoteRows = new Map(out.data.rows.map((r) => [r.id, r]));
    for (const lr of local.data.rows) {
      const br = baseRows.get(lr.id);
      if (br && stableJson(lr) === stableJson(br)) continue;
      const idx = out.data.rows.findIndex((r) => r.id === lr.id);
      const rr = idx >= 0 ? out.data.rows[idx] : undefined;
      if (!rr || (br && stableJson(rr) === stableJson(br))) {
        if (idx >= 0) out.data.rows[idx] = structuredClone(lr);
        else out.data.rows.push(structuredClone(lr));
      } else if (stableJson(rr) !== stableJson(lr)) {
        // Keep local row and preserve remote row as a visible conflict row
        out.data.rows[idx] = structuredClone(lr);
        out.data.rows.push({
          ...structuredClone(rr),
          id: `${rr.id}-conflict-${Date.now()}-${++conflictCopySeq}`,
        });
        conflictCardIds.push(local.id);
      }
    }
    for (const br of base.data.rows) {
      if (!localRows.has(br.id)) {
        const rr = remoteRows.get(br.id);
        if (rr && stableJson(rr) === stableJson(br)) {
          out.data.rows = out.data.rows.filter((r) => r.id !== br.id);
        }
      }
    }
    return out;
  }

  if (base.type === 'shortcuts' && local.type === 'shortcuts' && remote.type === 'shortcuts') {
    const out = structuredClone(remote);
    applyChangedCardMeta(base, local, out);
    if (stableJson(local.data) === stableJson(base.data)) {
      return out;
    }
    const baseItems = new Map(base.data.items.map((i) => [i.id, i]));
    const localItems = new Map(local.data.items.map((i) => [i.id, i]));
    const remoteItems = new Map(out.data.items.map((i) => [i.id, i]));
    for (const li of local.data.items) {
      const bi = baseItems.get(li.id);
      if (!bi) {
        if (!remoteItems.has(li.id)) out.data.items.push(structuredClone(li));
        continue;
      }
      if (stableJson(li) === stableJson(bi)) continue;
      const idx = out.data.items.findIndex((i) => i.id === li.id);
      const ri = idx >= 0 ? out.data.items[idx] : undefined;
      if (!ri || stableJson(ri) === stableJson(bi)) {
        if (idx >= 0) out.data.items[idx] = structuredClone(li);
        else out.data.items.push(structuredClone(li));
      } else if (stableJson(ri) !== stableJson(li)) {
        out.data.items[idx] = structuredClone(li);
        out.data.items.push({
          ...structuredClone(ri),
          id: `${ri.id}-conflict-${Date.now()}-${++conflictCopySeq}`,
          label: `${ri.label}（远端副本）`,
        });
        conflictCardIds.push(local.id);
      }
    }
    for (const bi of base.data.items) {
      if (!localItems.has(bi.id)) {
        const ri = remoteItems.get(bi.id);
        if (ri && stableJson(ri) === stableJson(bi)) {
          out.data.items = out.data.items.filter((i) => i.id !== bi.id);
        }
      }
    }
    return out;
  }

  const out = structuredClone(remote);
  applyChangedCardMeta(base, local, out);
  conflictCardIds.push(local.id);
  return out;
}

/**
 * Latest-state coalesced save controller that guarantees:
 * 1. An older snapshot can NEVER overwrite a newer committed revision (fixes retry rollback).
 * 2. No pre-sync snapshot is dispatched while WebDAV sync is in flight (fixes sync clobber).
 * 3. External disk reloads (focus scan / manual scan) are blocked whenever saves are in flight,
 *    pending, or failed.
 * 4. Switching vaults increments `epoch`, invalidating any stale in-flight completions.
 */
export class SnapshotSaveController {
  private latestSnapshot: VaultSnapshot;
  private revision = 0;
  private persistedRev = 0;
  private lastError: string | null = null;
  private epoch = 0;
  private syncInFlight = false;
  private activeSavePromise: Promise<void> | null = null;
  private pendingAckSnapshot: VaultSnapshot | null = null;
  private activeAckPromise: Promise<void> | null = null;
  private deferredRemotePull: {
    baseSnapshot: VaultSnapshot;
    baseRev: number;
    remoteSnapshot: VaultSnapshot;
  } | null = null;

  constructor(
    initial: VaultSnapshot,
    private readonly saveFn: (snapshot: VaultSnapshot) => Promise<void>,
    private readonly onErrorChange: (error: string | null) => void,
    private readonly acknowledgeFn?: (snapshot: VaultSnapshot) => Promise<void>,
  ) {
    this.latestSnapshot = initial;
  }

  public getRevision(): number {
    return this.revision;
  }

  public getPersistedRevision(): number {
    return this.persistedRev;
  }

  public getLastError(): string | null {
    return this.lastError;
  }

  public getLatestSnapshot(): VaultSnapshot {
    return this.latestSnapshot;
  }

  public isSyncInFlight(): boolean {
    return this.syncInFlight;
  }

  public hasDeferredRemotePull(): boolean {
    return this.deferredRemotePull !== null;
  }

  public canAcceptExternalDiskReload(): boolean {
    return (
      !this.syncInFlight &&
      this.activeSavePromise === null &&
      this.activeAckPromise === null &&
      this.pendingAckSnapshot === null &&
      this.lastError === null &&
      this.deferredRemotePull === null &&
      this.revision === this.persistedRev
    );
  }

  public hasUnsavedChangesOrError(): boolean {
    return (
      this.activeSavePromise !== null ||
      this.pendingAckSnapshot !== null ||
      this.lastError !== null ||
      this.deferredRemotePull !== null ||
      this.revision > this.persistedRev
    );
  }

  public resetForNewVault(snapshot: VaultSnapshot): void {
    this.epoch += 1;
    this.latestSnapshot = snapshot;
    this.revision = 0;
    this.persistedRev = 0;
    this.syncInFlight = false;
    this.activeSavePromise = null;
    this.pendingAckSnapshot = null;
    this.activeAckPromise = null;
    this.deferredRemotePull = null;
    this.setError(null);
  }

  public updateSyncStatusOnly(status: VaultSnapshot['syncStatus']): VaultSnapshot {
    const next = { ...this.latestSnapshot, syncStatus: status };
    this.latestSnapshot = next;
    return next;
  }

  public acceptDiskSnapshot(
    snapshot: VaultSnapshot,
    guard?: { expectedRev?: number; expectedRoot?: string; editorDirty?: boolean },
  ): boolean {
    if (guard?.editorDirty || !this.canAcceptExternalDiskReload()) {
      return false;
    }
    if (guard?.expectedRev !== undefined && this.revision !== guard.expectedRev) {
      return false;
    }
    if (
      guard?.expectedRoot !== undefined &&
      this.latestSnapshot.vaultRootPath !== guard.expectedRoot
    ) {
      return false;
    }
    this.latestSnapshot = snapshot;
    this.persistedRev = this.revision;
    this.setError(null);
    this.scheduleAcknowledge(snapshot);
    return true;
  }

  public noteUserEdit(snapshot: VaultSnapshot): number {
    this.latestSnapshot = snapshot;
    this.revision += 1;
    if (!this.syncInFlight && this.deferredRemotePull === null) {
      void this.ensureSaveLoop();
    }
    return this.revision;
  }

  public async beginSync(): Promise<{ baseSnapshot: VaultSnapshot; baseRev: number }> {
    if (this.deferredRemotePull !== null) {
      throw new Error('存在尚未合并的暂缓远端更新，请先保存或关闭当前编辑器后再同步');
    }
    this.syncInFlight = true;
    // Wait for any already-running ack/save iteration to finish cleanly before starting WebDAV sync
    if (this.activeAckPromise || this.pendingAckSnapshot) {
      await this.flushPendingAck();
      if (this.pendingAckSnapshot) {
        this.syncInFlight = false;
        throw new Error(this.lastError ?? '无法确认本地仓库基线');
      }
    }
    if (this.activeSavePromise) {
      await this.activeSavePromise;
    }
    return {
      baseSnapshot: this.latestSnapshot,
      baseRev: this.revision,
    };
  }

  public endSync(
    pulled: boolean,
    baseSnapshot: VaultSnapshot,
    baseRev: number,
    remoteSnapshot: VaultSnapshot | null,
    editorDirty: boolean,
  ): { nextSnapshot: VaultSnapshot | null; mergedConflictCards: string[]; deferred: boolean } {
    this.syncInFlight = false;
    let nextSnapshot: VaultSnapshot | null = null;
    let mergedConflictCards: string[] = [];

    if (pulled && remoteSnapshot) {
      if (editorDirty) {
        // Protect in-progress editor draft: defer applying remote snapshot until editor is clean;
        // ordinary saves/retries/syncs remain blocked while deferredRemotePull is active.
        this.deferredRemotePull = { baseSnapshot, baseRev, remoteSnapshot };
        return { nextSnapshot: null, mergedConflictCards: [], deferred: true };
      }
      if (this.revision === baseRev && this.lastError === null) {
        this.latestSnapshot = remoteSnapshot;
        this.persistedRev = this.revision;
        nextSnapshot = remoteSnapshot;
        this.scheduleAcknowledge(remoteSnapshot);
      } else {
        const mergedRes = mergeConcurrentLocalEdits(
          baseSnapshot,
          this.latestSnapshot,
          remoteSnapshot,
        );
        mergedConflictCards = mergedRes.conflictCardIds;
        this.latestSnapshot = mergedRes.merged;
        this.revision += 1;
        nextSnapshot = mergedRes.merged;
        this.scheduleAcknowledge(remoteSnapshot);
        void this.ensureSaveLoop();
      }
    } else if (this.revision > this.persistedRev && this.deferredRemotePull === null) {
      void this.ensureSaveLoop();
    }

    return { nextSnapshot, mergedConflictCards, deferred: false };
  }

  public applyDeferredRemotePull(editorDirty: boolean): {
    nextSnapshot: VaultSnapshot | null;
    mergedConflictCards: string[];
  } {
    if (editorDirty || this.syncInFlight || !this.deferredRemotePull) {
      return { nextSnapshot: null, mergedConflictCards: [] };
    }
    const pending = this.deferredRemotePull;
    this.deferredRemotePull = null;
    if (this.revision === pending.baseRev && this.lastError === null) {
      this.latestSnapshot = pending.remoteSnapshot;
      this.persistedRev = this.revision;
      this.scheduleAcknowledge(pending.remoteSnapshot);
      return { nextSnapshot: pending.remoteSnapshot, mergedConflictCards: [] };
    }
    const mergedRes = mergeConcurrentLocalEdits(
      pending.baseSnapshot,
      this.latestSnapshot,
      pending.remoteSnapshot,
    );
    this.latestSnapshot = mergedRes.merged;
    this.revision += 1;
    this.scheduleAcknowledge(pending.remoteSnapshot);
    void this.ensureSaveLoop();
    return {
      nextSnapshot: mergedRes.merged,
      mergedConflictCards: mergedRes.conflictCardIds,
    };
  }

  public abortSync(): void {
    this.syncInFlight = false;
    if (this.revision > this.persistedRev && this.deferredRemotePull === null) {
      void this.ensureSaveLoop();
    }
  }

  public async retryLatestSave(): Promise<boolean> {
    if (this.syncInFlight || this.deferredRemotePull !== null) {
      return false;
    }
    if (this.activeSavePromise) {
      await this.activeSavePromise;
    }
    if (this.revision === this.persistedRev && this.lastError === null) {
      return true;
    }
    await this.ensureSaveLoop(true);
    return this.lastError === null && this.revision === this.persistedRev;
  }

  public async flushBeforeExit(editorDirty = false): Promise<boolean> {
    if (editorDirty || this.deferredRemotePull !== null) {
      return false;
    }
    if (this.activeAckPromise) {
      await this.activeAckPromise;
    }
    if (this.activeSavePromise) {
      await this.activeSavePromise;
    }
    if (this.revision > this.persistedRev && !this.syncInFlight) {
      await this.ensureSaveLoop(true);
    }
    return (
      this.lastError === null &&
      this.deferredRemotePull === null &&
      this.revision === this.persistedRev
    );
  }

  private scheduleAcknowledge(snapshot: VaultSnapshot): void {
    if (!this.acknowledgeFn) return;
    this.pendingAckSnapshot = snapshot;
    void this.flushPendingAck();
  }

  private flushPendingAck(): Promise<void> {
    if (!this.acknowledgeFn) {
      this.pendingAckSnapshot = null;
      return Promise.resolve();
    }
    if (this.activeAckPromise) return this.activeAckPromise;
    if (!this.pendingAckSnapshot) return Promise.resolve();

    const startEpoch = this.epoch;
    const ackFn = this.acknowledgeFn;
    const loop = (async () => {
      while (this.epoch === startEpoch && this.pendingAckSnapshot) {
        const snap = this.pendingAckSnapshot;
        this.pendingAckSnapshot = null;
        try {
          await ackFn(snap);
        } catch (err) {
          if (this.epoch !== startEpoch) return;
          this.pendingAckSnapshot ??= snap;
          this.setError('无法确认仓库基线，请重试。' + String(err));
          return;
        }
      }
    })();
    const tracked = loop.finally(() => {
      if (this.activeAckPromise === tracked) {
        this.activeAckPromise = null;
      }
    });
    this.activeAckPromise = tracked;
    return tracked;
  }

  private setError(err: string | null): void {
    if (this.lastError !== err) {
      this.lastError = err;
      this.onErrorChange(err);
    }
  }

  private ensureSaveLoop(forceRetry = false): Promise<void> {
    if (this.activeSavePromise) return this.activeSavePromise;
    if (this.syncInFlight || this.deferredRemotePull !== null) return Promise.resolve();
    if (!forceRetry && this.revision === this.persistedRev) return Promise.resolve();

    const startEpoch = this.epoch;
    let attemptedRev = this.persistedRev;
    const loop = (async () => {
      if (this.activeAckPromise || this.pendingAckSnapshot) {
        await this.flushPendingAck();
        if (this.pendingAckSnapshot) return;
      }
      let attemptForce = forceRetry;
      while (
        this.epoch === startEpoch &&
        !this.syncInFlight &&
        this.deferredRemotePull === null &&
        (this.revision > this.persistedRev || attemptForce)
      ) {
        attemptForce = false;
        const targetRev = this.revision;
        attemptedRev = targetRev;
        const snap = this.latestSnapshot;
        try {
          await this.saveFn(snap);
          if (this.epoch !== startEpoch) return;
          this.persistedRev = Math.max(this.persistedRev, targetRev);
          if (this.persistedRev >= targetRev) {
            this.setError(null);
          }
        } catch (err) {
          if (this.epoch !== startEpoch) return;
          const detail = err instanceof Error ? err.message : String(err);
          this.setError(detail || '未知写入错误');
          // Stop looping on the same failing revision; if user made a NEWER edit while failing,
          // continue once to attempt saving the newer revision.
          if (this.revision === targetRev) {
            return;
          }
        }
      }
    })();

    const tracked = loop.finally(() => {
      if (this.activeSavePromise === tracked) {
        this.activeSavePromise = null;
        // An edit can land between the loop's final check and this microtask.
        // Do not strand it or spin on a failed revision / acknowledgement.
        if (this.revision > attemptedRev && !this.pendingAckSnapshot) {
          return this.ensureSaveLoop();
        }
      }
    });
    this.activeSavePromise = tracked;
    return tracked;
  }
}
