import { useEffect, useRef } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { ConfirmOptions } from '@/lib/vaultContext';
import { IconButton } from './shared';

export function ConfirmDialog({
  request,
  onResolve,
}: {
  request: ConfirmOptions;
  onResolve: (accepted: boolean) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  const settledRef = useRef(false);

  function settle(accepted: boolean) {
    if (settledRef.current) return;
    settledRef.current = true;
    onResolve(accepted);
  }

  useEffect(() => {
    settledRef.current = false;
    const el = ref.current!;
    if (!el.open) el.showModal();
    cancelBtnRef.current?.focus();
    return () => {
      if (el.open) el.close();
    };
  }, [request]);

  const tone = request.tone ?? 'warning';
  const title = request.title ?? (tone === 'danger' ? '确认删除' : '请确认');
  const confirmLabel = request.confirmLabel ?? (tone === 'danger' ? '确认删除' : '确定');
  const cancelLabel = request.cancelLabel ?? '取消';

  return (
    <dialog
      ref={ref}
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
      data-confirm-dialog="true"
      data-modal-locked="true"
      className="modal confirm-modal"
      onCancel={(e) => {
        e.preventDefault();
        settle(false);
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) settle(false);
      }}
    >
      <div className="modal-inner">
        <div className="modal-head">
          <span className={cn('confirm-icon', tone)}>
            <TriangleAlert size={18} />
          </span>
          <h2 className="truncate">{title}</h2>
          <div className="spacer" />
          <IconButton title="取消" onClick={() => settle(false)}>
            <X size={19} />
          </IconButton>
        </div>
        <div className="modal-body confirm-body">
          <p>{request.message}</p>
        </div>
        <div className="modal-foot">
          <div className="spacer" />
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn"
            onClick={() => settle(false)}
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            className={cn('btn', tone === 'danger' ? 'danger-solid' : 'primary')}
            onClick={() => settle(true)}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </dialog>
  );
}
