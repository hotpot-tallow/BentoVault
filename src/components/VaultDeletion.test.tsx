// @vitest-environment jsdom
import { act, type ComponentProps, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeedVault } from '@/data/seedVault';
import { ConfirmController } from '@/lib/confirmController';
import { VaultContext } from '@/lib/vaultContext';
import { deleteFromSnapshot } from '@/lib/vaultDeletion';
import type { VaultSnapshot } from '@/types/vault';
import { FileList } from './Files';
import FileViewer from './FileViewer';
import GuideEditor from './GuideEditor';
import { GuideList } from './GuideList';
import { CardEditor } from './Organize';
import { SheetEditor, SheetGlance } from './Sheet';
import { ShortcutEditor, ShortcutGlance } from './Shortcuts';

describe('vault deletion', () => {
  let host: HTMLDivElement;
  let root: Root;
  let vault: VaultSnapshot;
  let confirm: ConfirmController;
  const open = vi.fn();
  const notify = vi.fn();
  const change = vi.fn((edit: (s: VaultSnapshot) => VaultSnapshot) => {
    const next = edit(vault);
    if (next === vault) return false;
    vault = next;
    return true;
  });
  const click = async (selector: string) => {
    const button = host.querySelector<HTMLButtonElement>(selector)!;
    expect(button).toBeTruthy();
    await act(async () => button.click());
  };
  function render(content: ReactNode) {
    const context: ComponentProps<typeof VaultContext.Provider>['value'] = {
      vault, change, notify, open, openFile: open, mobile: false,
      confirm: (options) => confirm.request(options),
      dark: false, platform: 'windows', availableUpdate: null,
      setAvailableUpdate: vi.fn(), recordFileAccess: vi.fn(), save: vi.fn(),
      applyExternalSnapshot: vi.fn(), captureExternalGuard: vi.fn(), replaceVault: vi.fn(),
      canAcceptExternalReload: vi.fn(), ensurePersistedBeforeUpdate: vi.fn(),
    };
    act(() => root.render(
      <VaultContext.Provider value={context}>{content}</VaultContext.Provider>,
    ));
    expect(host.querySelector('button button, a button')).toBeNull();
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    vault = createSeedVault();
    confirm = new ConfirmController(() => {});
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', { configurable: true, value: vi.fn() });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', { configurable: true, value: vi.fn() });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
    Reflect.deleteProperty(HTMLDialogElement.prototype, 'close');
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function confirmDelete(title: string) {
    const selector = 'button[title="' + title + '"]';
    await click(selector);
    expect(confirm.getActiveRequest()).toMatchObject({ title, tone: 'danger', confirmLabel: '确认删除' });
    await act(async () => confirm.resolve(false));
    expect(change).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    await click(selector);
    // Simulate a newer snapshot arriving while the confirmation dialog is open.
    vault = structuredClone(vault);
    vault.cards.forEach((c) => { c.subtitle = '并发编辑'; });
    await act(async () => confirm.resolve(true));
    expect(vault.cards.every((c) => c.subtitle === '并发编辑')).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  }

  it.each([false, true])('deletes only the target guide and updates selection (expanded=%s)', async (detail) => {
    const card = vault.cards.find((c) => c.type === 'guide')!;
    render(<GuideList card={card} detail={detail} />);
    await confirmDelete('删除攻略');
    const next = vault.cards.find((c) => c.type === 'guide')!;
    expect(next.data.guides).toEqual(card.data.guides.slice(1));
    expect(next.data.activeGuideId).toBe(card.data.guides[1].id);
    expect(notify).toHaveBeenCalledWith('已删除「' + card.data.guides[0].title + '」');
  });

  it.each([false, true])('deletes one file and prunes its structured links (expanded=%s)', async (detail) => {
    const card = vault.cards.find((c) => c.type === 'fileVault')!;
    const guide = vault.cards.find((c) => c.type === 'guide')!.data.guides[0];
    const file = card.data.files.find((f) => f.id === guide.linkedFiles![0].fileId)!;
    render(<FileList card={card} query={file.name} detail={detail} pick={vi.fn()} />);
    await confirmDelete('删除文件');
    const next = vault.cards.find((c) => c.type === 'fileVault')!;
    expect(next.data.files).toEqual(card.data.files.filter((f) => f.id !== file.id));
    const linked = vault.cards.find((c) => c.type === 'guide')!.data.guides[0];
    expect(linked.linkedFiles).toEqual(guide.linkedFiles!.slice(1));
    expect(linked.markdown).toBe(guide.markdown);
  });

  for (const mode of ['table', 'kv'] as const) {
    it.each([false, true])('deletes a ' + mode + ' row and closes its draft (expanded=%s)', async (detail) => {
      const card = vault.cards.find((c) => c.type === 'cheatsheet')!;
      card.data.viewMode = mode;
      render(detail ? <SheetEditor card={card} item={card.data.rows[0].id} /> : <SheetGlance card={card} query="" />);
      if (detail) expect(host.textContent).toContain('保存条目');
      await confirmDelete('删除条目');
      expect(host.textContent).not.toContain('保存条目');
      expect(vault.cards.find((c) => c.type === 'cheatsheet')!.data.rows).toEqual(card.data.rows.slice(1));
      expect(notify).toHaveBeenCalledWith('已删除条目');
    });
  }

  it.each([false, true])('deletes a shortcut without following it (expanded=%s)', async (detail) => {
    const card = vault.cards.find((c) => c.type === 'shortcuts')!;
    render(detail ? <ShortcutEditor card={card} item={card.data.items[0].id} /> : <ShortcutGlance card={card} />);
    await confirmDelete('删除快捷项');
    expect(host.textContent).not.toContain('保存快捷项');
    expect(vault.cards.find((c) => c.type === 'shortcuts')!.data.items).toEqual(card.data.items.slice(1));
  });

  it.each(['guide', 'fileVault'])('shows a labeled %s footer action and returns only after confirmation', async (kind) => {
    const card = vault.cards.find((c) => c.type === kind)!;
    const from = { kind: 'expand' as const, id: card.id };
    if (card.type === 'guide') {
      render(<GuideEditor card={card} item={card.data.guides[0].id} from={from} />);
    } else if (card.type === 'fileVault') {
      const image = card.data.files.find((f) => f.category === 'image')!;
      render(<FileViewer card={card} item={image.id} from={from} />);
    }
    const selector = '.workspace-foot .btn.danger';
    expect(host.querySelector(selector)?.textContent).toBe(kind === 'guide' ? '删除攻略' : '删除文件');
    await click(selector);
    await act(async () => confirm.resolve(false));
    expect(open).not.toHaveBeenCalled();
    await click(selector);
    await act(async () => confirm.resolve(true));
    expect(change).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith(from);
  });

  it('only offers module deletion for an existing module and closes after confirmation', async () => {
    const card = vault.cards.find((c) => c.type === 'fileVault')!;
    render(<CardEditor />);
    expect(host.textContent).not.toContain('删除模块');
    render(<CardEditor key={card.id} card={card} />);
    await click('.modal-foot .danger');
    expect(confirm.getActiveRequest()?.title).toBe('删除模块');
    await act(async () => confirm.resolve(true));
    expect(open).toHaveBeenCalledWith(null);
    expect(vault.cards.some((c) => c.id === card.id)).toBe(false);
    expect(vault.cards.find((c) => c.type === 'guide')!.data.guides[0].linkedFiles).toEqual([]);
    expect(deleteFromSnapshot(vault, { kind: 'card', cardId: card.id, label: card.title })).toBe(vault);
  });
});
