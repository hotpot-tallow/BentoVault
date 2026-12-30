import { lazy, Suspense, useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDownToLine,
  Check,
  ChevronDown,
  Cloud,
  CloudOff,
  CloudAlert,
  FolderOpen,
  LayoutDashboard,
  Moon,
  Plus,
  RefreshCw,
  Search,
  Settings2,
  Settings as Gear,
  Sun,
  TriangleAlert,
} from 'lucide-react';
import { ConfirmController } from '@/lib/confirmController';
import { reorderBoards } from '@/lib/layout';
import { SnapshotSaveController } from '@/lib/persistenceCoordinator';
import { checkForAppUpdate, type AvailableUpdate } from '@/lib/updater';
import { cn, formatRelativeTime } from '@/lib/utils';
import { isTauriRuntime, vaultService } from '@/services/mockVaultService';
import type { Board, BootstrapState, VaultSnapshot } from '@/types/vault';
import { Grid } from '@/components/Grid';
import { ApplyTemplateDialog } from '@/components/BoardTemplatePicker';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { BoardEditor, CardEditor } from '@/components/Organize';
import { Onboarding } from '@/components/Onboarding';
import { UpdateModal } from '@/components/UpdateModal';
import { Conflicts, SearchPalette, Settings } from '@/components/VaultTools';
import { SheetEditor } from '@/components/Sheet';
import { ShortcutEditor } from '@/components/Shortcuts';
import { Icon, IconButton, now } from '@/components/shared';
import { type ConfirmOptions, type Page, useVault, VaultContext } from '@/lib/vaultContext';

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
    case 'applyTemplate':
      return <ApplyTemplateDialog boardId={page.id} />;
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
                      : kind === 'idle'
                        ? '待同步'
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
  const navRef = useRef<HTMLElement>(null);
  const tabRefs = useRef(new Map<string, HTMLButtonElement>());
  const suppressClickRef = useRef(false);
  const active = useRef<HTMLButtonElement>(null);
  const [drag, setDrag] = useState<{ id: string; boards: Board[] } | null>(null);

  const ordered = [...vault.boards].sort((a, b) => a.order - b.order);
  const displayed = drag ? drag.boards : ordered;

  useEffect(() => {
    if (!drag) {
      active.current?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }, [vault.activeBoardId, drag]);

  function commitOrder(boardId: string, toIndex: number) {
    change((s) => {
      const next = reorderBoards(s.boards, boardId, toIndex);
      return next === s.boards ? s : { ...s, boards: next };
    });
  }

  function startTabDrag(e: ReactPointerEvent<HTMLButtonElement>, board: Board) {
    if (e.button !== 0 || !e.isPrimary || ordered.length <= 1) return;
    const nav = navRef.current;
    if (!nav) return;

    const navEl = nav;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const isTouch = e.pointerType === 'touch';
    const fromIndex = ordered.findIndex((b) => b.id === board.id);
    if (fromIndex < 0) return;

    let activeDrag = false;
    let latestTargetIndex = fromIndex;
    let initialScrollLeft = navEl.scrollLeft;
    let draggedInitialMidX = 0;
    let otherMidXs: number[] = [];
    let touchTimer: number | undefined;

    function beginDrag() {
      if (activeDrag) return;
      const host = navRef.current;
      if (!host) return;
      const navRect = host.getBoundingClientRect();
      initialScrollLeft = host.scrollLeft;

      const mids: number[] = [];
      for (const item of ordered) {
        const el = tabRefs.current.get(item.id);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        const mid = r.left - navRect.left + initialScrollLeft + r.width / 2;
        if (item.id === board.id) {
          draggedInitialMidX = mid;
        } else {
          mids.push(mid);
        }
      }
      otherMidXs = mids.sort((a, b) => a - b);
      activeDrag = true;
      try {
        host.setPointerCapture(pointerId);
      } catch {
        // Ignore if pointer already released
      }
      setDrag({ id: board.id, boards: ordered });
    }

    if (isTouch) {
      touchTimer = window.setTimeout(() => {
        beginDrag();
      }, 220);
    }

    function cleanup() {
      if (touchTimer !== undefined) {
        window.clearTimeout(touchTimer);
        touchTimer = undefined;
      }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onEnd);
      window.removeEventListener('pointercancel', onEnd);
      navEl.removeEventListener('lostpointercapture', onEnd);
    }

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;

      if (!activeDrag) {
        if (isTouch) {
          if (Math.hypot(dx, dy) > 8) {
            cleanup();
          }
          return;
        }
        if (Math.abs(dy) > 24 && Math.abs(dx) < 6) {
          cleanup();
          return;
        }
        if (Math.abs(dx) < 6) return;
        beginDrag();
      }

      const host = navRef.current;
      if (!host) return;
      const navRect = host.getBoundingClientRect();
      if (ev.clientX < navRect.left + 28) {
        host.scrollLeft -= 10;
      } else if (ev.clientX > navRect.right - 28) {
        host.scrollLeft += 10;
      }

      const currentCenterX = draggedInitialMidX + dx + (host.scrollLeft - initialScrollLeft);
      let nextIndex = 0;
      for (const mid of otherMidXs) {
        if (currentCenterX > mid) nextIndex += 1;
      }

      if (nextIndex !== latestTargetIndex) {
        latestTargetIndex = nextIndex;
        setDrag({ id: board.id, boards: reorderBoards(ordered, board.id, nextIndex) });
      }
    }

    function onEnd(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      cleanup();
      if (navEl.hasPointerCapture?.(pointerId)) {
        try {
          navEl.releasePointerCapture(pointerId);
        } catch {
          // Ignore already released capture
        }
      }
      if (!activeDrag) return;
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
      if (ev.type === 'pointerup' && latestTargetIndex !== fromIndex) {
        commitOrder(board.id, latestTargetIndex);
      }
      setDrag(null);
    }

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onEnd);
    window.addEventListener('pointercancel', onEnd);
    navEl.addEventListener('lostpointercapture', onEnd);
  }

  return (
    <nav
      ref={navRef}
      className={cn('scroll-row board-tabs', drag && 'dragging-tabs')}
      aria-label="看板"
    >
      {displayed.map((b, idx) => {
        const isCurrent = vault.activeBoardId === b.id;
        const isDragging = drag?.id === b.id;
        const hint =
          (b.description ? b.description + ' · ' : '') +
          (ordered.length > 1 ? '拖动可调整顺序 · 双击编辑看板' : '双击编辑看板');
        return (
          <button
            ref={(el) => {
              if (el) tabRefs.current.set(b.id, el);
              else tabRefs.current.delete(b.id);
              if (isCurrent) active.current = el;
            }}
            className={cn(isCurrent && 'current', isDragging && 'dragging-tab')}
            key={b.id}
            title={hint}
            onPointerDown={(e) => startTabDrag(e, b)}
            onClick={() => {
              if (suppressClickRef.current) return;
              change((s) => ({ ...s, activeBoardId: b.id }));
            }}
            onDoubleClick={() => {
              if (suppressClickRef.current) return;
              open({ kind: 'board', id: b.id });
            }}
            onKeyDown={(e) => {
              if (!e.altKey || ordered.length <= 1) return;
              if (e.key === 'ArrowLeft' && idx > 0) {
                e.preventDefault();
                commitOrder(b.id, idx - 1);
              } else if (e.key === 'ArrowRight' && idx < ordered.length - 1) {
                e.preventDefault();
                commitOrder(b.id, idx + 1);
              }
            }}
          >
            <Icon name={b.icon} size={16} />
            {b.name}
          </button>
        );
      })}
      <i className="divider" />
      <button title="新建看板" onClick={() => open({ kind: 'board' })}>
        <Plus size={16} />
        {!compact && '新建看板'}
      </button>
    </nav>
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
  const { mobile, open } = useVault();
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
    </>
  );
}

function Workspace({ initial, platform }: { initial: VaultSnapshot; platform: string }) {
  const [vault, setVaultRaw] = useState(initial);
  const [page, open] = useState<Page | null>(null);
  const [availableUpdate, setAvailableUpdate] = useState<AvailableUpdate | null>(null);
  const [edit, setEdit] = useState(false);
  const [busy, setBusy] = useState(false);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [deferredPullTick, setDeferredPullTick] = useState(0);
  const [toast, setToast] = useState('');
  const [confirmRequest, setConfirmRequest] = useState<ConfirmOptions | null>(null);
  const confirmControllerRef = useRef<ConfirmController | null>(null);
  if (!confirmControllerRef.current) {
    confirmControllerRef.current = new ConfirmController(setConfirmRequest);
  }
  const confirm = useCallback((options: ConfirmOptions) => {
    return confirmControllerRef.current!.request(options);
  }, []);
  const resolveConfirm = useCallback((accepted: boolean) => {
    confirmControllerRef.current!.resolve(accepted);
  }, []);
  useEffect(() => {
    return () => {
      confirmControllerRef.current?.dispose();
    };
  }, []);
  const lastSyncedWebdavRef = useRef(JSON.stringify(initial.webdav));
  const lastUserPushRevRef = useRef(0);
  const initialSyncDoneRef = useRef(false);
  const autoPushTimerRef = useRef<number | undefined>(undefined);
  const timer = useRef<number>(undefined);
  const notify = useCallback((message: string) => {
    clearTimeout(timer.current);
    setToast(message);
    timer.current = window.setTimeout(() => setToast(''), 3000);
  }, []);

  const controllerRef = useRef<SnapshotSaveController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = new SnapshotSaveController(
      initial,
      (snap) => vaultService.saveSnapshot(snap),
      (err) => setStorageError(err),
      vaultService.acknowledgeSnapshot
        ? (snap) => vaultService.acknowledgeSnapshot!(snap)
        : undefined,
    );
  }

  const change = useCallback((updater: (prev: VaultSnapshot) => VaultSnapshot) => {
    const ctrl = controllerRef.current!;
    const prev = ctrl.getLatestSnapshot();
    const next = updater(prev);
    if (next === prev) return false;
    ctrl.noteUserEdit(next);
    setVaultRaw(next);
    return true;
  }, []);

  const canAcceptExternalReload = useCallback(() => {
    const ctrl = controllerRef.current!;
    return ctrl.canAcceptExternalDiskReload() && !document.querySelector('[data-dirty="true"]');
  }, []);

  const captureExternalGuard = useCallback(() => {
    const ctrl = controllerRef.current!;
    if (!ctrl.canAcceptExternalDiskReload() || document.querySelector('[data-dirty="true"]')) {
      return null;
    }
    return { rev: ctrl.getRevision(), root: ctrl.getLatestSnapshot().vaultRootPath };
  }, []);

  const applyExternalSnapshot = useCallback(
    (next: VaultSnapshot, guard?: { rev: number; root: string }): boolean => {
      const ctrl = controllerRef.current!;
      const editorDirty = Boolean(document.querySelector('[data-dirty="true"]'));
      const ok = ctrl.acceptDiskSnapshot(next, {
        expectedRev: guard?.rev,
        expectedRoot: guard?.root,
        editorDirty,
      });
      if (!ok) return false;
      lastSyncedWebdavRef.current = JSON.stringify(next.webdav);
      setVaultRaw(next);
      return true;
    },
    [],
  );

  const syncId = useRef(0);
  const replaceVault = useCallback((next: VaultSnapshot) => {
    syncId.current += 1;
    clearTimeout(autoPushTimerRef.current);
    setBusy(false);
    const ctrl = controllerRef.current!;
    ctrl.resetForNewVault(next);
    lastSyncedWebdavRef.current = JSON.stringify(next.webdav);
    lastUserPushRevRef.current = 0;
    initialSyncDoneRef.current = true;
    setVaultRaw(next);
  }, []);

  const ensurePersistedBeforeUpdate = useCallback(async () => {
    const ctrl = controllerRef.current!;
    const editorDirty = Boolean(document.querySelector('[data-dirty="true"]'));
    return ctrl.flushBeforeExit(editorDirty);
  }, []);

  const narrow = useMedia('(max-width: 767px)');
  const systemDark = useMedia('(prefers-color-scheme: dark)');
  const dark = vault.theme === 'dark' || (vault.theme === 'system' && systemDark);
  const mobile = narrow;
  const board = vault.boards.find((b) => b.id === vault.activeBoardId) ?? vault.boards[0];

  const sync = useCallback(
    async (manual = false) => {
      const ctrl = controllerRef.current!;
      const current = ctrl.getLatestSnapshot();
      if (!current.webdav.enabled || !current.webdav.endpointUrl.trim()) {
        if (manual) {
          open({ kind: 'settings' });
          notify('当前为离线模式，请在设置中配置并启用 WebDAV 同步');
        }
        return;
      }
      if (ctrl.isSyncInFlight() || ctrl.hasDeferredRemotePull()) {
        if (manual && ctrl.hasDeferredRemotePull()) {
          notify('当前存在待合并的远端更新，请先保存或关闭编辑器后再同步');
        }
        return;
      }
      const id = ++syncId.current;
      setBusy(true);
      try {
        const { baseSnapshot, baseRev } = await ctrl.beginSync();
        if (id !== syncId.current) return;
        const res = await vaultService.syncAndReload(baseSnapshot);
        if (id !== syncId.current) {
          ctrl.abortSync();
          return;
        }
        const pulled = res.downloaded > 0 || res.deletedLocal > 0 || res.remoteOnlyIndexed > 0;
        const editorDirty = Boolean(document.querySelector('[data-dirty="true"]'));
        const { nextSnapshot, mergedConflictCards, deferred } = ctrl.endSync(
          pulled,
          baseSnapshot,
          baseRev,
          pulled ? { ...res.snapshot, syncStatus: res.status } : null,
          editorDirty,
        );
        if (deferred) {
          setDeferredPullTick((t) => t + 1);
          notify('同步已拉取远端更新，为保护当前编辑草稿暂缓刷新，保存或关闭编辑器后将自动合并');
        } else if (nextSnapshot) {
          lastSyncedWebdavRef.current = JSON.stringify(nextSnapshot.webdav);
          setVaultRaw(nextSnapshot);
          if (mergedConflictCards.length > 0) {
            notify('同步期间检测到同条目并行修改，已保留本地正文并将远端内容另存为冲突副本');
          } else if (ctrl.getRevision() > baseRev) {
            notify('同步期间的本地修改已与远端更新安全合并');
          }
        } else {
          // Upload-only sync (`pulled === false`): update syncStatus ONLY without advancing disk baseline!
          const withStatus = ctrl.updateSyncStatusOnly(res.status);
          setVaultRaw(withStatus);
        }
        if (manual) {
          const stats =
            res.uploaded + res.downloaded + res.deletedLocal + res.deletedRemote + res.remoteOnlyIndexed > 0
              ? `（上传 ${res.uploaded} · 下载 ${res.downloaded}${res.remoteOnlyIndexed ? ` · 云端大文件索引 ${res.remoteOnlyIndexed}` : ''}）`
              : '';
          notify(res.status.message + stats);
        }
      } catch (e) {
        ctrl.abortSync();
        if (id === syncId.current) {
          const detail = e instanceof Error ? e.message : String(e);
          const latestSnap = ctrl.getLatestSnapshot();
          setVaultRaw({
            ...latestSnap,
            syncStatus: { ...latestSnap.syncStatus, kind: 'error', message: detail || '同步失败' },
          });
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
      const ctrl = controllerRef.current!;
      if (scanning || !canAcceptExternalReload()) {
        return;
      }
      const baseRev = ctrl.getRevision();
      const baseRoot = ctrl.getLatestSnapshot().vaultRootPath;
      scanning = true;
      try {
        const res = await vaultService.scanExternalChanges(ctrl.getLatestSnapshot());
        if (
          res &&
          res.changedFiles.length > 0 &&
          applyExternalSnapshot(res.snapshot, { rev: baseRev, root: baseRoot })
        ) {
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
  }, [notify, canAcceptExternalReload, applyExternalSnapshot]);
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
    const key = JSON.stringify(vault.webdav);
    const webdavChanged = key !== lastSyncedWebdavRef.current;
    lastSyncedWebdavRef.current = key;
    if (!vault.webdav.enabled || !vault.webdav.endpointUrl.trim()) {
      initialSyncDoneRef.current = true;
      return;
    }
    if (!initialSyncDoneRef.current && vault.webdav.autoSyncOnOpen) {
      initialSyncDoneRef.current = true;
      void sync();
    } else if (webdavChanged) {
      initialSyncDoneRef.current = true;
      void sync();
    }
  }, [vault.webdav, sync]);
  useEffect(() => {
    const ctrl = controllerRef.current!;
    if (!vault.webdav.autoPushOnEdit || !vault.webdav.enabled || !vault.webdav.endpointUrl.trim()) {
      return;
    }
    const rev = ctrl.getRevision();
    if (rev === 0 || rev === lastUserPushRevRef.current) {
      return;
    }
    clearTimeout(autoPushTimerRef.current);
    autoPushTimerRef.current = window.setTimeout(() => {
      lastUserPushRevRef.current = rev;
      void sync();
    }, 1100);
    return () => clearTimeout(autoPushTimerRef.current);
  }, [vault.cards, vault.boards, vault.webdav, sync]);
  const retrySave = useCallback(async () => {
    const ctrl = controllerRef.current!;
    const ok = await ctrl.retryLatestSave();
    if (ok) {
      notify('本地仓库已重新保存');
    }
  }, [notify]);
  const tryFlushDeferredPull = useCallback(() => {
    const ctrl = controllerRef.current!;
    if (!ctrl.hasDeferredRemotePull()) return;
    if (document.querySelector('[data-dirty="true"]')) return;
    const { nextSnapshot, mergedConflictCards } = ctrl.applyDeferredRemotePull(false);
    if (nextSnapshot) {
      lastSyncedWebdavRef.current = JSON.stringify(nextSnapshot.webdav);
      setVaultRaw(nextSnapshot);
      notify(
        mergedConflictCards.length > 0
          ? '已应用暂缓的远端同步更新，并将冲突正文另存为副本'
          : '已自动合并应用刚才暂缓的远端同步更新',
      );
    }
  }, [notify]);

  useEffect(() => {
    tryFlushDeferredPull();
    const ctrl = controllerRef.current!;
    if (!ctrl.hasDeferredRemotePull()) return;
    const observer = new MutationObserver(() => {
      tryFlushDeferredPull();
    });
    observer.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-dirty'],
    });
    return () => observer.disconnect();
  }, [page, vault, deferredPullTick, tryFlushDeferredPull]);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    window.BentoVaultBars?.postMessage(dark ? 'dark' : 'light');
  }, [dark]);
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (document.querySelector('[data-modal-locked="true"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (!document.querySelector('[data-dirty="true"]')) {
          open({ kind: 'search' });
          return;
        }
        void confirm({
          title: '放弃未保存的修改',
          message: '当前有未保存的内容，确定放弃修改并打开搜索？',
          confirmLabel: '放弃并搜索',
          cancelLabel: '继续编辑',
          tone: 'warning',
        }).then((accepted) => {
          if (accepted) open({ kind: 'search' });
        });
      } else if (!page && e.key === 'Escape') setEdit(false);
    }
    function preventLoss(e: BeforeUnloadEvent) {
      const ctrl = controllerRef.current!;
      if (ctrl.hasUnsavedChangesOrError() || document.querySelector('[data-dirty="true"]')) {
        e.preventDefault();
      }
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('beforeunload', preventLoss);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('beforeunload', preventLoss);
    };
  }, [page, storageError, confirm]);
  const recordFileAccess = useCallback(
    (cardId: string, fileId: string) => {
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
    },
    [change],
  );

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
        applyExternalSnapshot,
        captureExternalGuard,
        replaceVault,
        canAcceptExternalReload,
        ensurePersistedBeforeUpdate,
        platform,
        open,
        confirm,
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
      <div className={cn('app', narrow && 'narrow')}>
        <Header narrow={narrow} busy={busy} sync={() => void sync(true)} />
        {storageError && (
          <div className="error-banner" role="alert">
            <span>
              {vaultService.mode === 'tauri-native'
                ? `本地仓库保存失败：${storageError}（请检查目录权限或是否被杀毒/同步盘占用）`
                : `浏览器空间不足或不可写：${storageError}，当前更改尚未持久保存。`}
            </span>
            <button type="button" className="error-banner-btn" onClick={() => void retrySave()}>
              重试保存
            </button>
          </div>
        )}
        <main className="shell">
          <div className="nav-row line">
            <Tabs compact={narrow} />
          </div>
          {canvas}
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
        </main>
        {page && (
          <Suspense fallback={<div className="toast">正在加载编辑器…</div>}>
            <Dialogs page={page} />
          </Suspense>
        )}
        {confirmRequest && (
          <ConfirmDialog request={confirmRequest} onResolve={resolveConfirm} />
        )}
        <Toast message={toast} />
      </div>
    </VaultContext.Provider>
  );
}

export default function App() {
  const [vault, setVault] = useState<VaultSnapshot>();
  const [bootstrap, setBootstrap] = useState<BootstrapState | null>(null);
  const [platform, setPlatform] = useState<string>('web');
  const [error, setError] = useState<string>('');
  useEffect(() => {
    let active = true;
    async function boot() {
      try {
        const state = await vaultService.getBootstrapState();
        if (!active) return;
        setPlatform(state.platform);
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
  return <Workspace initial={vault} platform={platform} />;
}
