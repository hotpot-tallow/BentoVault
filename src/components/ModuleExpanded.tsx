import { useMemo, useState } from 'react';
import { ArrowDownAZ, Clock, Flame, Pencil, Plus, Upload } from 'lucide-react';
import type { BentoCard, FileSortMode, FileVaultBentoCard, GuideBentoCard } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { Filter, FullWorkspace, IconButton, useVault } from './shared';
import { GuideList } from './GuideList';
import { FileList, useUpload } from './Files';
import { SheetEditor } from './Sheet';
import { ShortcutEditor } from './Shortcuts';

const SORT_OPTIONS: Array<{ mode: FileSortMode; label: string; icon: typeof Flame }> = [
  { mode: 'frequent', label: '高频优先', icon: Flame },
  { mode: 'recent', label: '最近打开', icon: Clock },
  { mode: 'name', label: '按名称', icon: ArrowDownAZ },
];

function GuideExpanded({ card }: { card: GuideBentoCard }) {
  const { open } = useVault();
  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState<string>();

  const tags = useMemo(() => {
    const set = new Set<string>();
    for (const g of card.data.guides) {
      for (const t of g.tags) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [card.data.guides]);

  const selfPage: Page = { kind: 'expand', id: card.id };

  return (
    <FullWorkspace
      title={card.title}
      subtitle={card.subtitle || `共 ${card.data.guides.length} 篇攻略笔记`}
      icon={card.icon}
      accent={card.accent}
      backLabel="返回看板"
      onBack={() => open(null)}
      extra={
        <>
          <IconButton title="编辑模块样式" onClick={() => open({ kind: 'card', id: card.id })}>
            <Pencil size={16} />
          </IconButton>
          <button
            className="btn primary"
            onClick={() => open({ kind: 'detail', id: card.id, item: 'new', from: selfPage })}
          >
            <Plus size={16} />
            新建攻略
          </button>
        </>
      }
    >
      <div className="expanded-shell stack">
        <div className="expanded-toolbar line wrap">
          <Filter
            value={query}
            onChange={setQuery}
            placeholder="快速筛选攻略标题、摘要、标签或路径…"
            className="expanded-filter"
          />
          <small>共 {card.data.guides.length} 篇笔记 · 点击任意卡片进入专注编辑</small>
        </div>
        {tags.length > 0 && (
          <div className="scroll-row tags">
            <button className={!activeTag ? 'chosen' : ''} onClick={() => setActiveTag(undefined)}>
              全部标签
            </button>
            {tags.map((t) => (
              <button
                key={t}
                className={activeTag === t ? 'chosen' : ''}
                onClick={() => setActiveTag(activeTag === t ? undefined : t)}
              >
                # {t}
              </button>
            ))}
          </div>
        )}
        <GuideList card={card} query={query} tag={activeTag} detail from={selfPage} />
      </div>
    </FullWorkspace>
  );
}

function FileVaultExpanded({ card }: { card: FileVaultBentoCard }) {
  const { open, save } = useVault();
  const [query, setQuery] = useState('');
  const [activeTag, setActiveTag] = useState<string>();
  const upload = useUpload(card);
  const sortMode: FileSortMode = card.data.sortMode ?? 'frequent';

  const tags = useMemo(() => {
    const set = new Set<string>();
    for (const f of card.data.files) {
      for (const t of f.tags) set.add(t);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }, [card.data.files]);

  const selfPage: Page = { kind: 'expand', id: card.id };

  function setSort(mode: FileSortMode) {
    if (mode === sortMode) return;
    save({ ...card, data: { ...card.data, sortMode: mode } });
  }

  return (
    <FullWorkspace
      title={card.title}
      subtitle={`${card.data.folderPath}/ · 共 ${card.data.files.length} 个文件`}
      icon={card.icon}
      accent={card.accent}
      backLabel="返回看板"
      onBack={() => open(null)}
      extra={
        <>
          <IconButton title="编辑模块样式" onClick={() => open({ kind: 'card', id: card.id })}>
            <Pencil size={16} />
          </IconButton>
          <button className="btn primary" onClick={upload.pick}>
            <Upload size={16} />
            上传文件
          </button>
        </>
      }
    >
      <div className="expanded-shell stack relative" {...upload.drop}>
        {upload.input}
        {upload.overlay}
        <div className="expanded-toolbar line wrap">
          <Filter
            value={query}
            onChange={setQuery}
            placeholder="快速筛选文件名、后缀、备注或标签…"
            className="expanded-filter"
          />
          <div className="segment" role="group" aria-label="排序方式">
            {SORT_OPTIONS.map(({ mode, label, icon: Glyph }) => (
              <button
                key={mode}
                className={sortMode === mode ? 'active' : ''}
                onClick={() => setSort(mode)}
              >
                <Glyph size={14} />
                {label}
              </button>
            ))}
          </div>
        </div>
        {tags.length > 0 && (
          <div className="scroll-row tags">
            <button className={!activeTag ? 'chosen' : ''} onClick={() => setActiveTag(undefined)}>
              全部标签
            </button>
            {tags.map((t) => (
              <button
                key={t}
                className={activeTag === t ? 'chosen' : ''}
                onClick={() => setActiveTag(activeTag === t ? undefined : t)}
              >
                # {t}
              </button>
            ))}
          </div>
        )}
        <div className="expanded-panel">
          <FileList card={card} pick={upload.pick} detail query={query} tag={activeTag} from={selfPage} />
        </div>
      </div>
    </FullWorkspace>
  );
}

export default function ModuleExpanded({ card }: { card: BentoCard }) {
  switch (card.type) {
    case 'guide':
      return <GuideExpanded card={card} />;
    case 'fileVault':
      return <FileVaultExpanded card={card} />;
    case 'cheatsheet':
      return <SheetEditor card={card} />;
    case 'shortcuts':
      return <ShortcutEditor card={card} />;
  }
}
