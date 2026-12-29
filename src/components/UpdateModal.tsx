import { useState } from 'react';
import {
  CheckCircle2,
  Download,
  ExternalLink,
  RefreshCw,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { formatBytes } from '@/lib/fileUtils';
import {
  APP_VERSION,
  checkForAppUpdate,
  getReleasesPageUrl,
  installDesktopUpdate,
  openUpdateDownloadUrl,
} from '@/lib/updater';
import { vaultService } from '@/services/mockVaultService';
import { Modal, useVault } from './shared';

export function UpdateModal() {
  const { availableUpdate, setAvailableUpdate, open, notify, ensurePersistedBeforeUpdate } =
    useVault();
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [progress, setProgress] = useState<{
    downloaded: number;
    total?: number;
    phase: 'downloading' | 'installing';
  } | null>(null);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');

  async function recheck() {
    setChecking(true);
    setErrorMessage('');
    setStatusMessage('');
    const outcome = await checkForAppUpdate();
    setChecking(false);
    if (outcome.status === 'available') {
      setAvailableUpdate(outcome.update);
    } else if (outcome.status === 'up-to-date') {
      setAvailableUpdate(null);
      setStatusMessage(outcome.message);
    } else if (outcome.status === 'unconfigured' || outcome.status === 'unsupported') {
      setStatusMessage(outcome.message);
    } else {
      setErrorMessage(outcome.message);
    }
  }

  async function handleInstall() {
    if (!availableUpdate) return;
    setErrorMessage('');
    if (availableUpdate.kind === 'android') {
      const target = availableUpdate.downloadUrl || availableUpdate.releaseUrl || getReleasesPageUrl();
      try {
        await openUpdateDownloadUrl(target);
        notify('已调用浏览器下载新版 APK，下载完成后直接覆盖安装即可');
      } catch (e) {
        setErrorMessage(e instanceof Error ? e.message : String(e));
      }
      return;
    }

    setInstalling(true);
    setProgress({ downloaded: 0, phase: 'downloading' });
    try {
      const saved = await ensurePersistedBeforeUpdate();
      if (!saved) {
        setErrorMessage('存在尚未成功保存的本地改动，请先解决顶部保存错误后再安装更新。');
        setInstalling(false);
        return;
      }
      await vaultService.flushPendingWork?.();
      await installDesktopUpdate(availableUpdate, (info) => setProgress(info));
    } catch (e) {
      setErrorMessage(e instanceof Error ? e.message : String(e));
      setInstalling(false);
    }
  }

  const percent =
    progress && progress.total && progress.total > 0
      ? Math.min(100, Math.round((progress.downloaded / progress.total) * 100))
      : null;

  return (
    <Modal
      title="软件更新"
      dismissible={!installing}
      footer={
        <>
          <button className="btn" disabled={checking || installing} onClick={recheck}>
            <RefreshCw size={15} className={checking ? 'spin' : ''} />
            {checking ? '检查中…' : '重新检查'}
          </button>
          <div className="spacer" />
          <button className="btn" disabled={installing} onClick={() => open(null)}>
            稍后提醒
          </button>
          {availableUpdate && (
            <button className="btn primary" disabled={installing} onClick={handleInstall}>
              {availableUpdate.kind === 'android' ? <ExternalLink size={15} /> : <Download size={15} />}
              {installing
                ? progress?.phase === 'installing'
                  ? '正在安装并重启…'
                  : '正在下载更新…'
                : availableUpdate.kind === 'android'
                  ? '下载新版 APK'
                  : '立即下载并重启'}
            </button>
          )}
        </>
      }
    >
      <div className="stack">
        {availableUpdate ? (
          <>
            <div className="panel stack">
              <div className="line wrap">
                <span className="update-badge-inline">
                  <Sparkles size={14} />
                  发现新版本
                </span>
                <b>
                  v{availableUpdate.currentVersion} → v{availableUpdate.version}
                </b>
                <div className="spacer" />
                {availableUpdate.date && (
                  <small>{new Date(availableUpdate.date).toLocaleDateString('zh-CN')}</small>
                )}
              </div>
              <small>
                {availableUpdate.kind === 'android'
                  ? '使用固定签名证书打包的新版 APK 可直接覆盖升级，不会清除你已配置的本地仓库与 WebDAV 设置。'
                  : '更新包经 Ed25519 数字签名校验，覆盖升级不会影响你的明文仓库目录与本机凭证。'}
              </small>
            </div>

            <section className="stack">
              <b style={{ fontSize: 13 }}>更新说明</b>
              <pre className="update-notes">{availableUpdate.notes}</pre>
            </section>

            {progress && (
              <div className="panel stack">
                <div className="line">
                  <small>
                    {progress.phase === 'installing'
                      ? '校验签名并安装中，完成后将自动重启…'
                      : `已下载 ${formatBytes(progress.downloaded)}${progress.total ? ` / ${formatBytes(progress.total)}` : ''}`}
                  </small>
                  <div className="spacer" />
                  {percent !== null && <b>{percent}%</b>}
                </div>
                <div className="update-progress-track">
                  <div
                    className="update-progress-fill"
                    style={{ width: `${percent ?? 35}%` }}
                  />
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="panel stack">
            <div className="line">
              <CheckCircle2 size={18} className="online" />
              <b>BentoVault v{APP_VERSION}</b>
            </div>
            <small>{statusMessage || '点击下方「重新检查」获取 GitHub Releases 最新版本。'}</small>
          </div>
        )}

        {errorMessage && (
          <div className="test-result err">
            <TriangleAlert size={16} />
            <span>{errorMessage}</span>
          </div>
        )}
      </div>
    </Modal>
  );
}
