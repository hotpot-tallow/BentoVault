import { invoke } from '@tauri-apps/api/core';
import type { Update } from '@tauri-apps/plugin-updater';
import { isTauriRuntime } from '@/services/mockVaultService';
import type { BootstrapState } from '@/types/vault';

export const APP_VERSION = '0.1.1';
export const RELEASE_REPO = 'hotpot-tallow/BentoVault';

export function getLatestManifestUrl(repo = RELEASE_REPO): string {
  return `https://github.com/${repo}/releases/latest/download/latest.json`;
}

export function getReleasesPageUrl(repo = RELEASE_REPO): string {
  return `https://github.com/${repo}/releases`;
}

export function isReleaseRepoConfigured(repo = RELEASE_REPO): boolean {
  return Boolean(repo && !repo.startsWith('OWNER/') && repo.includes('/'));
}

export interface AvailableUpdate {
  kind: 'desktop' | 'android';
  currentVersion: string;
  version: string;
  date?: string;
  notes: string;
  downloadUrl?: string;
  releaseUrl?: string;
  /** Live Tauri updater handle for desktop downloadAndInstall */
  desktopHandle?: Update;
}

export type UpdateCheckOutcome =
  | { status: 'available'; update: AvailableUpdate }
  | { status: 'up-to-date'; currentVersion: string; message: string }
  | { status: 'unconfigured'; currentVersion: string; message: string }
  | { status: 'unsupported'; currentVersion: string; message: string }
  | { status: 'error'; currentVersion: string; message: string };

interface ManifestUpdateInfo {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  notes: string;
  pubDate?: string | null;
  downloadUrl?: string | null;
  releaseUrl?: string | null;
}

export async function getCurrentAppVersion(): Promise<string> {
  if (!isTauriRuntime()) return APP_VERSION;
  try {
    return await invoke<string>('get_app_version');
  } catch {
    return APP_VERSION;
  }
}

export async function checkForAppUpdate(): Promise<UpdateCheckOutcome> {
  const currentVersion = await getCurrentAppVersion();
  if (!isTauriRuntime()) {
    return {
      status: 'unsupported',
      currentVersion,
      message: `当前版本 v${currentVersion}（浏览器预览模式，请在 Windows / Linux / Android 客户端内检查并安装更新）`,
    };
  }

  if (!isReleaseRepoConfigured()) {
    return {
      status: 'unconfigured',
      currentVersion,
      message: '尚未绑定 GitHub 发布仓库（运行 npm run set-repo -- 用户名/bentovault 后即可启用自动更新）',
    };
  }

  try {
    const boot = await invoke<BootstrapState>('get_bootstrap_state');
    if (boot.platform === 'android') {
      const info = await invoke<ManifestUpdateInfo>('check_manifest_update_cmd', {
        endpointUrl: getLatestManifestUrl(),
      });
      if (!info.hasUpdate) {
        return {
          status: 'up-to-date',
          currentVersion: info.currentVersion,
          message: `当前已是最新版本（v${info.currentVersion}）`,
        };
      }
      return {
        status: 'available',
        update: {
          kind: 'android',
          currentVersion: info.currentVersion,
          version: info.latestVersion,
          date: info.pubDate ?? undefined,
          notes: info.notes || '包含最新功能优化与问题修复。',
          downloadUrl: info.downloadUrl ?? undefined,
          releaseUrl: info.releaseUrl ?? getReleasesPageUrl(),
        },
      };
    }

    // Desktop (Windows / Linux / macOS) via official tauri-plugin-updater
    const { check } = await import('@tauri-apps/plugin-updater');
    const found = await check();
    if (!found) {
      return {
        status: 'up-to-date',
        currentVersion,
        message: `当前已是最新版本（v${currentVersion}）`,
      };
    }
    return {
      status: 'available',
      update: {
        kind: 'desktop',
        currentVersion: found.currentVersion || currentVersion,
        version: found.version,
        date: found.date,
        notes: found.body || '包含最新功能优化与问题修复。',
        releaseUrl: getReleasesPageUrl(),
        desktopHandle: found,
      },
    };
  } catch (e) {
    return {
      status: 'error',
      currentVersion,
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

export async function installDesktopUpdate(
  update: AvailableUpdate,
  onProgress: (info: { downloaded: number; total?: number; phase: 'downloading' | 'installing' }) => void,
): Promise<void> {
  if (!update.desktopHandle) {
    throw new Error('缺少桌面更新句柄，请重新检查更新');
  }
  let downloaded = 0;
  let total: number | undefined;
  await update.desktopHandle.downloadAndInstall((event) => {
    if (event.event === 'Started') {
      total = event.data.contentLength;
      onProgress({ downloaded: 0, total, phase: 'downloading' });
    } else if (event.event === 'Progress') {
      downloaded += event.data.chunkLength;
      onProgress({ downloaded, total, phase: 'downloading' });
    } else if (event.event === 'Finished') {
      onProgress({ downloaded, total, phase: 'installing' });
    }
  });
  const { relaunch } = await import('@tauri-apps/plugin-process');
  await relaunch();
}

export async function openUpdateDownloadUrl(url: string): Promise<void> {
  if (isTauriRuntime()) {
    await invoke('open_external_url_native', { url });
  } else {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}
