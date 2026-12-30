import { createContext, useContext } from 'react';
import type { AvailableUpdate } from '@/lib/updater';
import type { BentoCard, VaultSnapshot } from '@/types/vault';

export type Page =
  | { kind: 'search' | 'settings' | 'conflicts' | 'update' }
  | { kind: 'board'; id?: string }
  | { kind: 'applyTemplate'; id: string }
  | { kind: 'card'; id?: string }
  | { kind: 'expand'; id: string }
  | { kind: 'detail'; id: string; item?: string; from?: Page | null };

export interface ExternalSnapshotGuard {
  rev: number;
  root: string;
}

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'warning';
}

interface Workspace {
  vault: VaultSnapshot;
  change: (edit: (current: VaultSnapshot) => VaultSnapshot) => boolean;
  applyExternalSnapshot: (next: VaultSnapshot, guard?: ExternalSnapshotGuard) => boolean;
  captureExternalGuard: () => ExternalSnapshotGuard | null;
  replaceVault: (next: VaultSnapshot) => void;
  canAcceptExternalReload: () => boolean;
  ensurePersistedBeforeUpdate: () => Promise<boolean>;
  platform: string;
  save: (card: BentoCard) => void;
  open: (page: Page | null) => void;
  confirm: (options: ConfirmOptions) => Promise<boolean>;
  recordFileAccess: (cardId: string, fileId: string) => void;
  openFile: (cardId: string, fileId: string, from?: Page | null) => void;
  availableUpdate: AvailableUpdate | null;
  setAvailableUpdate: (update: AvailableUpdate | null) => void;
  notify: (message: string) => void;
  dark: boolean;
  mobile: boolean;
}

export const VaultContext = createContext<Workspace>(null!);
export const useVault = () => useContext(VaultContext);
