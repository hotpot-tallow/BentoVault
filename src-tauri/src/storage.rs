use crate::models::{
    BentoCard, BoardDiskFile, DeviceConfig, ExternalScanResult, FolderInspection, SyncManifest,
    SyncStatus, TableDiskFile, VaultFileItem, VaultMetaDisk, VaultSnapshot,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;
use walkdir::WalkDir;

const MAX_INLINE_TEXT_BYTES: u64 = 5 * 1024 * 1024;
const MAX_INLINE_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;

pub fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

pub fn normalize_rel_path(rel: &str) -> Result<String, String> {
    let replaced = rel.replace('\\', "/");
    let trimmed = replaced.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err("路径不能为空".to_string());
    }
    let path = Path::new(trimmed);
    let mut parts: Vec<String> = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(os) => {
                let s = os.to_string_lossy();
                if !s.is_empty() {
                    parts.push(s.into_owned());
                }
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("非法相对路径（禁止越权访问）: {}", rel));
            }
        }
    }
    if parts.is_empty() {
        return Err(format!("无效相对路径: {}", rel));
    }
    Ok(parts.join("/"))
}

pub fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let norm = normalize_rel_path(rel)?;
    let mut out = root.to_path_buf();
    for seg in norm.split('/') {
        out.push(seg);
    }
    Ok(out)
}

pub fn sha256_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn file_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn mtime_to_iso(meta: &fs::Metadata) -> String {
    meta.modified()
        .ok()
        .map(|t| {
            let dt: DateTime<Utc> = t.into();
            dt.to_rfc3339()
        })
        .unwrap_or_else(now_iso)
}

pub fn device_config_path(app_config_dir: &Path) -> PathBuf {
    app_config_dir.join("device-config.json")
}

pub fn load_device_config(app_config_dir: &Path) -> DeviceConfig {
    let path = device_config_path(app_config_dir);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<DeviceConfig>(&raw) {
            return cfg;
        }
    }
    DeviceConfig::default()
}

pub fn save_device_config(app_config_dir: &Path, cfg: &DeviceConfig) -> Result<(), String> {
    fs::create_dir_all(app_config_dir).map_err(|e| format!("无法创建配置目录: {}", e))?;
    let path = device_config_path(app_config_dir);
    let data = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    atomic_write(&path, data.as_bytes())
}

pub fn manifest_path(root: &Path) -> PathBuf {
    root.join(".bentovault").join("sync-manifest.json")
}

pub fn conflicts_dir(root: &Path) -> PathBuf {
    root.join(".bentovault").join("conflicts")
}

pub fn load_manifest(root: &Path) -> SyncManifest {
    let path = manifest_path(root);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(mut manifest) = serde_json::from_str::<SyncManifest>(&raw) {
            if manifest.version == 0 {
                manifest.version = 1;
            }
            return manifest;
        }
    }
    SyncManifest {
        version: 1,
        ..Default::default()
    }
}

pub fn save_manifest(root: &Path, manifest: &SyncManifest) -> Result<(), String> {
    let path = manifest_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建 .bentovault 目录: {}", e))?;
    }
    let json = serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?;
    atomic_write(&path, json.as_bytes())
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 ({}): {}", parent.display(), e))?;
    }
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension().and_then(|s| s.to_str()).unwrap_or("bv")
    ));
    fs::write(&tmp, bytes).map_err(|e| format!("写入临时文件失败 ({}): {}", tmp.display(), e))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| format!("提交文件写入失败 ({}): {}", path.display(), e))
}

pub fn inspect_folder(path: &Path) -> FolderInspection {
    let exists = path.exists() && path.is_dir();
    let has_existing_vault = exists && path.join("vault.json").is_file();
    let mut file_count = 0usize;
    if exists {
        if let Ok(entries) = fs::read_dir(path) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !name.starts_with('.') {
                    file_count += 1;
                }
            }
        }
    }
    FolderInspection {
        path: path.to_string_lossy().into_owned(),
        exists,
        has_existing_vault,
        is_empty: file_count == 0,
        file_count,
    }
}

pub fn ensure_vault_dirs(root: &Path) -> Result<(), String> {
    for sub in ["boards", "guides", "tables", "files", "assets/images", ".bentovault/conflicts"] {
        fs::create_dir_all(root.join(sub))
            .map_err(|e| format!("无法初始化目录 {}: {}", sub, e))?;
    }
    Ok(())
}

fn is_text_category(category: &str) -> bool {
    matches!(category, "config" | "csv" | "code" | "text")
}

fn decode_data_url_bytes(data_url: &str) -> Option<Vec<u8>> {
    let comma = data_url.find(',')?;
    let meta = &data_url[..comma];
    let payload = &data_url[comma + 1..];
    if meta.contains(";base64") {
        base64::engine::general_purpose::STANDARD.decode(payload).ok()
    } else {
        percent_encoding::percent_decode_str(payload)
            .decode_utf8()
            .ok()
            .map(|s| s.into_owned().into_bytes())
    }
}

/// Persists a VaultSnapshot into the transparent plaintext directory layout:
/// - `vault.json` (vault & board list, no WebDAV password)
/// - `boards/<boardId>.json` (card metadata + layouts + links + counters, without bulky inline contents)
/// - `guides/*.md` (real UTF-8 Markdown files)
/// - `tables/*.json` (real structured cheatsheet JSON files)
/// - `files/**` (real parameter/media/office/binary files)
pub fn save_vault_to_disk(root: &Path, snapshot: &VaultSnapshot) -> Result<(), String> {
    ensure_vault_dirs(root)?;

    let meta = VaultMetaDisk {
        version: snapshot.version,
        vault_name: snapshot.vault_name.clone(),
        theme: snapshot.theme.clone(),
        active_board_id: snapshot.active_board_id.clone(),
        boards: snapshot.boards.clone(),
    };
    let meta_json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
    atomic_write(&root.join("vault.json"), meta_json.as_bytes())?;

    let mut cards_by_board: HashMap<String, Vec<BentoCard>> = HashMap::new();
    for b in &snapshot.boards {
        cards_by_board.entry(b.id.clone()).or_default();
    }

    let mut active_guide_paths: HashSet<String> = HashSet::new();
    let mut active_table_paths: HashSet<String> = HashSet::new();
    let mut active_file_paths: HashSet<String> = HashSet::new();

    for card in &snapshot.cards {
        let mut stripped = card.clone();
        match &mut stripped {
            BentoCard::Guide { data, .. } => {
                for guide in &mut data.guides {
                    let rel = normalize_rel_path(&guide.file_path)?;
                    guide.file_path = rel.clone();
                    active_guide_paths.insert(rel.clone());
                    let disk_path = safe_join(root, &rel)?;
                    let should_write = match fs::read_to_string(&disk_path) {
                        Ok(existing) => existing != guide.markdown,
                        Err(_) => true,
                    };
                    if should_write {
                        atomic_write(&disk_path, guide.markdown.as_bytes())?;
                    }
                    // Keep board JSON clean and lightweight; canonical markdown lives in guides/*.md
                    guide.markdown.clear();
                }
            }
            BentoCard::Cheatsheet { data, .. } => {
                let rel = normalize_rel_path(&data.table_path)?;
                data.table_path = rel.clone();
                active_table_paths.insert(rel.clone());
                let table_disk = TableDiskFile {
                    view_mode: data.view_mode.clone(),
                    columns: data.columns.clone(),
                    rows: data.rows.clone(),
                };
                let table_json =
                    serde_json::to_string_pretty(&table_disk).map_err(|e| e.to_string())?;
                let disk_path = safe_join(root, &rel)?;
                let should_write = match fs::read_to_string(&disk_path) {
                    Ok(existing) => existing != table_json,
                    Err(_) => true,
                };
                if should_write {
                    atomic_write(&disk_path, table_json.as_bytes())?;
                }
                data.rows.clear();
            }
            BentoCard::FileVault { data, .. } => {
                let folder_rel = normalize_rel_path(&data.folder_path)?;
                data.folder_path = folder_rel;
                for file in &mut data.files {
                    let rel = normalize_rel_path(&file.relative_path)?;
                    file.relative_path = rel.clone();
                    active_file_paths.insert(rel.clone());
                    let disk_path = safe_join(root, &rel)?;

                    if file.sync_state != "remote-only" {
                        if let Some(text) = &file.text_content {
                            let should_write = match fs::read_to_string(&disk_path) {
                                Ok(existing) => existing != *text,
                                Err(_) => true,
                            };
                            if should_write {
                                atomic_write(&disk_path, text.as_bytes())?;
                            }
                            file.size_bytes = text.len() as u64;
                        } else if let Some(b64) = &file.binary_base64 {
                            if !disk_path.exists() {
                                if let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) {
                                    atomic_write(&disk_path, &bytes)?;
                                    file.size_bytes = bytes.len() as u64;
                                }
                            }
                        } else if let Some(url) = &file.preview_data_url {
                            if !disk_path.exists() {
                                if let Some(bytes) = decode_data_url_bytes(url) {
                                    atomic_write(&disk_path, &bytes)?;
                                    file.size_bytes = bytes.len() as u64;
                                }
                            }
                        }
                    }

                    // Never store bulky file contents inside board JSON
                    file.text_content = None;
                    file.preview_data_url = None;
                    file.binary_base64 = None;
                }
            }
            BentoCard::Shortcuts { .. } => {}
        }

        cards_by_board
            .entry(stripped.board_id().to_string())
            .or_default()
            .push(stripped);
    }

    // Write boards/<boardId>.json and prune deleted boards
    let boards_dir = root.join("boards");
    let mut active_board_files: HashSet<String> = HashSet::new();
    for (board_id, cards) in cards_by_board {
        let filename = format!("{}.json", board_id);
        active_board_files.insert(filename.clone());
        let payload = BoardDiskFile { board_id, cards };
        let json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
        let path = boards_dir.join(&filename);
        let should_write = match fs::read_to_string(&path) {
            Ok(existing) => existing != json,
            Err(_) => true,
        };
        if should_write {
            atomic_write(&path, json.as_bytes())?;
        }
    }
    if let Ok(entries) = fs::read_dir(&boards_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json") && !active_board_files.contains(&name) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    // Prune deleted guides and tables cleanly (keep user files in files/ unless explicitly removed)
    prune_removed_files(root, "guides", &active_guide_paths);
    prune_removed_files(root, "tables", &active_table_paths);
    prune_removed_files(root, "files", &active_file_paths);

    Ok(())
}

fn prune_removed_files(root: &Path, subdir: &str, keep_rel_paths: &HashSet<String>) {
    let dir = root.join(subdir);
    if !dir.exists() {
        return;
    }
    for entry in WalkDir::new(&dir).into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            if !keep_rel_paths.contains(&rel_str) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

fn hydrate_file_from_disk(root: &Path, file: &mut VaultFileItem, manifest: &SyncManifest) {
    let Ok(disk_path) = safe_join(root, &file.relative_path) else {
        return;
    };
    let manifest_entry = manifest.files.get(&file.relative_path);

    if disk_path.is_file() {
        if let Ok(meta) = fs::metadata(&disk_path) {
            file.size_bytes = meta.len();
            if file.sync_state == "remote-only" {
                file.sync_state = "synced".to_string();
            }
        }
        if is_text_category(&file.category) && file.size_bytes <= MAX_INLINE_TEXT_BYTES {
            if let Ok(text) = fs::read_to_string(&disk_path) {
                file.text_content = Some(text);
            }
        } else if file.size_bytes <= MAX_INLINE_PREVIEW_BYTES {
            match file.category.as_str() {
                "image" | "pdf" | "audio" | "video" => {
                    if let Ok(bytes) = fs::read(&disk_path) {
                        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
                        file.preview_data_url =
                            Some(format!("data:{};base64,{}", file.mime_type, encoded));
                    }
                }
                "word" | "excel" => {
                    if let Ok(bytes) = fs::read(&disk_path) {
                        file.binary_base64 =
                            Some(base64::engine::general_purpose::STANDARD.encode(bytes));
                    }
                }
                _ => {}
            }
        }
    } else if manifest_entry.map(|m| m.remote_only).unwrap_or(false) {
        file.sync_state = "remote-only".to_string();
        if let Some(m) = manifest_entry {
            file.size_bytes = m.size;
        }
    }
}

pub fn load_vault_from_disk(
    root: &Path,
    device_cfg: &DeviceConfig,
) -> Result<VaultSnapshot, String> {
    let meta_path = root.join("vault.json");
    let meta_raw = fs::read_to_string(&meta_path)
        .map_err(|e| format!("无法读取仓库元文件 vault.json: {}", e))?;
    let meta: VaultMetaDisk =
        serde_json::from_str(&meta_raw).map_err(|e| format!("vault.json 格式错误: {}", e))?;

    let manifest = load_manifest(root);
    let mut cards: Vec<BentoCard> = Vec::new();

    for board in &meta.boards {
        let board_path = root.join("boards").join(format!("{}.json", board.id));
        let Ok(raw) = fs::read_to_string(&board_path) else {
            continue;
        };
        let Ok(board_file) = serde_json::from_str::<BoardDiskFile>(&raw) else {
            continue;
        };

        for mut card in board_file.cards {
            match &mut card {
                BentoCard::Guide { data, .. } => {
                    for guide in &mut data.guides {
                        if let Ok(disk_path) = safe_join(root, &guide.file_path) {
                            if let Ok(md) = fs::read_to_string(&disk_path) {
                                guide.markdown = md;
                            }
                            if guide.updated_at.is_empty() {
                                if let Ok(m) = fs::metadata(&disk_path) {
                                    guide.updated_at = mtime_to_iso(&m);
                                }
                            }
                        }
                    }
                }
                BentoCard::Cheatsheet { data, .. } => {
                    if let Ok(disk_path) = safe_join(root, &data.table_path) {
                        if let Ok(t_raw) = fs::read_to_string(&disk_path) {
                            if let Ok(table) = serde_json::from_str::<TableDiskFile>(&t_raw) {
                                data.view_mode = table.view_mode;
                                data.columns = table.columns;
                                data.rows = table.rows;
                            }
                        }
                    }
                }
                BentoCard::FileVault { data, .. } => {
                    if data.sort_mode.is_none() {
                        data.sort_mode = Some("frequent".to_string());
                    }
                    for file in &mut data.files {
                        hydrate_file_from_disk(root, file, &manifest);
                    }
                }
                BentoCard::Shortcuts { .. } => {}
            }
            cards.push(card);
        }
    }

    let sync_status = build_sync_status(&device_cfg.webdav, &manifest);

    Ok(VaultSnapshot {
        version: meta.version,
        vault_name: meta.vault_name,
        vault_root_path: root.to_string_lossy().into_owned(),
        theme: meta.theme,
        active_board_id: meta.active_board_id,
        boards: meta.boards,
        cards,
        webdav: device_cfg.webdav.clone(),
        sync_status,
    })
}

pub fn build_sync_status(
    webdav: &crate::models::WebDavConfig,
    manifest: &SyncManifest,
) -> SyncStatus {
    if !webdav.enabled || webdav.endpoint_url.trim().is_empty() {
        return SyncStatus {
            kind: "offline".to_string(),
            last_synced_at: manifest.last_synced_at.clone(),
            pending_uploads: 0,
            message: "本地离线模式（未启用 WebDAV）".to_string(),
            conflicts: manifest.conflicts.clone(),
        };
    }
    if !manifest.conflicts.is_empty() {
        return SyncStatus {
            kind: "conflict".to_string(),
            last_synced_at: manifest.last_synced_at.clone(),
            pending_uploads: 0,
            message: format!("检测到 {} 个多端冲突副本待处理", manifest.conflicts.len()),
            conflicts: manifest.conflicts.clone(),
        };
    }
    SyncStatus {
        kind: if manifest.last_synced_at.is_some() {
            "synced".to_string()
        } else {
            "idle".to_string()
        },
        last_synced_at: manifest.last_synced_at.clone(),
        pending_uploads: 0,
        message: if manifest.last_synced_at.is_some() {
            "已连接自建 WebDAV · 增量同步正常".to_string()
        } else {
            "已配置 WebDAV · 等待首次同步".to_string()
        },
        conflicts: Vec::new(),
    }
}

/// Scans the transparent plaintext vault directory for external edits made by VS Code,
/// Word, Excel, MCP/CLI agents, or file managers since the last loaded snapshot.
pub fn scan_external_disk_changes(
    root: &Path,
    current: &VaultSnapshot,
    device_cfg: &DeviceConfig,
) -> Result<ExternalScanResult, String> {
    let mut changed_files: Vec<String> = Vec::new();
    let fresh = load_vault_from_disk(root, device_cfg)?;

    // 1. Detect board-level or vault-level additions/edits (e.g., created by MCP/CLI agent)
    let cur_board_json = serde_json::to_string(&current.boards).unwrap_or_default();
    let fresh_board_json = serde_json::to_string(&fresh.boards).unwrap_or_default();
    if cur_board_json != fresh_board_json {
        changed_files.push("vault.json".to_string());
    }

    // 2. Compare card-level metadata, guides, tables, files, and shortcuts
    let mut old_cards_by_id: HashMap<String, String> = HashMap::new();
    let mut old_guides: HashMap<String, String> = HashMap::new();
    let mut old_files: HashMap<String, (u64, Option<String>)> = HashMap::new();
    let mut old_tables: HashMap<String, String> = HashMap::new();

    for card in &current.cards {
        let (cid, serialized) = match card {
            BentoCard::Guide { id, .. }
            | BentoCard::Cheatsheet { id, .. }
            | BentoCard::FileVault { id, .. }
            | BentoCard::Shortcuts { id, .. } => {
                (id.clone(), serde_json::to_string(card).unwrap_or_default())
            }
        };
        old_cards_by_id.insert(cid, serialized);

        match card {
            BentoCard::Guide { data, .. } => {
                for g in &data.guides {
                    old_guides.insert(g.file_path.clone(), g.markdown.clone());
                }
            }
            BentoCard::FileVault { data, .. } => {
                for f in &data.files {
                    old_files.insert(
                        f.relative_path.clone(),
                        (f.size_bytes, f.text_content.clone()),
                    );
                }
            }
            BentoCard::Cheatsheet { data, .. } => {
                old_tables.insert(
                    data.table_path.clone(),
                    serde_json::to_string(data).unwrap_or_default(),
                );
            }
            BentoCard::Shortcuts { .. } => {}
        }
    }

    for card in &fresh.cards {
        let (cid, board_id, serialized) = match card {
            BentoCard::Guide { id, board_id, .. }
            | BentoCard::Cheatsheet { id, board_id, .. }
            | BentoCard::FileVault { id, board_id, .. }
            | BentoCard::Shortcuts { id, board_id, .. } => (
                id.clone(),
                board_id.clone(),
                serde_json::to_string(card).unwrap_or_default(),
            ),
        };

        let mut card_reported = false;
        match card {
            BentoCard::Guide { data, .. } => {
                for g in &data.guides {
                    if old_guides.get(&g.file_path) != Some(&g.markdown) {
                        changed_files.push(g.file_path.clone());
                        card_reported = true;
                    }
                }
            }
            BentoCard::FileVault { data, .. } => {
                for f in &data.files {
                    let prev = old_files.get(&f.relative_path);
                    let changed = match prev {
                        None => true,
                        Some((sz, txt)) => *sz != f.size_bytes || *txt != f.text_content,
                    };
                    if changed {
                        changed_files.push(f.relative_path.clone());
                        card_reported = true;
                    }
                }
            }
            BentoCard::Cheatsheet { data, .. } => {
                let fresh_tbl = serde_json::to_string(data).unwrap_or_default();
                if old_tables.get(&data.table_path) != Some(&fresh_tbl) {
                    changed_files.push(data.table_path.clone());
                    card_reported = true;
                }
            }
            BentoCard::Shortcuts { .. } => {}
        }

        if !card_reported && old_cards_by_id.get(&cid) != Some(&serialized) {
            let board_rel = format!("boards/{}.json", board_id);
            if !changed_files.contains(&board_rel) {
                changed_files.push(board_rel);
            }
        }
    }

    if current.cards.len() != fresh.cards.len() && changed_files.is_empty() {
        changed_files.push("boards/".to_string());
    }

    Ok(ExternalScanResult {
        changed_files,
        snapshot: fresh,
    })
}

/// Lists all syncable relative file paths under `<VaultRoot>`, excluding `.bentovault/`
/// and hidden system files.
pub fn list_syncable_local_files(root: &Path) -> Result<HashMap<String, (PathBuf, u64, i64)>, String> {
    let mut map = HashMap::new();
    if !root.exists() {
        return Ok(map);
    }
    for entry in WalkDir::new(root).into_iter().flatten() {
        if !entry.file_type().is_file() {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        if rel_str.starts_with(".bentovault/")
            || rel_str == ".bentovault"
            || rel_str.ends_with(".tmp")
            || rel_str.ends_with(".DS_Store")
            || rel_str.ends_with("Thumbs.db")
        {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            map.insert(
                rel_str,
                (entry.path().to_path_buf(), meta.len(), file_mtime_ms(&meta)),
            );
        }
    }
    Ok(map)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        Board, DesktopGridRect, FileVaultCardData, GuideCardData, GuideItem, MobileGridItem,
        WebDavConfig,
    };
    use tempfile::tempdir;

    fn sample_snapshot(root: &Path) -> VaultSnapshot {
        VaultSnapshot {
            version: 1,
            vault_name: "TestVault".into(),
            vault_root_path: root.to_string_lossy().into_owned(),
            theme: "light".into(),
            active_board_id: "b1".into(),
            boards: vec![Board {
                id: "b1".into(),
                name: "总览".into(),
                icon: "LayoutGrid".into(),
                description: None,
                order: 0,
                created_at: now_iso(),
                updated_at: now_iso(),
            }],
            cards: vec![
                BentoCard::Guide {
                    id: "c-guide".into(),
                    board_id: "b1".into(),
                    title: "手册".into(),
                    subtitle: None,
                    icon: "BookOpen".into(),
                    accent: "indigo".into(),
                    tags: vec!["NAS".into()],
                    created_at: now_iso(),
                    updated_at: now_iso(),
                    desktop_layout: DesktopGridRect { x: 0, y: 0, w: 6, h: 3 },
                    mobile_layout: MobileGridItem {
                        order: 0,
                        col_span: 2,
                        height: "regular".into(),
                    },
                    data: GuideCardData {
                        active_guide_id: Some("g1".into()),
                        guides: vec![GuideItem {
                            id: "g1".into(),
                            title: "部署手册".into(),
                            file_path: "guides/deploy.md".into(),
                            summary: "步骤".into(),
                            tags: vec!["NAS".into()],
                            markdown: "# 标题\n\n初始正文".into(),
                            updated_at: now_iso(),
                            linked_files: None,
                        }],
                    },
                },
                BentoCard::FileVault {
                    id: "c-files".into(),
                    board_id: "b1".into(),
                    title: "参数库".into(),
                    subtitle: None,
                    icon: "FolderKanban".into(),
                    accent: "sky".into(),
                    tags: vec![],
                    created_at: now_iso(),
                    updated_at: now_iso(),
                    desktop_layout: DesktopGridRect { x: 6, y: 0, w: 6, h: 3 },
                    mobile_layout: MobileGridItem {
                        order: 1,
                        col_span: 2,
                        height: "regular".into(),
                    },
                    data: FileVaultCardData {
                        folder_path: "files/params".into(),
                        sort_mode: Some("frequent".into()),
                        files: vec![VaultFileItem {
                            id: "f1".into(),
                            name: "app.yaml".into(),
                            relative_path: "files/params/app.yaml".into(),
                            extension: "yaml".into(),
                            category: "config".into(),
                            mime_type: "application/x-yaml".into(),
                            size_bytes: 12,
                            note: "核心配置".into(),
                            tags: vec!["YAML".into()],
                            updated_at: now_iso(),
                            sync_state: "synced".into(),
                            pinned_offline: true,
                            pinned_top: Some(true),
                            open_count: Some(5),
                            last_opened_at: Some(now_iso()),
                            text_content: Some("port: 5244\n".into()),
                            preview_data_url: None,
                            binary_base64: None,
                        }],
                    },
                },
            ],
            webdav: WebDavConfig::default(),
            sync_status: SyncStatus::default(),
        }
    }

    #[test]
    fn rejects_path_traversal() {
        assert!(normalize_rel_path("../secret.txt").is_err());
        assert!(normalize_rel_path("guides/../../etc/passwd").is_err());
        assert_eq!(normalize_rel_path("guides\\a.md").unwrap(), "guides/a.md");
    }

    #[test]
    fn saves_plaintext_files_and_detects_external_edits() {
        let dir = tempdir().unwrap();
        let snap = sample_snapshot(dir.path());
        save_vault_to_disk(dir.path(), &snap).unwrap();

        // Plaintext files exist directly on disk
        assert_eq!(
            fs::read_to_string(dir.path().join("guides/deploy.md")).unwrap(),
            "# 标题\n\n初始正文"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("files/params/app.yaml")).unwrap(),
            "port: 5244\n"
        );

        // Board JSON does NOT duplicate bulky markdown or config contents
        let board_json = fs::read_to_string(dir.path().join("boards/b1.json")).unwrap();
        assert!(!board_json.contains("初始正文"));
        assert!(!board_json.contains("port: 5244"));

        // Simulate external edit in VS Code
        fs::write(dir.path().join("files/params/app.yaml"), "port: 8443\n").unwrap();

        let cfg = DeviceConfig {
            vault_root_path: Some(dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        let scan = scan_external_disk_changes(dir.path(), &snap, &cfg).unwrap();
        assert!(scan.changed_files.contains(&"files/params/app.yaml".to_string()));
        if let BentoCard::FileVault { data, .. } = &scan.snapshot.cards[1] {
            assert_eq!(data.files[0].text_content.as_deref(), Some("port: 8443\n"));
        } else {
            panic!("expected FileVault");
        }
    }
}
