import { useVaultDeletion } from '@/lib/vaultDeletion';
import { useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpRight, Check, Pencil, Plus, Trash2 } from 'lucide-react';
import { isOpenableExternalUrl, openExternalLink } from '@/lib/externalLink';
import { createId } from '@/lib/utils';
import { isTauriRuntime } from '@/services/mockVaultService';
import type { ShortcutsBentoCard, ShortcutItem } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { CopyButton, Empty, Filter, FullWorkspace, Icon, IconButton, TagField, useVault } from './shared';

function validUrl(value: string) {
  return /^https?:\/\//i.test(value.trim()) && isOpenableExternalUrl(value);
}

function Shortcut({ item }: { item: ShortcutItem }) {
  const { notify } = useVault();
  const link = item.kind === 'url';
  const content = (
    <>
      <span className="shortcut-icon">
        <Icon name={item.icon || (link ? 'Globe' : 'Terminal')} size={18} />
      </span>
      <span className="truncate">
        <b>{item.label}</b>
        <small className={'truncate ' + (link ? '' : 'mono')}>
          {link ? item.value.replace(/^https?:\/\//, '') : item.value}
        </small>
      </span>
      <span className="spacer" />
    </>
  );
  return link ? (
    <a
      href={validUrl(item.value) ? item.value : undefined}
      title={item.note || item.value}
      target="_blank"
      rel="noreferrer"
      className="shortcut bookmark"
      onClick={(e) => {
        if (!validUrl(item.value) || !isTauriRuntime()) return;
        e.preventDefault();
        void openExternalLink(item.value).catch((err) => {
          const detail = err instanceof Error ? err.message : String(err);
          notify(detail || '无法打开链接');
        });
      }}
    >
      {content}
      <ArrowUpRight size={16} />
    </a>
  ) : (
    <CopyButton value={item.value} className="shortcut snippet">
      {content}
    </CopyButton>
  );
}

export function ShortcutGlance({ card }: { card: ShortcutsBentoCard }) {
  const { open } = useVault();
  const remove = useVaultDeletion();
  const edit = (item: string) => open({ kind: 'detail', id: card.id, item, from: null });
  return (
    <div className="shortcut-grid">
      {card.data.items.map((i) => (
        <div key={i.id} className={'quick ' + i.kind}>
          <Shortcut item={i} />
          <div className="quick-actions">
            <IconButton title="编辑快捷项" className="quick-edit" onClick={() => edit(i.id)}>
              <Pencil size={14} />
            </IconButton>
            <IconButton
              title="删除快捷项"
              className="danger quick-delete"
              onClick={(e) => {
                e.stopPropagation();
                void remove({ kind: 'shortcuts', cardId: card.id, itemId: i.id, label: i.label });
              }}
            >
              <Trash2 size={14} />
            </IconButton>
          </div>
        </div>
      ))}
      {!card.data.items.length && (
        <Empty action={() => edit('new')} label="添加">
          还没有快捷项
        </Empty>
      )}
    </div>
  );
}

function blank(): ShortcutItem {
  return { id: createId('shortcut'), label: '', kind: 'url', value: '' };
}

export function ShortcutEditor({
  card,
  item,
  from = null,
}: {
  card: ShortcutsBentoCard;
  item?: string;
  from?: Page | null;
}) {
  const { save, notify, open, confirm } = useVault();
  const remove = useVaultDeletion();
  const { items } = card.data;
  const [query, setQuery] = useState('');
  const [draft, setDraft] = useState(item === 'new' ? blank() : items.find((i) => i.id === item));
  const [dirty, setDirty] = useState(false);

  const filtered = items.filter((i) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [i.label, i.value, i.note ?? '', ...(i.tags ?? [])].join(' ').toLowerCase().includes(q);
  });

  const patch = (value: Partial<ShortcutItem>) => {
    setDraft({ ...draft!, ...value });
    setDirty(true);
  };
  async function edit(i?: ShortcutItem) {
    if (dirty) {
      const ok = await confirm({
        title: '放弃未保存的修改',
        message: '放弃未保存的快捷项修改？',
        confirmLabel: '放弃修改',
        cancelLabel: '继续编辑',
        tone: 'warning',
      });
      if (!ok) return;
    }
    setDraft(i);
    setDirty(false);
  }
  function commit(next: ShortcutItem[]) {
    save({ ...card, data: { items: next } });
  }
  function move(id: string, d: number) {
    const index = items.findIndex((i) => i.id === id);
    if (index < 0 || index + d < 0 || index + d >= items.length) return;
    const next = [...items];
    next.splice(index + d, 0, ...next.splice(index, 1));
    commit(next);
  }
  function submit() {
    if (!draft) return;
    commit(
      items.some((i) => i.id === draft.id)
        ? items.map((i) => (i.id === draft.id ? draft : i))
        : [...items, draft],
    );
    setDraft(undefined);
    setDirty(false);
    notify('快捷项已保存');
  }
  async function handleBack() {
    if (dirty) {
      const ok = await confirm({
        title: '放弃未保存的修改',
        message: '放弃未保存的快捷项修改？',
        confirmLabel: '放弃并返回',
        cancelLabel: '继续编辑',
        tone: 'warning',
      });
      if (!ok) return;
    }
    open(from ?? null);
  }

  const link = draft?.kind === 'url';

  return (
    <FullWorkspace
      title={card.title}
      subtitle={card.subtitle || `共 ${items.length} 个快捷项`}
      icon={card.icon}
      accent={card.accent}
      backLabel="返回看板"
      onBack={handleBack}
      extra={
        <>
          <IconButton title="编辑模块样式" onClick={() => open({ kind: 'card', id: card.id })}>
            <Pencil size={16} />
          </IconButton>
          <button className="btn primary" onClick={() => edit(blank())}>
            <Plus />
            添加快捷项
          </button>
        </>
      }
    >
      <div className="expanded-shell stack" data-dirty={dirty}>
        <div className="expanded-toolbar line wrap">
          <Filter
            value={query}
            onChange={setQuery}
            placeholder="筛选书签名称、命令或备注…"
            className="expanded-filter"
          />
          <small>网址书签点击直达，命令片段点击即复制</small>
        </div>
        {draft && (
          <div className="panel stack" key={draft.id}>
            <div className="segment">
              {(['url', 'snippet'] as const).map((kind) => (
                <button
                  key={kind}
                  className={kind === draft.kind ? 'active' : ''}
                  onClick={() => patch({ kind, icon: undefined })}
                >
                  {kind === 'url' ? '网址书签' : '命令 / 文本片段'}
                </button>
              ))}
            </div>
            <label>
              名称
              <input data-focus value={draft.label} onChange={(e) => patch({ label: e.target.value })} />
            </label>
            <label>
              {link ? '网址' : '复制内容'}
              <textarea
                className="mono"
                rows={link ? 2 : 4}
                value={draft.value}
                placeholder={link ? 'https://example.com' : '输入命令或任意文本'}
                onChange={(e) => patch({ value: e.target.value })}
              />
            </label>
            {link && draft.value && !validUrl(draft.value) && (
              <small className="danger">仅支持 HTTP 或 HTTPS 网址</small>
            )}
            <div className="fields">
              <label>
                备注
                <input value={draft.note ?? ''} onChange={(e) => patch({ note: e.target.value })} />
              </label>
              <label>
                标签
                <TagField value={draft.tags ?? []} onChange={(tags) => patch({ tags })} />
              </label>
            </div>
            <div className="line">
              <div className="spacer" />
              <button className="btn" onClick={() => edit()}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={!draft.label.trim() || !draft.value.trim() || (link && !validUrl(draft.value))}
                onClick={submit}
              >
                <Check />
                保存快捷项
              </button>
            </div>
          </div>
        )}
        <div className="expanded-panel stack">
          {filtered.map((i) => {
            const idx = items.findIndex((v) => v.id === i.id);
            return (
              <div key={i.id} className={'line short-row ' + (draft?.id === i.id ? 'selected' : '')}>
                <Shortcut item={i} />
                <div className="line">
                  <IconButton title="上移" disabled={idx <= 0} onClick={() => move(i.id, -1)}>
                    <ArrowUp />
                  </IconButton>
                  <IconButton
                    title="下移"
                    disabled={idx === items.length - 1}
                    onClick={() => move(i.id, 1)}
                  >
                    <ArrowDown />
                  </IconButton>
                  <IconButton title="编辑" onClick={() => edit(i)}>
                    <Pencil />
                  </IconButton>
                  <IconButton
                    title="删除快捷项"
                    className="danger"
                    onClick={async (e) => {
                      e.stopPropagation();
                      const deleted = await remove({ kind: 'shortcuts', cardId: card.id, itemId: i.id, label: i.label });
                      if (deleted && draft?.id === i.id) {
                        setDraft(undefined);
                        setDirty(false);
                      }
                    }}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              </div>
            );
          })}
          {!filtered.length && <Empty>没有匹配的快捷项</Empty>}
        </div>
      </div>
    </FullWorkspace>
  );
}
