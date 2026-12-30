import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownToLine,
  ArrowRight,
  Check,
  CheckCircle2,
  Cloud,
  FolderOpen,
  FolderTree,
  Laptop,
  Moon,
  RefreshCw,
  RotateCcw,
  Search,
  Sun,
  TriangleAlert,
} from 'lucide-react';
import { createEmptyVault } from '@/data/seedVault';
import { LightweightSearchIndex } from '@/lib/searchIndex';
import { APP_VERSION, checkForAppUpdate, RELEASE_REPO } from '@/lib/updater';
import { vaultService } from '@/services/mockVaultService';
import type {
  ModuleType,
  SearchHit,
  ThemePreference,
  WebDavConfig,
  WebDavTestResult,
} from '@/types/vault';
import { Icon, Modal, modules, types, useVault, accentStyle, Empty } from './shared';

export function SearchPalette() {
  const { vault, change, open, openFile } = useVault();
  const [query, setQuery] = useState('');
  const [type, setType] = useState<ModuleType>();
  const [tag, setTag] = useState<string>();
  const [cursor, setCursor] = useState(0);
  const index = useMemo(() => new LightweightSearchIndex(vault), [vault]);
  const hits = index.search(query, { tag, moduleTypes: type ? [type] : [] }, 100);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setCursor(0);
  }, [query, type, tag]);
  useEffect(() => {
    list.current?.children[cursor]?.scrollIntoView({ block: 'nearest' });
  }, [cursor]);
  function select(hit: SearchHit) {
    change((s) => ({ ...s, activeBoardId: hit.boardId }));
    if (!hit.cardId) {
      open(null);
      return;
    }
    if (hit.kind === 'file' && hit.itemId) {
      openFile(hit.cardId, hit.itemId, null);
      return;
    }
    if (hit.kind === 'card' || !hit.itemId) {
      open({ kind: 'expand', id: hit.cardId });
      return;
    }
    open({ kind: 'detail', id: hit.cardId, item: hit.itemId, from: null });
  }
  return (
    <Modal title="全局搜索" extra={<kbd>Esc</kbd>}>
      <div
        className="stack"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setCursor(
              (i) => (i + (e.key === 'ArrowDown' ? 1 : -1) + hits.length) % Math.max(1, hits.length),
            );
          }
          if (e.key === 'Enter' && e.target instanceof HTMLInputElement && hits[cursor])
            select(hits[cursor]);
        }}
      >
        <label className="search-input line">
          <Search />
          <input
            data-focus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索看板、标题、文件、标签或参数…"
          />
        </label>
        <div className="scroll-row filters">
          <button className={!type ? 'chosen' : ''} onClick={() => setType(undefined)}>
            全部
          </button>
          {types.map((t) => (
            <button key={t} className={type === t ? 'chosen' : ''} onClick={() => setType(t)}>
              {modules[t].label}
            </button>
          ))}
        </div>
        <div className="scroll-row tags">
          {index.getAllTags().map((t) => (
            <button
              className={tag === t ? 'chosen' : ''}
              key={t}
              onClick={() => setTag(tag === t ? undefined : t)}
            >
              # {t}
            </button>
          ))}
        </div>
        <div className="hits" ref={list}>
          {hits.map((h, i) => (
            <button
              key={h.id}
              className={'line ' + (cursor === i ? 'highlight' : '')}
              onClick={() => select(h)}
              style={accentStyle(h.moduleType ? modules[h.moduleType].accent : 'slate')}
            >
              <span className="chip">
                <Icon name={h.moduleType ? modules[h.moduleType].icon : 'LayoutGrid'} />
              </span>
              <div className="truncate">
                <b>{h.title}</b>
                <small className="truncate">
                  {h.boardName} · {h.subtitle}
                </small>
              </div>
              <div className="spacer" />
              <ArrowRight size={16} />
            </button>
          ))}
          {!hits.length && <Empty>没有找到匹配的条目</Empty>}
        </div>
        <small>仅搜索元数据，不读取笔记正文和文件内容。</small>
      </div>
    </Modal>
  );
}

const themeOptions = [
  ['system', '跟随系统', Laptop],
  ['light', '浅色', Sun],
  ['dark', '深色', Moon],
] as const;

export function Settings() {
  const {
    vault,
    open,
    change,
    confirm,
    applyExternalSnapshot,
    captureExternalGuard,
    replaceVault,
    canAcceptExternalReload,
    platform,
    notify,
    availableUpdate,
    setAvailableUpdate,
  } = useVault();
  const [config, setConfig] = useState(vault.webdav);
  const [theme, setTheme] = useState<ThemePreference>(vault.theme);
  const [resetting, setResetting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<WebDavTestResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateHint, setUpdateHint] = useState<{ ok: boolean; text: string } | null>(null);
  const update = (patch: Partial<WebDavConfig>) => setConfig({ ...config, ...patch });
  const mock = vaultService.mode === 'browser-mock';
  const invalid = config.enabled && !/^https?:\/\/[^\s/]+/i.test(config.endpointUrl.trim());
  function save() {
    if (invalid) return;
    change((s) => ({
      ...s,
      theme,
      webdav: config,
      syncStatus: {
        ...s.syncStatus,
        kind: config.enabled ? 'idle' : 'offline',
        message: config.enabled ? s.syncStatus.message : '本地离线模式（未启用 WebDAV）',
      },
    }));
    open(null);
    notify('已保存仓库设置');
  }
  async function testConnection() {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await vaultService.testWebDavConnection(config);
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
  async function switchFolder() {
    if (!canAcceptExternalReload()) {
      notify('当前有尚未保存或保存失败的改动，请先保存后再切换仓库目录');
      return;
    }
    try {
      const selected = await vaultService.pickVaultFolder();
      if (!selected) return;
      const info = await vaultService.inspectVaultFolder(selected);
      // Do NOT carry over the previous vault's WebDAV config into another local repository
      const next = info.hasExistingVault
        ? await vaultService.initVaultFolder(selected, 'open')
        : await vaultService.initVaultFolder(selected, 'empty', createEmptyVault(selected));
      replaceVault(next);
      open(null);
      notify(info.hasExistingVault ? '已切换并打开目标仓库' : '已在新目录初始化空白仓库');
    } catch (e) {
      notify('切换目录失败：' + (e instanceof Error ? e.message : String(e)));
    }
  }
  async function manualScan() {
    const guard = captureExternalGuard();
    if (!guard) {
      notify('当前存在未保存或保存失败的改动，已跳过外部扫描以避免覆盖本地内容');
      return;
    }
    setScanning(true);
    try {
      const res = await vaultService.scanExternalChanges(vault);
      if (res && res.changedFiles.length > 0) {
        if (applyExternalSnapshot(res.snapshot, guard)) {
          notify(`已检测到 ${res.changedFiles.length} 个本地外部修改并刷新`);
        } else {
          notify('扫描期间检测到本地有新的编辑或保存异常，已保留当前界面状态');
        }
      } else {
        notify('本地文件与当前界面一致，无外部改动');
      }
    } catch (e) {
      notify('扫描失败：' + (e instanceof Error ? e.message : String(e)));
    } finally {
      setScanning(false);
    }
  }
  async function handleCheckUpdate() {
    setCheckingUpdate(true);
    setUpdateHint(null);
    const outcome = await checkForAppUpdate();
    setCheckingUpdate(false);
    if (outcome.status === 'available') {
      setAvailableUpdate(outcome.update);
      open({ kind: 'update' });
    } else if (outcome.status === 'up-to-date') {
      setAvailableUpdate(null);
      setUpdateHint({ ok: true, text: outcome.message });
    } else {
      setUpdateHint({ ok: false, text: outcome.message });
    }
  }
  async function reset() {
    const ok = await confirm({
      title: '重置为演示仓库',
      message: mock
        ? '将清除本浏览器中的所有看板、攻略、文件与设置，并恢复演示仓库。此操作无法撤销，确定重置？'
        : '将覆盖当前本地仓库目录中的看板、攻略与配置，并恢复演示仓库（为保护远端数据，重置后将自动暂停 WebDAV 同步）。此操作无法撤销，确定重置？',
      confirmLabel: '确认重置',
      tone: 'danger',
    });
    if (!ok) return;
    setResetting(true);
    try {
      const seed = await vaultService.resetToDemo();
      replaceVault(seed);
      open(null);
      notify(mock ? '演示仓库已恢复' : '演示仓库已恢复（已暂停 WebDAV 同步以保护远端文件）');
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      notify(
        mock
          ? `重置失败，请检查浏览器存储权限（${detail}）`
          : `重置失败，请检查本地仓库目录权限（${detail}）`,
      );
      setResetting(false);
    }
  }
  function toggle(
    key: 'enabled' | 'autoSyncOnOpen' | 'autoPushOnEdit' | 'allowSelfSignedTls',
    label: string,
  ) {
    return (
      <label className="switch-row">
        {label}
        <input
          type="checkbox"
          role="switch"
          checked={config[key]}
          onChange={(e) => update({ [key]: e.target.checked })}
        />
      </label>
    );
  }
  return (
    <Modal
      title="WebDAV 与仓库设置"
      footer={
        <>
          <button className="btn danger" onClick={reset} disabled={resetting}>
            <RotateCcw />
            重置为演示仓库
          </button>
          <div className="spacer" />
          <button className="btn primary" disabled={invalid || resetting} onClick={save}>
            <Check />
            保存设置
          </button>
        </>
      }
    >
      <div className="stack">
        <section>
          外观主题
          <div className="segment">
            {themeOptions.map(([v, name, Glyph]) => (
              <button key={v} className={theme === v ? 'active' : ''} onClick={() => setTheme(v)}>
                <Glyph size={15} />
                {name}
              </button>
            ))}
          </div>
        </section>
        {!mock && (
          <section className="panel stack">
            <div className="line wrap">
              <div className="min-w-0" style={{ flex: 1 }}>
                <b>本地明文仓库路径</b>
                <small className="truncate">{vault.vaultRootPath}</small>
              </div>
              {platform !== 'android' && (
                <button type="button" className="btn" onClick={switchFolder}>
                  <FolderOpen size={15} />
                  切换目录
                </button>
              )}
              <button type="button" className="btn" disabled={scanning} onClick={manualScan}>
                <RefreshCw size={15} className={scanning ? 'spin' : ''} />
                重新扫描本地变动
              </button>
            </div>
          </section>
        )}
        <section className="panel stack">
          <div className="line">
            <Cloud size={18} />
            <b>WebDAV 同步</b>
            <div className="spacer" />
            {toggle('enabled', '启用')}
          </div>
          {mock ? (
            <small>当前为浏览器模拟，数据保存在此浏览器中，不连接服务器。密码仅在本次会话中使用。</small>
          ) : (
            <small>账号密码仅保存在本机独立配置文件（device-config.json），绝不写入同步仓库目录。</small>
          )}
          <label>
            服务器地址
            <input
              type="url"
              value={config.endpointUrl}
              onChange={(e) => update({ endpointUrl: e.target.value })}
            />
            {invalid && <small className="danger">请输入完整的 HTTP 或 HTTPS 地址</small>}
          </label>
          <label>
            远端根目录
            <input
              value={config.remoteBasePath}
              onChange={(e) => update({ remoteBasePath: e.target.value })}
            />
          </label>
          <div className="fields">
            <label>
              用户名
              <input
                autoComplete="off"
                value={config.username}
                onChange={(e) => update({ username: e.target.value })}
              />
            </label>
            <label>
              密码
              <input
                type="password"
                autoComplete="new-password"
                value={config.password}
                placeholder="未填写"
                onChange={(e) => update({ password: e.target.value })}
              />
            </label>
          </div>
          {toggle('autoSyncOnOpen', '打开时自动同步')}
          {toggle('autoPushOnEdit', '保存后自动推送')}
          {toggle('allowSelfSignedTls', '允许自签名 TLS 证书')}
          <label>
            大文件按需同步阈值 · {config.largeFileThresholdMb} MB
            <input
              type="range"
              min={10}
              max={1000}
              step={10}
              value={config.largeFileThresholdMb}
              onChange={(e) => update({ largeFileThresholdMb: +e.target.value })}
            />
          </label>
          <small>超过阈值的文件仅同步索引，打开时可下载缓存或固定离线常驻。</small>
          <div className="line wrap">
            <button
              type="button"
              className="btn"
              disabled={testing || !config.endpointUrl.trim()}
              onClick={testConnection}
            >
              <RefreshCw size={15} className={testing ? 'spin' : ''} />
              {testing ? '正在测试连接…' : '测试 WebDAV 连接'}
            </button>
            {testResult && (
              <span className={'test-result ' + (testResult.ok ? 'ok' : 'err')}>
                {testResult.ok ? <CheckCircle2 size={15} /> : <TriangleAlert size={15} />}
                {testResult.message}
              </span>
            )}
          </div>
        </section>
        <details className="panel">
          <summary>
            <FolderTree size={16} />
            明文目录结构
          </summary>
          <pre className="tree">
            {[
              vault.vaultRootPath + '/',
              '├─ vault.json       仓库与偏好',
              '├─ boards/          看板布局 .json',
              '├─ guides/          攻略笔记 .md',
              '├─ assets/images/   攻略插图',
              '├─ tables/          速查表 .json',
              '├─ files/           原始归档文件',
              '└─ .bentovault/',
              '   ├─ sync-manifest.json',
              '   └─ conflicts/    冲突副本',
            ].join('\n')}
          </pre>
        </details>
        <section className="panel stack">
          <div className="line wrap">
            <div className="min-w-0" style={{ flex: 1 }}>
              <b>软件版本与自动更新</b>
              <small className="truncate">
                当前版本 v{APP_VERSION} · 更新源 {RELEASE_REPO}
              </small>
            </div>
            {availableUpdate ? (
              <button type="button" className="btn primary" onClick={() => open({ kind: 'update' })}>
                <ArrowDownToLine size={15} />
                更新至 v{availableUpdate.version}
              </button>
            ) : (
              <button
                type="button"
                className="btn"
                disabled={checkingUpdate}
                onClick={handleCheckUpdate}
              >
                <RefreshCw size={15} className={checkingUpdate ? 'spin' : ''} />
                {checkingUpdate ? '检查中…' : '检查更新'}
              </button>
            )}
          </div>
          {updateHint && (
            <span className={'test-result ' + (updateHint.ok ? 'ok' : 'err')}>
              {updateHint.ok ? <CheckCircle2 size={15} /> : <TriangleAlert size={15} />}
              {updateHint.text}
            </span>
          )}
        </section>
      </div>
    </Modal>
  );
}

export function Conflicts() {
  const { vault, applyExternalSnapshot, captureExternalGuard, open, notify } = useVault();
  const conflicts = vault.syncStatus.conflicts;
  const [id, setId] = useState(conflicts[0]?.id);
  const [busy, setBusy] = useState(false);
  const c = conflicts.find((t) => t.id === id) ?? conflicts[0];
  if (!c)
    return (
      <Modal title="同步冲突">
        <Empty>所有冲突都已处理</Empty>
      </Modal>
    );
  async function resolve(strategy: 'keep-local' | 'keep-remote' | 'keep-both') {
    const guard = captureExternalGuard();
    if (!guard) {
      notify('当前存在未保存或保存失败的改动，请先保存后再处理同步冲突');
      return;
    }
    setBusy(true);
    try {
      const next = await vaultService.resolveConflict(vault, c.id, strategy);
      const applied = applyExternalSnapshot(next, guard);
      if (!applied) {
        notify('处理冲突期间检测到本地有新改动或仓库已切换，已保留当前界面状态');
        return;
      }
      if (!next.syncStatus.conflicts.length) open(null);
      notify(next.syncStatus.message);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      notify(detail ? `处理冲突失败：${detail}` : '无法处理冲突，请重试');
    } finally {
      setBusy(false);
    }
  }
  function version(local: boolean) {
    const text = local ? c.localPreview : c.remotePreview;
    const lines = (local ? c.remotePreview : c.localPreview).split('\n');
    return (
      <section className="panel stack">
        <b>{local ? '本地 · ' + c.localDevice : '远端 · ' + c.remoteDevice}</b>
        <small>{new Date(local ? c.localUpdatedAt : c.remoteUpdatedAt).toLocaleString('zh-CN')}</small>
        <pre className={'diff ' + (local ? 'local' : 'remote')}>
          {text.split('\n').map((line, i) => (
            <span key={i} className={line !== lines[i] ? 'changed' : ''}>
              {line || ' '}
            </span>
          ))}
        </pre>
      </section>
    );
  }
  return (
    <Modal
      wide
      title="解决同步冲突"
      footer={
        <>
          <button className="btn" disabled={busy} onClick={() => resolve('keep-local')}>
            保留本地
          </button>
          <button className="btn" disabled={busy} onClick={() => resolve('keep-remote')}>
            采纳远端
          </button>
          <button className="btn primary" disabled={busy} onClick={() => resolve('keep-both')}>
            保留双方副本
          </button>
        </>
      }
    >
      <div className="stack">
        {conflicts.length > 1 && (
          <select value={c.id} onChange={(e) => setId(e.target.value)}>
            {conflicts.map((t) => (
              <option value={t.id} key={t.id}>
                {t.title}
              </option>
            ))}
          </select>
        )}
        <h3>{c.title}</h3>
        <code>{c.relativePath}</code>
        <div className="fields">
          {version(true)}
          {version(false)}
        </div>
        <small>保留双方时，远端内容将另存为</small>
        <code>{c.conflictCopyPath}</code>
      </div>
    </Modal>
  );
}
