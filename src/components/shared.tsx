import {
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type CSSProperties,
  type ReactNode,
} from 'react';
import {
  LayoutGrid,
  Cpu,
  Gamepad2,
  Wrench,
  BookOpen,
  FolderKanban,
  TableProperties,
  Zap,
  HardDriveDownload,
  CircuitBoard,
  Swords,
  Sparkles,
  Archive,
  TerminalSquare,
  Command,
  HardDrive,
  Router,
  Terminal,
  Scissors,
  Trash2,
  GitBranch,
  BookMarked,
  Globe,
  FileText,
  Code2,
  Music,
  Image,
  Database,
  Box,
  Server,
  Star,
  Link,
  Layers,
  Folder,
  Heart,
  Check,
  Copy,
  X,
  Search,
  Plus,
  ArrowLeft,
  Maximize2,
  Minimize2,
  type LucideIcon,
} from 'lucide-react';
import { cn, copyTextToClipboard } from '@/lib/utils';
import type { CardAccent, ModuleType } from '@/types/vault';
import { useVault } from '@/lib/vaultContext';
export { useVault } from '@/lib/vaultContext';

export const icons: Record<string, LucideIcon> = {
  LayoutGrid,
  Cpu,
  Gamepad2,
  Wrench,
  BookOpen,
  FolderKanban,
  TableProperties,
  Zap,
  HardDriveDownload,
  CircuitBoard,
  Swords,
  Sparkles,
  Archive,
  TerminalSquare,
  Command,
  HardDrive,
  Router,
  Terminal,
  Scissors,
  Trash2,
  GitBranch,
  BookMarked,
  Globe,
  FileText,
  Code2,
  Music,
  Image,
  Database,
  Box,
  Server,
  Star,
  Link,
  Layers,
  Folder,
  Heart,
};
export const colors: Record<CardAccent, string> = {
  slate: '岩灰',
  indigo: '靛蓝',
  sky: '天蓝',
  emerald: '翡翠',
  amber: '琥珀',
  rose: '玫红',
  violet: '紫罗兰',
  teal: '青绿',
};
export const modules = {
  guide: { label: '攻略笔记', icon: 'BookOpen', accent: 'indigo', hint: '图文、清单与 Markdown' },
  cheatsheet: {
    label: '速查表',
    icon: 'TableProperties',
    accent: 'emerald',
    hint: '自定义字段，一键复制',
  },
  fileVault: { label: '文件归档', icon: 'FolderKanban', accent: 'sky', hint: '归档、预览与编辑' },
  shortcuts: { label: '快捷指令', icon: 'Zap', accent: 'amber', hint: '网址书签与命令片段' },
} as const;
export const types = Object.keys(modules) as ModuleType[];
export const accents = Object.keys(colors) as CardAccent[];
export const splitTags = (value: string) =>
  Array.from(
    new Set(
      value
        .trim()
        .split(/[，,、\s]+/)
        .filter(Boolean),
    ),
  );
export const now = () => new Date().toISOString();
export const accentStyle = (accent: CardAccent) =>
  ({ '--accent': 'var(--' + accent + ')' }) as CSSProperties;

export function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const Glyph = icons[name] ?? LayoutGrid;
  return <Glyph size={size} />;
}

export function IconButton({
  title,
  children,
  className,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { title: string }) {
  return (
    <button
      type="button"
      aria-label={title}
      title={title}
      className={cn('icon-btn', className)}
      {...props}
    >
      {children}
    </button>
  );
}

export function CopyButton({
  value,
  children,
  className,
  onCopied,
}: {
  value: string;
  children?: ReactNode;
  className?: string;
  onCopied?: () => void;
}) {
  const { notify } = useVault();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <button
      type="button"
      title={'复制 ' + value.slice(0, 100)}
      className={cn('copy', className, copied && 'copied')}
      onClick={async (e) => {
        e.stopPropagation();
        const ok = await copyTextToClipboard(value);
        notify(ok ? '已复制到剪贴板' : '无法访问剪贴板，请手动复制');
        if (ok) onCopied?.();
        setCopied(ok);
        clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setCopied(false), 1550);
      }}
    >
      {children}
      {copied ? <Check size={15} /> : <Copy size={14} />}
    </button>
  );
}

export function Filter({
  value,
  onChange,
  placeholder = '筛选条目',
  className,
  autoFocus,
}: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  className?: string;
  autoFocus?: boolean;
}) {
  return (
    <label className={cn('filter', className)}>
      <Search size={15} />
      <input
        type="search"
        autoFocus={autoFocus}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

export function TagField({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [raw, setRaw] = useState(value.join('，'));
  return (
    <input
      placeholder="标签，用逗号分隔"
      value={raw}
      onChange={(e) => {
        setRaw(e.target.value);
        onChange(splitTags(e.target.value));
      }}
    />
  );
}

export function Empty({
  children,
  action,
  label,
}: {
  children: ReactNode;
  action?: () => void;
  label?: string;
}) {
  return (
    <div className="empty">
      {children}
      {action && (
        <button className="btn" onClick={action}>
          <Plus size={15} />
          {label}
        </button>
      )}
    </div>
  );
}

export function Modal({
  title,
  children,
  wide = false,
  footer,
  extra,
  onClose,
  dismissible = true,
}: {
  title: string;
  children: ReactNode;
  wide?: boolean;
  footer?: ReactNode;
  extra?: ReactNode;
  onClose?: () => void;
  dismissible?: boolean;
}) {
  const { open, confirm } = useVault();
  const ref = useRef<HTMLDialogElement>(null);
  async function close() {
    if (!dismissible) return;
    if (ref.current?.querySelector('[data-dirty="true"]')) {
      const ok = await confirm({
        title: '放弃未保存的修改',
        message: '还有修改没有保存，确定放弃修改并关闭？',
        confirmLabel: '放弃并关闭',
        cancelLabel: '继续编辑',
        tone: 'warning',
      });
      if (!ok) return;
    }
    if (onClose) onClose();
    else open(null);
  }
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    const input = el.querySelector<HTMLElement>('[data-focus]');
    input?.focus();
    return () => el.close();
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      data-modal-locked={dismissible ? undefined : 'true'}
      className={cn('modal', wide && 'wide')}
      onCancel={(e) => {
        e.preventDefault();
        void close();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) void close();
      }}
    >
      <div className="modal-inner">
        <div className="modal-head">
          <h2 className="truncate">{title}</h2>
          <div className="spacer" />
          {extra}
          {dismissible && (
            <IconButton title="关闭" onClick={() => void close()}>
              <X size={20} />
            </IconButton>
          )}
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
        <div id="modal-message" />
      </div>
    </dialog>
  );
}

/**
 * Full software-window immersive workspace (fills 100% of app window without triggering OS fullscreen).
 */
export function FullWorkspace({
  title,
  subtitle,
  icon,
  accent,
  backLabel = '返回看板',
  onBack,
  extra,
  footer,
  children,
  fillBody = false,
  allowWindowToggle = true,
}: {
  title: string;
  subtitle?: string;
  icon?: string;
  accent?: CardAccent;
  backLabel?: string;
  onBack: () => void;
  extra?: ReactNode;
  footer?: ReactNode;
  children: ReactNode;
  fillBody?: boolean;
  allowWindowToggle?: boolean;
}) {
  const { mobile } = useVault();
  const [windowed, setWindowed] = useState(false);
  const hostRef = useRef<HTMLDivElement>(null);
  const backRef = useRef(onBack);
  backRef.current = onBack;

  useEffect(() => {
    const el = hostRef.current;
    const focusTarget = el?.querySelector<HTMLElement>('[data-focus]');
    focusTarget?.focus();
  }, []);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      if (document.querySelector('dialog[open]')) return;
      e.preventDefault();
      backRef.current();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  return (
    <div
      ref={hostRef}
      role="region"
      aria-label={title}
      style={accent ? accentStyle(accent) : undefined}
      className={cn('workspace-overlay', windowed && !mobile && 'windowed')}
      onClick={(e) => {
        if (windowed && !mobile && e.target === e.currentTarget) {
          onBack();
        }
      }}
    >
      <div className="workspace-sheet">
        <header className="workspace-head">
          <button type="button" className="btn back-btn" onClick={onBack} title={backLabel}>
            <ArrowLeft size={16} />
            <span className="truncate">{backLabel}</span>
          </button>
          <div className="workspace-title min-w-0">
            {icon && (
              <span className="chip">
                <Icon name={icon} size={18} />
              </span>
            )}
            <div className="min-w-0">
              <h2 className="truncate">{title}</h2>
              {subtitle && <small className="truncate">{subtitle}</small>}
            </div>
          </div>
          <div className="spacer" />
          <div className="line workspace-actions">
            {extra}
            {allowWindowToggle && !mobile && (
              <IconButton
                title={windowed ? '铺满软件窗口' : '切换为居中窗口'}
                onClick={() => setWindowed((v) => !v)}
              >
                {windowed ? <Maximize2 size={17} /> : <Minimize2 size={17} />}
              </IconButton>
            )}
            <IconButton title="关闭并返回" onClick={onBack}>
              <X size={19} />
            </IconButton>
          </div>
        </header>
        <div className={cn('workspace-body', fillBody && 'fill')}>{children}</div>
        {footer && <footer className="workspace-foot">{footer}</footer>}
        <div id="workspace-message" />
      </div>
    </div>
  );
}

export function Popover({
  label,
  trigger,
  children,
  className,
}: {
  label: string;
  trigger: ReactNode;
  children: (close: () => void) => ReactNode;
  className?: string;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const anchor = useRef<HTMLButtonElement>(null);
  function toggle() {
    const el = menu.current!;
    if (el.matches(':popover-open')) return el.hidePopover();
    const rect = anchor.current!.getBoundingClientRect();
    el.showPopover();
    const style = getComputedStyle(el);
    const gap = (side: string) => 8 + (parseFloat(style.getPropertyValue('--safe-' + side)) || 0);
    const x = Math.max(
      gap('left'),
      Math.min(rect.right - el.offsetWidth, window.innerWidth - el.offsetWidth - gap('right')),
    );
    const below = rect.bottom + 6;
    const y =
      below + el.offsetHeight <= window.innerHeight - gap('bottom')
        ? below
        : Math.max(gap('top'), rect.top - 6 - el.offsetHeight);
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    el.querySelector('button')?.focus({ preventScroll: true });
  }
  return (
    <>
      <button
        type="button"
        ref={anchor}
        title={label}
        aria-label={label}
        className={className ?? 'icon-btn'}
        onClick={toggle}
      >
        {trigger}
      </button>
      <div ref={menu} popover="auto" className="menu">
        {children(() => menu.current?.hidePopover())}
      </div>
    </>
  );
}

export function IconPicker({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  return (
    <div className="icon-picker">
      {Object.keys(icons).map((name) => (
        <IconButton
          title={name}
          key={name}
          className={value === name ? 'chosen' : ''}
          onClick={() => onChange(name)}
        >
          <Icon name={name} />
        </IconButton>
      ))}
    </div>
  );
}
