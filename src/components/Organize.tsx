import { removeFileLinks, useVaultDeletion } from '@/lib/vaultDeletion';
import { useState } from 'react';
import { ArrowDown, ArrowUp, Check, Plus, Trash2 } from 'lucide-react';
import { createId } from '@/lib/utils';
import { getBoardTemplate, instantiateBoardTemplate, type BoardTemplateId } from '@/data/boardTemplates';
import { BoardTemplatePicker } from './BoardTemplatePicker';
import { heights, nextLayout, sizes } from '@/lib/layout';
import type { BentoCard, CardAccent, MobileGridItem, ModuleType } from '@/types/vault';
import {
  accentStyle,
  accents,
  colors,
  Icon,
  IconButton,
  IconPicker,
  Modal,
  modules,
  now,
  TagField,
  types,
  useVault,
} from './shared';

export function BoardEditor({ id }: { id?: string }) {
  const { vault, open, change, confirm } = useVault();
  const current = vault.boards.find((b) => b.id === id);
  const [templateId, selectTemplate] = useState<BoardTemplateId>();
  const [withExamples, setExamples] = useState(false);
  const defaults = current ?? (templateId && getBoardTemplate(templateId));
  // Undefined follows the selected template. Even an explicitly cleared field stays edited.
  const [name = defaults?.name ?? '', setName] = useState<string>();
  const [icon = defaults?.icon ?? 'LayoutGrid', setIcon] = useState<string>();
  const [description = defaults?.description ?? '', setDescription] = useState<string>();
  const [boards, setBoards] = useState([...vault.boards].sort((a, b) => a.order - b.order));
  function shift(i: number, d: number) {
    const copy = [...boards];
    copy.splice(i + d, 0, ...copy.splice(i, 1));
    setBoards(copy);
  }
  function submit() {
    if (!name.trim()) return;
    const fields = { name: name.trim(), icon, description };
    if (current) {
      change((s) => ({
        ...s,
        boards: boards.map((b, order) => b.id === current.id
          ? { ...b, ...fields, order, updatedAt: now() } : { ...b, order }),
        activeBoardId: current.id,
      }));
    } else {
      change((s) => {
        const order = s.boards.reduce((max, b) => Math.max(max, b.order), -1) + 1;
        const { board, cards } = templateId
          ? instantiateBoardTemplate(templateId, { ...fields, order, withExamples })
          : {
              board: { ...fields, id: createId('board'), order, createdAt: now(), updatedAt: now() },
              cards: [],
            };
        return {
          ...s, boards: [...s.boards, board], cards: [...s.cards, ...cards], activeBoardId: board.id,
        };
      });
    }
    open(null);
  }
  async function remove() {
    if (!current || boards.length <= 1) return;
    const count = vault.cards.filter((c) => c.boardId === id).length;
    const ok = await confirm({
      title: '删除看板',
      message: '删除「' + current.name + '」和其中的 ' + count + ' 个模块？所有内容将一并删除，无法恢复。',
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok) return;
    const deleted = change((s) => {
      if (s.boards.length <= 1 || !s.boards.some((b) => b.id === id)) return s;
      const list = s.boards
        .filter((b) => b.id !== id)
        .sort((a, b) => a.order - b.order)
        .map((b, order) => ({ ...b, order }));
      const removed = new Set(s.cards.filter((c) => c.boardId === id).map((c) => c.id));
      return {
        ...s,
        boards: list,
        cards: removeFileLinks(s.cards.filter((c) => c.boardId !== id), (ref) => removed.has(ref.cardId)),
        activeBoardId: s.activeBoardId === id ? list[0].id : s.activeBoardId,
      };
    });
    if (deleted) open(null);
  }
  return (
    <Modal
      title={current ? '看板设置' : '新建看板'}
      wide={!current}
      footer={
        <>
          {current && (
            <button className="btn danger" onClick={() => void remove()} disabled={boards.length <= 1}>
              <Trash2 size={15} />
              删除看板
            </button>
          )}
          <div className="spacer" />
          <button className="btn" onClick={() => open(null)}>
            取消
          </button>
          <button className="btn primary" disabled={!name.trim()} onClick={submit}>
            {current ? '保存修改' : '创建看板'}
          </button>
        </>
      }
    >
      <div className="stack">
        {!current && (
          <BoardTemplatePicker
            allowBlank
            value={templateId}
            onSelect={(id) => {
              selectTemplate(id);
              if (!id) setExamples(false);
            }}
            withExamples={withExamples}
            onExamples={setExamples}
          />
        )}
        <label>
          看板名称
          <input
            data-focus={current ? true : undefined}
            value={name}
            placeholder="例如，个人知识库"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit();
            }}
          />
        </label>
        <label>
          看板描述
          <input value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <section>
          看板图标
          <IconPicker value={icon} onChange={setIcon} />
        </section>
        {current && (
          <section>
            看板排序
            {boards.map((b, i) => (
              <div className="line list-row" key={b.id}>
                <Icon name={b.icon} />
                <span className="truncate">{b.name}</span>
                <div className="spacer" />
                <IconButton title="上移看板" disabled={!i} onClick={() => shift(i, -1)}>
                  <ArrowUp />
                </IconButton>
                <IconButton
                  title="下移看板"
                  disabled={i === boards.length - 1}
                  onClick={() => shift(i, 1)}
                >
                  <ArrowDown />
                </IconButton>
              </div>
            ))}
          </section>
        )}
      </div>
    </Modal>
  );
}

function emptyCard(base: Omit<BentoCard, 'data' | 'type'>, type: ModuleType): BentoCard {
  switch (type) {
    case 'guide':
      return { ...base, type, data: { guides: [] } };
    case 'cheatsheet':
      return {
        ...base,
        type,
        data: {
          viewMode: 'table',
          tablePath: 'tables/' + base.id + '.json',
          columns: [
            { id: 'key', label: '名称' },
            { id: 'value', label: '参数值', copyable: true, monospace: true },
          ],
          rows: [],
        },
      };
    case 'fileVault':
      return { ...base, type, data: { folderPath: 'files/' + base.id, files: [] } };
    case 'shortcuts':
      return { ...base, type, data: { items: [] } };
  }
}

export function MobileSize({
  layout,
  set,
}: {
  layout: MobileGridItem;
  set: (props: Partial<MobileGridItem>) => void;
}) {
  return (
    <div className="mobile-size">
      <div className="segment">
        {([1, 2] as const).map((n) => (
          <button
            key={n}
            className={n === layout.colSpan ? 'active' : ''}
            onClick={() => set({ colSpan: n })}
          >
            {n === 1 ? '半宽' : '通栏'}
          </button>
        ))}
      </div>
      <div className="segment">
        {(Object.keys(heights) as MobileGridItem['height'][]).map((h) => (
          <button
            key={h}
            className={layout.height === h ? 'active' : ''}
            onClick={() => set({ height: h })}
          >
            {heights[h]}
          </button>
        ))}
      </div>
    </div>
  );
}

export function CardEditor({ card }: { card?: BentoCard }) {
  const { open, change, save, mobile } = useVault();
  const remove = useVaultDeletion();
  const [type, setType] = useState<ModuleType>(card?.type ?? 'guide');
  const [title, setTitle] = useState(card?.title ?? '');
  const [subtitle, setSubtitle] = useState(card?.subtitle ?? '');
  const [icon, setIcon] = useState<string>(card?.icon ?? modules[type].icon);
  const [accent, setAccent] = useState<CardAccent>(card?.accent ?? modules[type].accent);
  const [tags, setTags] = useState(card?.tags ?? []);
  const [size, setSize] = useState(1);
  const [phone, setPhone] = useState<MobileGridItem>({ colSpan: 2, height: 'regular', order: 0 });
  function submit() {
    const common = {
      title: title.trim() || modules[type].label,
      subtitle,
      icon,
      accent,
      tags,
      updatedAt: now(),
    };
    if (card) save({ ...card, ...common });
    else
      change((s) => {
        const [w, h] = sizes[size];
        const layout = nextLayout(
          s.cards.filter((c) => c.boardId === s.activeBoardId),
          w,
          h,
        );
        const newCard = emptyCard(
          {
            ...common,
            id: createId('card'),
            createdAt: now(),
            boardId: s.activeBoardId,
            ...layout,
            mobileLayout: { ...phone, order: layout.mobileLayout.order },
          },
          type,
        );
        return { ...s, cards: [...s.cards, newCard] };
      });
    open(null);
  }
  return (
    <Modal
      title={card ? '编辑模块' : '添加模块'}
      footer={
        <>
          {card && (
            <button
              className="btn danger"
              onClick={async () => {
                if (await remove({ kind: 'card', cardId: card.id, label: card.title })) open(null);
              }}
            >
              <Trash2 size={15} />
              删除模块
            </button>
          )}
          <div className="spacer" />
          <button className="btn" onClick={() => open(null)}>
            取消
          </button>
          <button className="btn primary" onClick={submit}>
            {card ? (
              <>
                <Check />
                保存修改
              </>
            ) : (
              <>
                <Plus />
                添加模块
              </>
            )}
          </button>
        </>
      }
    >
      <div className="stack">
        {!card && (
          <div className="chooser">
            {types.map((t) => (
              <button
                key={t}
                style={accentStyle(modules[t].accent)}
                className={'line ' + (t === type ? 'chosen' : '')}
                onClick={() => {
                  setType(t);
                  setIcon(modules[t].icon);
                  setAccent(modules[t].accent);
                }}
              >
                <span className="chip">
                  <Icon name={modules[t].icon} />
                </span>
                <span>
                  {modules[t].label}
                  <small>{modules[t].hint}</small>
                </span>
              </button>
            ))}
          </div>
        )}
        <div className="line sample" style={accentStyle(accent)}>
          <span className="chip">
            <Icon name={icon} size={21} />
          </span>
          <div className="truncate">
            <b>{title || modules[type].label}</b>
            <small className="truncate">{subtitle || modules[type].hint}</small>
          </div>
        </div>
        <div className="fields">
          <label>
            模块标题
            <input
              value={title}
              placeholder={modules[type].label}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label>
            副标题
            <input value={subtitle} placeholder="选填" onChange={(e) => setSubtitle(e.target.value)} />
          </label>
        </div>
        <div className="fields">
          <label>
            标签
            <TagField value={tags} onChange={setTags} />
          </label>
          <section>
            强调色
            <div className="swatches">
              {accents.map((a) => (
                <button key={a} title={colors[a]} style={accentStyle(a)} onClick={() => setAccent(a)}>
                  {accent === a && <Check size={15} />}
                </button>
              ))}
            </div>
          </section>
        </div>
        <section>
          模块图标
          <IconPicker value={icon} onChange={setIcon} />
        </section>
        {!card && (
          <section>
            初始尺寸
            {mobile ? (
              <MobileSize layout={phone} set={(v) => setPhone({ ...phone, ...v })} />
            ) : (
              <div className="segment">
                {sizes.map(([w, h], i) => (
                  <button key={i} className={size === i ? 'active' : ''} onClick={() => setSize(i)}>
                    {w} × {h}
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
