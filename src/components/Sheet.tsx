import { useEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  Columns3,
  List,
  Pencil,
  PencilLine,
  Plus,
  Table,
  Trash2,
  X,
} from 'lucide-react';
import { cn, createId } from '@/lib/utils';
import type { CheatsheetBentoCard, CheatsheetColumn, CheatsheetRow } from '@/types/vault';
import type { Page } from '@/lib/vaultContext';
import { CopyButton, Empty, Filter, FullWorkspace, IconButton, TagField, useVault } from './shared';

function Values({
  card,
  query,
  focus,
  select,
}: {
  card: CheatsheetBentoCard;
  query: string;
  focus?: string;
  select: (row: CheatsheetRow) => void;
}) {
  const { columns, rows, viewMode } = card.data;
  const matches = rows.filter((r) =>
    [...Object.values(r.cells), r.note, ...(r.tags ?? [])]
      .join(' ')
      .toLowerCase()
      .includes(query.toLowerCase()),
  );
  const holder = useRef<HTMLDivElement>(null);
  useEffect(() => {
    holder.current?.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }, [focus, viewMode]);
  if (!matches.length) return <Empty>{rows.length ? '没有匹配的条目' : '还没有条目'}</Empty>;
  function value(r: CheatsheetRow, col: CheatsheetColumn) {
    const text = r.cells[col.id] ?? '';
    const content = (
      <span className={cn('truncate', col.monospace && 'mono')} title={text}>
        {text || '—'}
      </span>
    );
    return col.copyable && text ? (
      <CopyButton value={text}>{content}</CopyButton>
    ) : (
      <button onClick={() => select(r)}>{content}</button>
    );
  }
  return (
    <div className="sheet-values" ref={holder}>
      {viewMode === 'kv' ? (
        <div className="kv-grid">
          {matches.map((r) => (
            <div className={cn('panel', focus === r.id && 'selected')} key={r.id}>
              {columns.map((c) => (
                <div className="line" key={c.id}>
                  <small>{c.label}</small>
                  {value(r, c)}
                </div>
              ))}
              <IconButton title="编辑条目" onClick={() => select(r)}>
                <PencilLine size={14} />
              </IconButton>
            </div>
          ))}
        </div>
      ) : (
        <table className="sheet-table">
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.id}>{c.label}</th>
              ))}
              {focus !== undefined && <th />}
            </tr>
          </thead>
          <tbody>
            {matches.map((r) => (
              <tr
                key={r.id}
                className={cn(focus === r.id && 'selected')}
                onDoubleClick={() => select(r)}
              >
                {columns.map((c) => (
                  <td key={c.id}>{value(r, c)}</td>
                ))}
                {focus !== undefined && (
                  <td>
                    <IconButton title="编辑条目" onClick={() => select(r)}>
                      <PencilLine size={15} />
                    </IconButton>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function SheetGlance({ card, query }: { card: CheatsheetBentoCard; query: string }) {
  const { open } = useVault();
  return (
    <Values
      card={card}
      query={query}
      select={(r) => open({ kind: 'detail', id: card.id, item: r.id, from: null })}
    />
  );
}

export function SheetEditor({
  card,
  item,
  from = null,
}: {
  card: CheatsheetBentoCard;
  item?: string;
  from?: Page | null;
}) {
  const { save, notify, open } = useVault();
  const { columns, rows, viewMode, tablePath } = card.data;
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<CheatsheetRow | undefined>(
    item === 'new' ? { id: createId('row'), cells: {} } : rows.find((r) => r.id === item),
  );
  const [changed, setChanged] = useState(false);
  const [cols, setCols] = useState<CheatsheetColumn[]>();
  const commit = (patch: Partial<typeof card.data>) => {
    save({ ...card, data: { ...card.data, ...patch } });
    setChanged(false);
  };
  function setRow(row: CheatsheetRow) {
    setEditing(row);
    setChanged(true);
  }
  function edit(row?: CheatsheetRow, fields = false) {
    if (changed && !confirm('要放弃当前未保存的修改吗？')) return;
    setEditing(row);
    setCols(fields ? columns : undefined);
    setChanged(false);
  }
  function saveRow() {
    if (!editing) return;
    commit({
      rows: rows.some((r) => r.id === editing.id)
        ? rows.map((r) => (r.id === editing.id ? editing : r))
        : [...rows, editing],
    });
    setEditing(undefined);
    setQuery('');
    notify('条目已保存');
  }
  function saveFields() {
    if (!cols) return;
    const removed = columns.filter((c) => !cols.some((v) => v.id === c.id));
    if (removed.length && !confirm('确定删除所选字段及其所有数据？')) return;
    commit({
      columns: cols,
      rows: rows.map((r) => ({
        ...r,
        cells: Object.fromEntries(cols.map((c) => [c.id, r.cells[c.id] ?? ''])),
      })),
    });
    setCols(undefined);
    notify('字段已保存');
  }
  function update(next: CheatsheetColumn[]) {
    setCols(next);
    setChanged(true);
  }
  function move(i: number, d: number) {
    if (!cols) return;
    const copy = [...cols];
    copy.splice(i + d, 0, ...copy.splice(i, 1));
    update(copy);
  }
  function handleBack() {
    if (changed && !confirm('有未保存的修改，确定放弃并返回？')) return;
    open(from ?? null);
  }
  return (
    <FullWorkspace
      title={card.title}
      subtitle={`${tablePath} · 共 ${rows.length} 条`}
      icon={card.icon}
      accent={card.accent}
      backLabel="返回看板"
      onBack={handleBack}
      extra={
        <>
          <IconButton title="编辑模块样式" onClick={() => open({ kind: 'card', id: card.id })}>
            <Pencil size={16} />
          </IconButton>
          <button className="btn" onClick={() => edit(undefined, true)}>
            <Columns3 />
            管理字段
          </button>
          <button className="btn primary" onClick={() => edit({ id: createId('row'), cells: {} })}>
            <Plus />
            添加条目
          </button>
        </>
      }
    >
      <div className="expanded-shell stack fill-pane" data-dirty={changed}>
        <div className="line wrap">
          <div className="segment">
            {(['table', 'kv'] as const).map((v) => (
              <button
                key={v}
                className={viewMode === v ? 'active' : ''}
                onClick={() => save({ ...card, data: { ...card.data, viewMode: v } })}
              >
                {v === 'table' ? (
                  <>
                    <Table />
                    表格视图
                  </>
                ) : (
                  <>
                    <List />
                    键值卡片视图
                  </>
                )}
              </button>
            ))}
          </div>
          <div className="spacer" />
          <Filter value={query} onChange={setQuery} placeholder="快速筛选条目或字段…" className="expanded-filter" />
        </div>
        {cols && (
          <section className="panel stack">
            {cols.map((c, i) => {
              const patch = (value: Partial<CheatsheetColumn>) =>
                update(cols.map((v) => (v === c ? { ...v, ...value } : v)));
              return (
                <div key={c.id} className="line wrap column-editor">
                  <input
                    value={c.label}
                    placeholder="字段名"
                    onChange={(e) => patch({ label: e.target.value })}
                  />
                  <label className="line">
                    <input
                      type="checkbox"
                      checked={!!c.monospace}
                      onChange={(e) => patch({ monospace: e.target.checked })}
                    />
                    等宽字体
                  </label>
                  <label className="line">
                    <input
                      type="checkbox"
                      checked={!!c.copyable}
                      onChange={(e) => patch({ copyable: e.target.checked })}
                    />
                    一键复制
                  </label>
                  <IconButton title="上移字段" disabled={!i} onClick={() => move(i, -1)}>
                    <ArrowUp />
                  </IconButton>
                  <IconButton
                    title="下移字段"
                    disabled={i === cols.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    <ArrowDown />
                  </IconButton>
                  <IconButton
                    title="删除字段"
                    disabled={cols.length === 1}
                    onClick={() => update(cols.filter((v) => v !== c))}
                  >
                    <Trash2 />
                  </IconButton>
                </div>
              );
            })}
            <div className="line wrap">
              <button
                className="btn"
                onClick={() => update([...cols, { id: createId('col'), label: '' }])}
              >
                <Plus />
                新增字段
              </button>
              <div className="spacer" />
              <button className="btn" onClick={() => edit()}>
                取消
              </button>
              <button
                className="btn primary"
                disabled={cols.some((c) => !c.label.trim())}
                onClick={saveFields}
              >
                <Check />
                保存字段
              </button>
            </div>
          </section>
        )}
        {editing && (
          <section className="panel stack" key={editing.id}>
            <div className="fields">
              {columns.map((c) => (
                <label key={c.id}>
                  {c.label}
                  <input
                    value={editing.cells[c.id] ?? ''}
                    onChange={(e) =>
                      setRow({ ...editing, cells: { ...editing.cells, [c.id]: e.target.value } })
                    }
                  />
                </label>
              ))}
              <label>
                备注
                <input
                  value={editing.note ?? ''}
                  onChange={(e) => setRow({ ...editing, note: e.target.value })}
                />
              </label>
              <label>
                标签
                <TagField value={editing.tags ?? []} onChange={(tags) => setRow({ ...editing, tags })} />
              </label>
            </div>
            <div className="line">
              {rows.some((r) => r.id === editing.id) && (
                <button
                  className="btn danger"
                  onClick={() => {
                    if (confirm('确定删除此条目？')) {
                      commit({ rows: rows.filter((r) => r.id !== editing.id) });
                      setEditing(undefined);
                    }
                  }}
                >
                  <Trash2 />
                  删除
                </button>
              )}
              <div className="spacer" />
              <button className="btn" onClick={() => edit()}>
                <X />
                取消
              </button>
              <button className="btn primary" onClick={saveRow}>
                <Check />
                保存条目
              </button>
            </div>
          </section>
        )}
        <div className="expanded-panel fill-pane">
          <Values card={card} query={query} focus={editing?.id ?? ''} select={edit} />
        </div>
      </div>
    </FullWorkspace>
  );
}
