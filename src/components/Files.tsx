import { useVaultDeletion } from '@/lib/vaultDeletion';
import { useRef, useState } from 'react';
import { Check, CheckCircle2, CloudDownload, FileUp, Pin, Star, Trash2, UploadCloud } from 'lucide-react';
import {
  classifyFileByExtension,
  filterVaultFiles,
  formatBytes,
  getCategoryLabel,
  getFileExtension,
  isEditableTextCategory,
  sortVaultFiles,
} from '@/lib/fileUtils';
import { createId } from '@/lib/utils';
import { vaultService } from '@/services/mockVaultService';
import type { FileVaultBentoCard, VaultFileItem } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { accentStyle, Empty, IconButton, now, useVault } from './shared';

function readDataUrl(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

async function ingest(file: File, folder: string): Promise<VaultFileItem> {
  const category = classifyFileByExtension(file.name);
  const item: VaultFileItem = {
    id: createId('file'),
    name: file.name,
    relativePath: folder + '/' + file.name,
    extension: getFileExtension(file.name),
    category,
    mimeType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
    note: '',
    tags: [],
    updatedAt: now(),
    pinnedOffline: false,
    pinnedTop: false,
    openCount: 0,
    // Locally imported files always exist on disk; threshold only governs lazy downloads on other devices.
    syncState: 'synced',
  };
  if (isEditableTextCategory(category)) item.textContent = await file.text();
  else if (['word', 'excel', 'binary'].includes(category))
    item.binaryBase64 = (await readDataUrl(file)).split(',')[1];
  else item.previewDataUrl = await readDataUrl(file);
  return item;
}

export function useUpload(card?: FileVaultBentoCard) {
  const { change, notify, platform } = useVault();
  const picker = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  async function importNative() {
    if (!card || busy || !vaultService.importLocalFiles) return;
    setBusy(true);
    try {
      const existingNames = card.data.files.map((f) => f.name);
      const batch = await vaultService.importLocalFiles(card.data.folderPath, existingNames);
      if (!batch) return;
      if (batch.length) {
        change((s) => ({
          ...s,
          cards: s.cards.map((c) =>
            c.id === card.id && c.type === 'fileVault'
              ? { ...c, updatedAt: now(), data: { ...c.data, files: [...batch, ...c.data.files] } }
              : c,
          ),
        }));
        notify(`已归档 ${batch.length} 个文件`);
      } else {
        notify('所选文件均已存在于当前文件库（已跳过同名文件）');
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      notify(detail ? `归档文件失败：${detail}` : '归档文件失败，请检查文件权限或磁盘空间');
    } finally {
      setBusy(false);
    }
  }
  async function importFiles(list: FileList | null) {
    if (!card || !list?.length || busy) return;
    const files = Array.from(list);
    setBusy(true);
    try {
      const batch: VaultFileItem[] = [];
      const names = new Set(card.data.files.map((f) => f.name.toLowerCase()));
      for (const f of files) {
        if (names.has(f.name.toLowerCase())) continue;
        batch.push(await ingest(f, card.data.folderPath));
        names.add(f.name.toLowerCase());
      }
      if (batch.length)
        change((s) => ({
          ...s,
          cards: s.cards.map((c) =>
            c.id === card.id && c.type === 'fileVault'
              ? { ...c, updatedAt: now(), data: { ...c.data, files: [...batch, ...c.data.files] } }
              : c,
          ),
        }));
      notify(
        '已归档 ' +
          batch.length +
          ' 个文件' +
          (batch.length < files.length
            ? '，跳过 ' + (files.length - batch.length) + ' 个同名文件'
            : ''),
      );
    } catch (err) {
      const detail = err instanceof Error ? err.message : '';
      notify(detail ? `读取文件失败：${detail}` : '读取文件失败，请检查文件权限或磁盘空间');
    } finally {
      setBusy(false);
    }
  }
  return {
    pick: () => {
      if (vaultService.importLocalFiles && platform !== 'android') {
        void importNative();
      } else {
        picker.current?.click();
      }
    },
    input: card && (
      <input
        hidden
        ref={picker}
        multiple
        type="file"
        onChange={(e) => {
          void importFiles(e.target.files);
          e.target.value = '';
        }}
      />
    ),
    overlay: (dragging || busy) && (
      <div className="dropzone">
        <FileUp />
        {busy ? '正在读取…' : '松开以归档文件'}
      </div>
    ),
    drop: card
      ? {
          onDragOver: (e: React.DragEvent) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setDragging(true);
            }
          },
          onDragLeave: (e: React.DragEvent) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          },
          onDrop: (e: React.DragEvent) => {
            e.preventDefault();
            setDragging(false);
            void importFiles(e.dataTransfer.files);
          },
        }
      : undefined,
  };
}

export function FileBadge({ file }: { file: VaultFileItem }) {
  const ext = file.extension;
  const color =
    ext === 'json'
      ? 'amber'
      : file.category === 'image'
        ? 'rose'
        : file.category === 'csv' || file.category === 'excel'
          ? 'emerald'
          : ext === 'yaml' || ext === 'yml'
            ? 'indigo'
            : 'sky';
  return (
    <span className="file-icon" style={accentStyle(color)}>
      <svg viewBox="0 0 36 42" fill="none">
        <path
          d="M5 1h16l11 11v24a5 5 0 0 1-5 5H5a4 4 0 0 1-4-4V5a4 4 0 0 1 4-4Z"
          fill="currentColor"
          opacity=".13"
        />
        <path d="M21 1v7a4 4 0 0 0 4 4h7" fill="currentColor" opacity=".45" />
      </svg>
      <b>{(ext || 'file').slice(0, 5).toUpperCase()}</b>
    </span>
  );
}

export function FileList({
  card,
  pick,
  detail = false,
  query = '',
  tag,
  from = null,
}: {
  card: FileVaultBentoCard;
  pick: () => void;
  detail?: boolean;
  query?: string;
  tag?: string;
  from?: Page | null;
}) {
  const { openFile, save, notify } = useVault();
  const remove = useVaultDeletion();
  const sorted = sortVaultFiles(card.data.files, card.data.sortMode ?? 'frequent');
  const filtered = filterVaultFiles(sorted, query).filter((f) => !tag || f.tags.includes(tag));

  function togglePinTop(e: React.MouseEvent, file: VaultFileItem) {
    e.stopPropagation();
    const nextPinned = !file.pinnedTop;
    save({
      ...card,
      data: {
        ...card.data,
        files: card.data.files.map((item) =>
          item.id === file.id ? { ...item, pinnedTop: nextPinned } : item,
        ),
      },
    });
    notify(nextPinned ? `已将「${file.name}」置顶到最前` : `已取消置顶「${file.name}」`);
  }

  return (
    <div className={'file-list ' + (detail ? 'all-files' : '')}>
      {filtered.map((f) => {
        const remote = f.syncState === 'remote-only';
        const state = remote ? '仅云端索引 · 点击下载' : f.pinnedOffline ? '离线常驻' : '已离线缓存';
        const opens = f.openCount ?? 0;
        return (
          <div key={f.id} className="file-row-wrap">
            <button
              className="file-row"
              title={[
                f.relativePath,
                getCategoryLabel(f.category),
                f.note,
                opens > 0 ? `已打开 ${opens} 次` : '尚未打开',
                ...f.tags,
                state,
              ]
                .filter(Boolean)
                .join(' · ')}
              onClick={() => openFile(card.id, f.id, from)}
            >
              <FileBadge file={f} />
              <span className="truncate">
                <b className="file-name-line">
                  <span className="truncate">{f.name}</span>
                  {f.pinnedTop && (
                    <span className="pin-badge" title="已置顶在列表最前">
                      <Pin size={11} />
                      置顶
                    </span>
                  )}
                </b>
                <small className="truncate">{f.note || getCategoryLabel(f.category)}</small>
              </span>
              {opens > 0 && (
                <span className="freq-pill" title={`累计打开/复制 ${opens} 次`}>
                  {opens}次
                </span>
              )}
              <span className="file-tags">
                {detail && <span>{getCategoryLabel(f.category)}</span>}
                {f.tags.slice(0, detail ? 10 : 1).map((t) => (
                  <span key={t}>{t}</span>
                ))}
              </span>
              <span className="file-size">{formatBytes(f.sizeBytes)}</span>
              <span
                title={state}
                className={'file-state ' + (remote ? 'remote' : f.pinnedOffline ? 'pinned' : '')}
                aria-label={state}
              >
                {remote ? (
                  <CloudDownload size={17} />
                ) : f.pinnedOffline ? (
                  <Star size={16} fill="currentColor" />
                ) : detail ? (
                  <CheckCircle2 size={16} />
                ) : (
                  <Check size={15} />
                )}
                {(detail || remote) && <small>{state}</small>}
              </span>
            </button>
            {detail && (
              <IconButton
                title={f.pinnedTop ? '取消置顶最前' : '置顶到最前'}
                className={f.pinnedTop ? 'chosen pin-action' : 'pin-action'}
                onClick={(e) => togglePinTop(e, f)}
              >
                <Pin size={15} />
              </IconButton>
            )}
            <IconButton
              className="danger row-delete"
              title="删除文件"
              onClick={(e) => {
                e.stopPropagation();
                void remove({ kind: 'fileVault', cardId: card.id, itemId: f.id, label: f.name });
              }}
            >
              <Trash2 size={15} />
            </IconButton>
          </div>
        );
      })}
      {!card.data.files.length ? (
        <Empty action={pick} label="选择文件">
          <UploadCloud />
          拖入文件以归档
        </Empty>
      ) : !filtered.length ? (
        <Empty>没有匹配当前筛选条件的文件</Empty>
      ) : (
        !detail &&
        !query &&
        card.desktopLayout.h >= 4 &&
        card.data.files.length <= 3 && (
          <button className="drop-hint" onClick={pick}>
            <UploadCloud size={17} />
            拖入文件，或点击上传
          </button>
        )
      )}
    </div>
  );
}
