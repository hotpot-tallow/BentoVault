use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkedFileRef {
    pub card_id: String,
    pub file_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopGridRect {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileGridItem {
    pub order: i32,
    pub col_span: i32,
    pub height: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideItem {
    pub id: String,
    pub title: String,
    pub file_path: String,
    pub summary: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub markdown: String,
    pub updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_files: Option<Vec<LinkedFileRef>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GuideCardData {
    #[serde(default)]
    pub guides: Vec<GuideItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_guide_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheatsheetColumn {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub copyable: Option<bool>,
    #[serde(default)]
    pub monospace: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheatsheetRow {
    pub id: String,
    #[serde(default)]
    pub cells: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheatsheetCardData {
    pub table_path: String,
    pub view_mode: String,
    #[serde(default)]
    pub columns: Vec<CheatsheetColumn>,
    #[serde(default)]
    pub rows: Vec<CheatsheetRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultFileItem {
    pub id: String,
    pub name: String,
    pub relative_path: String,
    pub extension: String,
    pub category: String,
    pub mime_type: String,
    pub size_bytes: u64,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub tags: Vec<String>,
    pub updated_at: String,
    pub sync_state: String,
    #[serde(default)]
    pub pinned_offline: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_top: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub open_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_opened_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_content: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview_data_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary_base64: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conflict_source_relative_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileVaultCardData {
    pub folder_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_mode: Option<String>,
    #[serde(default)]
    pub files: Vec<VaultFileItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutItem {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub value: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub tags: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutsCardData {
    #[serde(default)]
    pub items: Vec<ShortcutItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum BentoCard {
    #[serde(rename = "guide", rename_all = "camelCase")]
    Guide {
        id: String,
        board_id: String,
        title: String,
        #[serde(default)]
        subtitle: Option<String>,
        icon: String,
        accent: String,
        #[serde(default)]
        tags: Vec<String>,
        created_at: String,
        updated_at: String,
        desktop_layout: DesktopGridRect,
        mobile_layout: MobileGridItem,
        data: GuideCardData,
    },
    #[serde(rename = "cheatsheet", rename_all = "camelCase")]
    Cheatsheet {
        id: String,
        board_id: String,
        title: String,
        #[serde(default)]
        subtitle: Option<String>,
        icon: String,
        accent: String,
        #[serde(default)]
        tags: Vec<String>,
        created_at: String,
        updated_at: String,
        desktop_layout: DesktopGridRect,
        mobile_layout: MobileGridItem,
        data: CheatsheetCardData,
    },
    #[serde(rename = "fileVault", rename_all = "camelCase")]
    FileVault {
        id: String,
        board_id: String,
        title: String,
        #[serde(default)]
        subtitle: Option<String>,
        icon: String,
        accent: String,
        #[serde(default)]
        tags: Vec<String>,
        created_at: String,
        updated_at: String,
        desktop_layout: DesktopGridRect,
        mobile_layout: MobileGridItem,
        data: FileVaultCardData,
    },
    #[serde(rename = "shortcuts", rename_all = "camelCase")]
    Shortcuts {
        id: String,
        board_id: String,
        title: String,
        #[serde(default)]
        subtitle: Option<String>,
        icon: String,
        accent: String,
        #[serde(default)]
        tags: Vec<String>,
        created_at: String,
        updated_at: String,
        desktop_layout: DesktopGridRect,
        mobile_layout: MobileGridItem,
        data: ShortcutsCardData,
    },
}

impl BentoCard {
    pub fn board_id(&self) -> &str {
        match self {
            BentoCard::Guide { board_id, .. }
            | BentoCard::Cheatsheet { board_id, .. }
            | BentoCard::FileVault { board_id, .. }
            | BentoCard::Shortcuts { board_id, .. } => board_id,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Board {
    pub id: String,
    pub name: String,
    pub icon: String,
    #[serde(default)]
    pub description: Option<String>,
    pub order: i32,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub endpoint_url: String,
    #[serde(default = "default_remote_base_path")]
    pub remote_base_path: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default = "default_true")]
    pub auto_sync_on_open: bool,
    #[serde(default = "default_true")]
    pub auto_push_on_edit: bool,
    #[serde(default)]
    pub allow_self_signed_tls: bool,
    #[serde(default = "default_threshold_mb")]
    pub large_file_threshold_mb: u64,
}

fn default_remote_base_path() -> String {
    "/BentoVault".to_string()
}

fn default_true() -> bool {
    true
}

fn default_threshold_mb() -> u64 {
    100
}

impl Default for WebDavConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            endpoint_url: String::new(),
            remote_base_path: default_remote_base_path(),
            username: String::new(),
            password: String::new(),
            auto_sync_on_open: true,
            auto_push_on_edit: true,
            allow_self_signed_tls: false,
            large_file_threshold_mb: 100,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictItem {
    pub id: String,
    pub relative_path: String,
    #[serde(default)]
    pub card_id: Option<String>,
    #[serde(default)]
    pub board_id: Option<String>,
    pub title: String,
    pub local_device: String,
    pub remote_device: String,
    pub local_updated_at: String,
    pub remote_updated_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_etag: Option<String>,
    pub local_preview: String,
    pub remote_preview: String,
    pub conflict_copy_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncStatus {
    pub kind: String,
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub pending_uploads: u64,
    pub message: String,
    #[serde(default)]
    pub conflicts: Vec<SyncConflictItem>,
}

impl Default for SyncStatus {
    fn default() -> Self {
        Self {
            kind: "offline".to_string(),
            last_synced_at: None,
            pending_uploads: 0,
            message: "本地离线模式（未启用 WebDAV）".to_string(),
            conflicts: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSnapshot {
    pub version: u32,
    pub vault_name: String,
    pub vault_root_path: String,
    pub theme: String,
    pub active_board_id: String,
    pub boards: Vec<Board>,
    pub cards: Vec<BentoCard>,
    #[serde(default)]
    pub webdav: WebDavConfig,
    #[serde(default)]
    pub sync_status: SyncStatus,
}

/// Stored ONLY in `<app_config_dir>/device-config.json` (never synced to WebDAV).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceConfig {
    pub vault_root_path: Option<String>,
    pub device_name: String,
    #[serde(default)]
    pub webdav: WebDavConfig,
    /// Per-vault WebDAV isolation keyed by normalized local vault root path.
    #[serde(default)]
    pub vault_webdav_configs: BTreeMap<String, WebDavConfig>,
}

impl Default for DeviceConfig {
    fn default() -> Self {
        let host = hostname::get()
            .ok()
            .and_then(|s| s.into_string().ok())
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "BentoVault-Device".to_string());
        Self {
            vault_root_path: None,
            device_name: host,
            webdav: WebDavConfig::default(),
            vault_webdav_configs: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMetaDisk {
    pub version: u32,
    pub vault_name: String,
    pub theme: String,
    pub active_board_id: String,
    pub boards: Vec<Board>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoardDiskFile {
    pub board_id: String,
    pub cards: Vec<BentoCard>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDiskFile {
    pub view_mode: String,
    pub columns: Vec<CheatsheetColumn>,
    pub rows: Vec<CheatsheetRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestEntry {
    pub sha256: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub remote_etag: Option<String>,
    pub remote_modified: Option<String>,
    pub synced_at: String,
    #[serde(default)]
    pub remote_only: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncManifest {
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_identity: Option<String>,
    #[serde(default)]
    pub last_synced_at: Option<String>,
    #[serde(default)]
    pub files: HashMap<String, ManifestEntry>,
    /// Explicitly removed cloud-only references, bound to the last seen remote ETag.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub pending_remote_deletes: HashMap<String, String>,
    #[serde(default)]
    pub conflicts: Vec<SyncConflictItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BootstrapState {
    pub needs_folder_selection: bool,
    pub vault_root_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_vault_path: Option<String>,
    pub device_name: String,
    pub platform: String,
    pub webdav: WebDavConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderInspection {
    pub path: String,
    pub exists: bool,
    pub has_existing_vault: bool,
    pub is_empty: bool,
    pub file_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WebDavTestResult {
    pub ok: bool,
    pub status_code: Option<u16>,
    pub message: String,
    pub remote_has_vault: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalScanResult {
    pub changed_files: Vec<String>,
    pub snapshot: VaultSnapshot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRunResult {
    pub status: SyncStatus,
    pub snapshot: VaultSnapshot,
    pub uploaded: usize,
    pub downloaded: usize,
    pub deleted_local: usize,
    pub deleted_remote: usize,
    pub remote_only_indexed: usize,
}
