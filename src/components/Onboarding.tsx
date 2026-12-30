import { useEffect, useState } from 'react';
import {
  CheckCircle2,
  CloudDownload,
  FolderOpen,
  FolderPlus,
  LayoutGrid,
  RefreshCw,
  Sparkles,
  TriangleAlert,
} from 'lucide-react';
import { createEmptyVault, createSeedVault } from '@/data/seedVault';
import { vaultService } from '@/services/mockVaultService';
import type {
  BootstrapState,
  FolderInspection,
  VaultSnapshot,
  WebDavConfig,
  WebDavTestResult,
} from '@/types/vault';

export function Onboarding({
  bootstrap,
  onReady,
}: {
  bootstrap: BootstrapState;
  onReady: (snapshot: VaultSnapshot) => void;
}) {
  const isAndroid = bootstrap.platform === 'android';
  const [folder, setFolder] = useState<FolderInspection | null>(null);
  const [mode, setMode] = useState<'empty' | 'demo' | 'pull-webdav'>('empty');
  const [webdav, setWebdav] = useState<WebDavConfig>(() => ({
    ...bootstrap.webdav,
    enabled: true,
    largeFileThresholdMb: bootstrap.webdav.largeFileThresholdMb || 100,
  }));
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<WebDavTestResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!isAndroid || !bootstrap.defaultVaultPath) return;
    let active = true;
    void vaultService
      .inspectVaultFolder(bootstrap.defaultVaultPath)
      .then((info) => {
        if (active) setFolder(info);
      })
      .catch((e) => {
        if (active) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      active = false;
    };
  }, [isAndroid, bootstrap.defaultVaultPath]);

  async function pickFolder() {
    setError('');
    try {
      const selected = await vaultService.pickVaultFolder();
      if (!selected) return;
      const info = await vaultService.inspectVaultFolder(selected);
      setFolder(info);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function testDav() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await vaultService.testWebDavConnection(webdav);
      setTestResult(res);
    } catch (e) {
      setTestResult({
        ok: false,
        statusCode: null,
        message: e instanceof Error ? e.message : String(e),
        remoteHasVault: false,
      });
    } finally {
      setTesting(false);
    }
  }

  async function proceed() {
    if (!folder) return;
    setBusy(true);
    setError('');
    try {
      if (folder.hasExistingVault) {
        const snap = await vaultService.initVaultFolder(folder.path, 'open');
        onReady(snap);
        return;
      }
      if (mode === 'pull-webdav') {
        if (!webdav.endpointUrl.trim()) {
          setError('请先填写 WebDAV 服务器地址');
          setBusy(false);
          return;
        }
        const blank = createEmptyVault(folder.path);
        blank.webdav = { ...webdav, enabled: true };
        const snap = await vaultService.initVaultFolder(
          folder.path,
          'pull-webdav',
          blank,
          blank.webdav,
        );
        onReady(snap);
        return;
      }
      const seed =
        mode === 'demo' ? createSeedVault() : createEmptyVault(folder.path);
      seed.vaultRootPath = folder.path;
      seed.webdav = { ...bootstrap.webdav, largeFileThresholdMb: 100 };
      seed.syncStatus.conflicts = [];
      const snap = await vaultService.initVaultFolder(folder.path, mode, seed);
      onReady(snap);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  return (
    <div className="onboarding-shell">
      <div className="onboarding-card stack">
        <div className="line">
          <img src="/icon.svg" alt="" width={40} height={40} />
          <div>
            <h1 className="onboarding-title">欢迎使用 BentoVault</h1>
            <small>
              本地优先 · 全明文透明目录 · 设备名 {bootstrap.deviceName}
            </small>
          </div>
        </div>

        <p className="onboarding-desc">
          {isAndroid ? (
            <>
              Android 端将使用应用专属持久化目录保存明文仓库（<code>.md</code> / <code>.json</code>{' '}
              与原始归档文件），可直接选择新建仓库、载入演示仓库或连接 WebDAV 与桌面端三端同步。
            </>
          ) : (
            <>
              请先指定一个本地文件夹作为你的明文仓库根目录。所有攻略（<code>.md</code>）、速查表（
              <code>.json</code>）与参数/归档文件都会以原始文件名保存在该目录中，随时可用外部软件直接打开。
            </>
          )}
        </p>

        <section className="panel stack">
          <div className="line wrap">
            <div className="min-w-0" style={{ flex: 1 }}>
              <b>本地明文仓库目录</b>
              <small className="truncate">
                {folder
                  ? folder.path
                  : isAndroid
                    ? '正在准备 Android 应用持久化目录…'
                    : '尚未选择目录（首次启动需手动指定）'}
              </small>
            </div>
            {!isAndroid && (
              <button className="btn primary" disabled={busy} onClick={pickFolder}>
                <FolderOpen size={16} />
                {folder ? '更换目录' : '选择本地文件夹'}
              </button>
            )}
          </div>

          {folder && folder.hasExistingVault && (
            <div className="test-result ok">
              <CheckCircle2 size={16} />
              <span>检测到该目录已有 BentoVault 仓库（vault.json），将直接无损打开。</span>
            </div>
          )}

          {folder && !folder.hasExistingVault && !folder.isEmpty && (
            <small>
              提示：当前目录已有 {folder.fileCount} 个非空项目，初始化会在其中创建{' '}
              <code>vault.json / boards / guides / tables / files</code>。
            </small>
          )}
        </section>

        {folder && !folder.hasExistingVault && (
          <section className="stack">
            <b style={{ fontSize: 13 }}>选择初始化方式</b>
            <div className="onboarding-modes">
              <button
                type="button"
                className={mode === 'empty' ? 'chosen' : ''}
                onClick={() => setMode('empty')}
              >
                <FolderPlus size={18} />
                <b>创建空白仓库</b>
                <small>干净起步，自由添加自己的模块</small>
              </button>
              <button
                type="button"
                className={mode === 'demo' ? 'chosen' : ''}
                onClick={() => setMode('demo')}
              >
                <Sparkles size={18} />
                <b>载入演示仓库</b>
                <small>内置 4 大看板、攻略与参数样例</small>
              </button>
              <button
                type="button"
                className={mode === 'pull-webdav' ? 'chosen' : ''}
                onClick={() => setMode('pull-webdav')}
              >
                <CloudDownload size={18} />
                <b>从 WebDAV 拉取</b>
                <small>连接已有自建 WebDAV 同步到本地</small>
              </button>
            </div>

            {mode === 'pull-webdav' && (
              <div className="panel stack">
                <small>凭证仅保存在本机独立配置文件，不会写入同步仓库。</small>
                <label>
                  WebDAV 服务器地址
                  <input
                    type="url"
                    placeholder="https://nas.home.arpa:5244/dav"
                    value={webdav.endpointUrl}
                    onChange={(e) => setWebdav({ ...webdav, endpointUrl: e.target.value })}
                  />
                </label>
                <label>
                  远端仓库子目录
                  <input
                    value={webdav.remoteBasePath}
                    onChange={(e) => setWebdav({ ...webdav, remoteBasePath: e.target.value })}
                  />
                </label>
                <div className="fields">
                  <label>
                    用户名
                    <input
                      value={webdav.username}
                      onChange={(e) => setWebdav({ ...webdav, username: e.target.value })}
                    />
                  </label>
                  <label>
                    密码
                    <input
                      type="password"
                      value={webdav.password}
                      onChange={(e) => setWebdav({ ...webdav, password: e.target.value })}
                    />
                  </label>
                </div>
                <label className="switch-row">
                  允许内网自签名 TLS 证书
                  <input
                    type="checkbox"
                    role="switch"
                    checked={webdav.allowSelfSignedTls}
                    onChange={(e) =>
                      setWebdav({ ...webdav, allowSelfSignedTls: e.target.checked })
                    }
                  />
                </label>
                <div className="line wrap">
                  <button
                    type="button"
                    className="btn"
                    disabled={testing || !webdav.endpointUrl.trim()}
                    onClick={testDav}
                  >
                    <RefreshCw size={15} className={testing ? 'spin' : ''} />
                    {testing ? '测试中…' : '测试连接'}
                  </button>
                  {testResult && (
                    <span className={'test-result ' + (testResult.ok ? 'ok' : 'err')}>
                      {testResult.ok ? <CheckCircle2 size={15} /> : <TriangleAlert size={15} />}
                      {testResult.message}
                    </span>
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {error && (
          <div className="test-result err">
            <TriangleAlert size={16} />
            <span>{error}</span>
          </div>
        )}

        <div className="line">
          <div className="spacer" />
          <button
            className="btn primary"
            disabled={!folder || busy}
            onClick={proceed}
          >
            <LayoutGrid size={16} />
            {busy
              ? '正在准备仓库…'
              : folder?.hasExistingVault
                ? '打开此仓库'
                : mode === 'pull-webdav'
                  ? '拉取并进入工作台'
                  : '进入工作台'}
          </button>
        </div>
      </div>
    </div>
  );
}
