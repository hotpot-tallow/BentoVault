import { describe, expect, it } from 'vitest';
import { createSeedVault } from '@/data/seedVault';
import {
  mergeConcurrentLocalEdits,
  SnapshotSaveController,
} from '@/lib/persistenceCoordinator';
import type { GuideBentoCard, VaultSnapshot } from '@/types/vault';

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
});
