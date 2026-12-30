import { invoke } from '@tauri-apps/api/core';
import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { createSeedVault } from '@/data/seedVault';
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

/**
 * Native Tauri v2 + Rust implementation of VaultService.
 * Stores all user data in transparent plaintext files under the user-chosen folder,
 * stores WebDAV credentials exclusively in `<app_config_dir>/device-config.json`,
 * and runs 3-way ETag + SHA-256 incremental WebDAV sync.
 */
export class TauriVaultService implements VaultService {
  public readonly mode = 'tauri-native' as const;
  private ioQueue: Promise<void> = Promise.resolve();
  private cachedPlatform: string | null = null;
  private readonly pendingImports = new Set<string>();

  private isAndroid(): boolean {
    if (this.cachedPlatform) return this.cachedPlatform === 'android';
    return typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.ioQueue.then(task, task);
    this.ioQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  public async getBootstrapState(): Promise<BootstrapState> {
    const state = await invoke<BootstrapState>('get_bootstrap_state');
    this.cachedPlatform = state.platform;
    return state;
  }

  public async pickVaultFolder(): Promise<string | null> {
    const selected = await openDialog({
      directory: true,
      multiple: false,
      title: '选择 BentoVault 本地明文仓库目录',
    });
    if (typeof selected === 'string' && selected.trim()) {
      return selected;
    }
    return null;
  }

  public async inspectVaultFolder(path: string): Promise<FolderInspection> {
    return invoke<FolderInspection>('inspect_vault_folder', { path });
  }

  public async initVaultFolder(
    folderPath: string,
    mode: 'open' | 'empty' | 'demo' | 'pull-webdav',
    seedSnapshot?: VaultSnapshot,
    webdav?: WebDavConfig,
  ): Promise<VaultSnapshot> {
    return this.enqueue(() =>
      invoke<VaultSnapshot>('init_vault_folder', {
        folderPath,
        mode,
        seedSnapshot: seedSnapshot ?? null,
        webdavConfig: webdav ?? null,
      }),
    );
  }

  public async loadSnapshot(): Promise<VaultSnapshot> {
    return this.enqueue(() => invoke<VaultSnapshot>('load_vault_snapshot'));
  }

  private persist<T>(command: 'save_vault_snapshot' | 'trigger_webdav_sync', snapshot: VaultSnapshot) {
    // Capture at submission time. An older queued snapshot hasn't seen a later import.
    const importedIds = [...this.pendingImports];
    return this.enqueue(async () => {
      const result = await invoke<T>(command, { snapshot, importedIds });
      for (const id of importedIds) this.pendingImports.delete(id);
      return result;
    });
  }

  public async saveSnapshot(snapshot: VaultSnapshot): Promise<void> {
    return this.persist<void>('save_vault_snapshot', snapshot);
  }

  public async acknowledgeSnapshot(snapshot: VaultSnapshot): Promise<void> {
    return this.enqueue(() => invoke<void>('acknowledge_vault_snapshot', { snapshot }));
  }

  public async resetToDemo(): Promise<VaultSnapshot> {
    return this.enqueue(async () => {
      const seed = createSeedVault();
      seed.syncStatus.conflicts = [];
      return invoke<VaultSnapshot>('reset_vault_to_demo_native', { seedSnapshot: seed });
    });
  }

  public async testWebDavConnection(webdav: WebDavConfig): Promise<WebDavTestResult> {
    return invoke<WebDavTestResult>('test_webdav_connection_cmd', { webdavConfig: webdav });
  }

  public async scanExternalChanges(current: VaultSnapshot): Promise<ExternalScanResult | null> {
    return this.enqueue(() =>
      invoke<ExternalScanResult>('scan_external_changes', { currentSnapshot: current }),
    );
  }

  public async triggerSync(snapshot: VaultSnapshot): Promise<SyncStatus> {
    const res = await this.syncAndReload(snapshot);
    return res.status;
  }

  public async syncAndReload(snapshot: VaultSnapshot): Promise<SyncRunResult> {
    return this.persist<SyncRunResult>('trigger_webdav_sync', snapshot);
  }

  public async downloadRemoteFile(file: VaultFileItem): Promise<VaultFileItem> {
    return this.enqueue(() => invoke<VaultFileItem>('download_remote_file_cmd', { file }));
  }

  public async importLocalFiles(
    folderPath: string,
    existingNames: string[],
  ): Promise<VaultFileItem[] | null> {
    // On Android, tauri-plugin-dialog returns content:// URIs which cannot be passed to std::fs::copy;
    // return null-like fallback signal by letting Files.tsx use WebView's native document input instead.
    if (this.isAndroid()) return null;
    const selected = await openDialog({
      directory: false,
      multiple: true,
      title: '选择要归档到参数文件库的本地文件',
    });
    if (!selected) return null;
    const sourcePaths = Array.isArray(selected) ? selected : [selected];
    if (!sourcePaths.length) return null;
    const batch = await this.enqueue(() =>
      invoke<VaultFileItem[]>('import_vault_files_native', {
        folderPath,
        sourcePaths,
        existingNames,
      }),
    );
    for (const file of batch) this.pendingImports.add(file.id);
    return batch;
  }

  public async copyVaultFiles(copies: Array<[string, string]>): Promise<void> {
    if (!copies.length) return;
    return this.enqueue(() => invoke<void>('copy_vault_files_native', { copies }));
  }

  public async flushPendingWork(): Promise<void> {
    await this.ioQueue;
  }

  public async openWithSystemApp(
    file: VaultFileItem,
  ): Promise<{ supported: boolean; message: string }> {
    const message = await invoke<string>('open_vault_file_native', {
      relativePath: file.relativePath,
    });
    return { supported: true, message };
  }

  public async resolveConflict(
    snapshot: VaultSnapshot,
    conflictId: string,
    strategy: 'keep-local' | 'keep-remote' | 'keep-both',
  ): Promise<VaultSnapshot> {
    return this.enqueue(() =>
      invoke<VaultSnapshot>('resolve_sync_conflict_cmd', {
        snapshot,
        conflictId,
        strategy,
      }),
    );
  }
}
