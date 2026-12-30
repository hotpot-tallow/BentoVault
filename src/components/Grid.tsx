import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowDown,
  ArrowUp,
  CopyPlus,
  Ellipsis,
  FolderInput,
  GripVertical,
  LayoutGrid,
  Pencil,
  Plus,
  Search,
  Trash2,
  Upload,
} from 'lucide-react';
import { cn, createId } from '@/lib/utils';
import { byOrder, byPosition, clamp, nextLayout, placeDesktop, placeMobile, sizes } from '@/lib/layout';
import { vaultService } from '@/services/mockVaultService';
import type { BentoCard, DesktopGridRect, MobileGridItem } from '@/types/vault';
import { accentStyle, Empty, Filter, Icon, IconButton, now, Popover, useVault } from './shared';
import { FileList, useUpload } from './Files';
import { GuideList } from './GuideList';
import { SheetGlance } from './Sheet';
import { ShortcutGlance } from './Shortcuts';
import { MobileSize } from './Organize';

function duplicate(source: BentoCard): { card: BentoCard; fileCopies: Array<[string, string]> } {
  const card = structuredClone(source);
  const fileCopies: Array<[string, string]> = [];
  card.id = createId('card');
  card.createdAt = card.updatedAt = now();
  card.title += ' · 副本';
  switch (card.type) {
    case 'fileVault':
      card.data.folderPath = 'files/' + card.id;
      card.data.files.forEach((f) => {
        const oldPath = f.relativePath;
        const newPath = card.data.folderPath + '/' + f.name;
        f.id = createId('file');
        f.relativePath = newPath;
        if (f.syncState !== 'remote-only') {
          fileCopies.push([oldPath, newPath]);
        }
      });
      break;
    case 'guide':
      card.data.guides.forEach((g) => {
        const id = createId('guide');
        if (card.data.activeGuideId === g.id) card.data.activeGuideId = id;
        g.id = id;
        g.filePath = 'guides/' + id + '.md';
      });
      break;
    case 'cheatsheet':
      card.data.tablePath = 'tables/' + card.id + '.json';
      break;
  }
  return { card, fileCopies };
}

type Resize = (props: Partial<DesktopGridRect & MobileGridItem>) => void;
function SizeControls({ card, resize }: { card: BentoCard; resize: Resize }) {
  const { mobile } = useVault();
  return mobile ? (
    <MobileSize layout={card.mobileLayout} set={resize} />
  ) : (
    <div className="presets">
      {sizes.map(([w, h]) => (
        <button
          key={w + '-' + h}
          className={card.desktopLayout.w === w && card.desktopLayout.h === h ? 'chosen' : ''}
          onClick={() => resize({ w, h })}
        >
          {w}×{h}
        </button>
      ))}
    </div>
  );
}

function CardMenu({ card, resize }: { card: BentoCard; resize: Resize }) {
  const { vault, open, change, notify } = useVault();
  async function relocate(boardId: string, copy: boolean) {
    if (
      copy &&
      card.type === 'fileVault' &&
      card.data.files.some((f) => f.syncState === 'remote-only')
    ) {
      notify('该模块包含尚未下载的云端大文件，请先下载缓存后再复制模块');
      return;
    }
    const dup = copy ? duplicate(card) : null;
    if (dup && dup.fileCopies.length > 0 && vaultService.copyVaultFiles) {
      try {
        await vaultService.copyVaultFiles(dup.fileCopies);
      } catch (e) {
        const detail = e instanceof Error ? e.message : String(e);
        notify(`复制模块附件失败：${detail}`);
        return;
      }
    }
    change((s) => {
      const list = s.cards.filter((c) => c.boardId === boardId);
      const layout = nextLayout(list, card.desktopLayout.w, card.desktopLayout.h);
      const next = {
        ...(dup ? dup.card : card),
        boardId,
        updatedAt: now(),
        desktopLayout: layout.desktopLayout,
        mobileLayout: { ...card.mobileLayout, order: layout.mobileLayout.order },
      };
      return {
        ...s,
        cards: copy ? [...s.cards, next] : s.cards.map((c) => (c.id === card.id ? next : c)),
      };
    });
    notify(copy ? '已创建模块副本' : '已移动至目标看板');
  }
  function remove() {
    if (!confirm('删除「' + card.title + '」及其中的所有内容？此操作无法恢复。')) return;
    change((s) => ({ ...s, cards: s.cards.filter((c) => c.id !== card.id) }));
  }
  return (
    <Popover label="模块菜单" trigger={<Ellipsis size={19} />}>
      {(close) => (
        <>
          <button
            onClick={() => {
              close();
              open({ kind: 'card', id: card.id });
            }}
          >
            <Pencil />
            编辑模块样式
          </button>
          <div className="menu-group">
            模块尺寸
            <SizeControls
              card={card}
              resize={(p) => {
                resize(p);
                close();
              }}
            />
          </div>
          {vault.boards.length > 1 && (
            <details>
              <summary>
                <FolderInput />
                移动到看板
              </summary>
              {vault.boards
                .filter((b) => b.id !== card.boardId)
                .map((b) => (
                  <button
                    key={b.id}
                    onClick={() => {
                      close();
                      relocate(b.id, false);
                    }}
                  >
                    <Icon name={b.icon} />
                    {b.name}
                  </button>
                ))}
            </details>
          )}
          <button
            onClick={() => {
              close();
              relocate(card.boardId, true);
            }}
          >
            <CopyPlus />
            复制模块
          </button>
          <button
            className="danger"
            onClick={() => {
              close();
              remove();
            }}
          >
            <Trash2 />
            删除模块
          </button>
        </>
      )}
    </Popover>
  );
}

type StartDrag = (e: ReactPointerEvent<HTMLElement>, resize?: boolean) => void;
function Tile({
  card,
  edit,
  resize,
  start,
  index,
  count,
  style,
  moving,
}: {
  card: BentoCard;
  edit: boolean;
  resize: Resize;
  start: StartDrag;
  index: number;
  count: number;
  style: CSSProperties;
  moving: boolean;
}) {
  const { open, mobile } = useVault();
  const [query, setQuery] = useState('');
  const [compactFilterOpen, setCompactFilterOpen] = useState(false);
  const upload = useUpload(card.type === 'fileVault' ? card : undefined);
  const expand = () => open({ kind: 'expand', id: card.id });
  const detail = (item?: string) => open({ kind: 'detail', id: card.id, item, from: null });
  const supportsQuickFilter =
    card.type === 'cheatsheet' || card.type === 'guide' || card.type === 'fileVault';
  const action = { fileVault: '上传文件', guide: '新建攻略', cheatsheet: '添加条目', shortcuts: '添加' }[
    card.type
  ];
  const n =
    card.type === 'guide'
      ? card.data.guides.length
      : card.type === 'fileVault'
        ? card.data.files.length
        : card.type === 'cheatsheet'
          ? card.data.rows.length
          : card.data.items.length;
  const adjust = (d: number) => resize({ order: index + d });
  const height = mobile ? card.mobileLayout.height : card.desktopLayout.h;
  function handleTileClick(e: React.MouseEvent<HTMLElement>) {
    if (edit) return;
    if (window.getSelection()?.toString()) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (
      target.closest(
        'button:not(.tile-title), a, input, textarea, select, label, summary, [popover], .menu, .arrange, .resize',
      )
    ) {
      return;
    }
    expand();
  }
  return (
    <article
      data-card={card.id}
      data-height={height}
      className={cn('tile', moving && 'moving', edit && 'editing')}
      style={{ ...accentStyle(card.accent), ...style }}
      onClick={handleTileClick}
      {...upload.drop}
    >
      <div className="tile-head">
        <button
          className="tile-title"
          title={(card.subtitle ? card.subtitle + ' · ' : '') + '点击模块卡片直接展开'}
          onClick={expand}
        >
          <span className="chip">
            <Icon name={card.icon} size={20} />
          </span>
          <h2 className="truncate">{card.title}</h2>
          <span className="count">{n}</span>
        </button>
        <div className="spacer" />
        {supportsQuickFilter && !edit && (
          <>
            <Filter
              value={query}
              onChange={setQuery}
              placeholder="快速筛选"
              className="filter-inline"
            />
            <IconButton
              title={compactFilterOpen ? '收起筛选' : '快速筛选'}
              className={cn('filter-toggle', (compactFilterOpen || query) && 'chosen')}
              onClick={() => {
                setCompactFilterOpen((v) => {
                  if (v) setQuery('');
                  return !v;
                });
              }}
            >
              <Search size={15} />
            </IconButton>
          </>
        )}
        {!edit && card.type !== 'cheatsheet' && (
          <button
            className="quick-add"
            title={action}
            onClick={() => (card.type === 'fileVault' ? upload.pick() : detail('new'))}
          >
            {card.type === 'fileVault' ? <Upload size={15} /> : <Plus size={16} />}
            <span>{action}</span>
          </button>
        )}
        <button
          className="grip icon-btn"
          title="拖动模块"
          aria-label="拖动模块"
          onPointerDown={(e) => start(e)}
          onKeyDown={(e) => {
            if (!e.key.startsWith('Arrow')) return;
            e.preventDefault();
            const dx = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
            const dy = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
            if (mobile) adjust(dx || dy);
            else resize({ x: card.desktopLayout.x + dx, y: card.desktopLayout.y + dy });
          }}
        >
          <GripVertical size={17} />
        </button>
        <CardMenu card={card} resize={resize} />
      </div>
      {supportsQuickFilter && !edit && compactFilterOpen && (
        <div className="tile-filter-bar">
          <Filter value={query} onChange={setQuery} placeholder="快速筛选…" autoFocus />
        </div>
      )}
      <div className="tile-body">
        {card.type === 'guide' ? (
          <GuideList card={card} query={query} />
        ) : card.type === 'fileVault' ? (
          <FileList card={card} pick={upload.pick} query={query} />
        ) : card.type === 'cheatsheet' ? (
          <SheetGlance card={card} query={query} />
        ) : (
          <ShortcutGlance card={card} />
        )}
      </div>
      {edit && (
        <div
          className="arrange"
          onPointerDown={(e) => {
            if (!(e.target as HTMLElement).closest('button')) start(e);
          }}
        >
          <div className="line">
            {mobile ? (
              <>
                <IconButton title="上移模块" disabled={!index} onClick={() => adjust(-1)}>
                  <ArrowUp />
                </IconButton>
                <IconButton title="下移模块" disabled={index === count - 1} onClick={() => adjust(1)}>
                  <ArrowDown />
                </IconButton>
              </>
            ) : (
              <b>
                {card.desktopLayout.w} × {card.desktopLayout.h}
              </b>
            )}
          </div>
          <SizeControls card={card} resize={resize} />
        </div>
      )}
      {!mobile && (
        <button
          className="resize"
          title="拖动调整尺寸"
          aria-label="拖动调整尺寸"
          onPointerDown={(e) => start(e, true)}
        >
          <svg width="14" height="14">
            <path
              d="m2 12 10-10m-5 10 5-5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
      {upload.input}
      {upload.overlay}
    </article>
  );
}

type Drag = { id: string; cards: BentoCard[]; offset?: CSSProperties };
export function Grid({ edit }: { edit: boolean }) {
  const { vault, change, mobile, open } = useVault();
  const [drag, setDrag] = useState<Drag>();
  const grid = useRef<HTMLDivElement>(null);
  const ordered = vault.cards
    .filter((c) => c.boardId === vault.activeBoardId)
    .sort(mobile ? byOrder : byPosition);
  function commit(layout: BentoCard[]) {
    change((s) => ({
      ...s,
      cards: s.cards.map((c) => {
        const next = layout.find((t) => t.id === c.id);
        if (!next) return c;
        return mobile
          ? { ...c, mobileLayout: next.mobileLayout }
          : { ...c, desktopLayout: next.desktopLayout };
      }),
    }));
  }
  function start(e: ReactPointerEvent<HTMLElement>, card: BentoCard, resizing = false) {
    if (e.button !== 0 || !grid.current || !e.isPrimary) return;
    e.preventDefault();
    const anchor = e.currentTarget;
    const area = grid.current;
    const original = anchor.closest('article')!.getBoundingClientRect();
    const initial = area.getBoundingClientRect();
    const tiles = [...area.querySelectorAll('article')].map((el) => el.getBoundingClientRect());
    const css = getComputedStyle(area);
    const unitX = (initial.width + parseFloat(css.columnGap)) / 12;
    const unitY = parseFloat(css.gridAutoRows) + parseFloat(css.rowGap);
    const r = card.desktopLayout;
    let result = ordered;
    let moved = false;
    const scroll = document.scrollingElement!;
    anchor.setPointerCapture(e.pointerId);
    function move(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return;
      if (!moved && Math.hypot(ev.clientX - e.clientX, ev.clientY - e.clientY) < 4) return;
      moved = true;
      if (ev.clientY > window.innerHeight - 36) scroll.scrollTop += 12;
      if (ev.clientY < 36) scroll.scrollTop -= 12;
      const current = area.getBoundingClientRect();
      const dx = ev.clientX - e.clientX;
      const dy = ev.clientY - e.clientY + initial.top - current.top;
      const x = Math.round(dx / unitX),
        y = Math.round(dy / unitY);
      if (mobile) {
        let closest = Infinity,
          to = 0;
        tiles.forEach((t, i) => {
          const score = Math.hypot(
            ev.clientX - clamp(ev.clientX, t.left, t.right),
            e.clientY + dy - clamp(e.clientY + dy, t.top, t.bottom),
          );
          if (score < closest) {
            closest = score;
            to = i;
          }
        });
        result = placeMobile(ordered, card.id, { order: to });
      } else
        result = placeDesktop(
          ordered,
          card.id,
          resizing ? { w: clamp(r.w + x, 2, 12 - r.x), h: r.h + y } : { x: r.x + x, y: r.y + y },
        );
      const offset = resizing
        ? undefined
        : {
            position: 'absolute' as const,
            left: original.left - initial.left + dx,
            top: original.top - initial.top + dy,
            width: original.width,
            height: original.height,
            gridArea: 'auto',
          };
      setDrag({ id: card.id, cards: result, offset });
    }
    function finish(ev: PointerEvent) {
      if (ev.pointerId !== e.pointerId) return;
      anchor.removeEventListener('pointermove', move);
      anchor.removeEventListener('pointerup', finish);
      anchor.removeEventListener('lostpointercapture', finish);
      if (moved && ev.type === 'pointerup') commit(result);
      setDrag(undefined);
    }
    anchor.addEventListener('pointermove', move);
    anchor.addEventListener('pointerup', finish);
    anchor.addEventListener('lostpointercapture', finish);
  }
  function gridStyle(card: BentoCard): CSSProperties {
    const { x, y, w, h } = card.desktopLayout;
    return mobile
      ? { gridColumn: 'span ' + card.mobileLayout.colSpan, order: card.mobileLayout.order }
      : { gridColumn: x + 1 + ' / span ' + w, gridRow: y + 1 + ' / span ' + h };
  }
  if (!ordered.length)
    return (
      <div className="blank">
        <Empty>
          这个看板还是空的
          <div className="line wrap justify-center">
            <button className="btn primary" onClick={() => open({ kind: 'card' })}>
              <Plus />添加模块
            </button>
            <button className="btn" onClick={() => open({ kind: 'applyTemplate', id: vault.activeBoardId })}>
              <LayoutGrid />套用看板模板
            </button>
          </div>
        </Empty>
      </div>
    );
  return (
    <div ref={grid} className={cn('bento', mobile && 'mobile-grid', drag && 'dragging')}>
      {ordered.map((original, i) => {
        const card = drag?.cards.find((c) => c.id === original.id) ?? original;
        const moving = drag?.id === card.id;
        const resize: Resize = (p) =>
          commit(mobile ? placeMobile(ordered, card.id, p) : placeDesktop(ordered, card.id, p));
        return (
          <Tile
            key={card.id}
            card={card}
            index={i}
            count={ordered.length}
            moving={moving}
            edit={edit}
            style={moving && drag.offset ? drag.offset : gridStyle(card)}
            start={(e, size) => start(e, original, size)}
            resize={resize}
          />
        );
      })}
      {drag?.offset && (
        <div className="target" style={gridStyle(drag.cards.find((c) => c.id === drag.id)!)} />
      )}
    </div>
  );
}
