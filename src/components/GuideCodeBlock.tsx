import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import CodeBlock from '@tiptap/extension-code-block';
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type Editor,
  type NodeViewProps,
} from '@tiptap/react';
import { Check, ChevronDown, ChevronRight, ChevronsDownUp, ChevronsUpDown, Copy } from 'lucide-react';
import { describeCodeBlock, initiallyCollapsed } from '@/lib/codeBlock';
import { copyTextToClipboard } from '@/lib/utils';
import { useVault } from '@/lib/vaultContext';

type SetCollapsed = (collapsed: boolean) => void;

export function useCodeBlockGroup(editor: Editor | null, savedNote: boolean) {
  const [loadSavedBlocks] = useState(savedNote);
  const [counts, setCounts] = useState({ total: 0, expanded: 0 });
  const group = useMemo(() => {
    // Only nodes from the initial document qualify, never a newly pasted block.
    const initial = new WeakSet<NodeViewProps['node']>();
    if (loadSavedBlocks) {
      editor?.state.doc.descendants((node) => {
        if (node.type.name === 'codeBlock') initial.add(node);
      });
    }
    const views = new Set<SetCollapsed>();
    return {
      initial,
      register(setCollapsed: SetCollapsed, collapsed: boolean) {
        const visible = collapsed ? 0 : 1;
        views.add(setCollapsed);
        setCounts(({ total, expanded }) => ({ total: total + 1, expanded: expanded + visible }));
        return () => {
          views.delete(setCollapsed);
          setCounts(({ total, expanded }) => ({ total: total - 1, expanded: expanded - visible }));
        };
      },
      setAll(collapsed: boolean) {
        views.forEach((setCollapsed) => setCollapsed(collapsed));
      },
    };
  }, [editor, loadSavedBlocks]);

  const collapse = counts.expanded > 0;
  const toggle = counts.total > 0 && (
    <button
      type="button"
      className="toolbar-file-btn"
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        group.setAll(collapse);
      }}
    >
      {collapse ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}
      {collapse ? '收起代码' : '展开代码'}
    </button>
  );
  return { group, toggle };
}

export const CodeBlockContext = createContext<ReturnType<typeof useCodeBlockGroup>['group']>(null!);

function CodeBlockView({ node, editor, getPos }: NodeViewProps) {
  const group = useContext(CodeBlockContext);
  const { notify } = useVault();
  const text = node.textContent;
  const { lineCount, preview } = useMemo(() => describeCodeBlock(text), [text]);
  const [collapsed, setCollapsed] = useState(() =>
    initiallyCollapsed(lineCount, group.initial.has(node)),
  );
  const [copied, setCopied] = useState(false);
  const resetCopy = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(resetCopy.current), []);

  useLayoutEffect(() => group.register(setCollapsed, collapsed), [group, collapsed]);
  useLayoutEffect(() => {
    if (!collapsed) return;
    function revealSelection() {
      // Undo/redo can move the caret beyond the old node size before React re-renders.
      const { $from, $to } = editor.state.selection;
      if ($from.parent.type.name !== 'codeBlock' && $to.parent.type.name !== 'codeBlock') return;
      const start = getPos();
      if (typeof start === 'number' && ($from.start() === start + 1 || $to.start() === start + 1)) {
        setCollapsed(false);
      }
    }
    editor.on('selectionUpdate', revealSelection);
    editor.on('update', revealSelection);
    editor.on('focus', revealSelection);
    return () => {
      editor.off('selectionUpdate', revealSelection);
      editor.off('update', revealSelection);
      editor.off('focus', revealSelection);
    };
  }, [collapsed, editor, getPos]);

  async function copy() {
    if (!(await copyTextToClipboard(text))) {
      notify('无法访问剪贴板，请手动复制');
      return;
    }
    notify('已复制代码块');
    setCopied(true);
    window.clearTimeout(resetCopy.current);
    resetCopy.current = window.setTimeout(() => setCopied(false), 1600);
  }

  function toggle(event: React.MouseEvent<HTMLButtonElement>) {
    // Move focus off a hidden caret without dispatching an editor command.
    event.currentTarget.focus({ preventScroll: true });
    setCollapsed(!collapsed);
  }

  const label = collapsed ? '展开' : '收起';
  const language = node.attrs.language || '代码';
  return (
    <NodeViewWrapper className="guide-code" data-collapsed={collapsed}>
      <div className="guide-code-bar" contentEditable={false}>
        <button type="button" className="guide-code-summary" aria-expanded={!collapsed} onClick={toggle}>
          {collapsed ? <ChevronRight size={16} /> : <ChevronDown size={16} />}
          <span className="guide-code-language" title={language}>{language}</span>
          <span className="guide-code-lines">{lineCount} 行</span>
          {collapsed && <span className="guide-code-preview">{preview}</span>}
        </button>
        <button type="button" aria-label="复制代码块" title="复制代码块" onClick={copy}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
          <span className="guide-code-copy-label">{copied ? '已复制' : '复制'}</span>
        </button>
        <button type="button" aria-expanded={!collapsed} onClick={toggle}>{label}</button>
      </div>
      <div className="guide-code-body" aria-hidden={collapsed}>
        <div className="guide-code-clip">
          <pre><NodeViewContent as="code" /></pre>
        </div>
      </div>
    </NodeViewWrapper>
  );
}

export const GuideCodeBlock = CodeBlock.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockView, {
      contentDOMElementTag: 'span',
      stopEvent: ({ event }) => Boolean((event.target as Element)?.closest?.('.guide-code-bar')),
    });
  },
});
