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
  private pendingSave: Promise<void> = Promise.resolve();

  public async getBootstrapState(): Promise<BootstrapState> {
    return invoke<BootstrapState>('get_bootstrap_state');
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
    return invoke<VaultSnapshot>('init_vault_folder', {
      folderPath,
      mode,
      seedSnapshot: seedSnapshot ?? null,
      webdavConfig: webdav ?? null,
    });
  }

  public async loadSnapshot(): Promise<VaultSnapshot> {
    return invoke<VaultSnapshot>('load_vault_snapshot');
  }

  public async saveSnapshot(snapshot: VaultSnapshot): Promise<void> {
    const next = this.pendingSave.then(() =>
      invoke<void>('save_vault_snapshot', { snapshot }),
    );
    this.pendingSave = next.catch(() => {});
    return next;
  }

  public async resetToDemo(): Promise<VaultSnapshot> {
    const state = await this.getBootstrapState();
    if (!state.vaultRootPath) {
      throw new Error('尚未选择本地仓库目录');
    }
    const seed = createSeedVault();
    seed.vaultRootPath = state.vaultRootPath;
    seed.webdav = state.webdav;
    seed.syncStatus.conflicts = [];
    await this.saveSnapshot(seed);
    return this.loadSnapshot();
  }

  public async testWebDavConnection(webdav: WebDavConfig): Promise<WebDavTestResult> {
    return invoke<WebDavTestResult>('test_webdav_connection_cmd', { webdavConfig: webdav });
  }

  public async scanExternalChanges(current: VaultSnapshot): Promise<ExternalScanResult | null> {
    return invoke<ExternalScanResult>('scan_external_changes', { currentSnapshot: current });
  }

  public async triggerSync(snapshot: VaultSnapshot): Promise<SyncStatus> {
    const res = await this.syncAndReload(snapshot);
    return res.status;
  }

  public async syncAndReload(snapshot: VaultSnapshot): Promise<SyncRunResult> {
    await this.pendingSave;
    return invoke<SyncRunResult>('trigger_webdav_sync', { snapshot });
  }

  public async downloadRemoteFile(file: VaultFileItem): Promise<VaultFileItem> {
    return invoke<VaultFileItem>('download_remote_file_cmd', { file });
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
    return invoke<VaultSnapshot>('resolve_sync_conflict_cmd', {
      snapshot,
      conflictId,
      strategy,
    });
  }
}
