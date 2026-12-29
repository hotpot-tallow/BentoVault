import type { BentoCard, VaultSnapshot } from '@/types/vault';

export interface MergeResult {
  merged: VaultSnapshot;
  conflictCardIds: string[];
}

function stableJson(value: unknown): string {
  return JSON.stringify(value);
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
      if (rc && stableJson(rc) === stableJson(bc)) {
        merged.cards = merged.cards.filter((c) => c.id !== bc.id);
      }
    }
  }

  return { merged, conflictCardIds };
}

function mergeSameCard(
  base: BentoCard,
  local: BentoCard,
  remote: BentoCard,
  conflictCardIds: string[],
): BentoCard {
  if (base.type === 'guide' && local.type === 'guide' && remote.type === 'guide') {
    const out = structuredClone(remote);
    const baseMap = new Map(base.data.guides.map((g) => [g.id, g]));
    const localMap = new Map(local.data.guides.map((g) => [g.id, g]));
    const remoteMap = new Map(out.data.guides.map((g) => [g.id, g]));

    for (const lg of local.data.guides) {
      const bg = baseMap.get(lg.id);
      if (!bg) {
        if (!remoteMap.has(lg.id)) out.data.guides.push(structuredClone(lg));
      } else if (stableJson(lg) !== stableJson(bg)) {
        const idx = out.data.guides.findIndex((g) => g.id === lg.id);
        const rg = idx >= 0 ? out.data.guides[idx] : undefined;
        if (rg && stableJson(rg) !== stableJson(bg) && stableJson(rg) !== stableJson(lg)) {
          conflictCardIds.push(local.id);
        }
        if (idx >= 0) out.data.guides[idx] = structuredClone(lg);
        else out.data.guides.push(structuredClone(lg));
      }
    }
    for (const bg of base.data.guides) {
      if (!localMap.has(bg.id)) {
        const rg = remoteMap.get(bg.id);
        if (rg && stableJson(rg) === stableJson(bg)) {
          out.data.guides = out.data.guides.filter((g) => g.id !== bg.id);
        }
      }
    }
    return out;
  }

  if (base.type === 'fileVault' && local.type === 'fileVault' && remote.type === 'fileVault') {
    const out = structuredClone(remote);
    const baseMap = new Map(base.data.files.map((f) => [f.id, f]));
    const localMap = new Map(local.data.files.map((f) => [f.id, f]));
    const remoteMap = new Map(out.data.files.map((f) => [f.id, f]));

    for (const lf of local.data.files) {
      const bf = baseMap.get(lf.id);
      if (!bf) {
        if (!remoteMap.has(lf.id)) out.data.files.push(structuredClone(lf));
      } else if (stableJson(lf) !== stableJson(bf)) {
        const idx = out.data.files.findIndex((f) => f.id === lf.id);
        const rf = idx >= 0 ? out.data.files[idx] : undefined;
        if (rf && stableJson(rf) !== stableJson(bf) && stableJson(rf) !== stableJson(lf)) {
          conflictCardIds.push(local.id);
        }
        if (idx >= 0) out.data.files[idx] = structuredClone(lf);
        else out.data.files.push(structuredClone(lf));
      }
    }
    for (const bf of base.data.files) {
      if (!localMap.has(bf.id)) {
        const rf = remoteMap.get(bf.id);
        if (rf && stableJson(rf) === stableJson(bf)) {
          out.data.files = out.data.files.filter((f) => f.id !== bf.id);
        }
      }
    }
    return out;
  }

  conflictCardIds.push(local.id);
  return structuredClone(local);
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

  constructor(
    initial: VaultSnapshot,
    private readonly saveFn: (snapshot: VaultSnapshot) => Promise<void>,
    private readonly onErrorChange: (error: string | null) => void,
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

  public canAcceptExternalDiskReload(): boolean {
    return (
      !this.syncInFlight &&
      this.activeSavePromise === null &&
      this.lastError === null &&
      this.revision === this.persistedRev
    );
  }

  public hasUnsavedChangesOrError(): boolean {
    return (
      this.activeSavePromise !== null ||
      this.lastError !== null ||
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
    this.setError(null);
  }

  public acceptDiskSnapshot(snapshot: VaultSnapshot): void {
    this.latestSnapshot = snapshot;
    this.persistedRev = this.revision;
    this.setError(null);
  }

  public noteUserEdit(snapshot: VaultSnapshot): number {
    this.latestSnapshot = snapshot;
    this.revision += 1;
    if (!this.syncInFlight) {
      void this.ensureSaveLoop();
    }
    return this.revision;
  }

  public async beginSync(): Promise<{ baseSnapshot: VaultSnapshot; baseRev: number }> {
    this.syncInFlight = true;
    // Wait for any already-running save iteration to finish cleanly before starting WebDAV sync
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
    _editorDirty: boolean,
  ): { nextSnapshot: VaultSnapshot | null; mergedConflictCards: string[] } {
    this.syncInFlight = false;
    let nextSnapshot: VaultSnapshot | null = null;
    let mergedConflictCards: string[] = [];

    if (pulled && remoteSnapshot) {
      if (this.revision === baseRev && this.lastError === null) {
        this.latestSnapshot = remoteSnapshot;
        this.persistedRev = this.revision;
        nextSnapshot = remoteSnapshot;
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
        void this.ensureSaveLoop();
      }
    } else if (this.revision > this.persistedRev) {
      void this.ensureSaveLoop();
    }

    return { nextSnapshot, mergedConflictCards };
  }

  public abortSync(): void {
    this.syncInFlight = false;
    if (this.revision > this.persistedRev) {
      void this.ensureSaveLoop();
    }
  }

  public async retryLatestSave(): Promise<boolean> {
    if (this.activeSavePromise) {
      await this.activeSavePromise;
    }
    if (this.revision === this.persistedRev && this.lastError === null) {
      return true;
    }
    await this.ensureSaveLoop(true);
    return this.lastError === null && this.revision === this.persistedRev;
  }

  public async flushBeforeExit(): Promise<boolean> {
    if (this.activeSavePromise) {
      await this.activeSavePromise;
    }
    if (this.revision > this.persistedRev && !this.syncInFlight) {
      await this.ensureSaveLoop(true);
    }
    return this.lastError === null && this.revision === this.persistedRev;
  }

  private setError(err: string | null): void {
    if (this.lastError !== err) {
      this.lastError = err;
      this.onErrorChange(err);
    }
  }

  private ensureSaveLoop(forceRetry = false): Promise<void> {
    if (this.activeSavePromise) return this.activeSavePromise;
    if (this.syncInFlight) return Promise.resolve();
    if (!forceRetry && this.revision === this.persistedRev) return Promise.resolve();

    const startEpoch = this.epoch;
    const loop = (async () => {
      let attemptForce = forceRetry;
      while (
        this.epoch === startEpoch &&
        !this.syncInFlight &&
        (this.revision > this.persistedRev || attemptForce)
      ) {
        attemptForce = false;
        const targetRev = this.revision;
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
      }
    });
    this.activeSavePromise = tracked;
    return tracked;
  }
}
