import { useEffect, useMemo, useRef, useState } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import Link from '@tiptap/extension-link';
import Image from '@tiptap/extension-image';
import Placeholder from '@tiptap/extension-placeholder';
import Table from '@tiptap/extension-table';
import TableCell from '@tiptap/extension-table-cell';
import TableHeader from '@tiptap/extension-table-header';
import TableRow from '@tiptap/extension-table-row';
import TaskList from '@tiptap/extension-task-list';
import TaskItem from '@tiptap/extension-task-item';
import {
  Bold,
  Check,
  Code,
  FileCode2,
  Heading1,
  Heading2,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListChecks,
  ListOrdered,
  Paperclip,
  Plus,
  Quote,
  Redo,
  Table2,
  Trash2,
  Undo,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  collectAllVaultFiles,
  formatBytes,
  formatFileLinkHref,
  getCategoryLabel,
  parseFileLinkHref,
  type VaultFileCatalogEntry,
} from '@/lib/fileUtils';
import { createId } from '@/lib/utils';
import { richHtml, toMarkdown } from '@/lib/markdown';
import type { GuideBentoCard, GuideItem, LinkedFileRef } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { FileBadge } from './Files';
import { Empty, Filter, FullWorkspace, IconButton, Modal, now, TagField, useVault } from './shared';

function freshGuide(): GuideItem {
  const id = createId('guide');
  return {
    id,
    title: '',
    summary: '',
    tags: [],
    filePath: 'guides/' + id + '.md',
    markdown: '',
    linkedFiles: [],
    updatedAt: now(),
  };
}

function FileLinkPicker({
  mode,
  selected,
  onToggle,
  onInsert,
  onClose,
}: {
  mode: 'manage' | 'insert';
  selected: LinkedFileRef[];
  onToggle?: (ref: LinkedFileRef) => void;
  onInsert?: (entry: VaultFileCatalogEntry) => void;
  onClose: () => void;
}) {
  const { vault } = useVault();
  const [query, setQuery] = useState('');
  const catalog = useMemo(() => collectAllVaultFiles(vault), [vault]);

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = !q
      ? catalog
      : catalog.filter((entry) =>
          [
            entry.file.name,
            entry.file.note,
            entry.file.extension,
            getCategoryLabel(entry.file.category),
            entry.cardTitle,
            entry.boardName,
            ...entry.file.tags,
          ]
            .join(' ')
            .toLowerCase()
            .includes(q),
        );
    const map = new Map<string, { label: string; items: VaultFileCatalogEntry[] }>();
    for (const entry of filtered) {
      const key = `${entry.boardId}:${entry.cardId}`;
      const bucket = map.get(key) ?? {
        label: `${entry.boardName} · ${entry.cardTitle}`,
        items: [],
      };
      bucket.items.push(entry);
      map.set(key, bucket);
    }
    return Array.from(map.values());
  }, [catalog, query]);

  const isSelected = (ref: LinkedFileRef) =>
    selected.some((s) => s.cardId === ref.cardId && s.fileId === ref.fileId);

  return (
    <Modal
      wide
      title={mode === 'insert' ? '插入参数文件引用链接' : '关联参数文件（支持跨看板选择）'}
      onClose={onClose}
      footer={
        <>
          <small>
            {mode === 'insert'
              ? '点击任意文件即可在正文光标处插入可跳转引用，并自动添加到标题下方关联条'
              : `已选择 ${selected.length} 个关联文件`}
          </small>
          <div className="spacer" />
          <button className="btn primary" onClick={onClose}>
            <Check size={15} />
            完成
          </button>
        </>
      }
    >
      <div className="stack">
        <Filter
          value={query}
          onChange={setQuery}
          placeholder="搜索全仓库的文件名、后缀、备注、标签或所属看板…"
          className="expanded-filter"
          autoFocus
        />
        {!grouped.length ? (
          <Empty>没有找到可关联的参数文件，请先在任意文件归档块中上传文件。</Empty>
        ) : (
          <div className="file-picker-list stack">
            {grouped.map((group) => (
              <section key={group.label} className="file-picker-group">
                <header>{group.label}</header>
                <div className="file-picker-rows">
                  {group.items.map((entry) => {
                    const ref: LinkedFileRef = { cardId: entry.cardId, fileId: entry.file.id };
                    const checked = isSelected(ref);
                    return (
                      <button
                        type="button"
                        key={`${entry.cardId}:${entry.file.id}`}
                        className={'file-picker-row ' + (checked ? 'chosen' : '')}
                        onClick={() => {
                          if (mode === 'insert') {
                            onInsert?.(entry);
                            onClose();
                          } else {
                            onToggle?.(ref);
                          }
                        }}
                      >
                        <FileBadge file={entry.file} />
                        <span className="truncate">
                          <b>{entry.file.name}</b>
                          <small className="truncate">
                            {entry.file.note || getCategoryLabel(entry.file.category)}
                          </small>
                        </span>
                        <span className="file-size">{formatBytes(entry.file.sizeBytes)}</span>
                        {mode === 'manage' ? (
                          <span className={'picker-check ' + (checked ? 'active' : '')}>
                            {checked ? <Check size={14} /> : <Plus size={14} />}
                          </span>
                        ) : (
                          <span className="picker-insert">插入引用</span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

function RichEditor({
  value,
  update,
  onOpenLinkedFile,
  onRequestInsertFileLink,
  editorRef,
}: {
  value: string;
  update: (s: string) => void;
  onOpenLinkedFile: (ref: LinkedFileRef) => void;
  onRequestInsertFileLink: () => void;
  editorRef: React.MutableRefObject<Editor | null>;
}) {
  const { notify } = useVault();
  const picker = useRef<HTMLInputElement>(null);
  const active = useRef<Editor | null>(null);
  const openLinkedRef = useRef(onOpenLinkedFile);
  openLinkedRef.current = onOpenLinkedFile;

  function insertImage(file: File) {
    if (!file.type.startsWith('image/')) return;
    const reader = new FileReader();
    reader.onload = () =>
      active.current
        ?.chain()
        .focus()
        .setImage({ src: String(reader.result), alt: file.name })
        .run();
    reader.onerror = () => notify('图片读取失败');
    reader.readAsDataURL(file);
  }

  const [html] = useState(() => richHtml(value));
  const editor = useEditor({
    extensions: [
      StarterKit,
      Link.configure({ openOnClick: false }),
      Image.configure({ allowBase64: true }),
      Placeholder.configure({ placeholder: '输入正文，或使用 Markdown 快捷语法…' }),
      Table,
      TableRow,
      TableCell,
      TableHeader,
      TaskList,
      TaskItem.configure({
        nested: true,
        a11y: { checkboxLabel: (node) => '清单项目 ' + node.textContent },
      }),
    ],
    content: html,
    editorProps: {
      handlePaste(_, event) {
        const file = Array.from(event.clipboardData?.files ?? []).find((f) =>
          f.type.startsWith('image/'),
        );
        if (!file) return false;
        event.preventDefault();
        insertImage(file);
        return true;
      },
      handleDOMEvents: {
        click(_, event) {
          const anchor = (event.target as HTMLElement | null)?.closest('a');
          const href = anchor?.getAttribute('href');
          const linked = parseFileLinkHref(href);
          if (linked) {
            event.preventDefault();
            openLinkedRef.current(linked);
            return true;
          }
          if (href && /^https?:\/\//i.test(href) && (event.ctrlKey || event.metaKey)) {
            window.open(href, '_blank', 'noopener,noreferrer');
            return true;
          }
          return false;
        },
      },
    },
    onUpdate: ({ editor: ed }) => update(toMarkdown(ed.getHTML())),
  });

  active.current = editor;
  editorRef.current = editor;

  if (!editor) return null;
  const command = () => editor.chain().focus();

  function link() {
    const href = prompt('链接地址（留空移除链接）', editor!.getAttributes('link').href ?? 'https://');
    if (href === null) return;
    if (!href) command().extendMarkRange('link').unsetLink().run();
    else if (/^(https?:\/\/|mailto:)/i.test(href)) {
      const chain = command();
      if (editor!.state.selection.empty && !editor!.isActive('link'))
        chain
          .insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] })
          .run();
      else chain.extendMarkRange('link').setLink({ href }).run();
    } else notify('请输入 HTTP、HTTPS 或邮件地址');
  }

  const tools: [string, LucideIcon, () => void, boolean?][] = [
    ['撤销', Undo, () => command().undo().run()],
    ['重做', Redo, () => command().redo().run()],
    [
      '一级标题',
      Heading1,
      () => command().toggleHeading({ level: 1 }).run(),
      editor.isActive('heading', { level: 1 }),
    ],
    [
      '二级标题',
      Heading2,
      () => command().toggleHeading({ level: 2 }).run(),
      editor.isActive('heading', { level: 2 }),
    ],
    ['加粗', Bold, () => command().toggleBold().run(), editor.isActive('bold')],
    ['斜体', Italic, () => command().toggleItalic().run(), editor.isActive('italic')],
    ['无序列表', List, () => command().toggleBulletList().run(), editor.isActive('bulletList')],
    ['有序列表', ListOrdered, () => command().toggleOrderedList().run(), editor.isActive('orderedList')],
    ['任务清单', ListChecks, () => command().toggleTaskList().run(), editor.isActive('taskList')],
    ['引用', Quote, () => command().toggleBlockquote().run(), editor.isActive('blockquote')],
    ['代码块', Code, () => command().toggleCodeBlock().run(), editor.isActive('codeBlock')],
    ['插入表格', Table2, () => command().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()],
    ['插入网页链接', Link2, link, editor.isActive('link')],
    ['插入图片', ImagePlus, () => picker.current?.click()],
  ];

  return (
    <div className="rich">
      <div className="rich-tools scroll-row">
        {tools.map(([label, Glyph, run, pressed]) => (
          <IconButton
            key={label}
            title={label}
            className={pressed ? 'chosen' : ''}
            onMouseDown={(e) => e.preventDefault()}
            onClick={run}
          >
            <Glyph />
          </IconButton>
        ))}
        <i className="divider" />
        <button
          type="button"
          className="toolbar-file-btn"
          title="在正文插入跨库参数文件链接（点击可直接打开该文件）"
          onMouseDown={(e) => e.preventDefault()}
          onClick={onRequestInsertFileLink}
        >
          <FileCode2 size={15} />
          插入文件链接
        </button>
        <input
          type="file"
          accept="image/*"
          ref={picker}
          hidden
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) insertImage(file);
            e.target.value = '';
          }}
        />
        {editor.isActive('table') && (
          <>
            <button onClick={() => command().addRowAfter().run()}>加行</button>
            <button onClick={() => command().addColumnAfter().run()}>加列</button>
            <button onClick={() => command().deleteRow().run()}>删行</button>
            <button onClick={() => command().deleteColumn().run()}>删列</button>
            <button onClick={() => command().deleteTable().run()}>删除表格</button>
          </>
        )}
      </div>
      <EditorContent editor={editor} className="rich-content-wrap" />
    </div>
  );
}

export default function GuideEditor({
  card,
  item,
  from = null,
}: {
  card: GuideBentoCard;
  item?: string;
  from?: Page | null;
}) {
  const { vault, save, notify, open, openFile } = useVault();
  const { guides, activeGuideId } = card.data;
  const [guide, setGuide] = useState<GuideItem>(() =>
    item === 'new'
      ? freshGuide()
      : (guides.find((g) => g.id === (item ?? activeGuideId)) ?? guides[0] ?? freshGuide()),
  );
  const [source, setSource] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [syncVersion, setSyncVersion] = useState(0);
  const [pickerMode, setPickerMode] = useState<'manage' | 'insert' | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const sourceRef = useRef<HTMLTextAreaElement>(null);

  const diskGuide = guides.find((g) => g.id === guide.id);
  const existing = Boolean(diskGuide);
  const lastDiskSigRef = useRef(
    diskGuide ? `${diskGuide.updatedAt}\0${diskGuide.title}\0${diskGuide.markdown}` : '',
  );

  useEffect(() => {
    if (!diskGuide) return;
    const sig = `${diskGuide.updatedAt}\0${diskGuide.title}\0${diskGuide.markdown}`;
    if (sig === lastDiskSigRef.current) return;
    lastDiskSigRef.current = sig;
    if (!dirty) {
      setGuide(diskGuide);
      setSyncVersion((v) => v + 1);
    } else if (diskGuide.markdown !== guide.markdown) {
      notify('检测到该笔记在磁盘上已被外部更新，请先保存或返回后重新打开');
    }
  }, [diskGuide, dirty, guide.markdown, notify]);

  const fileCatalogMap = useMemo(() => {
    const map = new Map<string, VaultFileCatalogEntry>();
    for (const entry of collectAllVaultFiles(vault)) {
      map.set(`${entry.cardId}:${entry.file.id}`, entry);
    }
    return map;
  }, [vault]);

  const linkedRefs = guide.linkedFiles ?? [];
  const resolvedLinked = linkedRefs
    .map((ref) => ({ ref, entry: fileCatalogMap.get(`${ref.cardId}:${ref.fileId}`) }))
    .filter((v): v is { ref: LinkedFileRef; entry: VaultFileCatalogEntry } => Boolean(v.entry));

  function patch(fields: Partial<GuideItem>) {
    setGuide((g) => ({ ...g, ...fields }));
    setDirty(true);
  }

  function persistGuide(showToast = true): GuideItem | null {
    if (!guide.title.trim()) {
      if (showToast) notify('请填写攻略标题');
      return null;
    }
    const next: GuideItem = { ...guide, title: guide.title.trim(), updatedAt: now() };
    save({
      ...card,
      data: {
        activeGuideId: next.id,
        guides: existing ? guides.map((g) => (g.id === next.id ? next : g)) : [next, ...guides],
      },
    });
    setGuide(next);
    lastDiskSigRef.current = `${next.updatedAt}\0${next.title}\0${next.markdown}`;
    setDirty(false);
    if (showToast) notify('攻略已保存');
    return next;
  }

  function handleBack() {
    if (dirty && !confirm('当前笔记有未保存的修改，确定放弃并返回？')) return;
    open(from ?? null);
  }

  function remove() {
    if (!confirm('确认删除「' + guide.title + '」？')) return;
    const list = guides.filter((g) => g.id !== guide.id);
    save({ ...card, data: { guides: list, activeGuideId: list[0]?.id } });
    open(from ?? null);
  }

  function toggleLinkedFile(ref: LinkedFileRef) {
    const exists = linkedRefs.some((s) => s.cardId === ref.cardId && s.fileId === ref.fileId);
    const nextLinks = exists
      ? linkedRefs.filter((s) => !(s.cardId === ref.cardId && s.fileId === ref.fileId))
      : [...linkedRefs, ref];
    patch({ linkedFiles: nextLinks });
  }

  function insertFileReference(entry: VaultFileCatalogEntry) {
    const ref: LinkedFileRef = { cardId: entry.cardId, fileId: entry.file.id };
    const href = formatFileLinkHref(entry.cardId, entry.file.id);
    const label = `📎 ${entry.file.name}`;
    const alreadyLinked = linkedRefs.some((s) => s.cardId === ref.cardId && s.fileId === ref.fileId);
    const nextLinks = alreadyLinked ? linkedRefs : [...linkedRefs, ref];

    if (source) {
      const snippet = `[${label}](${href})`;
      const textarea = sourceRef.current;
      if (textarea) {
        const start = textarea.selectionStart ?? guide.markdown.length;
        const end = textarea.selectionEnd ?? guide.markdown.length;
        const nextMd = guide.markdown.slice(0, start) + snippet + guide.markdown.slice(end);
        patch({ markdown: nextMd, linkedFiles: nextLinks });
      } else {
        patch({ markdown: guide.markdown + (guide.markdown ? '\n' : '') + snippet, linkedFiles: nextLinks });
      }
    } else if (editorRef.current) {
      editorRef.current
        .chain()
        .focus()
        .insertContent([
          {
            type: 'text',
            text: label,
            marks: [{ type: 'link', attrs: { href } }],
          },
          { type: 'text', text: ' ' },
        ])
        .run();
      if (!alreadyLinked) {
        patch({ linkedFiles: nextLinks });
      }
    }
    notify(`已插入「${entry.file.name}」的文件链接`);
  }

  function jumpToLinkedFile(ref: LinkedFileRef) {
    const target = fileCatalogMap.get(`${ref.cardId}:${ref.fileId}`);
    if (!target) {
      notify('该关联文件已被移动或删除');
      return;
    }
    let returnGuideId = guide.id;
    if (dirty) {
      if (guide.title.trim()) {
        const saved = persistGuide(false);
        if (saved) returnGuideId = saved.id;
      } else if (!confirm('当前新建笔记尚未填写标题，直接跳转将不会保存它，确定继续？')) {
        return;
      }
    }
    openFile(ref.cardId, ref.fileId, {
      kind: 'detail',
      id: card.id,
      item: returnGuideId,
      from,
    });
  }

  useEffect(() => {
    if (!source || !sourceRef.current) return;
    const el = sourceRef.current;
    el.style.height = 'auto';
    el.style.height = Math.max(el.scrollHeight, 360) + 'px';
  }, [source, guide.markdown]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        persistGuide(true);
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });

  const backLabel = from?.kind === 'expand' ? `返回「${card.title}」` : '返回看板';

  return (
    <>
      <FullWorkspace
        title={guide.title.trim() || '新建攻略笔记'}
        subtitle={card.title}
        icon={card.icon}
        accent={card.accent}
        backLabel={backLabel}
        onBack={handleBack}
        footer={
          <>
            {existing && (
              <IconButton title="删除攻略" className="danger" onClick={remove}>
                <Trash2 />
              </IconButton>
            )}
            <code className="path truncate" title={guide.filePath}>
              {guide.filePath}
            </code>
            <div className="spacer" />
            {dirty && <small>未保存 · Ctrl+S 保存</small>}
            <button className="btn primary" onClick={() => persistGuide(true)}>
              <Check />
              保存修改
            </button>
          </>
        }
      >
        <div className="guide-focus-shell" data-dirty={dirty}>
          <div className="line wrap guide-title-row">
            <input
              className="guide-title"
              data-focus={!existing || undefined}
              placeholder="输入笔记标题…"
              value={guide.title}
              onChange={(e) => patch({ title: e.target.value })}
            />
            <div className="segment">
              <button className={!source ? 'active' : ''} onClick={() => setSource(false)}>
                所见即所得
              </button>
              <button className={source ? 'active' : ''} onClick={() => setSource(true)}>
                Markdown 源码
              </button>
            </div>
          </div>

          <div className="linked-files-bar">
            <span className="linked-files-label">
              <Paperclip size={14} />
              关联文件
            </span>
            <div className="linked-files-chips">
              {resolvedLinked.map(({ ref, entry }) => (
                <div
                  key={`${ref.cardId}:${ref.fileId}`}
                  className="linked-file-chip"
                  title={`${entry.boardName} / ${entry.cardTitle} · ${entry.file.relativePath}（点击查看或编辑）`}
                >
                  <button
                    type="button"
                    className="linked-file-open"
                    onClick={() => jumpToLinkedFile(ref)}
                  >
                    <span className="linked-ext">
                      {(entry.file.extension || 'FILE').slice(0, 5).toUpperCase()}
                    </span>
                    <span className="truncate">{entry.file.name}</span>
                    {entry.boardId !== card.boardId && (
                      <small className="linked-origin">{entry.boardName}</small>
                    )}
                  </button>
                  <button
                    type="button"
                    className="linked-file-remove"
                    title="移除关联"
                    aria-label={'移除关联 ' + entry.file.name}
                    onClick={() => toggleLinkedFile(ref)}
                  >
                    <X size={12} />
                  </button>
                </div>
              ))}
              <button
                type="button"
                className="linked-file-add"
                onClick={() => setPickerMode('manage')}
              >
                <Plus size={13} />
                {resolvedLinked.length ? '管理关联' : '关联参数文件'}
              </button>
            </div>
          </div>

          <div className="fields guide-meta-fields" key={'metadata-' + guide.id}>
            <input
              value={guide.summary}
              placeholder="摘要说明"
              onChange={(e) => patch({ summary: e.target.value })}
            />
            <TagField value={guide.tags} onChange={(tags) => patch({ tags })} />
          </div>

          {source ? (
            <div className="source-wrap">
              <div className="rich-tools scroll-row">
                <small>标准 Markdown 源码 · {guide.filePath}</small>
                <div className="spacer" />
                <button
                  type="button"
                  className="toolbar-file-btn"
                  onClick={() => setPickerMode('insert')}
                >
                  <FileCode2 size={15} />
                  插入文件链接
                </button>
              </div>
              <textarea
                ref={sourceRef}
                className="source mono"
                spellCheck={false}
                value={guide.markdown}
                onChange={(e) => patch({ markdown: e.target.value })}
              />
            </div>
          ) : (
            <RichEditor
              key={`${guide.id}:${syncVersion}`}
              value={guide.markdown}
              update={(markdown) => patch({ markdown })}
              onOpenLinkedFile={jumpToLinkedFile}
              onRequestInsertFileLink={() => setPickerMode('insert')}
              editorRef={editorRef}
            />
          )}
        </div>
      </FullWorkspace>

      {pickerMode && (
        <FileLinkPicker
          mode={pickerMode}
          selected={linkedRefs}
          onToggle={toggleLinkedFile}
          onInsert={insertFileReference}
          onClose={() => setPickerMode(null)}
        />
      )}
    </>
  );
}
