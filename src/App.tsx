import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownToLine,
  BatteryFull,
  Check,
  ChevronDown,
  Cloud,
  CloudOff,
  CloudAlert,
  FolderOpen,
  LayoutDashboard,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Settings as Gear,
  Signal,
  Smartphone,
  Sun,
  TriangleAlert,
  Wifi,
} from 'lucide-react';
import { checkForAppUpdate, type AvailableUpdate } from '@/lib/updater';
import { cn, formatRelativeTime } from '@/lib/utils';
import { isTauriRuntime, vaultService } from '@/services/mockVaultService';
import type { Board, BootstrapState, VaultSnapshot } from '@/types/vault';
import { Grid } from '@/components/Grid';
import { BoardEditor, CardEditor } from '@/components/Organize';
import { Onboarding } from '@/components/Onboarding';
import { UpdateModal } from '@/components/UpdateModal';
import { Conflicts, SearchPalette, Settings } from '@/components/VaultTools';
import { SheetEditor } from '@/components/Sheet';
import { ShortcutEditor } from '@/components/Shortcuts';
import { Icon, IconButton, now } from '@/components/shared';
import { type Page, useVault, VaultContext } from '@/lib/vaultContext';

const GuideEditor = lazy(() => import('@/components/GuideEditor'));
const FileViewer = lazy(() => import('@/components/FileViewer'));
const ModuleExpanded = lazy(() => import('@/components/ModuleExpanded'));

function useMedia(query: string) {
  const [matches, setMatches] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const media = matchMedia(query);
    const changed = () => setMatches(media.matches);
    media.addEventListener('change', changed);
    return () => media.removeEventListener('change', changed);
  }, [query]);
  return matches;
}

function Dialogs({ page }: { page: Page }) {
  const { vault } = useVault();
  switch (page.kind) {
    case 'settings':
      return <Settings />;
    case 'conflicts':
      return <Conflicts />;
    case 'update':
      return <UpdateModal />;
    case 'search':
      return <SearchPalette />;
    case 'board':
      return <BoardEditor id={page.id} />;
    case 'card':
      return <CardEditor card={vault.cards.find((c) => c.id === page.id)} />;
    case 'expand': {
      const card = vault.cards.find((c) => c.id === page.id);
      return card ? <ModuleExpanded card={card} /> : null;
    }
    case 'detail': {
      const card = vault.cards.find((c) => c.id === page.id);
      if (!card) return null;
      const viewKey = `${card.id}:${page.item ?? ''}`;
      switch (card.type) {
        case 'guide':
          return <GuideEditor key={viewKey} card={card} item={page.item} from={page.from} />;
        case 'fileVault':
          return <FileViewer key={viewKey} card={card} item={page.item} from={page.from} />;
        case 'cheatsheet':
          return <SheetEditor key={viewKey} card={card} item={page.item} from={page.from} />;
        case 'shortcuts':
          return <ShortcutEditor key={viewKey} card={card} item={page.item} from={page.from} />;
      }
    }
  }
}

function Toast({ message }: { message: string }) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setHost(
      document.getElementById('modal-message') ??
        document.getElementById('workspace-message') ??
        document.body,
    );
  });
  return host && message
    ? createPortal(
        <div role="status" className="toast">
          {message}
        </div>,
        host,
      )
    : null;
}

function Header({ narrow, busy, sync }: { narrow: boolean; busy: boolean; sync: () => void }) {
  const { vault, change, open, dark, availableUpdate } = useVault();
  const { conflicts, kind, message } = vault.syncStatus;
  const offline = !vault.webdav.enabled || kind === 'offline';
  const warning = conflicts.length;
  return (
    <header className="topbar">
      <div className="shell line">
        <div className="brand">
          <img alt="" src="/icon.svg" />
          BentoVault
        </div>
        <button className="global-search" aria-label="全局搜索" onClick={() => open({ kind: 'search' })}>
          <Search size={17} />
          {!narrow && (
            <>
              <span>搜索看板、文件、指令…</span>
              <kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
            </>
          )}
        </button>
        <div className="line utilities">
          {availableUpdate && (
            <button
              className="update-pill"
              title={`发现新版本 v${availableUpdate.version} · 点击查看详情并更新`}
              onClick={() => open({ kind: 'update' })}
            >
              <ArrowDownToLine size={14} />
              <span>新版本 v{availableUpdate.version}</span>
            </button>
          )}
          <button
            title={message + ' · 点击手动同步'}
            aria-label="手动同步"
            className="sync-btn"
            disabled={busy}
            onClick={sync}
          >
            {busy ? (
              <RefreshCw className="spin" />
            ) : offline ? (
              <CloudOff />
            ) : kind === 'error' ? (
              <CloudAlert />
            ) : (
              <Cloud className="online" />
            )}
            <span>
              {busy
                ? '同步中'
                : offline
                  ? '离线'
                  : kind === 'error'
                    ? '同步失败'
                    : warning
                      ? 'WebDAV'
                      : '已同步'}
            </span>
          </button>
          {!!warning && (
            <button className="warning" title="查看冲突副本" onClick={() => open({ kind: 'conflicts' })}>
              <TriangleAlert size={15} />
              {warning}
              <span>个冲突副本</span>
            </button>
          )}
          <i className="divider" />
          {!narrow && (
            <IconButton
              title={dark ? '切换浅色' : '切换深色'}
              onClick={() => change((s) => ({ ...s, theme: dark ? 'light' : 'dark' }))}
            >
              {dark ? <Sun /> : <Moon />}
            </IconButton>
          )}
          <IconButton title="仓库设置" onClick={() => open({ kind: 'settings' })}>
            <Gear />
          </IconButton>
        </div>
      </div>
    </header>
  );
}

function Tabs({ compact = false }: { compact?: boolean }) {
  const { vault, change, open } = useVault();
  const active = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    active.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  }, [vault.activeBoardId]);
  return (
    <nav className="scroll-row board-tabs" aria-label="看板">
      {[...vault.boards]
        .sort((a, b) => a.order - b.order)
        .map((b) => (
          <button
            ref={vault.activeBoardId === b.id ? active : null}
            className={vault.activeBoardId === b.id ? 'current' : ''}
            key={b.id}
            title={b.description}
            onClick={() => change((s) => ({ ...s, activeBoardId: b.id }))}
            onDoubleClick={() => open({ kind: 'board', id: b.id })}
          >
            <Icon name={b.icon} size={16} />
            {b.name}
          </button>
        ))}
      <i className="divider" />
      <button title="新建看板" onClick={() => open({ kind: 'board' })}>
        <Plus size={16} />
        {!compact && '新建看板'}
      </button>
    </nav>
  );
}

function Phone({ children }: { children: ReactNode }) {
  const [time, setTime] = useState(new Date());
  const { open, vault, change } = useVault();
  const [show, setShow] = useState(false);
  useEffect(() => {
    const id = setInterval(() => setTime(new Date()), 10000);
    return () => clearInterval(id);
  }, []);
  return (
    <div className="phone">
      <div className="status-bar line">
        <b>{time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}</b>
        <span />
        <Signal />
        <Wifi />
        <BatteryFull />
      </div>
      <div className="phone-scroll">
        <div className="line phone-bar">
          <button className="brand" onClick={() => setShow(!show)}>
            <img src="/icon.svg" alt="" />
            BentoVault
            <ChevronDown size={15} />
          </button>
          <div className="spacer" />
          <IconButton title="全局搜索" onClick={() => open({ kind: 'search' })}>
            <Search />
          </IconButton>
          <IconButton title="仓库设置" onClick={() => open({ kind: 'settings' })}>
            <Gear />
          </IconButton>
        </div>
        {show && (
          <div className="phone-tabs">
            {vault.boards.map((b) => (
              <button
                key={b.id}
                onClick={() => {
                  change((s) => ({ ...s, activeBoardId: b.id }));
                  setShow(false);
                }}
              >
                <Icon name={b.icon} />
                {b.name}
              </button>
            ))}
            <button onClick={() => open({ kind: 'board' })}>
              <Plus />
              新建看板
            </button>
          </div>
        )}
        {children}
      </div>
      <div className="gesture" />
      <div id="phone-overlay-root" />
    </div>
  );
}

function BoardCanvas({
  board,
  edit,
  setEdit,
}: {
  board: Board;
  edit: boolean;
  setEdit: (v: boolean) => void;
}) {
  const { mobile, open, vault } = useVault();
  return (
    <>
      <div className="board-head">
        <div className="min-w-0">
          <button
            className="line title"
            title="看板设置"
            onClick={() => open({ kind: 'board', id: board.id })}
          >
            <h1 className="truncate">{board.name}</h1>
            <ChevronDown size={18} />
          </button>
          {board.description && (
            <p className="truncate" title={board.description}>
              {board.description}
            </p>
          )}
        </div>
        <div className="line actions">
          <button className={cn('btn', edit && 'chosen')} onClick={() => setEdit(!edit)}>
            {edit ? <Check /> : <Settings2 />}
            {edit ? '完成布局' : '编辑布局'}
          </button>
          <button className="btn primary" onClick={() => open({ kind: 'card' })}>
            <Plus />
            添加模块
          </button>
        </div>
      </div>
      <Grid key={board.id + String(mobile)} edit={edit} />
      {!mobile && (
        <footer className="line">
          <span>
            <FolderOpen size={15} />
            <code>{vault.vaultRootPath}</code>
          </span>
          <div className="spacer" />
          <span>
            {vaultService.mode === 'browser-mock' ? '浏览器演示 · ' : ''}上次同步{' '}
            {formatRelativeTime(vault.syncStatus.lastSyncedAt)}
          </span>
        </footer>
      )}
    </>
  );
}

function Workspace({ initial }: { initial: VaultSnapshot }) {
  const [vault, change] = useState(initial);
  const [page, open] = useState<Page | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null);
  const [preview, setPreview] = useState(false);
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState(false);
  const [toast, setToast] = useState('');
  const timer = useRef<number>(undefined);
  const notify = useCallback((message: string) => {
    clearTimeout(timer.current);
    setToast(message);
    timer.current = window.setTimeout(() => setToast(''), 3000);
  }, []);
  const narrow = useMedia('(max-width: 767px)');
  const systemDark = useMedia('(prefers-color-scheme: dark)');
  const dark = vault.theme === 'dark' || (vault.theme === 'system' && systemDark);
  const mobile = narrow || preview;
  const board = vault.boards.find((b) => b.id === vault.activeBoardId) ?? vault.boards[0];
  const latest = useRef(vault);
  latest.current = vault;
  const syncId = useRef(0);
  const sync = useCallback(
    async (manual = false) => {
      const id = ++syncId.current;
      setBusy(true);
      const current = latest.current;
      try {
        const res = await vaultService.syncAndReload(current);
        if (id !== syncId.current) return;
        const pulled = res.downloaded > 0 || res.deletedLocal > 0 || res.remoteOnlyIndexed > 0;
        change((s) => {
          if (pulled && !document.querySelector('[data-dirty="true"]')) {
            return { ...res.snapshot, syncStatus: res.status };
          }
          return s.webdav === current.webdav && s.syncStatus.conflicts === current.syncStatus.conflicts
            ? { ...s, syncStatus: res.status }
            : s;
        });
        if (manual) {
          const stats =
            res.uploaded + res.downloaded + res.deletedLocal + res.deletedRemote + res.remoteOnlyIndexed > 0
              ? `（上传 ${res.uploaded} · 下载 ${res.downloaded}${res.remoteOnlyIndexed ? ` · 云端大文件索引 ${res.remoteOnlyIndexed}` : ''}）`
              : '';
          notify(res.status.message + stats);
        }
      } catch (e) {
        if (id === syncId.current) {
          const detail = e instanceof Error ? e.message : String(e);
          change((s) => ({
            ...s,
            syncStatus: { ...s.syncStatus, kind: 'error', message: detail || '同步失败' },
          }));
          notify(detail || '同步失败，请重试');
        }
      } finally {
        if (id === syncId.current) setBusy(false);
      }
    },
    [notify],
  );
  useEffect(() => {
    if (vaultService.mode !== 'tauri-native') return;
    let scanning = false;
    async function checkExternal() {
      if (scanning || document.querySelector('[data-dirty="true"]')) return;
      scanning = true;
      try {
        const res = await vaultService.scanExternalChanges(latest.current);
        if (res && res.changedFiles.length > 0) {
          change(() => res.snapshot);
          notify(`检测到 ${res.changedFiles.length} 个外部文件更新，已自动刷新`);
        }
      } catch {
        // Ignore transient disk lock while external editor writes
      } finally {
        scanning = false;
      }
    }
    const onFocus = () => void checkExternal();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [notify]);
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let active = true;
    const id = window.setTimeout(() => {
      void checkForAppUpdate().then((outcome) => {
        if (active && outcome.status === 'available') {
          setAvailableUpdate(outcome.update);
        }
      });
    }, 2500);
    return () => {
      active = false;
      window.clearTimeout(id);
    };
  }, []);
  useEffect(() => {
    if (vault.webdav !== initial.webdav || vault.webdav.autoSyncOnOpen) void sync();
  }, [initial.webdav, vault.webdav, sync]);
  useEffect(() => {
    if (
      !vault.webdav.autoPushOnEdit ||
      !vault.webdav.enabled ||
      (vault.cards === initial.cards && vault.boards === initial.boards)
    )
      return;
    const id = setTimeout(() => void sync(), 1100);
    return () => clearTimeout(id);
  }, [vault.cards, vault.boards, vault.webdav, initial, sync]);
  useEffect(() => {
    if (vault === initial) return;
    let valid = true;
    void vaultService.saveSnapshot(vault).then(
      () => {
        if (valid) setStorageError(false);
      },
      () => {
        if (valid) setStorageError(true);
      },
    );
    return () => {
      valid = false;
    };
  }, [vault, initial]);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
  }, [dark]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!document.querySelector('[data-dirty="true"]') || confirm('放弃未保存的内容并打开搜索？'))
          open({ kind: 'search' });
      } else if (!page && e.key === 'Escape') setEdit(false);
    }
    function preventLoss(e: BeforeUnloadEvent) {
      if (storageError || document.querySelector('[data-dirty="true"]')) e.preventDefault();
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', preventLoss);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', preventLoss);
    };
  }, [page, storageError]);
  const recordFileAccess = useCallback((cardId: string, fileId: string) => {
    const accessedAt = now();
    change((s) => ({
      ...s,
      cards: s.cards.map((c) =>
        c.id === cardId && c.type === 'fileVault'
          ? {
              ...c,
              data: {
                ...c.data,
                files: c.data.files.map((f) =>
                  f.id === fileId
                    ? { ...f, openCount: (f.openCount ?? 0) + 1, lastOpenedAt: accessedAt }
                    : f,
                ),
              },
            }
          : c,
      ),
    }));
  }, []);

  const openFile = useCallback(
    (cardId: string, fileId: string, from: Page | null = null) => {
      recordFileAccess(cardId, fileId);
      open({ kind: 'detail', id: cardId, item: fileId, from });
    },
    [recordFileAccess],
  );

  const canvas = <BoardCanvas board={board} edit={edit} setEdit={setEdit} />;
  return (
    <VaultContext.Provider
      value={{
        vault,
        change,
        open,
        recordFileAccess,
        openFile,
        availableUpdate,
        setAvailableUpdate,
        notify,
        dark,
        mobile,
        save: (card) =>
          change((s) => ({
            ...s,
            cards: s.cards.map((c) => (c.id === card.id ? { ...card, updatedAt: now() } : c)),
          })),
      }}
    >
      <div
        className={cn(
          'app',
          narrow && 'narrow',
          preview && !narrow && 'preview',
          preview && !narrow && page?.kind === 'card' && 'phone-editor',
        )}
      >
        <Header narrow={narrow} busy={busy} sync={() => void sync(true)} />
        {storageError && (
          <div className="error-banner">浏览器空间不足或不可写，当前更改尚未持久保存。</div>
        )}
        <main className="shell">
          <div className="nav-row line">
            <Tabs compact={narrow} />
            {!narrow && (
              <div className="segment viewport">
                <button className={!preview ? 'active' : ''} onClick={() => setPreview(false)}>
                  <Monitor />
                  桌面端 <span>12 列</span>
                </button>
                <button className={preview ? 'active' : ''} onClick={() => setPreview(true)}>
                  <Smartphone />
                  手机端预览
                </button>
              </div>
            )}
          </div>
          {preview && !narrow ? <Phone>{canvas}</Phone> : canvas}
        </main>
        {page && (
          <Suspense fallback={<div className="toast">正在加载编辑器…</div>}>
            <Dialogs page={page} />
          </Suspense>
        )}
        <Toast message={toast} />
      </div>
    </VaultContext.Provider>
  );
}

export default function App() {
  const [vault, setVault] = useState<VaultSnapshot>();
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [error, setError] = useState<string>('');
  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const state = await vaultService.getBootstrapState();
        if (!active) return;
        if (state.needsFolderSelection) {
          setBootstrap(state);
          return;
        }
        const loaded = await vaultService.loadSnapshot();
        if (active) setVault(loaded);
      } catch (e) {
        if (active) setError(e instanceof Error ? e.message : String(e));
      }
    }
    void boot();
    return () => {
      active = false;
    };
  }, []);
  if (bootstrap && !vault) {
    return (
      <Onboarding
        bootstrap={bootstrap}
        onReady={(next) => {
          setBootstrap(null);
          setVault(next);
        }}
      />
    );
  }
  if (!vault)
    return (
      <div className="empty">
        <LayoutDashboard />
        {error ? `仓库读取失败：${error}` : '正在打开工作台…'}
      </div>
    );
  return <Workspace initial={vault} />;
}
