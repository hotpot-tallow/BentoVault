import { createEmptyVault, createSeedVault } from '@/data/seedVault';
import { createId } from '@/lib/utils';
import { TauriVaultService } from '@/services/tauriVaultService';
import type {
  BootstrapState,
  ExternalScanResult,
  FolderInspection,
  SyncRunResult,
  SyncStatus,
  VaultFileItem,
  VaultService,
  VaultSnapshot,
  WebDavConfig,
  WebDavTestResult,
} from '@/types/vault';

const STORAGE_KEY = 'bentovault:snapshot:v1';
const DATABASE_MARKER = '@indexeddb';

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

// A large attachment can exceed localStorage on its own. Keep the same
// snapshot contract and switch to structured storage for larger vaults.
async function databaseSnapshot(write?: VaultSnapshot) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('bentovault', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('snapshots');
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<VaultSnapshot | undefined>((resolve, reject) => {
      const tx = db.transaction('snapshots', write ? 'readwrite' : 'readonly');
      const store = tx.objectStore('snapshots');
      const request = write ? store.put(write, STORAGE_KEY) : store.get(STORAGE_KEY);
      tx.oncomplete = () => resolve(write || request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

function hydrateSnapshot(stored: VaultSnapshot): VaultSnapshot {
  const seed = createSeedVault();
  const seedGuides = new Map<string, { linkedFiles?: { cardId: string; fileId: string }[] }>();
  const seedFiles = new Map<
    string,
    { openCount?: number; lastOpenedAt?: string; pinnedTop?: boolean }
  >();

  for (const card of seed.cards) {
    if (card.type === 'guide') {
      for (const g of card.data.guides) seedGuides.set(g.id, { linkedFiles: g.linkedFiles });
    } else if (card.type === 'fileVault') {
      for (const f of card.data.files) {
        seedFiles.set(f.id, {
          openCount: f.openCount,
          lastOpenedAt: f.lastOpenedAt,
          pinnedTop: f.pinnedTop,
        });
      }
    }
  }

  return {
    ...stored,
    cards: stored.cards.map((card) => {
      if (card.type === 'guide') {
        return {
          ...card,
          data: {
            ...card.data,
            guides: card.data.guides.map((g) => {
              if (g.linkedFiles !== undefined) return g;
              const fallback = seedGuides.get(g.id)?.linkedFiles ?? [];
              return { ...g, linkedFiles: fallback };
            }),
          },
        };
      }
      if (card.type === 'fileVault') {
        return {
          ...card,
          data: {
            ...card.data,
            sortMode: card.data.sortMode ?? 'frequent',
            files: card.data.files.map((f) => {
              const fallback = seedFiles.get(f.id);
              return {
                ...f,
                openCount: f.openCount ?? fallback?.openCount ?? 0,
                lastOpenedAt: f.lastOpenedAt ?? fallback?.lastOpenedAt,
                pinnedTop: f.pinnedTop ?? fallback?.pinnedTop ?? false,
              };
            }),
          },
        };
      }
      return card;
    }),
  };
}

/**
 * Browser-backed mock implementation of VaultService for browser preview.
 * When running inside Tauri v2 desktop/Android, `vaultService` automatically uses `TauriVaultService`.
 */
export class MockVaultService implements VaultService {
  public readonly mode = 'browser-mock' as const;
  private pending: Promise<void> = Promise.resolve();

  public async getBootstrapState(): Promise<BootstrapState> {
    const snap = await this.loadSnapshot();
    return {
      needsFolderSelection: false,
      vaultRootPath: snap.vaultRootPath,
      deviceName: 'Browser-Preview',
      platform: 'web',
      webdav: snap.webdav,
    };
  }

  public async pickVaultFolder(): Promise<string | null> {
    return null;
  }

  public async inspectVaultFolder(path: string): Promise<FolderInspection> {
    return {
      path,
      exists: true,
      hasExistingVault: false,
      isEmpty: true,
      fileCount: 0,
    };
  }

  public async initVaultFolder(
    folderPath: string,
    mode: 'open' | 'empty' | 'demo' | 'pull-webdav',
    seedSnapshot?: VaultSnapshot,
    webdav?: WebDavConfig,
  ): Promise<VaultSnapshot> {
    const snap =
      seedSnapshot ??
      (mode === 'empty' ? createEmptyVault(folderPath) : createSeedVault());
    const next: VaultSnapshot = {
      ...snap,
      vaultRootPath: folderPath,
      ...(webdav ? { webdav } : {}),
    };
    await this.saveSnapshot(next);
    return next;
  }

  public async loadSnapshot(): Promise<VaultSnapshot> {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === DATABASE_MARKER) {
      const stored = await databaseSnapshot();
      if (!stored) throw new Error('无法加载浏览器中的仓库');
      return hydrateSnapshot(stored);
    }
    try {
      if (raw) {
        const parsed = JSON.parse(raw) as VaultSnapshot;
        if (parsed && Array.isArray(parsed.boards) && Array.isArray(parsed.cards)) {
          return hydrateSnapshot(parsed);
        }
      }
    } catch {
      // Corrupted storage falls back cleanly to demo seed
    }
    const seed = createSeedVault();
    await this.saveSnapshot(seed);
    return seed;
  }

  public async saveSnapshot(snapshot: VaultSnapshot): Promise<void> {
    const safe = { ...snapshot, webdav: { ...snapshot.webdav, password: '' } };
    const write = this.pending.then(async () => {
      if (window.localStorage.getItem(STORAGE_KEY) !== DATABASE_MARKER) {
        try {
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(safe));
          return;
        } catch {
          // Fall through to IndexedDB if storage is full.
        }
      }
      await databaseSnapshot(safe);
      window.localStorage.setItem(STORAGE_KEY, DATABASE_MARKER);
    });
    this.pending = write.catch(() => {});
    return write;
  }

  public async resetToDemo(): Promise<VaultSnapshot> {
    const seed = createSeedVault();
    await this.saveSnapshot(seed);
    return seed;
  }

  public async testWebDavConnection(webdav: WebDavConfig): Promise<WebDavTestResult> {
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (!webdav.endpointUrl.trim()) {
      return {
        ok: false,
        statusCode: null,
        message: '请先填写 WebDAV 服务器地址',
        remoteHasVault: false,
      };
    }
    return {
      ok: true,
      statusCode: 207,
      message: '浏览器预览模式模拟通过（请在原生桌面/Android 客户端中测试真实 WebDAV 连通性）',
      remoteHasVault: false,
    };
  }

  public async scanExternalChanges(_current: VaultSnapshot): Promise<ExternalScanResult | null> {
    return null;
  }

  public async triggerSync(snapshot: VaultSnapshot): Promise<SyncStatus> {
    await new Promise((resolve) => setTimeout(resolve, 480));
    if (!snapshot.webdav.enabled || !snapshot.webdav.endpointUrl.trim()) {
      return {
        kind: 'offline',
        lastSyncedAt: snapshot.syncStatus.lastSyncedAt,
        pendingUploads: 0,
        message: '本地离线模式（未启用 WebDAV）',
        conflicts: snapshot.syncStatus.conflicts,
      };
    }

    const hasConflicts = snapshot.syncStatus.conflicts.length > 0;
    return {
      kind: hasConflicts ? 'conflict' : 'synced',
      lastSyncedAt: new Date().toISOString(),
      pendingUploads: 0,
      message: hasConflicts
        ? `WebDAV 同步完成 · 仍有 ${snapshot.syncStatus.conflicts.length} 个冲突副本待处理`
        : 'WebDAV 增量同步已完成（浏览器预览模拟）',
      conflicts: snapshot.syncStatus.conflicts,
    };
  }

  public async syncAndReload(snapshot: VaultSnapshot): Promise<SyncRunResult> {
    const status = await this.triggerSync(snapshot);
    return {
      status,
      snapshot: { ...snapshot, syncStatus: status },
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      remoteOnlyIndexed: 0,
    };
  }

  public async downloadRemoteFile(file: VaultFileItem): Promise<VaultFileItem> {
    await new Promise((resolve) => setTimeout(resolve, 650));
    return {
      ...file,
      syncState: 'synced',
      updatedAt: new Date().toISOString(),
    };
  }

  public async openWithSystemApp(
    file: VaultFileItem,
  ): Promise<{ supported: boolean; message: string }> {
    return {
      supported: false,
      message: `请在桌面或 Android 原生安装包中使用本机默认程序打开「${file.name}」（当前为浏览器预览模式，可点下载导出）。`,
    };
  }

  public async resolveConflict(
    snapshot: VaultSnapshot,
    conflictId: string,
    strategy: 'keep-local' | 'keep-remote' | 'keep-both',
  ): Promise<VaultSnapshot> {
    const target = snapshot.syncStatus.conflicts.find((c) => c.id === conflictId);
    if (!target) return snapshot;

    let nextCards = snapshot.cards;

    if (target.cardId && strategy !== 'keep-local') {
      nextCards = snapshot.cards.map((card) => {
        if (card.id !== target.cardId || card.type !== 'guide') return card;
        if (strategy === 'keep-remote') {
          return {
            ...card,
            updatedAt: new Date().toISOString(),
            data: {
              ...card.data,
              guides: card.data.guides.map((g) =>
                g.filePath === target.relativePath
                  ? {
                      ...g,
                      markdown: `${g.markdown}\n\n---\n\n### 已采纳远端（${target.remoteDevice}）更新\n\n${target.remotePreview}`,
                      updatedAt: new Date().toISOString(),
                    }
                  : g,
              ),
            },
          };
        }
        const copyId = createId('guide-conflict');
        return {
          ...card,
          updatedAt: new Date().toISOString(),
          data: {
            ...card.data,
            guides: [
              ...card.data.guides,
              {
                id: copyId,
                title: `${target.title}（${target.remoteDevice} 冲突副本）`,
                filePath: target.conflictCopyPath,
                summary: `保留自 ${target.remoteDevice} 的多端冲突副本`,
                tags: ['冲突副本', 'WebDAV'],
                markdown: `# ${target.title}（冲突副本）\n\n${target.remotePreview}`,
                updatedAt: target.remoteUpdatedAt,
              },
            ],
          },
        };
      });
    }

    const remainingConflicts = snapshot.syncStatus.conflicts.filter((c) => c.id !== conflictId);
    const nextSnapshot: VaultSnapshot = {
      ...snapshot,
      cards: nextCards,
      syncStatus: {
        ...snapshot.syncStatus,
        kind: remainingConflicts.length > 0 ? 'conflict' : 'synced',
        message:
          remainingConflicts.length > 0
            ? `仍有 ${remainingConflicts.length} 个冲突副本待确认`
            : '所有冲突已解决，WebDAV 状态正常',
        conflicts: remainingConflicts,
      },
    };
    await this.saveSnapshot(nextSnapshot);
    return nextSnapshot;
  }
}

export const vaultService: VaultService = isTauriRuntime()
  ? new TauriVaultService()
  : new MockVaultService();
