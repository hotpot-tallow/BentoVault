import type { BentoCard, Board, DesktopGridRect, MobileGridItem } from '@/types/vault';

export const sizes = [
  [4, 2],
  [6, 3],
  [8, 3],
  [6, 4],
  [12, 3],
] as const;
export const heights = { compact: '紧凑', regular: '标准', tall: '加高' };
export const byOrder = (a: BentoCard, b: BentoCard) => a.mobileLayout.order - b.mobileLayout.order;
export const byPosition = (a: BentoCard, b: BentoCard) =>
  a.desktopLayout.y - b.desktopLayout.y || a.desktopLayout.x - b.desktopLayout.x;
export const clamp = (v: number, min: number, max: number) => Math.max(min, Math.min(max, v));

export function intersects(a: DesktopGridRect, b: DesktopGridRect) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

// Check only rows at obstacle boundaries. The first opening must start on one of them.
export function findSpace(occupied: DesktopGridRect[], w: number, h: number, origin = 0, prefer = 0) {
  const rows = new Set([origin, ...occupied.map((r) => r.y + r.h).filter((y) => y > origin)]);
  const columns = Array.from({ length: 13 - w }, (_, i) => i).sort(
    (a, b) => Math.abs(a - prefer) - Math.abs(b - prefer),
  );
  for (const y of [...rows].sort((a, b) => a - b))
    for (const x of columns) {
      const rect = { x, y, w, h };
      if (!occupied.some((r) => intersects(r, rect))) return rect;
    }
  throw new Error('布局尺寸超出范围');
}

// Layout functions always receive cards from the active board only.
export function placeDesktop(cards: BentoCard[], id: string, changes: Partial<DesktopGridRect>) {
  const source = cards.find((c) => c.id === id)!;
  const target = { ...source.desktopLayout, ...changes };
  target.w = clamp(target.w, 2, 12);
  target.h = clamp(target.h, 1, 6);
  target.x = clamp(target.x, 0, 12 - target.w);
  target.y = Math.max(0, target.y);
  const positions = new Map([[id, target]]);
  const displaced: BentoCard[] = [];
  for (const c of cards.filter((c) => c.id !== id).sort(byPosition)) {
    if ([...positions.values()].some((r) => intersects(r, c.desktopLayout))) displaced.push(c);
    else positions.set(c.id, c.desktopLayout);
  }
  for (const c of displaced) {
    const { x, y, w, h } = c.desktopLayout;
    const old = { ...source.desktopLayout, w, h };
    const occupied = [...positions.values()];
    const swap = old.x + w <= 12 && !occupied.some((r) => intersects(r, old));
    positions.set(c.id, swap ? old : findSpace(occupied, w, h, y, x));
  }
  return cards.map((c) => ({ ...c, desktopLayout: positions.get(c.id)! }));
}

export function placeMobile(cards: BentoCard[], id: string, changes: Partial<MobileGridItem>) {
  const sorted = [...cards].sort(byOrder);
  const from = sorted.findIndex((c) => c.id === id);
  if (from < 0) return cards;
  const [item] = sorted.splice(from, 1);
  sorted.splice(clamp(changes.order ?? from, 0, sorted.length), 0, {
    ...item,
    mobileLayout: { ...item.mobileLayout, ...changes },
  });
  return sorted.map((c, order) => ({ ...c, mobileLayout: { ...c.mobileLayout, order } }));
}

export function nextLayout(cards: BentoCard[], w = 6, h = 3) {
  return {
    desktopLayout: findSpace(
      cards.map((c) => c.desktopLayout),
      w,
      h,
    ),
    mobileLayout: {
      order: Math.max(-1, ...cards.map((c) => c.mobileLayout.order)) + 1,
      colSpan: 2,
      height: 'regular',
    } as MobileGridItem,
  };
}

export function reorderBoards(boards: Board[], id: string, toIndex: number): Board[] {
  const sorted = [...boards].sort((a, b) => a.order - b.order);
  const from = sorted.findIndex((b) => b.id === id);
  if (from < 0) return boards;
  const clamped = clamp(toIndex, 0, sorted.length - 1);
  if (clamped === from && sorted.every((b, idx) => b.order === idx)) {
    return boards;
  }
  const [moved] = sorted.splice(from, 1);
  sorted.splice(clamped, 0, moved);
  return sorted.map((b, order) => (b.order === order ? b : { ...b, order }));
}
