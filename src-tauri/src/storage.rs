use crate::models::{
    BentoCard, BoardDiskFile, DeviceConfig, ExternalScanResult, FolderInspection, SyncManifest,
    SyncStatus, TableDiskFile, VaultFileItem, VaultMetaDisk, VaultSnapshot, WebDavConfig,
};
use base64::Engine;
use chrono::{DateTime, Utc};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, UNIX_EPOCH};
use walkdir::WalkDir;

const MAX_INLINE_TEXT_BYTES: u64 = 5 * 1024 * 1024;
const MAX_INLINE_PREVIEW_BYTES: u64 = 20 * 1024 * 1024;

static DISK_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static TMP_WRITE_SEQ: AtomicU64 = AtomicU64::new(0);
static LAST_KNOWN_REFS: OnceLock<Mutex<HashMap<String, VaultKnownState>>> = OnceLock::new();

#[derive(Debug, Clone, Default)]
struct VaultKnownState {
    board_ids: HashSet<String>,
    guides: HashSet<String>,
    tables: HashSet<String>,
    files: HashSet<String>,
    guide_ids: HashSet<String>,
    file_ids: HashSet<String>,
    card_ids: HashSet<String>,
}

fn lock_disk_io() -> std::sync::MutexGuard<'static, ()> {
    DISK_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub fn now_iso() -> String {
    Utc::now().to_rfc3339()
}

pub fn normalized_path_key(p: &Path) -> String {
    let resolved = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    let s = resolved.to_string_lossy().replace('\\', "/");
    let s = s.trim_start_matches("//?/").trim_end_matches('/');
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s.to_string()
    }
}

pub fn is_conflict_copy_path(rel_or_name: &str) -> bool {
    rel_or_name.contains(".conflict-")
}

pub fn get_webdav_for_vault(cfg: &DeviceConfig, root: &Path) -> WebDavConfig {
    let key = normalized_path_key(root);
    if let Some(found) = cfg.vault_webdav_configs.get(&key) {
        return found.clone();
    }
    // Backwards-compatible fallback ONLY for the already-bound active vault from v0.1.0
    if let Some(active) = &cfg.vault_root_path {
        if same_local_path(Path::new(active), root) {
            return cfg.webdav.clone();
        }
    }
    // Newly opened/unbound local vaults always start safely paused offline
    WebDavConfig::default()
}

pub fn set_webdav_for_vault(cfg: &mut DeviceConfig, root: &Path, webdav: WebDavConfig) {
    let key = normalized_path_key(root);
    cfg.vault_webdav_configs.insert(key, webdav.clone());
    cfg.webdav = webdav;
}

pub fn validate_safe_id<'a>(id: &'a str, label: &str) -> Result<&'a str, String> {
    let trimmed = id.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.contains("..")
        || trimmed.contains('/')
        || trimmed.contains('\\')
        || trimmed.contains(':')
        || trimmed.chars().any(|c| c.is_control())
    {
        return Err(format!("非法 {} 标识: {}", label, id));
    }
    Ok(trimmed)
}

pub fn is_internal_bvtmp_name(name: &str) -> bool {
    let Some(stem) = name.strip_prefix('.').and_then(|s| s.strip_suffix(".bvtmp")) else {
        return false;
    };
    let mut rev = stem.rsplitn(3, '.');
    let seq = rev.next().unwrap_or("");
    let pid = rev.next().unwrap_or("");
    let base = rev.next().unwrap_or("");
    !base.is_empty()
        && !pid.is_empty()
        && !seq.is_empty()
        && pid.chars().all(|c| c.is_ascii_digit())
        && seq.chars().all(|c| c.is_ascii_digit())
}

pub fn same_local_path(a: &Path, b: &Path) -> bool {
    normalized_path_key(a) == normalized_path_key(b)
}

pub fn validate_vault_root_dir(root: &Path, app_config_dir: &Path) -> Result<(), String> {
    if same_local_path(root, app_config_dir) {
        return Err("不能将应用配置目录本身选作仓库目录，请另选普通文件夹".to_string());
    }
    let r = normalized_path_key(root);
    let c = normalized_path_key(app_config_dir);
    if !c.is_empty() && r.starts_with(&format!("{}/", c)) {
        return Err("不能在应用内部配置目录中创建仓库，请另选普通文件夹".to_string());
    }
    Ok(())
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
    // Symlink escape protection: verify nearest existing ancestor resolves inside canonical root
    if let Ok(canon_root) = fs::canonicalize(root) {
        let mut probe = out.as_path();
        while !probe.exists() {
            let Some(parent) = probe.parent() else {
                break;
            };
            probe = parent;
        }
        if let Ok(canon_probe) = fs::canonicalize(probe) {
            if !canon_probe.starts_with(&canon_root) {
                return Err(format!("禁止通过符号链接访问仓库目录外部路径: {}", rel));
            }
        }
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
    let _guard = lock_disk_io();
    let path = device_config_path(app_config_dir);
    if let Ok(raw) = fs::read_to_string(&path) {
        if let Ok(cfg) = serde_json::from_str::<DeviceConfig>(&raw) {
            return cfg;
        }
    }
    DeviceConfig::default()
}

pub fn save_device_config(app_config_dir: &Path, cfg: &DeviceConfig) -> Result<(), String> {
    let _guard = lock_disk_io();
    fs::create_dir_all(app_config_dir).map_err(|e| format!("无法创建配置目录: {}", e))?;
    let path = device_config_path(app_config_dir);
    let data = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    if fs::read_to_string(&path).ok().as_deref() == Some(data.as_str()) {
        return Ok(());
    }
    atomic_write(&path, data.as_bytes())
}

pub fn manifest_path(root: &Path) -> PathBuf {
    root.join(".bentovault").join("sync-manifest.json")
}

pub fn conflicts_dir(root: &Path) -> PathBuf {
    root.join(".bentovault").join("conflicts")
}

fn load_manifest_unlocked(root: &Path) -> SyncManifest {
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

pub fn load_manifest(root: &Path) -> SyncManifest {
    let _guard = lock_disk_io();
    load_manifest_unlocked(root)
}

pub fn save_manifest(root: &Path, manifest: &SyncManifest) -> Result<(), String> {
    let _guard = lock_disk_io();
    let path = manifest_path(root);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("无法创建 .bentovault 目录: {}", e))?;
    }
    let json = serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?;
    if fs::read_to_string(&path).ok().as_deref() == Some(json.as_str()) {
        return Ok(());
    }
    atomic_write(&path, json.as_bytes())
}

#[cfg(windows)]
fn replace_file_atomically(src: &Path, dst: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    #[link(name = "kernel32")]
    extern "system" {
        fn MoveFileExW(
            lp_existing_file_name: *const u16,
            lp_new_file_name: *const u16,
            dw_flags: u32,
        ) -> i32;
    }
    let src_w: Vec<u16> = src
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let dst_w: Vec<u16> = dst
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(windows))]
fn replace_file_atomically(src: &Path, dst: &Path) -> std::io::Result<()> {
    fs::rename(src, dst)
}

fn is_retryable_replace_error(err: &std::io::Error) -> bool {
    if cfg!(windows) {
        matches!(err.raw_os_error(), Some(5) | Some(32) | Some(33))
            || err.kind() == ErrorKind::PermissionDenied
    } else {
        false
    }
}

pub fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("无效写入路径（缺少父目录）: {}", path.display()))?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("创建目录失败 ({}): {}", parent.display(), e))?;

    let file_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = parent.join(format!(
        ".{}.{}.{}.bvtmp",
        file_name,
        std::process::id(),
        seq
    ));

    let write_res = (|| -> std::io::Result<()> {
        let mut f = File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        Ok(())
    })();
    if let Err(e) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入临时文件失败 ({}): {}", tmp.display(), e));
    }

    // Atomic replace without ever deleting or truncating the original destination file first.
    // On Windows, retry briefly ONLY for transient Defender / OneDrive / Explorer sharing locks.
    let retry_delays_ms = [15u64, 30, 60, 100, 150, 220];
    let mut attempt = 0usize;
    loop {
        match replace_file_atomically(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                if attempt < retry_delays_ms.len() && is_retryable_replace_error(&e) {
                    thread::sleep(Duration::from_millis(retry_delays_ms[attempt]));
                    attempt += 1;
                    continue;
                }
                let _ = fs::remove_file(&tmp);
                return Err(format!(
                    "提交文件写入失败（已保留原文件内容不变，{}）: {}",
                    path.display(),
                    e
                ));
            }
        }
    }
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

fn extract_known_state_from_cards(cards: &[BentoCard]) -> VaultKnownState {
    let mut state = VaultKnownState::default();
    for card in cards {
        match card {
            BentoCard::Guide { id, data, .. } => {
                state.card_ids.insert(id.clone());
                for g in &data.guides {
                    state.guide_ids.insert(g.id.clone());
                    if let Ok(rel) = normalize_rel_path(&g.file_path) {
                        state.guides.insert(rel);
                    }
                }
            }
            BentoCard::Cheatsheet { id, data, .. } => {
                state.card_ids.insert(id.clone());
                if let Ok(rel) = normalize_rel_path(&data.table_path) {
                    state.tables.insert(rel);
                }
            }
            BentoCard::FileVault { id, data, .. } => {
                state.card_ids.insert(id.clone());
                for f in &data.files {
                    state.file_ids.insert(f.id.clone());
                    if let Ok(rel) = normalize_rel_path(&f.relative_path) {
                        state.files.insert(rel);
                    }
                }
            }
            BentoCard::Shortcuts { id, .. } => {
                state.card_ids.insert(id.clone());
            }
        }
    }
    state
}

fn record_known_state(root: &Path, state: VaultKnownState) {
    let key = normalized_path_key(root);
    let mut map = LAST_KNOWN_REFS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.insert(key, state);
}

fn get_known_state(root: &Path) -> Option<VaultKnownState> {
    let key = normalized_path_key(root);
    let map = LAST_KNOWN_REFS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.get(&key).cloned()
}

pub fn clear_known_state(root: &Path) {
    let key = normalized_path_key(root);
    let mut map = LAST_KNOWN_REFS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    map.remove(&key);
}

fn read_existing_boards_on_disk(
    root: &Path,
) -> Result<(VaultKnownState, HashMap<String, BoardDiskFile>), String> {
    let mut refs = VaultKnownState::default();
    let mut board_files: HashMap<String, BoardDiskFile> = HashMap::new();
    let boards_dir = root.join("boards");
    if !boards_dir.is_dir() {
        return Ok((refs, board_files));
    }
    let entries = fs::read_dir(&boards_dir)
        .map_err(|e| format!("无法扫描 boards 目录: {}", e))?;
    for entry_res in entries {
        let entry = entry_res.map_err(|e| format!("读取 boards 目录条目失败: {}", e))?;
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".json")
            || is_internal_bvtmp_name(&name)
            || is_conflict_copy_path(&name)
            || !path.is_file()
        {
            continue;
        }
        let raw = fs::read_to_string(&path)
            .map_err(|e| format!("无法读取看板文件 ({}): {}", path.display(), e))?;
        let board_file: BoardDiskFile = serde_json::from_str(&raw)
            .map_err(|e| format!("看板文件损坏，已中止保存以防误删 ({}): {}", path.display(), e))?;
        let sub = extract_known_state_from_cards(&board_file.cards);
        refs.guides.extend(sub.guides);
        refs.tables.extend(sub.tables);
        refs.files.extend(sub.files);
        refs.guide_ids.extend(sub.guide_ids);
        refs.file_ids.extend(sub.file_ids);
        refs.card_ids.extend(sub.card_ids);
        board_files.insert(board_file.board_id.clone(), board_file);
    }
    Ok((refs, board_files))
}

/// Persists a VaultSnapshot into the transparent plaintext directory layout:
/// - `vault.json` (vault & board list, no WebDAV password)
/// - `boards/<boardId>.json` (card metadata + layouts + links + counters, without bulky inline contents)
/// - `guides/*.md` (real UTF-8 Markdown files)
/// - `tables/*.json` (real structured cheatsheet JSON files)
/// - `files/**` (real parameter/media/office/binary files)
pub fn save_vault_to_disk(root: &Path, snapshot: &VaultSnapshot) -> Result<(), String> {
    let _guard = lock_disk_io();
    ensure_vault_dirs(root)?;

    for b in &snapshot.boards {
        validate_safe_id(&b.id, "看板")?;
    }

    // Validate existing boards/*.json strictly (ignoring protected *.conflict-* copies) and preserve
    // any externally added boards/cards/items (e.g., created by MCP/CLI Agent since last desktop load/save).
    let (disk_refs, existing_boards) = read_existing_boards_on_disk(root)?;
    let baseline = get_known_state(root);
    let delete_candidate_refs = baseline.clone().unwrap_or(disk_refs);

    let mut merged_boards = snapshot.boards.clone();
    let mut active_board_ids: HashSet<String> = merged_boards.iter().map(|b| b.id.clone()).collect();
    let meta_path = root.join("vault.json");
    if let Some(base) = &baseline {
        if let Ok(raw_meta) = fs::read_to_string(&meta_path) {
            if let Ok(disk_meta) = serde_json::from_str::<VaultMetaDisk>(&raw_meta) {
                for db in disk_meta.boards {
                    if !base.board_ids.contains(&db.id) && !active_board_ids.contains(&db.id) {
                        if validate_safe_id(&db.id, "外部新增看板").is_ok() {
                            active_board_ids.insert(db.id.clone());
                            merged_boards.push(db);
                        }
                    }
                }
            }
        }
    }

    let meta = VaultMetaDisk {
        version: snapshot.version,
        vault_name: snapshot.vault_name.clone(),
        theme: snapshot.theme.clone(),
        active_board_id: snapshot.active_board_id.clone(),
        boards: merged_boards.clone(),
    };
    let meta_json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;
    if fs::read_to_string(&meta_path).ok().as_deref() != Some(meta_json.as_str()) {
        atomic_write(&meta_path, meta_json.as_bytes())?;
    }

    let mut cards_by_board: HashMap<String, Vec<BentoCard>> = HashMap::new();
    for b in &merged_boards {
        cards_by_board.entry(b.id.clone()).or_default();
    }

    let mut active_guide_paths: HashSet<String> = HashSet::new();
    let mut active_table_paths: HashSet<String> = HashSet::new();
    let mut active_file_paths: HashSet<String> = HashSet::new();
    let mut active_guide_ids: HashSet<String> = HashSet::new();
    let mut active_file_ids: HashSet<String> = HashSet::new();
    let mut active_card_ids: HashSet<String> = HashSet::new();

    for card in &snapshot.cards {
        validate_safe_id(card.board_id(), "卡片所属看板")?;
        let mut stripped = card.clone();
        match &mut stripped {
            BentoCard::Guide { id, data, .. } => {
                active_card_ids.insert(id.clone());
                for guide in &mut data.guides {
                    active_guide_ids.insert(guide.id.clone());
                    let rel = normalize_rel_path(&guide.file_path)?;
                    guide.file_path = rel.clone();
                    active_guide_paths.insert(rel.clone());
                    let disk_path = safe_join(root, &rel)?;
                    let should_write = match fs::read_to_string(&disk_path) {
                        Ok(existing) => existing != guide.markdown,
                        Err(e) if e.kind() == ErrorKind::NotFound => true,
                        Err(e) => {
                            return Err(format!("读取攻略文件失败 ({}): {}", rel, e));
                        }
                    };
                    if should_write {
                        atomic_write(&disk_path, guide.markdown.as_bytes())?;
                    }
                    // Keep board JSON clean and lightweight; canonical markdown lives in guides/*.md
                    guide.markdown.clear();
                }
            }
            BentoCard::Cheatsheet { id, data, .. } => {
                active_card_ids.insert(id.clone());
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
                    Err(e) if e.kind() == ErrorKind::NotFound => true,
                    Err(e) => {
                        return Err(format!("读取速查表文件失败 ({}): {}", rel, e));
                    }
                };
                if should_write {
                    atomic_write(&disk_path, table_json.as_bytes())?;
                }
                data.rows.clear();
            }
            BentoCard::FileVault { id, data, .. } => {
                active_card_ids.insert(id.clone());
                let folder_rel = normalize_rel_path(&data.folder_path)?;
                data.folder_path = folder_rel;
                for file in &mut data.files {
                    active_file_ids.insert(file.id.clone());
                    let rel = normalize_rel_path(&file.relative_path)?;
                    file.relative_path = rel.clone();
                    active_file_paths.insert(rel.clone());
                    let disk_path = safe_join(root, &rel)?;

                    if file.sync_state != "remote-only" {
                        if let Some(text) = &file.text_content {
                            let should_write = match fs::read_to_string(&disk_path) {
                                Ok(existing) => existing != *text,
                                Err(e) if e.kind() == ErrorKind::NotFound => true,
                                Err(e) => {
                                    return Err(format!("读取参数文件失败 ({}): {}", rel, e));
                                }
                            };
                            if should_write {
                                atomic_write(&disk_path, text.as_bytes())?;
                            }
                            file.size_bytes = text.len() as u64;
                        } else if let Some(b64) = &file.binary_base64 {
                            if !disk_path.exists() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(b64)
                                    .map_err(|e| format!("解码附件数据失败 ({}): {}", rel, e))?;
                                atomic_write(&disk_path, &bytes)?;
                                file.size_bytes = bytes.len() as u64;
                            }
                        } else if let Some(url) = &file.preview_data_url {
                            if !disk_path.exists() {
                                if let Some(bytes) = decode_data_url_bytes(url) {
                                    atomic_write(&disk_path, &bytes)?;
                                    file.size_bytes = bytes.len() as u64;
                                }
                            }
                        } else if let Ok(meta) = fs::metadata(&disk_path) {
                            file.size_bytes = meta.len();
                        }
                    }

                    // Never store bulky file contents inside board JSON
                    file.text_content = None;
                    file.preview_data_url = None;
                    file.binary_base64 = None;
                }
            }
            BentoCard::Shortcuts { id, .. } => {
                active_card_ids.insert(id.clone());
            }
        }

        cards_by_board
            .entry(stripped.board_id().to_string())
            .or_default()
            .push(stripped);
    }

    // Preserve items externally added to boards/*.json (e.g. by MCP/CLI Agent while desktop was open)
    // that were NOT part of the desktop's last known baseline.
    if let Some(base) = &baseline {
        for (board_id, disk_board) in &existing_boards {
            let Some(target_cards) = cards_by_board.get_mut(board_id) else {
                continue;
            };
            for disk_card in &disk_board.cards {
                match disk_card {
                    BentoCard::Guide { id, data: disk_data, .. } => {
                        if !base.card_ids.contains(id) && !active_card_ids.contains(id) {
                            active_card_ids.insert(id.clone());
                            for g in &disk_data.guides {
                                active_guide_ids.insert(g.id.clone());
                                if let Ok(rel) = normalize_rel_path(&g.file_path) {
                                    active_guide_paths.insert(rel);
                                }
                            }
                            target_cards.push(disk_card.clone());
                        } else if let Some(BentoCard::Guide { data: cur_data, .. }) = target_cards
                            .iter_mut()
                            .find(|c| matches!(c, BentoCard::Guide { id: cid, .. } if cid == id))
                        {
                            for g in &disk_data.guides {
                                if !base.guide_ids.contains(&g.id)
                                    && !active_guide_ids.contains(&g.id)
                                {
                                    active_guide_ids.insert(g.id.clone());
                                    if let Ok(rel) = normalize_rel_path(&g.file_path) {
                                        active_guide_paths.insert(rel);
                                    }
                                    cur_data.guides.push(g.clone());
                                }
                            }
                        }
                    }
                    BentoCard::FileVault { id, data: disk_data, .. } => {
                        if !base.card_ids.contains(id) && !active_card_ids.contains(id) {
                            active_card_ids.insert(id.clone());
                            for f in &disk_data.files {
                                active_file_ids.insert(f.id.clone());
                                if let Ok(rel) = normalize_rel_path(&f.relative_path) {
                                    active_file_paths.insert(rel);
                                }
                            }
                            target_cards.push(disk_card.clone());
                        } else if let Some(BentoCard::FileVault { data: cur_data, .. }) =
                            target_cards.iter_mut().find(
                                |c| matches!(c, BentoCard::FileVault { id: cid, .. } if cid == id),
                            )
                        {
                            for f in &disk_data.files {
                                if !base.file_ids.contains(&f.id)
                                    && !active_file_ids.contains(&f.id)
                                {
                                    active_file_ids.insert(f.id.clone());
                                    if let Ok(rel) = normalize_rel_path(&f.relative_path) {
                                        active_file_paths.insert(rel);
                                    }
                                    cur_data.files.push(f.clone());
                                }
                            }
                        }
                    }
                    BentoCard::Cheatsheet { id, data: disk_data, .. } => {
                        if !base.card_ids.contains(id) && !active_card_ids.contains(id) {
                            active_card_ids.insert(id.clone());
                            if let Ok(rel) = normalize_rel_path(&disk_data.table_path) {
                                active_table_paths.insert(rel);
                            }
                            target_cards.push(disk_card.clone());
                        }
                    }
                    BentoCard::Shortcuts { id, .. } => {
                        if !base.card_ids.contains(id) && !active_card_ids.contains(id) {
                            active_card_ids.insert(id.clone());
                            target_cards.push(disk_card.clone());
                        }
                    }
                }
            }
        }
    }

    // Write boards/<boardId>.json and remove explicitly deleted boards (never removing *.conflict-* files)
    let boards_dir = root.join("boards");
    let mut active_board_files: HashSet<String> = HashSet::new();
    for (board_id, cards) in cards_by_board {
        let safe_id = validate_safe_id(&board_id, "看板")?;
        let filename = format!("{}.json", safe_id);
        active_board_files.insert(filename.clone());
        let payload = BoardDiskFile { board_id, cards };
        let json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
        let path = boards_dir.join(&filename);
        let should_write = match fs::read_to_string(&path) {
            Ok(existing) => existing != json,
            Err(e) if e.kind() == ErrorKind::NotFound => true,
            Err(e) => {
                return Err(format!("读取看板文件失败 ({}): {}", path.display(), e));
            }
        };
        if should_write {
            atomic_write(&path, json.as_bytes())?;
        }
    }
    if let Ok(entries) = fs::read_dir(&boards_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".json")
                && !is_internal_bvtmp_name(&name)
                && !is_conflict_copy_path(&name)
                && !active_board_files.contains(&name)
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    // Explicit baseline-diff deletion: ONLY remove files that were known to this session and
    // removed by the user. Never remove externally added files, unreferenced files, or conflict copies.
    delete_explicitly_removed(root, &delete_candidate_refs.guides, &active_guide_paths);
    delete_explicitly_removed(root, &delete_candidate_refs.tables, &active_table_paths);
    delete_explicitly_removed(root, &delete_candidate_refs.files, &active_file_paths);

    record_known_state(
        root,
        VaultKnownState {
            board_ids: active_board_ids,
            guides: active_guide_paths,
            tables: active_table_paths,
            files: active_file_paths,
            guide_ids: active_guide_ids,
            file_ids: active_file_ids,
            card_ids: active_card_ids,
        },
    );

    Ok(())
}

fn delete_explicitly_removed(
    root: &Path,
    previous_refs: &HashSet<String>,
    active_refs: &HashSet<String>,
) {
    for rel in previous_refs {
        if active_refs.contains(rel) || is_conflict_copy_path(rel) {
            continue;
        }
        if let Ok(disk_path) = safe_join(root, rel) {
            if disk_path.is_file() {
                let _ = fs::remove_file(disk_path);
            }
        }
    }
}

pub fn classify_file_by_ext(ext: &str) -> (&'static str, &'static str) {
    match ext {
        "json" => ("config", "application/json"),
        "jsonc" => ("config", "application/json"),
        "yaml" | "yml" => ("config", "application/x-yaml"),
        "ini" | "conf" | "cfg" | "env" => ("config", "text/plain"),
        "toml" => ("config", "application/toml"),
        "xml" => ("config", "application/xml"),
        "csv" | "tsv" => ("csv", "text/csv"),
        "ts" | "tsx" | "js" | "jsx" | "py" | "rs" | "go" | "c" | "cpp" | "h" | "hpp" | "java"
        | "sh" | "ps1" | "bat" | "sql" | "html" | "css" | "lua" => ("code", "text/plain"),
        "txt" | "md" | "log" => ("text", "text/plain"),
        "png" => ("image", "image/png"),
        "jpg" | "jpeg" => ("image", "image/jpeg"),
        "gif" => ("image", "image/gif"),
        "webp" => ("image", "image/webp"),
        "svg" => ("image", "image/svg+xml"),
        "bmp" => ("image", "image/bmp"),
        "pdf" => ("pdf", "application/pdf"),
        "mp3" => ("audio", "audio/mpeg"),
        "wav" => ("audio", "audio/wav"),
        "ogg" => ("audio", "audio/ogg"),
        "flac" => ("audio", "audio/flac"),
        "m4a" => ("audio", "audio/mp4"),
        "mp4" => ("video", "video/mp4"),
        "webm" => ("video", "video/webm"),
        "mkv" => ("video", "video/x-matroska"),
        "mov" => ("video", "video/quicktime"),
        "doc" | "docx" => (
            "word",
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ),
        "xls" | "xlsx" => (
            "excel",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        ),
        _ => ("binary", "application/octet-stream"),
    }
}

/// Streams local files directly into `<VaultRoot>/<folder_path>/` using OS file copy
/// so large attachments (>100 MB) never pass through WebView base64 memory.
pub fn import_local_files_to_vault(
    root: &Path,
    folder_path: &str,
    source_paths: &[String],
    existing_names_lower: &HashSet<String>,
) -> Result<Vec<VaultFileItem>, String> {
    let _guard = lock_disk_io();
    let folder_rel = normalize_rel_path(folder_path)?;
    let manifest = load_manifest_unlocked(root);
    let mut seen = existing_names_lower.clone();
    let mut imported = Vec::new();

    for src_str in source_paths {
        let src = Path::new(src_str);
        if !src.is_file() {
            return Err(format!("源文件不存在或不是普通文件: {}", src.display()));
        }
        let file_name = src
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(|| format!("无效文件名: {}", src.display()))?
            .to_string();
        let lower = file_name.to_ascii_lowercase();
        if seen.contains(&lower) {
            continue;
        }

        let mut target_name = file_name.clone();
        let mut rel = normalize_rel_path(&format!("{}/{}", folder_rel, target_name))?;
        let mut dest = safe_join(root, &rel)?;
        // Never overwrite an existing unreferenced user file on disk: auto-disambiguate target name
        if dest.exists() {
            let stem = Path::new(&file_name)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("file");
            let ext_opt = Path::new(&file_name).extension().and_then(|s| s.to_str());
            let mut idx = 1u32;
            loop {
                target_name = match ext_opt {
                    Some(e) if !e.is_empty() => format!("{}-{}.{}", stem, idx, e),
                    _ => format!("{}-{}", stem, idx),
                };
                rel = normalize_rel_path(&format!("{}/{}", folder_rel, target_name))?;
                dest = safe_join(root, &rel)?;
                if !dest.exists() && !seen.contains(&target_name.to_ascii_lowercase()) {
                    break;
                }
                idx += 1;
            }
        }

        let parent = dest
            .parent()
            .ok_or_else(|| format!("无效目标路径: {}", dest.display()))?;
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目标目录失败 ({}): {}", parent.display(), e))?;

        let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(
            ".{}.{}.{}.bvtmp",
            target_name,
            std::process::id(),
            seq
        ));
        if let Err(e) = fs::copy(src, &tmp) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("复制文件失败 ({}): {}", target_name, e));
        }
        if let Err(e) = replace_file_atomically(&tmp, &dest) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("提交导入文件失败 ({}): {}", target_name, e));
        }

        let meta = fs::metadata(&dest)
            .map_err(|e| format!("读取已导入文件信息失败 ({}): {}", target_name, e))?;
        let ext = dest
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let (category, mime) = classify_file_by_ext(&ext);

        let mut item = VaultFileItem {
            id: format!(
                "file-{}-{}",
                chrono::Utc::now().timestamp_millis(),
                TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed)
            ),
            name: target_name.clone(),
            relative_path: rel,
            extension: ext,
            category: category.to_string(),
            mime_type: mime.to_string(),
            size_bytes: meta.len(),
            note: String::new(),
            tags: Vec::new(),
            updated_at: now_iso(),
            sync_state: "synced".to_string(),
            pinned_offline: false,
            pinned_top: Some(false),
            open_count: Some(0),
            last_opened_at: None,
            text_content: None,
            preview_data_url: None,
            binary_base64: None,
        };
        hydrate_file_from_disk(root, &mut item, &manifest);
        seen.insert(lower);
        seen.insert(target_name.to_ascii_lowercase());
        imported.push(item);
    }

    Ok(imported)
}

pub fn copy_vault_files_on_disk(root: &Path, copies: &[(String, String)]) -> Result<(), String> {
    let _guard = lock_disk_io();
    for (from_rel, to_rel) in copies {
        let src = safe_join(root, from_rel)?;
        if !src.is_file() {
            return Err(format!(
                "源附件缺失，无法复制模块文件（{}），请先确认文件已在本地缓存",
                from_rel
            ));
        }
        let dst = safe_join(root, to_rel)?;
        let parent = dst
            .parent()
            .ok_or_else(|| format!("无效目标路径: {}", dst.display()))?;
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建目录失败 ({}): {}", parent.display(), e))?;
        let file_name = dst
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("copy");
        let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
        let tmp = parent.join(format!(
            ".{}.{}.{}.bvtmp",
            file_name,
            std::process::id(),
            seq
        ));
        if let Err(e) = fs::copy(&src, &tmp) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("复制附件失败 ({} -> {}): {}", from_rel, to_rel, e));
        }
        if let Err(e) = replace_file_atomically(&tmp, &dst) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("提交复制附件失败 ({}): {}", to_rel, e));
        }
    }
    Ok(())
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
    let _guard = lock_disk_io();
    let meta_path = root.join("vault.json");
    let meta_raw = fs::read_to_string(&meta_path)
        .map_err(|e| format!("无法读取仓库元文件 vault.json: {}", e))?;
    let meta: VaultMetaDisk =
        serde_json::from_str(&meta_raw).map_err(|e| format!("vault.json 格式错误: {}", e))?;

    let manifest = load_manifest_unlocked(root);
    let mut cards: Vec<BentoCard> = Vec::new();

    for board in &meta.boards {
        let safe_id = validate_safe_id(&board.id, "看板")?;
        let board_path = root.join("boards").join(format!("{}.json", safe_id));
        let raw = match fs::read_to_string(&board_path) {
            Ok(s) => s,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => {
                return Err(format!(
                    "无法读取看板文件 ({}): {}",
                    board_path.display(),
                    e
                ));
            }
        };
        let board_file: BoardDiskFile = serde_json::from_str(&raw).map_err(|e| {
            format!(
                "看板文件格式损坏 ({}): {}",
                board_path.display(),
                e
            )
        })?;

        for mut card in board_file.cards {
            match &mut card {
                BentoCard::Guide { data, .. } => {
                    for guide in &mut data.guides {
                        let disk_path = safe_join(root, &guide.file_path)?;
                        match fs::read_to_string(&disk_path) {
                            Ok(md) => {
                                guide.markdown = md;
                            }
                            Err(e) if e.kind() == ErrorKind::NotFound => {}
                            Err(e) => {
                                return Err(format!(
                                    "无法读取攻略文件 ({}): {}",
                                    guide.file_path, e
                                ));
                            }
                        }
                        if guide.updated_at.is_empty() {
                            if let Ok(m) = fs::metadata(&disk_path) {
                                guide.updated_at = mtime_to_iso(&m);
                            }
                        }
                    }
                }
                BentoCard::Cheatsheet { data, .. } => {
                    let disk_path = safe_join(root, &data.table_path)?;
                    match fs::read_to_string(&disk_path) {
                        Ok(t_raw) => {
                            let table: TableDiskFile =
                                serde_json::from_str(&t_raw).map_err(|e| {
                                    format!(
                                        "速查表文件格式损坏 ({}): {}",
                                        data.table_path, e
                                    )
                                })?;
                            data.view_mode = table.view_mode;
                            data.columns = table.columns;
                            data.rows = table.rows;
                        }
                        Err(e) if e.kind() == ErrorKind::NotFound => {}
                        Err(e) => {
                            return Err(format!(
                                "无法读取速查表文件 ({}): {}",
                                data.table_path, e
                            ));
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

    let mut known = extract_known_state_from_cards(&cards);
    known.board_ids = meta.boards.iter().map(|b| b.id.clone()).collect();
    record_known_state(root, known);
    let active_webdav = get_webdav_for_vault(device_cfg, root);
    let sync_status = build_sync_status(&active_webdav, &manifest);

    Ok(VaultSnapshot {
        version: meta.version,
        vault_name: meta.vault_name,
        vault_root_path: root.to_string_lossy().into_owned(),
        theme: meta.theme,
        active_board_id: meta.active_board_id,
        boards: meta.boards,
        cards,
        webdav: active_webdav,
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

/// Lists BentoVault protocol files under `<VaultRoot>` (`vault.json`, `boards/`, `guides/`,
/// `tables/`, `files/`, `assets/`), propagating traversal/metadata errors so an incomplete
/// scan never triggers false remote deletions.
pub fn list_syncable_local_files(root: &Path) -> Result<HashMap<String, (PathBuf, u64, i64)>, String> {
    let mut map = HashMap::new();
    if !root.exists() {
        return Ok(map);
    }

    let meta_path = root.join("vault.json");
    if meta_path.is_file() {
        let meta = fs::metadata(&meta_path)
            .map_err(|e| format!("无法读取 vault.json 元信息: {}", e))?;
        map.insert(
            "vault.json".to_string(),
            (meta_path, meta.len(), file_mtime_ms(&meta)),
        );
    }

    for subdir in ["boards", "guides", "tables", "files", "assets"] {
        let dir = root.join(subdir);
        if !dir.exists() {
            continue;
        }
        for entry_res in WalkDir::new(&dir) {
            let entry = entry_res.map_err(|e| format!("扫描本地目录 {} 失败: {}", subdir, e))?;
            if !entry.file_type().is_file() {
                continue;
            }
            let file_name = entry.file_name().to_string_lossy();
            if is_internal_bvtmp_name(&file_name)
                || file_name == ".DS_Store"
                || file_name == "Thumbs.db"
            {
                continue;
            }
            let rel = entry
                .path()
                .strip_prefix(root)
                .map_err(|e| format!("计算相对路径失败: {}", e))?;
            let rel_str = rel.to_string_lossy().replace('\\', "/");
            let meta = entry
                .metadata()
                .map_err(|e| format!("读取本地文件元信息失败 ({}): {}", rel_str, e))?;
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

    #[test]
    fn concurrent_saves_and_reads_never_collide_on_windows() {
        let vault_dir = tempdir().unwrap();
        let cfg_dir = tempdir().unwrap();
        let initial = sample_snapshot(vault_dir.path());
        save_vault_to_disk(vault_dir.path(), &initial).unwrap();

        let cfg = DeviceConfig {
            vault_root_path: Some(vault_dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        save_device_config(cfg_dir.path(), &cfg).unwrap();

        let mut handles = Vec::new();
        for worker in 0..8 {
            let vpath = vault_dir.path().to_path_buf();
            let cpath = cfg_dir.path().to_path_buf();
            handles.push(thread::spawn(move || {
                for iter in 0..10 {
                    let mut snap = sample_snapshot(&vpath);
                    snap.theme = if (worker + iter) % 2 == 0 {
                        "dark".into()
                    } else {
                        "light".into()
                    };
                    let mut dev = DeviceConfig {
                        vault_root_path: Some(vpath.to_string_lossy().into_owned()),
                        device_name: format!("worker-{}", worker),
                        ..Default::default()
                    };
                    dev.webdav.large_file_threshold_mb = 100 + ((worker + iter) as u64 % 3) * 10;
                    save_device_config(&cpath, &dev).unwrap();
                    save_vault_to_disk(&vpath, &snap).unwrap();
                    let loaded = load_vault_from_disk(&vpath, &dev).unwrap();
                    assert_eq!(loaded.boards.len(), 1);
                }
            }));
        }

        for h in handles {
            h.join().unwrap();
        }

        // Verify no leftover .bvtmp temp files exist anywhere
        for entry in WalkDir::new(vault_dir.path()).into_iter().flatten() {
            let name = entry.file_name().to_string_lossy();
            assert!(!name.ends_with(".bvtmp"), "leftover temp file: {}", name);
        }
        for entry in WalkDir::new(cfg_dir.path()).into_iter().flatten() {
            let name = entry.file_name().to_string_lossy();
            assert!(!name.ends_with(".bvtmp"), "leftover temp file: {}", name);
        }
    }

    #[test]
    fn atomic_write_handles_extensionless_double_ext_and_utf8_paths() {
        let dir = tempdir().unwrap();
        for rel in [
            "files/Caddyfile",
            "files/firmware.img.gz",
            "files/中文目录/参数-配置.yaml",
            "files/user-keep.tmp",
        ] {
            let target = safe_join(dir.path(), rel).unwrap();
            atomic_write(&target, b"v1").unwrap();
            atomic_write(&target, b"v2-updated").unwrap();
            assert_eq!(fs::read(&target).unwrap(), b"v2-updated");
        }
        // Unrelated file outside BentoVault protocol paths must NOT be included in sync scan
        fs::write(dir.path().join("unrelated-user-file.txt"), b"outside-scope").unwrap();
        // Internal temp file matching our exact naming pattern must NOT be included in sync scan
        fs::write(dir.path().join("files/.app.yaml.9999.1.bvtmp"), b"temp").unwrap();

        let syncable = list_syncable_local_files(dir.path()).unwrap();
        assert_eq!(syncable.len(), 4);
        assert!(syncable.contains_key("files/user-keep.tmp"));
        assert!(!syncable.contains_key("unrelated-user-file.txt"));
    }

    #[test]
    fn atomic_write_failure_leaves_original_destination_untouched() {
        let dir = tempdir().unwrap();

        // 1. Writing to an existing directory path fails cleanly without leftover temp files
        let dir_target = dir.path().join("protected-dir");
        fs::create_dir_all(&dir_target).unwrap();
        let marker = dir_target.join("keep.txt");
        fs::write(&marker, b"untouched").unwrap();
        assert!(atomic_write(&dir_target, b"overwrite").is_err());
        assert_eq!(fs::read(&marker).unwrap(), b"untouched");

        // 2. On Windows, simulate an exclusively locked existing regular file -> original content MUST survive!
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let locked_path = dir.path().join("locked.json");
            fs::write(&locked_path, b"original-valuable-data").unwrap();
            let _lock_handle = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .share_mode(0)
                .open(&locked_path)
                .unwrap();
            assert!(atomic_write(&locked_path, b"new-data").is_err());
            drop(_lock_handle);
            assert_eq!(fs::read(&locked_path).unwrap(), b"original-valuable-data");
        }

        // 3. Edge-case names for is_internal_bvtmp_name must NEVER panic
        assert!(!is_internal_bvtmp_name(""));
        assert!(!is_internal_bvtmp_name(".bvtmp"));
        assert!(!is_internal_bvtmp_name("..bvtmp"));
        assert!(!is_internal_bvtmp_name("user.tmp"));
        assert!(is_internal_bvtmp_name(".vault.json.1234.0.bvtmp"));

        for entry in WalkDir::new(dir.path()).into_iter().flatten() {
            let name = entry.file_name().to_string_lossy();
            assert!(!is_internal_bvtmp_name(&name), "leftover temp file: {}", name);
        }
    }

    #[test]
    fn android_disjoint_config_and_vault_dirs_pass_validation_and_per_vault_webdav_is_isolated() {
        let app_data = tempdir().unwrap();
        let cfg_dir = app_data.path().join("config");
        let vault_a = app_data.path().join("BentoVault");
        let vault_b = app_data.path().join("VaultB");
        fs::create_dir_all(&cfg_dir).unwrap();
        fs::create_dir_all(&vault_a).unwrap();
        fs::create_dir_all(&vault_b).unwrap();

        // Android layout (<dataDir>/config vs <dataDir>/BentoVault) MUST pass!
        validate_vault_root_dir(&vault_a, &cfg_dir).unwrap();
        // Inside config dir itself MUST still be rejected!
        assert!(validate_vault_root_dir(&cfg_dir, &cfg_dir).is_err());
        assert!(validate_vault_root_dir(&cfg_dir.join("sub"), &cfg_dir).is_err());

        // Per-vault WebDAV isolation
        let mut dev_cfg = DeviceConfig::default();
        let mut wd_a = WebDavConfig::default();
        wd_a.enabled = true;
        wd_a.endpoint_url = "https://work.example/dav".into();
        set_webdav_for_vault(&mut dev_cfg, &vault_a, wd_a);
        dev_cfg.vault_root_path = Some(vault_a.to_string_lossy().into_owned());

        assert!(get_webdav_for_vault(&dev_cfg, &vault_a).enabled);
        // Switching to unbound Vault B MUST default to paused offline (NOT Vault A's server!)
        let wd_b = get_webdav_for_vault(&dev_cfg, &vault_b);
        assert!(!wd_b.enabled);
        assert!(wd_b.endpoint_url.is_empty());
    }

    #[test]
    fn strict_load_and_diff_deletion_protect_unreferenced_corrupt_conflict_and_agent_files() {
        let dir = tempdir().unwrap();
        let snap = sample_snapshot(dir.path());
        save_vault_to_disk(dir.path(), &snap).unwrap();

        // Drop an unreferenced user file, a FileVault conflict copy, AND a board conflict copy
        let extra = dir.path().join("files/params/manual-extra.pdf");
        let conflict = dir.path().join("files/params/app.conflict-WebDAV.yaml");
        let board_conflict = dir.path().join("boards/b1.conflict-WebDAV-20261230.json");
        fs::write(&extra, b"pdf-bytes").unwrap();
        fs::write(&conflict, b"remote-yaml").unwrap();
        fs::write(&board_conflict, b"{\"boardId\":\"b1\",\"cards\":[]}").unwrap();

        // Simulate external MCP/CLI Agent adding a brand-new guide to boards/b1.json behind desktop's back
        let agent_md = dir.path().join("guides/agent-added.md");
        fs::write(&agent_md, "# Added by Agent").unwrap();
        let b1_path = dir.path().join("boards/b1.json");
        let mut b1: BoardDiskFile =
            serde_json::from_str(&fs::read_to_string(&b1_path).unwrap()).unwrap();
        if let BentoCard::Guide { data, .. } = &mut b1.cards[0] {
            data.guides.push(GuideItem {
                id: "g-agent-1".into(),
                title: "Agent 新增".into(),
                file_path: "guides/agent-added.md".into(),
                summary: "".into(),
                tags: vec![],
                markdown: String::new(),
                updated_at: now_iso(),
                linked_files: Some(vec![]),
            });
        }
        fs::write(&b1_path, serde_json::to_string_pretty(&b1).unwrap()).unwrap();

        // Desktop saves a theme change with its stale pre-Agent snapshot -> MUST preserve Agent's guide AND all conflict copies!
        let mut desktop_snap = snap.clone();
        desktop_snap.theme = "dark".into();
        save_vault_to_disk(dir.path(), &desktop_snap).unwrap();
        assert_eq!(fs::read(&extra).unwrap(), b"pdf-bytes");
        assert_eq!(fs::read(&conflict).unwrap(), b"remote-yaml");
        assert!(board_conflict.is_file());
        assert_eq!(fs::read_to_string(&agent_md).unwrap(), "# Added by Agent");

        let cfg = DeviceConfig {
            vault_root_path: Some(dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        let reloaded = load_vault_from_disk(dir.path(), &cfg).unwrap();
        if let BentoCard::Guide { data, .. } = &reloaded.cards[0] {
            assert!(data.guides.iter().any(|g| g.id == "g-agent-1"));
        } else {
            panic!("expected Guide card");
        }

        // Corrupting boards/b1.json must make BOTH load and save fail strictly instead of wiping files
        fs::write(&b1_path, "{ invalid json").unwrap();
        assert!(load_vault_from_disk(dir.path(), &cfg).is_err());
        assert!(save_vault_to_disk(dir.path(), &snap).is_err());
        assert_eq!(
            fs::read_to_string(dir.path().join("files/params/app.yaml")).unwrap(),
            "port: 5244\n"
        );
    }

    #[test]
    fn import_local_files_streams_over_5mib_text_and_protects_existing_disk_files() {
        let vault_dir = tempdir().unwrap();
        let src_dir = tempdir().unwrap();
        ensure_vault_dirs(vault_dir.path()).unwrap();

        // 1. Over-5 MiB text file streams directly to disk with sync_state == "synced" and text_content == None
        let big_log = src_dir.path().join("huge.log");
        let big_payload = vec![b'A'; 6 * 1024 * 1024];
        fs::write(&big_log, &big_payload).unwrap();

        let existing = HashSet::new();
        let imported = import_local_files_to_vault(
            vault_dir.path(),
            "files/hw",
            &[big_log.to_string_lossy().into_owned()],
            &existing,
        )
        .unwrap();
        assert_eq!(imported.len(), 1);
        assert_eq!(imported[0].sync_state, "synced");
        assert_eq!(imported[0].size_bytes, big_payload.len() as u64);
        assert!(imported[0].text_content.is_none());
        assert_eq!(
            fs::metadata(vault_dir.path().join("files/hw/huge.log"))
                .unwrap()
                .len(),
            big_payload.len() as u64
        );

        // 2. Importing a file whose name collides with an unreferenced disk file auto-disambiguates instead of overwriting!
        let unreferenced = vault_dir.path().join("files/hw/manual.txt");
        fs::write(&unreferenced, b"existing-unreferenced-data").unwrap();
        let incoming = src_dir.path().join("manual.txt");
        fs::write(&incoming, b"new-imported-data").unwrap();
        let imported2 = import_local_files_to_vault(
            vault_dir.path(),
            "files/hw",
            &[incoming.to_string_lossy().into_owned()],
            &existing,
        )
        .unwrap();
        assert_eq!(imported2.len(), 1);
        assert_eq!(imported2[0].name, "manual-1.txt");
        assert_eq!(fs::read(&unreferenced).unwrap(), b"existing-unreferenced-data");
        assert_eq!(
            fs::read(vault_dir.path().join("files/hw/manual-1.txt")).unwrap(),
            b"new-imported-data"
        );
    }
}
