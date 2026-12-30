import { useVaultDeletion } from '@/lib/vaultDeletion';
import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  CloudDownload,
  Code2,
  Download,
  ExternalLink,
  FileQuestion,
  Minus,
  Pin,
  Plus,
  Star,
  Table,
  Trash2,
  Upload,
} from 'lucide-react';
import { load, JSON_SCHEMA } from 'js-yaml';
import Papa from 'papaparse';
import {
  findGuidesLinkingFile,
  flattenObjectToRows,
  formatBytes,
  getCategoryLabel,
  isEditableTextCategory,
  parseIniLikeConfig,
} from '@/lib/fileUtils';
import type { FileVaultBentoCard, VaultFileItem } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { vaultService } from '@/services/mockVaultService';
import { CopyButton, Empty, Filter, FullWorkspace, IconButton, now, TagField, useVault } from './shared';
import { FileBadge, FileList, useUpload } from './Files';

const CodeView = lazy(() => import('./CodeView'));

function DataTable({ data, onCopied }: { data: string[][]; onCopied?: () => void }) {
  const [filter, setFilter] = useState('');
  const [count, setCount] = useState(100);
  const [head, ...rows] = data;
  const matches = rows.filter(
    (r) => !filter || r.some((cell) => String(cell).toLowerCase().includes(filter.toLowerCase())),
  );
  return (
    <div className="stack fill-pane">
      <div className="line">
        <Filter value={filter} onChange={setFilter} placeholder="筛选表格内容" />
        <small>{matches.length} 行</small>
      </div>
      <div className="parsed">
        <table>
          <thead>
            <tr>
              {head?.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matches.slice(0, count).map((r, i) => (
              <tr key={i}>
                {r.map((v, j) => (
                  <td key={j}>
                    <CopyButton value={String(v)} onCopied={onCopied}>
                      <span className="mono">{v || '—'}</span>
                    </CopyButton>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        {matches.length > count && (
          <button className="btn" onClick={() => setCount(count + 100)}>
            加载更多
          </button>
        )}
      </div>
    </div>
  );
}

function Structured({
  text,
  ext,
  onCopied,
}: {
  text: string;
  ext: string;
  onCopied?: () => void;
}) {
  const result = useMemo(() => {
    try {
      if (ext === 'csv') return Papa.parse<string[]>(text, { skipEmptyLines: true }).data;
      if (['json', 'yaml', 'yml'].includes(ext)) {
        const value = ext === 'json' ? JSON.parse(text) : load(text, { schema: JSON_SCHEMA });
        return [
          ['参数路径', '值', '类型'],
          ...flattenObjectToRows(value).map((r) => [r.path, r.value, r.type]),
        ];
      }
      return [
        ['分组', '参数', '值'],
        ...parseIniLikeConfig(text).map((r) => [r.section, r.key, r.value]),
      ];
    } catch {
      return null;
    }
  }, [text, ext]);
  return result ? (
    <DataTable data={result} onCopied={onCopied} />
  ) : (
    <Empty>无法解析参数，请切换到源码检查格式。</Empty>
  );
}

function Office({ file, onCopied }: { file: VaultFileItem; onCopied?: () => void }) {
  const [html, setHtml] = useState<string>();
  const [sheets, setSheets] = useState<{ name: string; rows: string[][] }[]>();
  const [tab, setTab] = useState(0);
  const [error, setError] = useState(false);
  useEffect(() => {
    let cancelled = false;
    async function read() {
      try {
        const bytes = Uint8Array.from(atob(file.binaryBase64!), (c) => c.charCodeAt(0));
        if (file.category === 'word') {
          const mammoth = await import('mammoth');
          const parsed = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
          if (!cancelled) setHtml(parsed.value);
        } else {
          const XLSX = await import('xlsx');
          const book = XLSX.read(bytes, { type: 'array' });
          const list = book.SheetNames.map((name) => ({
            name,
            rows: XLSX.utils.sheet_to_json<string[]>(book.Sheets[name], {
              header: 1,
              defval: '',
              raw: false,
            }),
          }));
          if (!list.length) throw new Error();
          if (!cancelled) setSheets(list);
        }
      } catch {
        if (!cancelled) setError(true);
      }
    }
    void read();
    return () => {
      cancelled = true;
    };
  }, [file.binaryBase64, file.category]);
  if (error) return <Empty>无法预览此文档，请下载后使用本机软件打开。</Empty>;
  if (html !== undefined)
    return (
      <iframe
        title={file.name}
        sandbox=""
        className="document"
        srcDoc={
          '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src data:; style-src &#39;unsafe-inline&#39;"><style>body{font:16px/1.65 system-ui;padding:16px}img{max-width:100%}table{border-collapse:collapse}td{border:1px solid #ccd;padding:5px}</style>' +
          html
        }
      />
    );
  if (!sheets) return <Empty>正在解析文档…</Empty>;
  return (
    <div className="stack fill-pane">
      <div className="scroll-row filters">
        {sheets.map((s, i) => (
          <button className={i === tab ? 'chosen' : ''} key={s.name} onClick={() => setTab(i)}>
            {s.name}
          </button>
        ))}
      </div>
      <DataTable key={tab} data={sheets[tab].rows} onCopied={onCopied} />
    </div>
  );
}

function Preview({ file, onCopied }: { file: VaultFileItem; onCopied?: () => void }) {
  const [zoom, setZoom] = useState(100);
  const src = file.previewDataUrl;
  if (file.binaryBase64 && (file.category === 'excel' || file.extension === 'docx'))
    return <Office file={file} onCopied={onCopied} />;
  if (src) {
    switch (file.category) {
      case 'image':
        return (
          <div className="image-view">
            <div className="line">
              <IconButton title="缩小" onClick={() => setZoom(Math.max(25, zoom - 25))}>
                <Minus />
              </IconButton>
              <button onClick={() => setZoom(100)}>{zoom}%</button>
              <IconButton title="放大" onClick={() => setZoom(Math.min(400, zoom + 25))}>
                <Plus />
              </IconButton>
            </div>
            <div>
              <img alt={file.name} style={{ width: zoom + '%' }} src={src} />
            </div>
          </div>
        );
      case 'pdf':
        return <iframe className="document" title={file.name} src={src} />;
      case 'audio':
        return <audio controls src={src} />;
      case 'video':
        return <video controls src={src} />;
    }
  }
  return (
    <Empty>
      <FileQuestion />
      {file.binaryBase64 !== undefined
        ? '此格式请下载后使用本机软件打开。'
        : '演示条目仅含文件信息，未附原始文件。'}
    </Empty>
  );
}

function download(file: VaultFileItem) {
  const link = document.createElement('a');
  link.download = file.name;
  if (file.previewDataUrl) link.href = file.previewDataUrl;
  else {
    const part =
      file.textContent ?? Uint8Array.from(atob(file.binaryBase64 ?? ''), (c) => c.charCodeAt(0));
    link.href = URL.createObjectURL(new Blob([part], { type: file.mimeType }));
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  link.click();
}

function Viewer({
  card,
  file,
  from = null,
}: {
  card: FileVaultBentoCard;
  file: VaultFileItem;
  from?: Page | null;
}) {
  const { vault, save, open, notify, recordFileAccess, confirm } = useVault();
  const remove = useVaultDeletion();
  const [baseline, setBaseline] = useState(file);
  const [draft, setDraft] = useState(file);
  const [table, setTable] = useState(file.category === 'csv');
  const [busy, setBusy] = useState(false);

  // Sync frequency counters from vault state without resetting unsaved edits
  const openCount = file.openCount ?? 0;

  // Compare user draft strictly against opening/saved `baseline`, NEVER against newly arriving external `file`
  const dirty =
    draft.textContent !== baseline.textContent ||
    draft.note !== baseline.note ||
    draft.pinnedOffline !== baseline.pinnedOffline ||
    !!draft.pinnedTop !== !!baseline.pinnedTop ||
    draft.tags.join(',') !== baseline.tags.join(',');

  // Follow external disk / sync refreshes cleanly when user has no unsaved local edits
  useEffect(() => {
    const incomingChanged =
      file.textContent !== baseline.textContent ||
      file.note !== baseline.note ||
      file.sizeBytes !== baseline.sizeBytes ||
      file.syncState !== baseline.syncState ||
      file.pinnedOffline !== baseline.pinnedOffline ||
      !!file.pinnedTop !== !!baseline.pinnedTop ||
      file.tags.join(',') !== baseline.tags.join(',');
    if (!incomingChanged) return;
    if (!dirty) {
      setBaseline(file);
      setDraft(file);
    } else if (file.textContent !== baseline.textContent) {
      notify('检测到该文件在磁盘上已被外部更新，请先保存或返回后重新打开');
    }
  }, [
    dirty,
    baseline,
    file,
    notify,
  ]);

  const remote = file.syncState === 'remote-only';
  const editable = isEditableTextCategory(file.category);
  const textLoaded = typeof draft.textContent === 'string';
  const canParse =
    file.category === 'csv' ||
    (file.category === 'config' && !['jsonc', 'toml'].includes(file.extension));
  const text = textLoaded ? (draft.textContent as string) : '';
  const hasData =
    Boolean(draft.previewDataUrl) ||
    typeof draft.binaryBase64 === 'string' ||
    typeof draft.textContent === 'string';

  const backrefs = useMemo(
    () => findGuidesLinkingFile(vault, card.id, file.id),
    [vault, card.id, file.id],
  );

  const backLabel = useMemo(() => {
    if (!from) return '返回看板';
    if (from.kind === 'expand') return `返回「${card.title}」`;
    if (from.kind === 'detail') {
      const originCard = vault.cards.find((c) => c.id === from.id);
      if (originCard?.type === 'guide') {
        const originGuide = originCard.data.guides.find((g) => g.id === from.item);
        return originGuide ? `返回笔记「${originGuide.title}」` : `返回「${originCard.title}」`;
      }
      if (originCard) return `返回「${originCard.title}」`;
    }
    return '返回';
  }, [from, card.title, vault.cards]);

  function patch(changes: Partial<VaultFileItem>) {
    setDraft((v) => ({ ...v, ...changes }));
  }

  function commit(next: VaultFileItem) {
    save({
      ...card,
      data: {
        ...card.data,
        files: card.data.files.map((f) =>
          f.id === file.id
            ? {
                ...next,
                openCount: f.openCount ?? next.openCount,
                lastOpenedAt: f.lastOpenedAt ?? next.lastOpenedAt,
              }
            : f,
        ),
      },
    });
    setBaseline(next);
    setDraft(next);
  }

  function submit() {
    const changed = textLoaded && draft.textContent !== baseline.textContent;
    commit({
      ...draft,
      updatedAt: now(),
      ...(changed ? { sizeBytes: new Blob([text]).size, syncState: 'local-modified' as const } : {}),
    });
    notify('文件修改已保存');
  }

  async function cache(pin = false) {
    if (!vault.webdav.enabled) {
      notify('WebDAV 已暂停，请启用并完成同步后再下载');
      return;
    }
    setBusy(true);
    try {
      const result = await vaultService.downloadRemoteFile(draft);
      commit({ ...result, pinnedOffline: pin || draft.pinnedOffline });
      notify(pin ? '已固定离线常驻' : '已缓存至本地');
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      notify(detail ? `下载失败：${detail}` : '下载失败，请稍后重试');
    } finally {
      setBusy(false);
    }
  }

  async function back() {
    if (dirty) {
      const ok = await confirm({
        title: '放弃未保存的修改',
        message: '确定放弃未保存的修改？',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        tone: 'warning',
      });
      if (!ok) return;
    }
    open(from ?? null);
  }

  async function removeFile() {
    if (await remove({ kind: 'fileVault', cardId: card.id, itemId: file.id, label: file.name })) {
      open(from ?? { kind: 'expand', id: card.id });
    }
  }

  async function system() {
    try {
      recordFileAccess(card.id, file.id);
      notify((await vaultService.openWithSystemApp(file)).message);
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      notify(detail ? `无法打开本机软件：${detail}` : '无法打开本机软件');
    }
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && dirty && !busy) {
        e.preventDefault();
        submit();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  const handleCopied = () => recordFileAccess(card.id, file.id);

  return (
    <FullWorkspace
      title={file.name}
      subtitle={`${card.title} · ${file.relativePath}`}
      icon={card.icon}
      accent={card.accent}
      backLabel={backLabel}
      onBack={back}
      footer={
        <>
          <button className="btn danger" disabled={busy} onClick={removeFile}>
            <Trash2 size={15} />
            删除文件
          </button>
          <button className="btn" disabled={remote || !hasData} onClick={() => download(draft)}>
            <Download />
            下载
          </button>
          <button className="btn" disabled={remote} onClick={system}>
            <ExternalLink />
            用本机软件打开
          </button>
          <div className="spacer" />
          {dirty && <small>未保存 · Ctrl+S 保存</small>}
          <button className="btn primary" disabled={busy || !dirty} onClick={submit}>
            <Check />
            保存修改
          </button>
        </>
      }
    >
      <div className="viewer-focus-shell viewer" data-dirty={dirty}>
        <div className="line wrap viewer-meta-bar">
          <FileBadge file={file} />
          <div className="file-info">
            <code>{file.relativePath}</code>
            <small>
              {getCategoryLabel(file.category)} · {formatBytes(file.sizeBytes)} ·{' '}
              {remote ? '仅云端索引' : draft.pinnedOffline ? '离线常驻' : '已离线缓存'}
              {openCount > 0 ? ` · 已打开 ${openCount} 次` : ''}
            </small>
          </div>
          <div className="line wrap">
            <button
              className={'btn ' + (draft.pinnedTop ? 'chosen' : '')}
              disabled={busy}
              onClick={() => patch({ pinnedTop: !draft.pinnedTop })}
            >
              <Pin size={15} />
              {draft.pinnedTop ? '已置顶最前' : '置顶最前'}
            </button>
            <button
              className={'btn ' + (draft.pinnedOffline ? 'chosen' : '')}
              disabled={busy}
              onClick={() => (remote ? cache(true) : patch({ pinnedOffline: !draft.pinnedOffline }))}
            >
              <Star fill={draft.pinnedOffline ? 'currentColor' : 'none'} />
              {draft.pinnedOffline ? '已固定离线常驻' : '固定离线常驻'}
            </button>
          </div>
        </div>

        {backrefs.length > 0 && (
          <div className="linked-files-bar">
            <span className="linked-files-label">
              <BookOpen size={14} />
              关联笔记
            </span>
            <div className="linked-files-chips">
              {backrefs.map((ref) => (
                <button
                  key={`${ref.cardId}:${ref.guide.id}`}
                  type="button"
                  className="linked-file-chip linked-backref-btn"
                  title={`跳转到「${ref.boardName} · ${ref.cardTitle}」`}
                  onClick={async () => {
                    if (dirty) {
                      const ok = await confirm({
                        title: '放弃未保存的修改',
                        message: '当前文件有未保存的修改，确定放弃并跳转到笔记？',
                        confirmLabel: '放弃并跳转',
                        cancelLabel: '继续编辑',
                        tone: 'warning',
                      });
                      if (!ok) return;
                    }
                    open({
                      kind: 'detail',
                      id: ref.cardId,
                      item: ref.guide.id,
                      from: null,
                    });
                  }}
                >
                  <span className="truncate">{ref.guide.title}</span>
                  <small className="linked-origin">{ref.boardName}</small>
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="viewer-main-pane">
          {remote ? (
            <div className="panel empty">
              <CloudDownload size={32} />
              <b>仅云端索引 · {formatBytes(file.sizeBytes)}</b>
              <span>此文件超过按需同步阈值，下载缓存后即可离线使用。</span>
              {busy ? (
                <progress />
              ) : (
                <button className="btn primary" disabled={!vault.webdav.enabled} onClick={() => cache()}>
                  {vault.webdav.enabled ? '按需从 WebDAV 下载缓存' : '请先启用 WebDAV 同步'}
                </button>
              )}
            </div>
          ) : editable && !textLoaded ? (
            <div className="panel empty">
              <Code2 size={32} />
              <b>大文本文件已保护（{formatBytes(file.sizeBytes)}）</b>
              <span>
                该文件超过 5 MB 内联编辑上限，为防止意外截断覆盖，已禁用内联编辑。请直接用本机软件查看或编辑，保存后应用会自动同步变动。
              </span>
              <button className="btn primary" onClick={system}>
                <ExternalLink size={16} />
                用本机软件打开
              </button>
            </div>
          ) : editable ? (
            <div className="viewer-code-stack">
              <div className="line wrap viewer-code-bar">
                {canParse && (
                  <div className="segment">
                    <button className={!table ? 'active' : ''} onClick={() => setTable(false)}>
                      <Code2 />
                      源码编辑
                    </button>
                    <button className={table ? 'active' : ''} onClick={() => setTable(true)}>
                      <Table />
                      {file.category === 'csv' ? 'CSV 表格' : '结构化参数'}
                    </button>
                  </div>
                )}
                <div className="spacer" />
                <CopyButton value={text} className="btn" onCopied={handleCopied}>
                  一键复制
                </CopyButton>
              </div>
              {table ? (
                <Structured text={text} ext={file.extension} onCopied={handleCopied} />
              ) : (
                <Suspense fallback={<Empty>正在加载代码编辑器…</Empty>}>
                  <CodeView
                    extension={file.extension}
                    value={text}
                    update={(textContent) => patch({ textContent })}
                  />
                </Suspense>
              )}
            </div>
          ) : (
            <Preview file={file} onCopied={handleCopied} />
          )}
        </div>

        <div className="fields viewer-bottom-fields">
          <label>
            文件备注
            <input
              disabled={busy}
              value={draft.note}
              onChange={(e) => patch({ note: e.target.value })}
            />
          </label>
          <label>
            标签
            <TagField value={draft.tags} onChange={(tags) => patch({ tags })} />
          </label>
        </div>
      </div>
    </FullWorkspace>
  );
}

export default function FileViewer({
  card,
  item,
  from = null,
}: {
  card: FileVaultBentoCard;
  item?: string;
  from?: Page | null;
}) {
  const { open } = useVault();
  const upload = useUpload(card);
  const file = card.data.files.find((f) => f.id === item);
  if (file) return <Viewer key={file.id} file={file} card={card} from={from} />;
  return (
    <FullWorkspace
      title={card.title}
      subtitle={`${card.data.folderPath}/`}
      icon={card.icon}
      accent={card.accent}
      backLabel="返回看板"
      onBack={() => open(from ?? null)}
      extra={
        <button className="btn primary" onClick={upload.pick}>
          <Upload />
          上传文件
        </button>
      }
    >
      <div className="expanded-shell stack relative" {...upload.drop}>
        {upload.input}
        {upload.overlay}
        <div className="expanded-panel">
          <FileList card={card} pick={upload.pick} detail from={{ kind: 'expand', id: card.id }} />
        </div>
      </div>
    </FullWorkspace>
  );
}
