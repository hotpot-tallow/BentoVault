export type ModuleType = 'guide' | 'cheatsheet' | 'fileVault' | 'shortcuts';

export type ThemePreference = 'system' | 'light' | 'dark';

export type CardAccent =
  | 'slate'
  | 'indigo'
  | 'sky'
  | 'emerald'
  | 'amber'
  | 'rose'
  | 'violet'
  | 'teal';

export type FileCategory =
  | 'config'
  | 'csv'
  | 'code'
  | 'text'
  | 'image'
  | 'pdf'
  | 'audio'
  | 'video'
  | 'word'
  | 'excel'
  | 'binary';

export type FileSyncState = 'synced' | 'remote-only' | 'downloading' | 'local-modified';

export type FileSortMode = 'frequent' | 'recent' | 'name';

export interface LinkedFileRef {
  cardId: string;
  fileId: string;
}

export interface DesktopGridRect {
  /** 0-based column index inside a 12-column Bento grid */
  x: number;
  /** 0-based row index */
  y: number;
  /** Column span (2..12) */
  w: number;
  /** Row span (1..6) */
  h: number;
}

export interface MobileGridItem {
  /** Explicit vertical sort order on Android / mobile */
  order: number;
  /** 1 = half-width mini Bento card, 2 = full-width card */
  colSpan: 1 | 2;
  /** Visual density height preset on mobile */
  height: 'compact' | 'regular' | 'tall';
}

export interface GuideItem {
  id: string;
  title: string;
  /** Relative transparent vault path, e.g. guides/nas-webdav-setup.md */
  filePath: string;
  summary: string;
  tags: string[];
  markdown: string;
  updatedAt: string;
  /** Cross-vault links to parameter/vault files displayed under the guide title */
  linkedFiles?: LinkedFileRef[];
}

export interface GuideCardData {
  guides: GuideItem[];
  activeGuideId?: string;
}

export interface CheatsheetColumn {
  id: string;
  label: string;
  copyable?: boolean;
  monospace?: boolean;
}

export interface CheatsheetRow {
  id: string;
  cells: Record<string, string>;
  note?: string;
  tags?: string[];
}

export interface CheatsheetCardData {
  /** Relative transparent vault path, e.g. tables/hardware-ports.json */
  tablePath: string;
  viewMode: 'table' | 'kv';
  columns: CheatsheetColumn[];
  rows: CheatsheetRow[];
}

export interface VaultFileItem {
  id: string;
  name: string;
  /** Relative transparent vault path, e.g. files/hardware/router-config.yaml */
  relativePath: string;
  extension: string;
  category: FileCategory;
  mimeType: string;
  sizeBytes: number;
  note: string;
  tags: string[];
  updatedAt: string;
  syncState: FileSyncState;
  /** User manually pinned large file to stay cached offline */
  pinnedOffline: boolean;
  /** User manually pinned file to the top of its file vault list */
  pinnedTop?: boolean;
  /** Cumulative open / preview / copy counter for frequency-first sorting */
  openCount?: number;
  /** Last opened / copied ISO timestamp for recency sorting and tie-breaking */
  lastOpenedAt?: string;
  /** Inline UTF-8 text content for config/csv/code/text files */
  textContent?: string;
  /** Data URL or object URL for browser preview (image/pdf/audio/video/office) */
  previewDataUrl?: string;
  /** Optional base64 payload for browser-side office parsing (docx/xlsx) */
  binaryBase64?: string;
  /** Transient hint telling Rust backend to copy real bytes from this existing disk path before overwriting it */
  conflictSourceRelativePath?: string;
}

export interface FileVaultCardData {
  folderPath: string;
  sortMode?: FileSortMode;
  files: VaultFileItem[];
}

export interface ShortcutItem {
  id: string;
  kind: 'url' | 'snippet';
  label: string;
  /** URL for bookmarks, or raw command/text for one-click copy snippets */
  value: string;
  note?: string;
  icon?: string;
  tags?: string[];
}

export interface ShortcutsCardData {
  items: ShortcutItem[];
}

export interface BaseBentoCard {
  id: string;
  boardId: string;
  type: ModuleType;
  title: string;
  subtitle?: string;
  icon: string;
  accent: CardAccent;
  tags: string[];
  createdAt: string;
  updatedAt: string;
  desktopLayout: DesktopGridRect;
  mobileLayout: MobileGridItem;
}

export interface GuideBentoCard extends BaseBentoCard {
  type: 'guide';
  data: GuideCardData;
}

export interface CheatsheetBentoCard extends BaseBentoCard {
  type: 'cheatsheet';
  data: CheatsheetCardData;
}

export interface FileVaultBentoCard extends BaseBentoCard {
  type: 'fileVault';
  data: FileVaultCardData;
}

export interface ShortcutsBentoCard extends BaseBentoCard {
  type: 'shortcuts';
  data: ShortcutsCardData;
}

export type BentoCard =
  | GuideBentoCard
  | CheatsheetBentoCard
  | FileVaultBentoCard
  | ShortcutsBentoCard;

export interface Board {
  id: string;
  name: string;
  icon: string;
  description?: string;
  order: number;
  createdAt: string;
  updatedAt: string;
}

export interface WebDavConfig {
  enabled: boolean;
  endpointUrl: string;
  remoteBasePath: string;
  username: string;
  password: string;
  autoSyncOnOpen: boolean;
  autoPushOnEdit: boolean;
  allowSelfSignedTls: boolean;
  /** Threshold in MB above which files sync as metadata-only until opened or pinned */
  largeFileThresholdMb: number;
}

export interface SyncConflictItem {
  id: string;
  relativePath: string;
  cardId?: string;
  boardId?: string;
  title: string;
  localDevice: string;
  remoteDevice: string;
  localUpdatedAt: string;
  remoteUpdatedAt: string;
  localPreview: string;
  remotePreview: string;
  conflictCopyPath: string;
}

export type SyncStatusKind = 'idle' | 'syncing' | 'synced' | 'offline' | 'conflict' | 'error';

export interface SyncStatus {
  kind: SyncStatusKind;
  lastSyncedAt: string | null;
  pendingUploads: number;
  message: string;
  conflicts: SyncConflictItem[];
}

export interface VaultSnapshot {
  version: number;
  vaultName: string;
  vaultRootPath: string;
  theme: ThemePreference;
  activeBoardId: string;
  boards: Board[];
  cards: BentoCard[];
  webdav: WebDavConfig;
  syncStatus: SyncStatus;
}

export interface SearchHit {
  id: string;
  kind: 'board' | 'card' | 'guide' | 'file' | 'cheatsheet-row' | 'shortcut';
  boardId: string;
  boardName: string;
  cardId?: string;
  cardTitle?: string;
  moduleType?: ModuleType;
  itemId?: string;
  title: string;
  subtitle: string;
  matchedFields: string[];
  tags: string[];
  score: number;
}

export interface SearchFilters {
  moduleTypes?: ModuleType[];
  tag?: string;
  boardId?: string;
}

export interface BootstrapState {
  needsFolderSelection: boolean;
  vaultRootPath: string | null;
  defaultVaultPath?: string | null;
  deviceName: string;
  platform: string;
  webdav: WebDavConfig;
}

export interface FolderInspection {
  path: string;
  exists: boolean;
  hasExistingVault: boolean;
  isEmpty: boolean;
  fileCount: number;
}

export interface WebDavTestResult {
  ok: boolean;
  statusCode: number | null;
  message: string;
  remoteHasVault: boolean;
}

export interface ExternalScanResult {
  changedFiles: string[];
  snapshot: VaultSnapshot;
}

export interface SyncRunResult {
  status: SyncStatus;
  snapshot: VaultSnapshot;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  remoteOnlyIndexed: number;
}

/**
 * Clean storage & sync contract between the React Bento UI (Phase 1)
 * and the Tauri v2 + Rust / WebDAV native backend (Phase 2).
 */
export interface VaultService {
  readonly mode: 'browser-mock' | 'tauri-native';
  getBootstrapState(): Promise<BootstrapState>;
  pickVaultFolder(): Promise<string | null>;
  inspectVaultFolder(path: string): Promise<FolderInspection>;
  initVaultFolder(
    folderPath: string,
    mode: 'open' | 'empty' | 'demo' | 'pull-webdav',
    seedSnapshot?: VaultSnapshot,
    webdav?: WebDavConfig,
  ): Promise<VaultSnapshot>;
  loadSnapshot(): Promise<VaultSnapshot>;
  saveSnapshot(snapshot: VaultSnapshot): Promise<void>;
  acknowledgeSnapshot?(snapshot: VaultSnapshot): Promise<void>;
  resetToDemo(): Promise<VaultSnapshot>;
  testWebDavConnection(webdav: WebDavConfig): Promise<WebDavTestResult>;
  scanExternalChanges(current: VaultSnapshot): Promise<ExternalScanResult | null>;
  triggerSync(snapshot: VaultSnapshot): Promise<SyncStatus>;
  syncAndReload(snapshot: VaultSnapshot): Promise<SyncRunResult>;
  downloadRemoteFile(file: VaultFileItem): Promise<VaultFileItem>;
  importLocalFiles?(folderPath: string, existingNames: string[]): Promise<VaultFileItem[] | null>;
  copyVaultFiles?(copies: Array<[string, string]>): Promise<void>;
  flushPendingWork?(): Promise<void>;
  openWithSystemApp(file: VaultFileItem): Promise<{ supported: boolean; message: string }>;
  resolveConflict(
    snapshot: VaultSnapshot,
    conflictId: string,
    strategy: 'keep-local' | 'keep-remote' | 'keep-both',
  ): Promise<VaultSnapshot>;
}
