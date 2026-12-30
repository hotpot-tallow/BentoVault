// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Editor, EditorContent } from '@tiptap/react';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { richHtml, toMarkdown } from '@/lib/markdown';
import { CodeBlockContext, GuideCodeBlock, useCodeBlockGroup } from './GuideCodeBlock';

const notify = vi.fn();
const copy = vi.fn().mockResolvedValue(true);
vi.mock('@/lib/vaultContext', () => ({ useVault: () => ({ notify }) }));
vi.mock('@/lib/utils', () => ({ copyTextToClipboard: (text: string) => copy(text) }));

function TestEditor({ editor }: { editor: Editor }) {
  const { group, toggle } = useCodeBlockGroup(editor, true);
  return (
    <CodeBlockContext.Provider value={group}>
      {toggle}
      <EditorContent editor={editor} />
    </CodeBlockContext.Provider>
  );
}

const long = Array.from({ length: 11 }, (_, i) => 'line ' + i).join('\n');
const markdown = 'intro\n\n```bash\n  echo hello\necho bye\n```\n\n```yaml\n' + long + '\n```';

describe('guide code blocks', () => {
  let editor: Editor;
  let root: Root;
  let host: HTMLDivElement;
  const updates = vi.fn();
  const batch = () => host.querySelector<HTMLButtonElement>('.toolbar-file-btn')!;
  const blocks = () => Array.from(host.querySelectorAll<HTMLElement>('.guide-code'));
  const collapsed = () => blocks().map((block) => block.dataset.collapsed === 'true');

  beforeEach(async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    editor = new Editor({
      extensions: [StarterKit.configure({ codeBlock: false }), GuideCodeBlock],
      content: richHtml(markdown),
      onUpdate: updates,
    });
    await act(async () => root.render(<TestEditor editor={editor} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    editor.destroy();
    host.remove();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('keeps individual, batch and copy actions out of the document and undo history', async () => {
    const doc = editor.state.doc;
    const code = blocks()[0].querySelector('pre code');
    expect(collapsed()).toEqual([false, true]);
    expect(batch().textContent).toBe('收起代码');
    await act(async () => blocks()[0].querySelector('button')!.click());
    expect(collapsed()).toEqual([true, true]);
    expect(batch().textContent).toBe('展开代码');
    expect(blocks()[0].querySelector('.guide-code-preview')?.textContent).toBe('echo hello');
    await act(async () => blocks()[0].querySelector<HTMLButtonElement>('[aria-label="复制代码块"]')!.click());
    expect(copy).toHaveBeenCalledWith('  echo hello\necho bye');
    expect(notify).toHaveBeenCalledWith('已复制代码块');
    expect(collapsed()).toEqual([true, true]);
    await act(async () => blocks()[0].querySelector<HTMLElement>('.guide-code-preview')!.click());
    expect(collapsed()).toEqual([false, true]);
    expect(blocks()[0].querySelector('pre code')).toBe(code);
    await act(async () => batch().click());
    expect(collapsed()).toEqual([true, true]);
    await act(async () => batch().click());
    expect(collapsed()).toEqual([false, false]);
    expect(editor.state.doc).toBe(doc);
    expect(editor.can().undo()).toBe(false);
    expect(updates).not.toHaveBeenCalled();
    expect(toMarkdown(editor.getHTML())).toBe(markdown);
  });

  it('reveals a selection inside folded content and keeps new long blocks expanded', async () => {
    const last = editor.state.doc.content.size - 1;
    await act(async () => { editor.commands.setTextSelection(last); });
    expect(collapsed()).toEqual([false, false]);
    expect(updates).not.toHaveBeenCalled();
    await act(async () => batch().click());
    await act(async () => {
      editor.commands.insertContentAt(last + 1, {
        type: 'codeBlock', content: [{ type: 'text', text: long }],
      });
    });
    expect(collapsed()).toEqual([true, true, false]);
    await act(async () => { editor.commands.clearContent(); });
    expect(batch()).toBeNull();
  });

  it('keeps editing and undo/redo working across a manual collapse', async () => {
    const end = editor.state.doc.content.size - 1;
    await act(async () => { editor.commands.setTextSelection(end); });
    await act(async () => { editor.commands.insertContent(' extra'); });
    expect(blocks()[1].querySelector('code')?.textContent).toBe(long + ' extra');
    await act(async () => batch().click());
    expect(collapsed()).toEqual([true, true]);
    await act(async () => { editor.commands.undo(); });
    expect(collapsed()).toEqual([true, false]);
    expect(toMarkdown(editor.getHTML())).toBe(markdown);
    await act(async () => batch().click());
    await act(async () => { editor.commands.redo(); });
    expect(collapsed()).toEqual([true, false]);
    expect(blocks()[1].querySelector('code')?.textContent).toBe(long + ' extra');
    expect(updates).toHaveBeenCalledTimes(3);
  });

  it('leaves a block expanded while editing past ten lines and supports empty-block Backspace', async () => {
    await act(async () => { editor.commands.clearContent(); });
    await act(async () => { editor.commands.toggleCodeBlock(); });
    expect(blocks()[0].querySelector('.guide-code-language')?.textContent).toBe('代码');
    await act(async () => { editor.commands.insertContent({ type: 'text', text: long }); });
    await act(async () => { editor.commands.keyboardShortcut('Enter'); });
    expect(collapsed()).toEqual([false]);
    expect(blocks()[0].querySelector('.guide-code-lines')?.textContent).toBe('12 行');
    await act(async () => { editor.commands.selectAll(); editor.commands.deleteSelection(); });
    await act(async () => { editor.commands.setCodeBlock(); });
    await act(async () => { editor.commands.keyboardShortcut('Backspace'); });
    expect(editor.state.doc.firstChild?.type.name).toBe('paragraph');
    expect(batch()).toBeNull();
  });

  it.each([
    ['powershell', '$env:PATH = "a&b"\nWrite-Host "<tag>"'],
    ['bash', '  echo hello\n\n'],
    ['yaml', 'key:\n  value: true'],
    ['', 'print(1)'],
    ['yaml', ''],
    ['bash', '  '],
  ])('round-trips %s fences via the editor schema', async (language, text) => {
    const md = '```' + language + '\n' + text + '\n```';
    await act(async () => { editor.commands.setContent(richHtml(md)); });
    expect(editor.state.doc.firstChild?.attrs.language).toBe(language || null);
    expect(editor.state.doc.firstChild?.textContent).toBe(text);
    expect(toMarkdown(editor.getHTML())).toBe(md);
  });
});
