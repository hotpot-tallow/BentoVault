import { describe, expect, it } from 'vitest';
import { createSeedVault } from '@/data/seedVault';
import { deleteFromSnapshot } from './vaultDeletion';
import {
  mergeConcurrentLocalEdits,
  SnapshotSaveController,
} from '@/lib/persistenceCoordinator';
import type {
  CheatsheetBentoCard,
  FileVaultBentoCard,
  GuideBentoCard,
  VaultSnapshot,
} from '@/types/vault';

function cloneWithGuideText(snap: VaultSnapshot, text: string): VaultSnapshot {
  const next = structuredClone(snap);
  const card = next.cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
  card.data.guides[0].markdown = text;
  return next;
}

function cloneWithTheme(snap: VaultSnapshot, theme: VaultSnapshot['theme']): VaultSnapshot {
  const next = structuredClone(snap);
  next.theme = theme;
  return next;
}

describe('persistenceCoordinator (P0-B / P0-C / P0-3 / P0-I regressions)', () => {
  it('does not resurrect deleted files or cards on access and keeps a source for renamed disk-only files', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);
    const files = (s: VaultSnapshot) => s.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!.data.files;
    const opened = files(local)[0];
    opened.openCount = (opened.openCount ?? 0) + 1;
    opened.lastOpenedAt = new Date().toISOString();
    files(remote).shift();
    const result = mergeConcurrentLocalEdits(base, local, remote);
    expect(files(result.merged).some(f => f.id === opened.id)).toBe(false);
    const deleted = structuredClone(remote);
    deleted.cards = deleted.cards.filter(c => c.id !== 'card-overview-files');
    expect(mergeConcurrentLocalEdits(base, local, deleted).merged.cards.some(c => c.id === 'card-overview-files')).toBe(false);
    const relativePath = 'files/core-params/large.bin';
    const added = { ...opened, relativePath, name: 'large.bin', textContent: undefined, sizeBytes: 7 * 1024 * 1024 };
    files(local).push({ ...added, id: 'l' });
    files(remote).push({ ...added, id: 'r' });
    const merged = files(mergeConcurrentLocalEdits(base, local, remote).merged);
    const copies = merged.filter(f => f.id === 'l' || f.id === 'r');
    expect(copies).toHaveLength(2);
    expect(copies.find(f => f.relativePath !== relativePath)?.conflictSourceRelativePath).toBe(relativePath);
  });

  it('retains the real download path when a cloud-only version conflicts with a local edit', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);
    const files = (s: VaultSnapshot) => s.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!.data.files;
    const cloud = files(remote)[0];
    cloud.syncState = 'remote-only';
    cloud.textContent = undefined;
    cloud.sizeBytes = 7 * 1024 * 1024;
    files(local)[0].textContent = 'edited locally';
    const merged = files(mergeConcurrentLocalEdits(base, local, remote).merged);
    expect(merged.find(f => f.id === cloud.id)).toMatchObject({
      relativePath: cloud.relativePath, syncState: 'remote-only',
    });
    expect(merged.find(f => f.textContent === 'edited locally')?.relativePath).toContain('.conflict-');
  });

  it('preserves both concurrent new rows sharing an ID', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);
    const rows = (s: VaultSnapshot) => s.cards.find((c): c is CheatsheetBentoCard => c.id === 'card-overview-cheatsheet')!.data.rows;
    rows(local).push({ id: 'new-row', cells: { name: 'local' } });
    rows(remote).push({ id: 'new-row', cells: { name: 'remote' } });
    const merged = rows(mergeConcurrentLocalEdits(base, local, remote).merged);
    expect(merged.map(r => r.cells.name)).toEqual(expect.arrayContaining(['local', 'remote']));
    expect(new Set(merged.map(r => r.id)).size).toBe(merged.length);
  });

  it('blocks writes and further pulls until a failed acknowledgement succeeds', async () => {
    const base = createSeedVault();
    let ready = false;
    const saved: VaultSnapshot[] = [];
    const ctrl = new SnapshotSaveController(base, async snap => { saved.push(snap); }, () => {}, async () => {
      if (!ready) throw new Error('locked');
    });
    expect(ctrl.acceptDiskSnapshot(base)).toBe(true);
    ctrl.noteUserEdit(cloneWithTheme(base, 'dark'));
    expect(await ctrl.flushBeforeExit()).toBe(false);
    expect(ctrl.canAcceptExternalDiskReload()).toBe(false);
    await expect(ctrl.beginSync()).rejects.toThrow(/基线/);
    expect(saved).toHaveLength(0);
    ready = true;
    expect(await ctrl.retryLatestSave()).toBe(true);
    expect(saved.map(s => s.theme)).toEqual(['dark']);
  });

  it('preserves BOTH remote pulled guide edits and concurrent local edits made during sync (P0-B)', async () => {
    const base = createSeedVault();
    const written: VaultSnapshot[] = [];
    let currentDisk = structuredClone(base);

    const ctrl = new SnapshotSaveController(
      base,
      async (snap) => {
        await Promise.resolve();
        written.push(structuredClone(snap));
        currentDisk = structuredClone(snap);
      },
      () => {},
    );

    // 1. Sync starts at base (guide = original, theme = system)
    const { baseSnapshot, baseRev } = await ctrl.beginSync();

    // 2. While sync is in flight, user changes theme to 'dark' (and edits another card's title)
    const localDuringSync = cloneWithTheme(base, 'dark');
    localDuringSync.cards.find((c) => c.id === 'card-overview-shortcuts')!.title = '并发本地修改';
    ctrl.noteUserEdit(localDuringSync);

    // Must NOT have written stale snapshot while sync is in flight
    expect(written.length).toBe(0);

    // 3. Remote WebDAV pull completes with updated guide markdown
    const remotePulled = cloneWithGuideText(base, '# 来自另一台设备的远端最新正文');
    const { nextSnapshot, mergedConflictCards } = ctrl.endSync(
      true,
      baseSnapshot,
      baseRev,
      remotePulled,
      false,
    );

    expect(mergedConflictCards).toEqual([]);
    expect(nextSnapshot).not.toBeNull();
    const ok = await ctrl.flushBeforeExit();
    expect(ok).toBe(true);

    // Both remote guide markdown AND concurrent local edits must survive on disk!
    const finalGuide = currentDisk.cards.find(
      (c): c is GuideBentoCard => c.id === 'card-overview-guide',
    )!;
    expect(finalGuide.data.guides[0].markdown).toBe('# 来自另一台设备的远端最新正文');
    expect(currentDisk.theme).toBe('dark');
    expect(currentDisk.cards.find((c) => c.id === 'card-overview-shortcuts')!.title).toBe(
      '并发本地修改',
    );
  });

  it('never rolls back a newer committed revision when retrySave is clicked after an earlier failure (P0-C)', async () => {
    const base = createSeedVault();
    const savedThemes: string[] = [];
    const errors: Array<string | null> = [];
    let failFirst = true;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => {
      releaseSecond = r;
    });

    const ctrl = new SnapshotSaveController(
      base,
      async (snap) => {
        if (failFirst) {
          failFirst = false;
          throw new Error('transient-lock');
        }
        if (snap.theme === 'dark') {
          await secondGate;
        }
        savedThemes.push(snap.theme);
      },
      (err) => errors.push(err),
    );

    // 1. Rev 1 ('light') fails -> storageError set, external reload blocked!
    const rev1 = cloneWithTheme(base, 'light');
    ctrl.noteUserEdit(rev1);
    await new Promise((r) => setTimeout(r, 10));
    expect(ctrl.getLastError()).toBe('transient-lock');
    expect(ctrl.canAcceptExternalDiskReload()).toBe(false);

    // 2. User continues editing -> Rev 2 ('dark') starts saving
    const rev2 = cloneWithTheme(base, 'dark');
    ctrl.noteUserEdit(rev2);

    // 3. While Rev 2 is still in flight, user clicks "Retry Save"
    const retryPromise = ctrl.retryLatestSave();
    releaseSecond();
    const ok = await retryPromise;

    expect(ok).toBe(true);
    expect(ctrl.getLastError()).toBeNull();
    // Disk MUST end on 'dark' (Rev 2), NEVER rolled back to 'light' (Rev 1)!
    expect(savedThemes).toEqual(['dark']);
    expect(ctrl.canAcceptExternalDiskReload()).toBe(true);
  });

  it('invalidates stale in-flight completions when switching vaults (P0-I)', async () => {
    const vaultA = createSeedVault();
    vaultA.vaultRootPath = 'C:/VaultA';
    const vaultB = createSeedVault();
    vaultB.vaultRootPath = 'C:/VaultB';

    let rejectA!: (e: Error) => void;
    const ctrl = new SnapshotSaveController(
      vaultA,
      () =>
        new Promise<void>((_, rej) => {
          rejectA = rej;
        }),
      () => {},
    );

    ctrl.noteUserEdit(cloneWithTheme(vaultA, 'dark'));
    // Switch immediately to Vault B before Vault A's save settles
    ctrl.resetForNewVault(vaultB);
    rejectA(new Error('stale vault A error'));
    await new Promise((r) => setTimeout(r, 10));

    // Stale error from Vault A must NOT pollute Vault B!
    expect(ctrl.getLastError()).toBeNull();
    expect(ctrl.getLatestSnapshot().vaultRootPath).toBe('C:/VaultB');
    expect(ctrl.canAcceptExternalDiskReload()).toBe(true);
  });

  it('merges disjoint edits within the same guide card cleanly', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);

    const localCard = local.cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
    const remoteCard = remote.cards.find(
      (c): c is GuideBentoCard => c.id === 'card-overview-guide',
    )!;
    localCard.data.guides[0].markdown = 'local-edit-guide-0';
    remoteCard.data.guides[1].markdown = 'remote-edit-guide-1';

    const { merged, conflictCardIds } = mergeConcurrentLocalEdits(base, local, remote);
    expect(conflictCardIds).toEqual([]);
    const mergedCard = merged.cards.find(
      (c): c is GuideBentoCard => c.id === 'card-overview-guide',
    )!;
    expect(mergedCard.data.guides[0].markdown).toBe('local-edit-guide-0');
    expect(mergedCard.data.guides[1].markdown).toBe('remote-edit-guide-1');
  });

  it('merges file openCount/lastOpenedAt independently from remote textContent during sync (P0-1)', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);

    const localFv = local.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const remoteFv = remote.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const baseCount = localFv.data.files[0].openCount ?? 0;

    // Local ONLY opens the file (metadata update); remote updates the actual textContent
    const nextOpenedAt = new Date(Date.now() + 60_000).toISOString();
    localFv.data.files[0].openCount = baseCount + 1;
    localFv.data.files[0].lastOpenedAt = nextOpenedAt;
    remoteFv.data.files[0].textContent = 'new-from-webdav';

    // Also test renaming guide & cheatsheet card titles locally while remote updates their bodies
    const localGuide = local.cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
    const remoteGuide = remote.cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
    localGuide.title = '本地重命名攻略模块';
    remoteGuide.data.guides[0].markdown = '# 远端最新攻略正文';

    const localSheet = local.cards.find(
      (c): c is CheatsheetBentoCard => c.id === 'card-overview-cheatsheet',
    )!;
    const remoteSheet = remote.cards.find(
      (c): c is CheatsheetBentoCard => c.id === 'card-overview-cheatsheet',
    )!;
    localSheet.title = '本地重命名速查表';
    remoteSheet.data.rows[0].cells.remark = '远端更新备注';

    const { merged, conflictCardIds } = mergeConcurrentLocalEdits(base, local, remote);
    expect(conflictCardIds).toEqual([]);

    const mergedFv = merged.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    expect(mergedFv.data.files[0].textContent).toBe('new-from-webdav');
    expect(mergedFv.data.files[0].openCount).toBe(baseCount + 1);
    expect(mergedFv.data.files[0].lastOpenedAt).toBe(nextOpenedAt);

    const mergedGuide = merged.cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
    expect(mergedGuide.title).toBe('本地重命名攻略模块');
    expect(mergedGuide.data.guides[0].markdown).toBe('# 远端最新攻略正文');

    const mergedSheet = merged.cards.find(
      (c): c is CheatsheetBentoCard => c.id === 'card-overview-cheatsheet',
    )!;
    expect(mergedSheet.title).toBe('本地重命名速查表');
    expect(mergedSheet.data.rows[0].cells.remark).toBe('远端更新备注');
  });

  it('persists a real conflict copy when BOTH local and remote edit the same file body during sync (P0-1)', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);

    const localFv = local.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const remoteFv = remote.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const origCount = localFv.data.files.length;
    localFv.data.files[0].textContent = 'local-edited-body';
    remoteFv.data.files[0].textContent = 'remote-edited-body';

    const { merged, conflictCardIds } = mergeConcurrentLocalEdits(base, local, remote);
    expect(conflictCardIds).toContain('card-overview-files');

    const mergedFv = merged.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    expect(mergedFv.data.files.length).toBe(origCount + 1);
    expect(mergedFv.data.files[0].textContent).toBe('local-edited-body');
    const copy = mergedFv.data.files[mergedFv.data.files.length - 1];
    expect(copy.textContent).toBe('remote-edited-body');
    expect(copy.relativePath).toContain('.conflict-remote-');
  });

  it('defers remote snapshot replacement while an editor has unsaved draft and blocks flushBeforeExit (P0-2)', async () => {
    const base = createSeedVault();
    let savedSnap = structuredClone(base);
    const ctrl = new SnapshotSaveController(
      base,
      async (snap) => {
        savedSnap = structuredClone(snap);
      },
      () => {},
    );

    const { baseSnapshot, baseRev } = await ctrl.beginSync();
    // Remote deletes the guide card while user is actively editing an unsaved draft
    const remoteDeletedCard = structuredClone(base);
    remoteDeletedCard.cards = remoteDeletedCard.cards.filter((c) => c.id !== 'card-overview-guide');

    const endRes = ctrl.endSync(true, baseSnapshot, baseRev, remoteDeletedCard, true);
    expect(endRes.deferred).toBe(true);
    expect(endRes.nextSnapshot).toBeNull();
    expect(ctrl.hasDeferredRemotePull()).toBe(true);
    // Card MUST still exist in controller snapshot while editor is dirty
    expect(ctrl.getLatestSnapshot().cards.some((c) => c.id === 'card-overview-guide')).toBe(true);
    // flushBeforeExit MUST refuse while editor is dirty OR deferred pull is pending
    expect(await ctrl.flushBeforeExit(true)).toBe(false);
    expect(await ctrl.flushBeforeExit(false)).toBe(false);

    // User saves their draft into the guide card, then editor becomes clean
    const withSavedDraft = cloneWithGuideText(base, '# 用户刚保存的珍贵草稿');
    ctrl.noteUserEdit(withSavedDraft);
    const applied = ctrl.applyDeferredRemotePull(false);
    expect(applied.nextSnapshot).not.toBeNull();
    expect(ctrl.hasDeferredRemotePull()).toBe(false);

    // Because user modified card-overview-guide vs base, 3-way merge MUST preserve their saved card!
    const ok = await ctrl.flushBeforeExit(false);
    expect(ok).toBe(true);
    const surviving = savedSnap.cards.find(
      (c): c is GuideBentoCard => c.id === 'card-overview-guide',
    );
    expect(surviving?.data.guides[0].markdown).toBe('# 用户刚保存的珍贵草稿');
  });

  it('refuses acceptDiskSnapshot when save failed or revision/vault changed (P0-4)', async () => {
    const base = createSeedVault();
    base.vaultRootPath = 'C:/VaultA';
    const ctrl = new SnapshotSaveController(
      base,
      async () => {
        throw new Error('disk full');
      },
      () => {},
    );

    const unsaved = cloneWithGuideText(base, 'not persisted');
    ctrl.noteUserEdit(unsaved);
    await new Promise((r) => setTimeout(r, 10));

    expect(ctrl.getLastError()).toBe('disk full');
    expect(ctrl.hasUnsavedChangesOrError()).toBe(true);

    // Attempting to accept a disk snapshot after conflict resolution MUST be rejected!
    const accepted = ctrl.acceptDiskSnapshot(base, {
      expectedRev: ctrl.getRevision(),
      expectedRoot: 'C:/VaultA',
    });
    expect(accepted).toBe(false);
    expect(ctrl.getLastError()).toBe('disk full');
    expect(ctrl.hasUnsavedChangesOrError()).toBe(true);
    const curGuide = ctrl
      .getLatestSnapshot()
      .cards.find((c): c is GuideBentoCard => c.id === 'card-overview-guide')!;
    expect(curGuide.data.guides[0].markdown).toBe('not persisted');
  });

  it('never writes stale snapshot or allows new sync while deferredRemotePull is active (P0-A)', async () => {
    const base = createSeedVault();
    const writes: VaultSnapshot[] = [];
    const acks: VaultSnapshot[] = [];

    const ctrl = new SnapshotSaveController(
      base,
      async (snap) => {
        writes.push(structuredClone(snap));
      },
      () => {},
      async (snap) => {
        acks.push(structuredClone(snap));
      },
    );

    const { baseSnapshot, baseRev } = await ctrl.beginSync();

    // Remote updated a file to 'server' while user is editing a guide draft
    const remote = structuredClone(base);
    const remoteFv = remote.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    remoteFv.data.files[0].textContent = 'server';

    const endRes = ctrl.endSync(true, baseSnapshot, baseRev, remote, true);
    expect(endRes.deferred).toBe(true);

    // User saves their guide draft BEFORE deferred pull is flushed
    const withDraft = cloneWithGuideText(base, 'draft');
    ctrl.noteUserEdit(withDraft);
    await new Promise((r) => setTimeout(r, 15));

    // MUST NOT have written stale pre-merge snapshot!
    expect(writes.length).toBe(0);
    // retryLatestSave & beginSync MUST also be refused while deferredRemotePull is pending!
    expect(await ctrl.retryLatestSave()).toBe(false);
    await expect(ctrl.beginSync()).rejects.toThrow();
    expect(writes.length).toBe(0);

    // Once editor becomes clean, applyDeferredRemotePull merges and writes ONLY the merged snapshot!
    const applied = ctrl.applyDeferredRemotePull(false);
    expect(applied.nextSnapshot).not.toBeNull();
    expect(await ctrl.flushBeforeExit(false)).toBe(true);

    // Assert EVERY single write ever dispatched: exactly 1 write, containing BOTH 'server' AND 'draft'!
    expect(writes.length).toBe(1);
    const writtenFv = writes[0].cards.find(
      (c): c is FileVaultBentoCard => c.id === 'card-overview-files',
    )!;
    const writtenGuide = writes[0].cards.find(
      (c): c is GuideBentoCard => c.id === 'card-overview-guide',
    )!;
    expect(writtenFv.data.files[0].textContent).toBe('server');
    expect(writtenGuide.data.guides[0].markdown).toBe('draft');
    expect(acks.length).toBe(1);
  });

  it('does not invoke acknowledgeFn on upload-only sync status updates (P0-B)', async () => {
    const base = createSeedVault();
    const acks: VaultSnapshot[] = [];
    const ctrl = new SnapshotSaveController(
      base,
      async () => {},
      () => {},
      async (snap) => {
        acks.push(snap);
      },
    );

    const { baseSnapshot, baseRev } = await ctrl.beginSync();
    const res = ctrl.endSync(false, baseSnapshot, baseRev, null, false);
    expect(res.nextSnapshot).toBeNull();
    ctrl.updateSyncStatusOnly({ ...base.syncStatus, kind: 'synced', message: 'ok' });
    await new Promise((r) => setTimeout(r, 15));
    expect(acks.length).toBe(0);
  });

  it('preserves disk copy hint for >5MiB remote files, restores deleted parent boards, and enforces unique paths (P0-D)', () => {
    const base = createSeedVault();
    const local = structuredClone(base);
    const remote = structuredClone(base);

    // 1. Large >5 MiB remote file (not inlined: textContent === undefined, sizeBytes === 6 MiB)
    const localFv = local.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const remoteFv = remote.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    localFv.data.files[0].textContent = 'local-small-edit';
    remoteFv.data.files[0].textContent = undefined;
    remoteFv.data.files[0].sizeBytes = 6 * 1024 * 1024;

    // 2. Both sides add a brand-new file with DIFFERENT IDs pointing at the SAME relativePath
    localFv.data.files.push({
      ...structuredClone(localFv.data.files[0]),
      id: 'new-local-id',
      name: 'same.yaml',
      relativePath: 'files/core-params/same.yaml',
      textContent: 'from-local',
    });
    remoteFv.data.files.push({
      ...structuredClone(remoteFv.data.files[0]),
      id: 'new-remote-id',
      name: 'same.yaml',
      relativePath: 'files/core-params/same.yaml',
      textContent: 'from-remote',
    });

    // 3. Remote deletes parent board 'board-hardware' while local edits a card inside 'board-hardware'
    remote.boards = remote.boards.filter((b) => b.id !== 'board-hardware');
    remote.cards = remote.cards.filter((c) => c.boardId !== 'board-hardware');
    const localHwCard = local.cards.find((c) => c.boardId === 'board-hardware')!;
    localHwCard.title = '本地保留的硬件模块';

    const { merged, conflictCardIds } = mergeConcurrentLocalEdits(base, local, remote);
    expect(conflictCardIds).toContain('card-overview-files');

    // Verify large remote file conflict copy carries conflictSourceRelativePath!
    const mergedFv = merged.cards.find((c): c is FileVaultBentoCard => c.id === 'card-overview-files')!;
    const bigConflictCopy = mergedFv.data.files.find(
      (f) => f.conflictSourceRelativePath === remoteFv.data.files[0].relativePath,
    );
    expect(bigConflictCopy).toBeDefined();
    expect(bigConflictCopy!.sizeBytes).toBe(6 * 1024 * 1024);

    // Verify all file paths across merged fileVault are strictly unique!
    const paths = mergedFv.data.files.map((f) => f.relativePath.toLowerCase());
    expect(new Set(paths).size).toBe(paths.length);

    // Verify deleted parent board was restored so no card is orphaned!
    expect(merged.boards.some((b) => b.id === 'board-hardware')).toBe(true);
    expect(merged.cards.some((c) => c.id === localHwCard.id)).toBe(true);
  });
});

describe('deleting during WebDAV sync', () => {
  it('acknowledges the pulled snapshot before saving deletions despite Rust field order, nulls and access stats', async () => {
    const base = createSeedVault();
    const events: string[] = [];
    const ctrl = new SnapshotSaveController(base, async () => { events.push('save'); },
      () => {}, async () => { events.push('ack'); });
    const { baseSnapshot, baseRev } = await ctrl.beginSync();
    const remote = structuredClone(base);
    const guide = remote.cards.find((c) => c.type === 'guide')!;
    const file = remote.cards.find((c) => c.type === 'fileVault')!;
    const sheet = remote.cards.find((c) => c.type === 'cheatsheet')!;
    const shortcuts = remote.cards.find((c) => c.type === 'shortcuts')!;
    const module = remote.cards.find((c) => c.type === 'guide' && c.id !== guide.id)!;
    for (const [card, id] of [
      [guide, guide.data.guides[0].id], [file, file.data.files[0].id],
      [sheet, sheet.data.rows[0].id], [shortcuts, shortcuts.data.items[0].id],
    ] as const) {
      ctrl.noteUserEdit(deleteFromSnapshot(ctrl.getLatestSnapshot(), {
        kind: card.type, cardId: card.id, itemId: id, label: '',
      }));
    }
    ctrl.noteUserEdit(deleteFromSnapshot(ctrl.getLatestSnapshot(), {
      kind: 'card', cardId: module.id, label: module.title,
    }));
    expect(events).toEqual([]);
    const reorder = <T extends object>(v: T) => Object.fromEntries(Object.entries(v).reverse()) as T;
    guide.data.guides[0] = reorder(guide.data.guides[0]);
    guide.data.guides[1].markdown = 'actual remote change';
    file.data.files[0].openCount = 100;
    sheet.data.rows[0].cells = reorder(sheet.data.rows[0].cells);
    shortcuts.data.items[0] = reorder(shortcuts.data.items[0]);
    Object.assign(shortcuts.data.items[0], { note: shortcuts.data.items[0].note ?? null });
    remote.cards[remote.cards.indexOf(module)] = reorder(module);
    const { nextSnapshot } = ctrl.endSync(true, baseSnapshot, baseRev, remote, false);
    expect(await ctrl.flushBeforeExit()).toBe(true);
    expect(events).toEqual(['ack', 'save']);
    const cards = nextSnapshot!.cards;
    expect(cards.some((c) => c.id === module.id)).toBe(false);
    expect(cards.find((c) => c.type === 'guide')!.data.guides).toEqual(guide.data.guides.slice(1));
    expect(cards.find((c) => c.type === 'fileVault')!.data.files).toEqual(file.data.files.slice(1));
    expect(cards.find((c) => c.type === 'cheatsheet')!.data.rows).toEqual(sheet.data.rows.slice(1));
    expect(cards.find((c) => c.type === 'shortcuts')!.data.items).toEqual(shortcuts.data.items.slice(1));
  });

  it('persists a deletion queued between the last save and its promise cleanup', async () => {
    const base = createSeedVault();
    const saved: VaultSnapshot[] = [];
    const ctrl = new SnapshotSaveController(base, async (snap) => { saved.push(snap); }, () => {});
    ctrl.noteUserEdit(cloneWithTheme(base, 'dark'));
    await Promise.resolve();
    const card = base.cards[0];
    ctrl.noteUserEdit(deleteFromSnapshot(ctrl.getLatestSnapshot(), {
      kind: 'card', cardId: card.id, label: card.title,
    }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(saved).toHaveLength(2);
    expect(saved[1].cards.some((c) => c.id === card.id)).toBe(false);
    expect(ctrl.canAcceptExternalDiskReload()).toBe(true);
  });

  it('preserves genuinely changed remote content on a delete/edit conflict', () => {
    const base = createSeedVault();
    const remote = cloneWithGuideText(base, 'new remote body');
    const guide = remote.cards.find((c) => c.type === 'guide')!;
    const local = deleteFromSnapshot(base, {
      kind: 'guide', cardId: guide.id, itemId: guide.data.guides[0].id, label: '',
    });
    const { merged } = mergeConcurrentLocalEdits(base, local, remote);
    expect(merged.cards.find((c) => c.type === 'guide')!.data.guides[0].markdown).toBe('new remote body');
  });
});
