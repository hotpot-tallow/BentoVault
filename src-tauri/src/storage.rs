use crate::models::{
    BentoCard, BoardDiskFile, DeviceConfig, ExternalScanResult, FolderInspection, GuideItem,
    SyncManifest, SyncStatus, TableDiskFile, VaultFileItem, VaultMetaDisk, VaultSnapshot,
    WebDavConfig,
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
    // Native import copies bytes before the UI can submit a board revision.
    // Older saves already queued by the UI must not remove those copies.
    pending_imports: HashMap<String, String>,
    shortcut_ids: HashSet<String>,
    guide_meta: HashMap<String, GuideItem>,
    file_meta: HashMap<String, VaultFileItem>,
    card_ids: HashSet<String>,
    /// Last content SHA-256 acknowledged by the desktop frontend for each plaintext file.
    /// Prevents a stale desktop snapshot from overwriting external Agent/VS Code edits on untouched files.
    file_hashes: HashMap<String, String>,
    /// Last structured cheatsheet contents acknowledged by the desktop frontend, enabling
    /// 3-way row-level merging when Desktop and Agent concurrently edit the same table.
    table_baselines: HashMap<String, TableDiskFile>,
}

fn lock_disk_io() -> std::sync::MutexGuard<'static, ()> {
    DISK_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Cross-process exclusion shared with the Node MCP/CLI writer. Never break an
/// existing writer's lock by timeout: copying a large attachment can take minutes.
pub(crate) struct VaultWriter(PathBuf);

impl Drop for VaultWriter {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(crate) fn acquire_vault_writer(root: &Path) -> Result<VaultWriter, String> {
    let lock = safe_join(root, ".bentovault/write.lock")?;
    fs::create_dir_all(root.join(".bentovault")).map_err(|e| e.to_string())?;
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&lock)
        .map_err(|e| if e.kind() == ErrorKind::AlreadyExists {
            format!("仓库正在写入，请稍后重试。若应用异常退出，请确认所有写入进程已关闭后清理 {}", lock.display())
        } else {
            format!("无法锁定仓库写入: {}", e)
        })?;
    let guard = VaultWriter(lock);
    let result = write!(file, "{}", std::process::id());
    drop(file);
    result.map_err(|e| e.to_string())?;
    Ok(guard)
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
    save_manifest_unlocked(root, manifest)
}

fn save_manifest_unlocked(root: &Path, manifest: &SyncManifest) -> Result<(), String> {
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

/// Publish a new file without replacing a path created since the directory scan.
pub(crate) fn write_new_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    publish_new_file(path, bytes)
}

fn publish_new_file(path: &Path, mut reader: impl std::io::Read) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let mut file = fs::OpenOptions::new().write(true).create_new(true).open(path)
        .map_err(|e| format!("无法独占创建 {}: {}", path.display(), e))?;
    let result = std::io::copy(&mut reader, &mut file).and_then(|_| file.sync_all());
    drop(file);
    if let Err(e) = result {
        let _ = fs::remove_file(path);
        return Err(format!("写入 {} 失败: {}", path.display(), e));
    }
    Ok(())
}

fn copy_new_file(source: &Path, destination: &Path) -> Result<(), String> {
    let file = File::open(source)
        .map_err(|e| format!("无法读取源文件 {}: {}", source.display(), e))?;
    let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = destination.with_file_name(format!(".copy.{}.{}.bvtmp", std::process::id(), seq));
    publish_new_file(&temp, file)?;
    // Link the completed staging file without ever replacing an existing name.
    // Android storage providers and FAT volumes may not support hard links.
    let result = match fs::hard_link(&temp, destination) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {
            Err(format!("目标文件已存在，已停止复制 {}", destination.display()))
        }
        Err(_) => File::open(&temp)
            .map_err(|e| e.to_string())
            .and_then(|reader| publish_new_file(destination, reader)),
    };
    let _ = fs::remove_file(temp);
    result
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

    let mut f = File::options().write(true).create_new(true).open(&tmp)
        .map_err(|e| format!("无法独占创建临时文件 {}: {}", tmp.display(), e))?;
    let write_res = f.write_all(bytes).and_then(|_| f.sync_all());
    drop(f);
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
                    let mut meta = g.clone();
                    meta.markdown = String::new();
                    state.guide_meta.insert(meta.id.clone(), meta);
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
                    let mut meta = f.clone();
                    meta.text_content = None;
                    meta.preview_data_url = None;
                    meta.binary_base64 = None;
                    state.file_meta.insert(meta.id.clone(), meta);
                    if let Ok(rel) = normalize_rel_path(&f.relative_path) {
                        state.files.insert(rel);
                    }
                }
            }
            BentoCard::Shortcuts { id, data, .. } => {
                state.card_ids.insert(id.clone());
                for item in &data.items {
                    state.shortcut_ids.insert(item.id.clone());
                }
            }
        }
    }
    state
}

fn build_known_state_from_snapshot(snapshot: &VaultSnapshot) -> VaultKnownState {
    let mut known = extract_known_state_from_cards(&snapshot.cards);
    known.board_ids = snapshot.boards.iter().map(|b| b.id.clone()).collect();
    for card in &snapshot.cards {
        match card {
            BentoCard::Guide { data, .. } => {
                for g in &data.guides {
                    if let Ok(rel) = normalize_rel_path(&g.file_path) {
                        known
                            .file_hashes
                            .insert(rel, sha256_bytes(g.markdown.as_bytes()));
                    }
                }
            }
            BentoCard::Cheatsheet { data, .. } => {
                if let Ok(rel) = normalize_rel_path(&data.table_path) {
                    let td = TableDiskFile {
                        view_mode: data.view_mode.clone(),
                        columns: data.columns.clone(),
                        rows: data.rows.clone(),
                    };
                    if let Ok(js) = serde_json::to_string_pretty(&td) {
                        known.file_hashes.insert(rel.clone(), sha256_bytes(js.as_bytes()));
                    }
                    known.table_baselines.insert(rel, td);
                }
            }
            BentoCard::FileVault { data, .. } => {
                for f in &data.files {
                    if let Some(txt) = &f.text_content {
                        if let Ok(rel) = normalize_rel_path(&f.relative_path) {
                            known.file_hashes.insert(rel, sha256_bytes(txt.as_bytes()));
                        }
                    }
                }
            }
            BentoCard::Shortcuts { .. } => {}
        }
    }
    known
}

/// Explicitly advances the frontend-acknowledged baseline ONLY after the UI has actually
/// accepted an external/synced snapshot (P0-B).
pub fn acknowledge_frontend_snapshot(root: &Path, snapshot: &VaultSnapshot) {
    let _guard = lock_disk_io();
    let known = build_known_state_from_snapshot(snapshot);
    record_known_state(root, known);
}

fn build_external_conflict_rel_path(rel: &str) -> String {
    let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    let ts = Utc::now().format("%Y%m%d-%H%M%S");
    match rel.rsplit_once('.') {
        Some((stem, ext)) if !ext.contains('/') => {
            format!("{}.conflict-external-{}-{}.{}", stem, ts, seq, ext)
        }
        _ => format!("{}.conflict-external-{}-{}", rel, ts, seq),
    }
}

fn merge_table_disk_files(
    base: &TableDiskFile,
    next: &TableDiskFile,
    disk: &TableDiskFile,
) -> TableDiskFile {
    let base_cols_json = serde_json::to_string(&base.columns).unwrap_or_default();
    let next_cols_json = serde_json::to_string(&next.columns).unwrap_or_default();
    let mut out = TableDiskFile {
        view_mode: if next.view_mode != base.view_mode {
            next.view_mode.clone()
        } else {
            disk.view_mode.clone()
        },
        columns: if next_cols_json != base_cols_json {
            next.columns.clone()
        } else {
            disk.columns.clone()
        },
        rows: disk.rows.clone(),
    };

    let base_map: HashMap<&str, String> = base
        .rows
        .iter()
        .map(|r| (r.id.as_str(), serde_json::to_string(r).unwrap_or_default()))
        .collect();
    let next_ids: HashSet<&str> = next.rows.iter().map(|r| r.id.as_str()).collect();

    for nr in &next.rows {
        let nr_json = serde_json::to_string(nr).unwrap_or_default();
        let br = base_map.get(nr.id.as_str());
        if br == Some(&nr_json) {
            continue;
        }
        if let Some(idx) = out.rows.iter().position(|r| r.id == nr.id) {
            let dr_json = serde_json::to_string(&out.rows[idx]).unwrap_or_default();
            if dr_json == nr_json {
                continue;
            }
            if br != Some(&dr_json) {
                // Also covers two independent insertions with the same user-specified ID.
                let mut conflict = out.rows[idx].clone();
                conflict.id = format!("{}-conflict-{}-{}", nr.id, Utc::now().timestamp_millis(),
                    TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed));
                out.rows.push(conflict);
            }
            out.rows[idx] = nr.clone();
        } else {
            out.rows.push(nr.clone());
        }
    }

    // Apply explicit deletions ONLY for rows known to baseline and unmodified on disk
    out.rows.retain(|dr| {
        if next_ids.contains(dr.id.as_str()) {
            return true;
        }
        match base_map.get(dr.id.as_str()) {
            Some(br_json) => {
                let dr_json = serde_json::to_string(dr).unwrap_or_default();
                dr_json != *br_json
            }
            None => true,
        }
    });

    out
}

fn record_known_state(root: &Path, mut state: VaultKnownState) {
    let key = normalized_path_key(root);
    let mut map = LAST_KNOWN_REFS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(old) = map.get_mut(&key) {
        state.pending_imports = std::mem::take(&mut old.pending_imports);
        state.pending_imports.retain(|id, _| !state.file_ids.contains(id));
    }
    map.insert(key, state);
}

fn update_known_state(root: &Path, update: impl FnOnce(&mut VaultKnownState)) {
    let key = normalized_path_key(root);
    let mut map = LAST_KNOWN_REFS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(state) = map.get_mut(&key) {
        update(state);
    }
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
        if name.strip_suffix(".json") != Some(&board_file.board_id) {
            return Err(format!("看板文件名与标识不符，已停止保存 {}", name));
        }
        let sub = extract_known_state_from_cards(&board_file.cards);
        refs.guides.extend(sub.guides);
        refs.tables.extend(sub.tables);
        refs.files.extend(sub.files);
        refs.guide_ids.extend(sub.guide_ids);
        refs.file_ids.extend(sub.file_ids);
        refs.file_meta.extend(sub.file_meta);
        refs.shortcut_ids.extend(sub.shortcut_ids);
        refs.card_ids.extend(sub.card_ids);
        board_files.insert(board_file.board_id.clone(), board_file);
    }
    for rel in &refs.tables {
        let path = safe_join(root, rel)?;
        match fs::read(&path) {
            Ok(bytes) => {
                serde_json::from_slice::<TableDiskFile>(&bytes)
                    .map_err(|e| format!("速查表 JSON 损坏，已停止保存 {}: {}", rel, e))?;
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(format!("无法校验速查表 {}: {}", rel, e)),
        }
    }
    Ok((refs, board_files))
}

pub(crate) fn registered_file_paths(root: &Path) -> Result<HashSet<String>, String> {
    let _guard = lock_disk_io();
    Ok(read_existing_boards_on_disk(root)?.0.files)
}

/// Creating a vault must never implicitly reset a damaged or partially restored vault.
pub fn initialize_vault_on_disk(root: &Path, snapshot: &VaultSnapshot) -> Result<(), String> {
    let _guard = lock_disk_io();
    let _writer = acquire_vault_writer(root)?;
    if root.join("vault.json").try_exists().map_err(|e| e.to_string())? {
        return Err("目标目录已存在仓库，请直接打开".into());
    }
    for name in ["boards", "guides", "tables", "files", "assets", ".bentovault"] {
        let dir = root.join(name);
        if !dir.try_exists().map_err(|e| e.to_string())? {
            continue;
        }
        for entry in WalkDir::new(&dir) {
            let entry = entry.map_err(|e| e.to_string())?;
            if !entry.file_type().is_dir() && entry.path() != _writer.0 {
                return Err(format!("检测到已有仓库数据但缺少 vault.json，已停止初始化。请恢复原仓库的 vault.json 或选择其他目录（{}）", name));
            }
        }
    }
    clear_known_state(root);
    save_under_lock(root, snapshot)
}

/// Persists a VaultSnapshot into the transparent plaintext directory layout:
/// - `vault.json` (vault & board list, no WebDAV password)
/// - `boards/<boardId>.json` (card metadata + layouts + links + counters, without bulky inline contents)
/// - `guides/*.md` (real UTF-8 Markdown files)
/// - `tables/*.json` (real structured cheatsheet JSON files)
/// - `files/**` (real parameter/media/office/binary files)
pub fn save_vault_to_disk(root: &Path, snapshot: &VaultSnapshot) -> Result<(), String> {
    let _guard = lock_disk_io();
    let _writer = acquire_vault_writer(root)?;
    save_under_lock(root, snapshot)
}

fn save_under_lock(root: &Path, snapshot: &VaultSnapshot) -> Result<(), String> {
    let mut written = HashSet::new();
    let result = save_with_progress(root, snapshot, &mut written);
    // A later body write may fail before board publication. Remember only
    // paths actually written so the next edit can still remove them. For
    // tables use the UI's rows, never the unseen rows merged from disk.
    if result.is_err() && !written.is_empty() {
        let mut submitted = build_known_state_from_snapshot(snapshot);
        update_known_state(root, |known| {
            for path in written {
                if let Some(hash) = submitted.file_hashes.remove(&path) {
                    known.file_hashes.insert(path.clone(), hash);
                }
                if let Some(table) = submitted.table_baselines.remove(&path) {
                    known.table_baselines.insert(path.clone(), table);
                    known.tables.insert(path);
                } else if submitted.guides.contains(&path) {
                    known.guides.insert(path);
                } else if submitted.files.contains(&path) {
                    known.files.insert(path);
                }
            }
        });
    }
    result
}

fn save_with_progress(
    root: &Path,
    snapshot: &VaultSnapshot,
    written: &mut HashSet<String>,
) -> Result<(), String> {
    ensure_vault_dirs(root)?;

    for b in &snapshot.boards {
        validate_safe_id(&b.id, "看板")?;
    }

    // Validate existing boards/*.json strictly (ignoring protected *.conflict-* copies) and preserve
    // any externally added boards/cards/items (e.g., created by MCP/CLI Agent since last desktop load/save).
    let (disk_refs, existing_boards) = read_existing_boards_on_disk(root)?;
    let baseline = get_known_state(root);
    // Files merely present on disk are never proof that the user deleted them.
    let empty = VaultKnownState::default();
    let delete_candidate_refs = baseline.as_ref().unwrap_or(&empty);

    let mut merged_boards = snapshot.boards.clone();
    let mut active_board_ids: HashSet<String> = snapshot.boards.iter().map(|b| b.id.clone()).collect();
    let meta_path = root.join("vault.json");
    let previous_meta = match fs::read_to_string(&meta_path) {
        Ok(raw) => {
            let disk_meta: VaultMetaDisk = serde_json::from_str(&raw)
                .map_err(|e| format!("vault.json 损坏，已停止保存: {}", e))?;
            for db in disk_meta.boards {
                if !delete_candidate_refs.board_ids.contains(&db.id) && active_board_ids.insert(db.id.clone()) {
                    validate_safe_id(&db.id, "外部新增看板")?;
                    merged_boards.push(db);
                }
            }
            Some(raw)
        }
        Err(e) if e.kind() == ErrorKind::NotFound && existing_boards.is_empty()
            && !manifest_path(root).exists() && baseline.is_none() => None,
        Err(e) => return Err(format!("无法读取 vault.json，已停止保存以保护原仓库: {}", e)),
    };

    let meta = VaultMetaDisk {
        version: snapshot.version,
        vault_name: snapshot.vault_name.clone(),
        theme: snapshot.theme.clone(),
        active_board_id: snapshot.active_board_id.clone(),
        boards: merged_boards.clone(),
    };
    let meta_json = serde_json::to_string_pretty(&meta).map_err(|e| e.to_string())?;

    let mut cards_by_board: HashMap<String, Vec<BentoCard>> = HashMap::new();
    for b in &merged_boards {
        cards_by_board.entry(b.id.clone()).or_default();
    }

    let mut active_guide_paths: HashSet<String> = HashSet::new();
    let mut active_table_paths: HashSet<String> = HashSet::new();
    let mut active_file_paths: HashSet<String> = HashSet::new();
    let mut active_guide_ids: HashSet<String> = HashSet::new();
    let mut active_file_ids: HashSet<String> = HashSet::new();
    let mut active_shortcut_ids: HashSet<String> = HashSet::new();
    let mut active_card_ids: HashSet<String> = HashSet::new();
    let mut external_conflict_guides_by_card: HashMap<String, Vec<GuideItem>> = HashMap::new();
    let mut external_conflict_files_by_card: HashMap<String, Vec<VaultFileItem>> = HashMap::new();

    // Materialize disk-only conflict copies across *all* cards before modifying
    // any source. A source and its renamed copy may belong to different cards.
    let mut copied_paths = HashSet::new();
    for card in &snapshot.cards {
        let BentoCard::FileVault { data, .. } = card else { continue };
        for file in &data.files {
            let Some(source) = &file.conflict_source_relative_path else { continue };
            let src = normalize_rel_path(source)?;
            let dst = normalize_rel_path(&file.relative_path)?;
            if !src.starts_with("files/") || !dst.starts_with("files/") || src == dst {
                return Err(format!("冲突副本路径无效 {} -> {}", src, dst));
            }
            let src_path = safe_join(root, &src)?;
            let dst_path = safe_join(root, &dst)?;
            if dst_path.try_exists().map_err(|e| e.to_string())? {
                // A previous successful save can leave the one-shot hint in React.
                if !disk_refs.file_meta.get(&file.id).is_some_and(|f| f.relative_path == dst) {
                    return Err(format!("冲突副本路径已被占用，已停止写入 {}", dst));
                }
            } else {
                copy_new_file(&src_path, &dst_path)?;
            }
            copied_paths.insert(src);
        }
    }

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
                    let snap_hash = sha256_bytes(guide.markdown.as_bytes());
                    if disk_path.exists() && !disk_refs.guides.contains(&rel)
                        && !delete_candidate_refs.guides.contains(&rel)
                        && fs::read_to_string(&disk_path).as_deref().ok() != Some(guide.markdown.as_str())
                    {
                        return Err(format!("攻略文件已存在且未登记，已停止覆盖 {}", rel));
                    }
                    let base_hash = baseline
                        .as_ref()
                        .and_then(|b| b.file_hashes.get(&rel))
                        .cloned();
                    let should_write = match fs::read_to_string(&disk_path) {
                        Ok(existing) => {
                            if existing == guide.markdown {
                                false
                            } else {
                                let disk_hash = sha256_bytes(existing.as_bytes());
                                let frontend_untouched =
                                    base_hash.as_deref() == Some(snap_hash.as_str());
                                if frontend_untouched {
                                    false
                                } else {
                                    if base_hash.is_none() {
                                        return Err(format!("攻略缺少可验证的基线，已停止覆盖 {}", rel));
                                    }
                                    // If BOTH frontend AND external process modified this guide since baseline,
                                    // preserve the external disk edit as a visible conflict copy before writing!
                                    if let Some(bh) = &base_hash {
                                        if disk_hash != *bh {
                                            let copy_rel = build_external_conflict_rel_path(&rel);
                                            let copy_path = safe_join(root, &copy_rel)?;
                                            write_new_file(&copy_path, existing.as_bytes())?;
                                            active_guide_paths.insert(copy_rel.clone());
                                            external_conflict_guides_by_card
                                                .entry(id.clone())
                                                .or_default()
                                                .push(GuideItem {
                                                    id: format!(
                                                        "{}-ext-conflict-{}",
                                                        guide.id,
                                                        TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed)
                                                    ),
                                                    title: format!("{}（外部并发编辑副本）", guide.title),
                                                    file_path: copy_rel,
                                                    summary: "桌面与外部工具并发修改时自动保留的磁盘副本".into(),
                                                    tags: vec!["冲突副本".into()],
                                                    markdown: String::new(),
                                                    updated_at: now_iso(),
                                                    linked_files: Some(vec![]),
                                                });
                                        }
                                    }
                                    true
                                }
                            }
                        }
                        Err(e) if e.kind() == ErrorKind::NotFound => true,
                        Err(e) => {
                            return Err(format!("读取攻略文件失败 ({}): {}", rel, e));
                        }
                    };
                    if should_write {
                        atomic_write(&disk_path, guide.markdown.as_bytes())?;
                        written.insert(rel.clone());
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
                let snap_hash = sha256_bytes(table_json.as_bytes());
                let base_hash = baseline
                    .as_ref()
                    .and_then(|b| b.file_hashes.get(&rel))
                    .cloned();
                let mut payload_to_write: Option<String> = None;
                match fs::read_to_string(&disk_path) {
                    Ok(existing) => {
                        if existing != table_json {
                            if !disk_refs.tables.contains(&rel) && !delete_candidate_refs.tables.contains(&rel) {
                                return Err(format!("速查表已存在且未登记，已停止覆盖 {}", rel));
                            }
                            let disk_hash = sha256_bytes(existing.as_bytes());
                            let frontend_untouched =
                                base_hash.as_deref() == Some(snap_hash.as_str());
                            if !frontend_untouched {
                                if let (Some(bh), Some(base_tbl)) = (
                                    &base_hash,
                                    baseline.as_ref().and_then(|b| b.table_baselines.get(&rel)),
                                ) {
                                    if disk_hash != *bh {
                                        // Both Desktop and Agent/external modified the same table -> 3-way row merge!
                                        let disk_tbl: TableDiskFile =
                                            serde_json::from_str(&existing).map_err(|e| {
                                                format!("速查表 JSON 损坏，已中止覆盖 ({}): {}", rel, e)
                                            })?;
                                        let merged_tbl =
                                            merge_table_disk_files(base_tbl, &table_disk, &disk_tbl);
                                        let merged_json = serde_json::to_string_pretty(&merged_tbl)
                                            .map_err(|e| e.to_string())?;
                                        if merged_json != existing {
                                            payload_to_write = Some(merged_json);
                                        }
                                    } else {
                                        payload_to_write = Some(table_json.clone());
                                    }
                                } else {
                                    return Err(format!("速查表缺少可验证的基线，已停止覆盖 {}", rel));
                                }
                            }
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::NotFound => {
                        payload_to_write = Some(table_json.clone());
                    }
                    Err(e) => {
                        return Err(format!("读取速查表文件失败 ({}): {}", rel, e));
                    }
                };
                if let Some(json) = payload_to_write {
                    atomic_write(&disk_path, json.as_bytes())?;
                    written.insert(rel.clone());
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
                            let snap_hash = sha256_bytes(text.as_bytes());
                            let base_hash = baseline
                                .as_ref()
                                .and_then(|b| b.file_hashes.get(&rel))
                                .cloned();
                            let should_write = match fs::read_to_string(&disk_path) {
                                Ok(existing) => {
                                    if existing == *text {
                                        false
                                    } else {
                                        let disk_hash = sha256_bytes(existing.as_bytes());
                                        let frontend_untouched =
                                            base_hash.as_deref() == Some(snap_hash.as_str());
                                        if frontend_untouched {
                                            false
                                        } else {
                                            if base_hash.is_none() && !copied_paths.contains(&rel) {
                                                return Err(format!("文件已存在且缺少可验证的基线，已停止覆盖 {}", rel));
                                            }
                                            if let Some(bh) = &base_hash {
                                                if disk_hash != *bh {
                                                    let copy_rel =
                                                        build_external_conflict_rel_path(&rel);
                                                    let copy_path = safe_join(root, &copy_rel)?;
                                                    write_new_file(&copy_path, existing.as_bytes())?;
                                                    active_file_paths.insert(copy_rel.clone());
                                                    let copy_name = Path::new(&copy_rel)
                                                        .file_name()
                                                        .and_then(|s| s.to_str())
                                                        .unwrap_or(&file.name)
                                                        .to_string();
                                                    external_conflict_files_by_card
                                                        .entry(id.clone())
                                                        .or_default()
                                                        .push(VaultFileItem {
                                                            id: format!(
                                                                "{}-ext-conflict-{}",
                                                                file.id,
                                                                TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed)
                                                            ),
                                                            name: copy_name,
                                                            relative_path: copy_rel,
                                                            extension: file.extension.clone(),
                                                            category: file.category.clone(),
                                                            mime_type: file.mime_type.clone(),
                                                            size_bytes: existing.len() as u64,
                                                            note: format!(
                                                                "桌面与外部工具并发修改时自动保留的磁盘副本（原文件 {}）",
                                                                file.name
                                                            ),
                                                            tags: vec!["冲突副本".into()],
                                                            updated_at: now_iso(),
                                                            sync_state: "synced".into(),
                                                            pinned_offline: false,
                                                            pinned_top: Some(false),
                                                            open_count: Some(0),
                                                            last_opened_at: None,
                                                            text_content: None,
                                                            preview_data_url: None,
                                                            binary_base64: None,
                                                            conflict_source_relative_path: None,
                                                        });
                                                }
                                            }
                                            true
                                        }
                                    }
                                }
                                Err(e) if e.kind() == ErrorKind::NotFound => true,
                                Err(e) => {
                                    return Err(format!("读取参数文件失败 ({}): {}", rel, e));
                                }
                            };
                            if should_write {
                                atomic_write(&disk_path, text.as_bytes())?;
                                written.insert(rel.clone());
                                file.size_bytes = text.len() as u64;
                            } else if let Ok(meta) = fs::metadata(&disk_path) {
                                file.size_bytes = meta.len();
                            }

                        } else if let Some(b64) = &file.binary_base64 {
                            if !disk_path.exists() {
                                let bytes = base64::engine::general_purpose::STANDARD
                                    .decode(b64)
                                    .map_err(|e| format!("解码附件数据失败 ({}): {}", rel, e))?;
                                write_new_file(&disk_path, &bytes)?;
                                written.insert(rel.clone());
                                file.size_bytes = bytes.len() as u64;
                            }
                        } else if let Some(url) = &file.preview_data_url {
                            if !disk_path.exists() {
                                if let Some(bytes) = decode_data_url_bytes(url) {
                                    write_new_file(&disk_path, &bytes)?;
                                    written.insert(rel.clone());
                                    file.size_bytes = bytes.len() as u64;
                                }
                            }
                        } else if let Ok(meta) = fs::metadata(&disk_path) {
                            file.size_bytes = meta.len();
                        }
                    }

                    // Never store bulky file contents or transient conflict copy hints inside board JSON
                    file.text_content = None;
                    file.preview_data_url = None;
                    file.binary_base64 = None;
                    file.conflict_source_relative_path = None;
                }
            }
            BentoCard::Shortcuts { id, data, .. } => {
                active_card_ids.insert(id.clone());
                for item in &data.items {
                    active_shortcut_ids.insert(item.id.clone());
                }
            }
        }

        cards_by_board
            .entry(stripped.board_id().to_string())
            .or_default()
            .push(stripped);
    }

    // Snapshot ONLY what the frontend actually knows BEFORE merging externally added Agent items
    // or newly created external conflict copies. This ensures 2nd, 3rd, and Nth consecutive stale
    // desktop saves NEVER delete Agent-added items or conflict copies until the frontend acknowledges them!
    let frontend_known = build_known_state_from_snapshot(snapshot);

    // Attach any newly created external conflict copies to their board cards (after frontend_known snapshot)
    for cards in cards_by_board.values_mut() {
        for card in cards.iter_mut() {
            match card {
                BentoCard::Guide { id, data, .. } => {
                    if let Some(extras) = external_conflict_guides_by_card.remove(id) {
                        data.guides.extend(extras);
                    }
                }
                BentoCard::FileVault { id, data, .. } => {
                    if let Some(extras) = external_conflict_files_by_card.remove(id) {
                        data.files.extend(extras);
                    }
                }
                _ => {}
            }
        }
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
                                if let (Some(old), Some(local)) = (base.guide_meta.get(&g.id),
                                    cur_data.guides.iter_mut().find(|v| v.id == g.id)) {
                                    if local.title == old.title { local.title.clone_from(&g.title); }
                                    if local.summary == old.summary { local.summary.clone_from(&g.summary); }
                                    if local.tags == old.tags { local.tags.clone_from(&g.tags); }
                                    if serde_json::to_value(&local.linked_files).ok() == serde_json::to_value(&old.linked_files).ok() {
                                        local.linked_files.clone_from(&g.linked_files);
                                    }
                                }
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
                                if let (Some(old), Some(local)) = (base.file_meta.get(&f.id),
                                    cur_data.files.iter_mut().find(|v| v.id == f.id)) {
                                    if local.note == old.note { local.note.clone_from(&f.note); }
                                    if local.tags == old.tags { local.tags.clone_from(&f.tags); }
                                    if local.pinned_top == old.pinned_top { local.pinned_top = f.pinned_top; }
                                    if local.pinned_offline == old.pinned_offline { local.pinned_offline = f.pinned_offline; }
                                }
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
                    BentoCard::Shortcuts { id, data: disk_data, .. } => {
                        if !base.card_ids.contains(id) && !active_card_ids.contains(id) {
                            active_card_ids.insert(id.clone());
                            for item in &disk_data.items {
                                active_shortcut_ids.insert(item.id.clone());
                            }
                            target_cards.push(disk_card.clone());
                        } else if let Some(BentoCard::Shortcuts { data: cur_data, .. }) =
                            target_cards.iter_mut().find(
                                |c| matches!(c, BentoCard::Shortcuts { id: cid, .. } if cid == id),
                            )
                        {
                            // Preserve shortcut items added externally (e.g. by Agent addShortcut)
                            // to an existing Shortcuts card!
                            for item in &disk_data.items {
                                if !base.shortcut_ids.contains(&item.id)
                                    && !active_shortcut_ids.contains(&item.id)
                                {
                                    active_shortcut_ids.insert(item.id.clone());
                                    cur_data.items.push(item.clone());
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // The bodies have been written. If publishing board metadata or unlinking
    // files subsequently fails, a retry may already contain newer user edits.
    // Keep the submitted IDs AND the old deletion candidates in that case.
    // Never promote disk-only additions (including generated conflict copies).
    written.clear();
    let published = publish_boards(root, cards_by_board, previous_meta.as_deref(), &meta_json);
    let metadata_failed = published.is_err();
    let result = published.and_then(|()| {
        for id in delete_candidate_refs.board_ids.difference(&active_board_ids) {
            validate_safe_id(id, "看板")?;
            remove_known_file(root, &format!("boards/{}.json", id))?;
        }
        delete_explicitly_removed(root, &delete_candidate_refs.guides, &active_guide_paths)?;
        delete_explicitly_removed(root, &delete_candidate_refs.tables, &active_table_paths)?;
        delete_explicitly_removed(root, &delete_candidate_refs.files, &active_file_paths)?;
        track_remote_deletions(root, &delete_candidate_refs.files, &active_file_paths)
    });
    let mut known = frontend_known;
    if result.is_err() {
        if let Some(old) = baseline {
            if metadata_failed {
                // Do not mistake unsaved metadata edits for unchanged fields on retry.
                known.guide_meta.extend(old.guide_meta);
                known.file_meta.extend(old.file_meta);
            }
            known.board_ids.extend(old.board_ids);
            known.card_ids.extend(old.card_ids);
            known.guide_ids.extend(old.guide_ids);
            known.file_ids.extend(old.file_ids);
            known.shortcut_ids.extend(old.shortcut_ids);
            known.guides.extend(old.guides);
            known.tables.extend(old.tables);
            known.files.extend(old.files);
        }
    }
    record_known_state(root, known);
    result
}

fn publish_boards(
    root: &Path,
    cards_by_board: HashMap<String, Vec<BentoCard>>,
    previous_meta: Option<&str>,
    meta_json: &str,
) -> Result<(), String> {
    let boards_dir = root.join("boards");
    for (board_id, cards) in cards_by_board {
        let safe_id = validate_safe_id(&board_id, "看板")?;
        let filename = format!("{}.json", safe_id);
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
    if previous_meta != Some(meta_json) {
        atomic_write(&root.join("vault.json"), meta_json.as_bytes())?;
    }
    Ok(())
}

fn remove_known_file(root: &Path, rel: &str) -> Result<(), String> {
    if is_conflict_copy_path(rel) {
        return Ok(());
    }
    let path = safe_join(root, rel)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("删除仓库文件失败 ({}): {}", rel, e)),
    }
}

fn delete_explicitly_removed(
    root: &Path,
    previous_refs: &HashSet<String>,
    active_refs: &HashSet<String>,
) -> Result<(), String> {
    for rel in previous_refs.difference(active_refs) {
        remove_known_file(root, rel)?;
    }
    Ok(())
}

// A lazy WebDAV file has no local bytes to unlink. Only an acknowledged
// reference disappearing from the UI can authorize its conditional DELETE.
fn track_remote_deletions(
    root: &Path,
    previous: &HashSet<String>,
    active: &HashSet<String>,
) -> Result<(), String> {
    if previous == active || !manifest_path(root).is_file() {
        return Ok(());
    }
    let mut manifest = load_manifest_unlocked(root);
    let before = manifest.pending_remote_deletes.clone();
    manifest.pending_remote_deletes.retain(|rel, _| !active.contains(rel));
    for rel in previous.difference(active) {
        if !rel.starts_with("files/") || is_conflict_copy_path(rel) {
            continue;
        }
        if let Some(entry) = manifest.files.get(rel).filter(|e| e.remote_only) {
            if let Some(tag) = &entry.remote_etag {
                manifest.pending_remote_deletes.insert(rel.clone(), tag.clone());
            }
        }
    }
    if before != manifest.pending_remote_deletes {
        save_manifest_unlocked(root, &manifest)?;
    }
    Ok(())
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
    let _writer = acquire_vault_writer(root)?;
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

        copy_new_file(src, &dest)?;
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
            conflict_source_relative_path: None,
        };
        hydrate_file_from_disk(root, &mut item, &manifest);
        seen.insert(lower);
        seen.insert(target_name.to_ascii_lowercase());
        imported.push(item);
    }

    update_known_state(root, |state| {
        for file in &imported {
            state.pending_imports.insert(file.id.clone(), file.relative_path.clone());
        }
    });
    Ok(imported)
}

/// Called only for import IDs delivered to the UI before this save was queued.
/// A coalesced save may already omit an imported file that the user then deleted.
pub(crate) fn acknowledge_imports(root: &Path, ids: &[String]) {
    if ids.is_empty() {
        return;
    }
    let _guard = lock_disk_io();
    update_known_state(root, |state| {
        for id in ids {
            if let Some(rel) = state.pending_imports.remove(id) {
                state.files.insert(rel);
            }
        }
    });
}

pub fn copy_vault_files_on_disk(root: &Path, copies: &[(String, String)]) -> Result<(), String> {
    let _guard = lock_disk_io();
    let _writer = acquire_vault_writer(root)?;
    for (from_rel, to_rel) in copies {
        let src = safe_join(root, from_rel)?;
        if !src.is_file() {
            return Err(format!(
                "源附件缺失，无法复制模块文件（{}），请先确认文件已在本地缓存",
                from_rel
            ));
        }
        let dst = safe_join(root, to_rel)?;
        copy_new_file(&src, &dst)?;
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
    load_vault_from_disk_internal(root, device_cfg, true)
}

/// Reads the vault from disk WITHOUT advancing the frontend-acknowledged baseline (`LAST_KNOWN_REFS`).
/// Used by sync, external change scan, conflict resolution, and staging validation so that
/// snapshots not yet accepted by the frontend can never cause false deletion or overwrite (P0-B).
pub fn load_vault_from_disk_readonly(
    root: &Path,
    device_cfg: &DeviceConfig,
) -> Result<VaultSnapshot, String> {
    load_vault_from_disk_internal(root, device_cfg, false)
}

fn load_vault_from_disk_internal(
    root: &Path,
    device_cfg: &DeviceConfig,
    advance_baseline: bool,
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

    let active_webdav = get_webdav_for_vault(device_cfg, root);
    let sync_status = build_sync_status(&active_webdav, &manifest);

    let snapshot = VaultSnapshot {
        version: meta.version,
        vault_name: meta.vault_name,
        vault_root_path: root.to_string_lossy().into_owned(),
        theme: meta.theme,
        active_board_id: meta.active_board_id,
        boards: meta.boards,
        cards,
        webdav: active_webdav,
        sync_status,
    };

    if advance_baseline {
        let known = build_known_state_from_snapshot(&snapshot);
        record_known_state(root, known);
    }

    Ok(snapshot)
}

/// Strictly verifies that every board, guide, cheatsheet, and non-deferred FileVault file
/// referenced by `vault.json` exists on disk (used when validating an initial WebDAV pull in staging).
pub fn verify_vault_completeness_on_disk(root: &Path) -> Result<(), String> {
    let meta_raw = fs::read_to_string(root.join("vault.json"))
        .map_err(|e| format!("暂存仓库缺少 vault.json: {}", e))?;
    let meta: VaultMetaDisk =
        serde_json::from_str(&meta_raw).map_err(|e| format!("暂存 vault.json 损坏: {}", e))?;
    let manifest = load_manifest_unlocked(root);
    for b in &meta.boards {
        let safe_id = validate_safe_id(&b.id, "看板")?;
        let bp = root.join("boards").join(format!("{}.json", safe_id));
        if !bp.is_file() {
            return Err(format!("远端仓库不完整，缺少看板文件 boards/{}.json", safe_id));
        }
        let raw = fs::read_to_string(&bp)
            .map_err(|e| format!("无法读取暂存看板 boards/{}.json: {}", safe_id, e))?;
        let bf: BoardDiskFile = serde_json::from_str(&raw)
            .map_err(|e| format!("暂存看板 JSON 损坏 boards/{}.json: {}", safe_id, e))?;
        for card in bf.cards {
            match card {
                BentoCard::Guide { data, .. } => {
                    for g in data.guides {
                        let p = safe_join(root, &g.file_path)?;
                        if !p.is_file() {
                            return Err(format!("远端仓库不完整，缺少攻略文件 {}", g.file_path));
                        }
                    }
                }
                BentoCard::Cheatsheet { data, .. } => {
                    let p = safe_join(root, &data.table_path)?;
                    if !p.is_file() {
                        return Err(format!("远端仓库不完整，缺少速查表文件 {}", data.table_path));
                    }
                }
                BentoCard::FileVault { data, .. } => {
                    for f in data.files {
                        let rel = normalize_rel_path(&f.relative_path)?;
                        let is_remote_only = f.sync_state == "remote-only"
                            || manifest
                                .files
                                .get(&rel)
                                .map(|m| m.remote_only)
                                .unwrap_or(false);
                        if !is_remote_only {
                            let p = safe_join(root, &rel)?;
                            if !p.is_file() {
                                return Err(format!("远端仓库不完整，缺少参数文件 {}", rel));
                            }
                        }
                    }
                }
                BentoCard::Shortcuts { .. } => {}
            }
        }
    }
    Ok(())
}

/// Transactionally commits a verified initial WebDAV pull from `staging` into `root`:
/// - Holds `DISK_IO_LOCK` across verification, manifest creation, and commit.
/// - Uses OS-level `create_new(true)` so concurrently created files in `root` can NEVER be overwritten.
/// - Registers EVERY file for rollback IMMEDIATELY after `create_new(true)` succeeds (before `write_all`/`sync_all`).
/// - Commits `.bentovault/sync-manifest.json` inside the transaction BEFORE `vault.json`.
/// - Commits `vault.json` ABSOLUTE LAST as the visibility marker.
/// - Rolls back every newly created file (including partial current file & manifest) on ANY error.
pub fn commit_staged_vault_pull(
    staging: &Path,
    root: &Path,
    downloaded_rels: &[String],
    manifest: &mut SyncManifest,
) -> Result<(), String> {
    let _guard = lock_disk_io();
    let _writer = acquire_vault_writer(root)?;
    if root.join("vault.json").exists() {
        return Err("目标目录已存在 BentoVault 仓库（vault.json），已中止提交以防覆盖".to_string());
    }
    let manifest_dst = manifest_path(root);
    if manifest_dst.exists() {
        return Err("目标目录已存在同步清单（.bentovault/sync-manifest.json），已中止提交以防覆盖".to_string());
    }
    for rel in downloaded_rels {
        let dst = safe_join(root, rel)?;
        if dst.exists() {
            return Err(format!(
                "提交拉取前检测到目标目录已存在同名文件（{}），已中止提交以防覆盖",
                rel
            ));
        }
    }

    ensure_vault_dirs(root)?;

    let non_vault: Vec<&String> = downloaded_rels
        .iter()
        .filter(|r| r.as_str() != "vault.json")
        .collect();
    let vault_rel = downloaded_rels.iter().find(|r| r.as_str() == "vault.json");

    let mut committed_paths: Vec<PathBuf> = Vec::new();

    let rollback = |paths: &[PathBuf]| {
        for p in paths.iter().rev() {
            let _ = fs::remove_file(p);
        }
    };

    let commit_one = |src_bytes: &[u8],
                      dst: &Path,
                      label: &str,
                      committed: &mut Vec<PathBuf>|
     -> Result<i64, String> {
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("创建目标子目录失败 ({}): {}", label, e))?;
        }
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dst)
            .map_err(|e| format!("独占提交拉取文件失败（可能存在并发同名文件 {}）: {}", label, e))?;
        // Register IMMEDIATELY after exclusive creation so write_all/sync_all/metadata failure STILL rolls back!
        committed.push(dst.to_path_buf());
        f.write_all(src_bytes)
            .map_err(|e| format!("写入拉取文件失败 ({}): {}", label, e))?;
        f.sync_all()
            .map_err(|e| format!("刷盘拉取文件失败 ({}): {}", label, e))?;
        drop(f);
        let meta = fs::metadata(dst)
            .map_err(|e| format!("读取拉取文件元信息失败 ({}): {}", label, e))?;
        Ok(file_mtime_ms(&meta))
    };

    // 1. Commit all non-vault.json files first
    let checked_join = |base: &Path, rel: &str, paths: &[PathBuf]| {
        safe_join(base, rel).inspect_err(|_| rollback(paths))
    };
    for rel in non_vault {
        let src = checked_join(staging, rel, &committed_paths)?;
        let dst = checked_join(root, rel, &committed_paths)?;
        let bytes = match fs::read(&src) {
            Ok(b) => b,
            Err(e) => {
                rollback(&committed_paths);
                return Err(format!("读取暂存拉取文件失败 ({}): {}", rel, e));
            }
        };
        match commit_one(&bytes, &dst, rel, &mut committed_paths) {
            Ok(mtime) => {
                if let Some(entry) = manifest.files.get_mut(rel) {
                    entry.mtime_ms = mtime;
                }
            }
            Err(err) => {
                rollback(&committed_paths);
                return Err(err);
            }
        }
    }

    // 2. Prepare vault.json bytes from staging BEFORE committing manifest
    let vault_bytes = match vault_rel {
        Some(rel) => match fs::read(checked_join(staging, rel, &committed_paths)?) {
            Ok(b) => Some((rel.clone(), b)),
            Err(e) => {
                rollback(&committed_paths);
                return Err(format!("读取暂存 vault.json 失败: {}", e));
            }
        },
        None => {
            rollback(&committed_paths);
            return Err("暂存拉取清单缺少 vault.json".to_string());
        }
    };

    // 3. Commit .bentovault/sync-manifest.json INSIDE the transaction BEFORE vault.json
    manifest.last_synced_at = Some(now_iso());
    let manifest_json = match serde_json::to_string_pretty(manifest) {
        Ok(j) => j,
        Err(e) => {
            rollback(&committed_paths);
            return Err(format!("序列化初始同步清单失败: {}", e));
        }
    };
    if let Err(err) = commit_one(
        manifest_json.as_bytes(),
        &manifest_dst,
        ".bentovault/sync-manifest.json",
        &mut committed_paths,
    ) {
        rollback(&committed_paths);
        return Err(err);
    }

    // 4. Commit vault.json ABSOLUTE LAST as the visibility marker
    if let Some((rel, bytes)) = vault_bytes {
        let dst = checked_join(root, &rel, &committed_paths)?;
        match commit_one(&bytes, &dst, &rel, &mut committed_paths) {
            Ok(mtime) => {
                if let Some(entry) = manifest.files.get_mut(&rel) {
                    entry.mtime_ms = mtime;
                }
                // Best-effort refresh of vault.json mtime_ms inside the already-committed manifest
                if let Ok(updated_json) = serde_json::to_string_pretty(manifest) {
                    let _ = atomic_write(&manifest_dst, updated_json.as_bytes());
                }
            }
            Err(err) => {
                rollback(&committed_paths);
                return Err(err);
            }
        }
    }

    Ok(())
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
    // Read-only load: do NOT advance frontend baseline until UI explicitly accepts the scanned snapshot!
    let fresh = load_vault_from_disk_readonly(root, device_cfg)?;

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
pub(crate) mod tests {
    use super::*;
    use crate::models::{
        Board, DesktopGridRect, FileVaultCardData, GuideCardData, GuideItem, MobileGridItem,
        WebDavConfig,
    };
    use tempfile::tempdir;

    #[test]
    fn missing_meta_or_an_agent_writer_never_resets_an_existing_vault() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut snap = sample_snapshot(root);
        initialize_vault_on_disk(root, &snap).unwrap();
        let board = root.join("boards/b1.json");
        let guide = root.join("guides/deploy.md");
        let file = root.join("files/params/app.yaml");
        let originals = [&board, &guide, &file].map(|path| fs::read(path).unwrap());
        snap.cards.clear();
        let lock = root.join(".bentovault/write.lock");
        fs::write(&lock, b"agent").unwrap();
        assert!(save_vault_to_disk(root, &snap).is_err());
        assert_eq!(fs::read(&lock).unwrap(), b"agent");
        fs::remove_file(lock).unwrap();
        fs::remove_file(root.join("vault.json")).unwrap();
        clear_known_state(root);
        assert!(initialize_vault_on_disk(root, &snap).is_err());
        assert!(save_vault_to_disk(root, &snap).is_err());
        assert!(!root.join("vault.json").exists());
        assert_eq!([&board, &guide, &file].map(|path| fs::read(path).unwrap()), originals);
    }

    #[test]
    fn cross_card_copy_runs_before_source_update_and_never_replaces_unregistered_files() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut snap = sample_snapshot(root);
        save_vault_to_disk(root, &snap).unwrap();
        let source = "files/params/app.yaml";
        let dest = "files/params/app.conflict-cross.yaml";
        let before = fs::read(root.join(source)).unwrap();
        let mut second = snap.cards[1].clone();
        if let BentoCard::FileVault { id, data, .. } = &mut second {
            *id = "another".into();
            let file = &mut data.files[0];
            file.id = "another-copy".into();
            file.relative_path = dest.into();
            file.text_content = None;
            file.conflict_source_relative_path = Some(source.into());
        } else {
            panic!("expected file card");
        }
        snap.cards.push(second);
        if let BentoCard::FileVault { data, .. } = &mut snap.cards[1] {
            data.files[0].text_content = Some("edited".into());
        }
        fs::write(root.join(dest), b"occupied").unwrap();
        assert!(save_vault_to_disk(root, &snap).is_err());
        assert!(copy_vault_files_on_disk(root, &[(source.into(), dest.into())]).is_err());
        assert_eq!(fs::read(root.join(dest)).unwrap(), b"occupied");
        assert_eq!(fs::read(root.join(source)).unwrap(), before);
        fs::remove_file(root.join(dest)).unwrap();
        save_vault_to_disk(root, &snap).unwrap();
        save_vault_to_disk(root, &snap).unwrap();
        assert_eq!(fs::read(root.join(dest)).unwrap(), before);
        assert_eq!(fs::read(root.join(source)).unwrap(), b"edited");
    }

    #[test]
    fn same_id_row_insertions_preserve_both_values() {
        let make_table = |value: Option<&str>| TableDiskFile {
            view_mode: "table".into(),
            columns: vec![],
            rows: value.into_iter().map(|v| crate::models::CheatsheetRow {
                id: "new".into(),
                cells: [("key".into(), v.to_string())].into_iter().collect(),
                note: None,
                tags: None,
            }).collect(),
        };
        let merged = merge_table_disk_files(
            &make_table(None), &make_table(Some("agent")), &make_table(Some("desktop")),
        );
        assert_eq!(merged.rows.len(), 2);
        assert_ne!(merged.rows[0].id, merged.rows[1].id);
        for value in ["agent", "desktop"] {
            assert!(merged.rows.iter().any(|row| row.cells["key"] == value));
        }
    }

    pub(crate) fn sample_snapshot(root: &Path) -> VaultSnapshot {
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
                            conflict_source_relative_path: None,
                        }],
                    },
                },
            ],
            webdav: WebDavConfig::default(),
            sync_status: SyncStatus::default(),
        }
    }

    #[test]
    fn native_import_deleted_before_first_successful_save_removes_only_the_copy() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let snap = sample_snapshot(root);
        save_vault_to_disk(root, &snap).unwrap();
        let source = root.join("backup.csv");
        fs::write(&source, "original").unwrap();
        let files = import_local_files_to_vault(
            root, "files/params", &[source.to_string_lossy().into_owned()], &HashSet::new()
        ).unwrap();
        let copied = root.join(&files[0].relative_path);
        // A save dispatched BEFORE import returned cannot assume a deletion.
        save_vault_to_disk(root, &snap).unwrap();
        assert!(copied.exists());
        acknowledge_imports(root, &[files[0].id.clone()]);
        let writer = acquire_vault_writer(root).unwrap();
        let mut with_import = snap.clone();
        if let BentoCard::FileVault { data, .. } = &mut with_import.cards[1] {
            data.files.extend(files);
        }
        assert!(save_vault_to_disk(root, &with_import).is_err());
        drop(writer);
        save_vault_to_disk(root, &snap).unwrap();
        assert!(!copied.exists());
        assert_eq!(fs::read(&source).unwrap(), b"original");
    }

    #[test]
    fn new_items_and_modules_stay_deleted_across_saves_and_reopen() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut snap = sample_snapshot(root);
        let cfg = DeviceConfig::default();
        let mut empty = snap.clone();
        empty.cards.clear();
        initialize_vault_on_disk(root, &empty).unwrap();

        let mut board = snap.boards[0].clone();
        board.id = "b2".into();
        snap.boards.push(board);
        let mut template = serde_json::to_value(&snap.cards[0]).unwrap();
        template["boardId"] = "b2".into();
        template["type"] = "cheatsheet".into();
        template["id"] = "sheet".into();
        template["data"] = serde_json::json!({
            "tablePath":"tables/test.json", "viewMode":"table",
            "columns":[{"id":"a","label":"A"}], "rows":[{"id":"r1","cells":{"a":"old"}}]
        });
        snap.cards.push(serde_json::from_value(template.clone()).unwrap());
        template["type"] = "shortcuts".into();
        template["id"] = "shortcuts".into();
        template["data"] = serde_json::json!({
            "items":[{"id":"s1","kind":"snippet","label":"old","value":"x"}]
        });
        snap.cards.push(serde_json::from_value(template).unwrap());
        save_vault_to_disk(root, &snap).unwrap();

        let source = dir.path().join("backup.csv");
        fs::write(&source, "a,b").unwrap();
        let batch = import_local_files_to_vault(
            root, "files/params", &[source.to_string_lossy().into_owned()], &HashSet::new()
        ).unwrap();
        if let BentoCard::FileVault { data, .. } = &mut snap.cards[1] {
            data.files.extend(batch);
        }
        save_vault_to_disk(root, &snap).unwrap();
        for card in &mut snap.cards {
            match card {
                BentoCard::Guide { data, .. } => {
                    data.guides.clear();
                    data.active_guide_id = None;
                }
                BentoCard::FileVault { data, .. } => data.files.clear(),
                BentoCard::Cheatsheet { data, .. } => data.rows.clear(),
                BentoCard::Shortcuts { data, .. } => data.items.clear(),
            }
        }
        save_vault_to_disk(root, &snap).unwrap();
        save_vault_to_disk(root, &snap).unwrap();
        assert!(!root.join("guides/deploy.md").exists());
        assert!(!root.join("files/params/app.yaml").exists());
        assert!(!root.join("files/params/backup.csv").exists());
        assert!(source.is_file());
        let disk = load_vault_from_disk(root, &cfg).unwrap();
        assert_eq!(serde_json::to_value(disk.cards).unwrap(), serde_json::to_value(&snap.cards).unwrap());
        save_vault_to_disk(root, &empty).unwrap();
        save_vault_to_disk(root, &empty).unwrap();
        assert!(!root.join("boards/b2.json").exists());
        assert!(!root.join("tables/test.json").exists());
        assert!(load_vault_from_disk(root, &cfg).unwrap().cards.is_empty());
    }

    #[test]
    fn rejected_scan_preserves_unseen_additions_until_accepted_then_allows_deletion() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let cfg = DeviceConfig::default();
        let mut snap = sample_snapshot(root);
        save_vault_to_disk(root, &snap).unwrap();
        let path = root.join("boards/b1.json");
        let mut board: BoardDiskFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        if let BentoCard::Guide { data, .. } = &mut board.cards[0] {
            let mut extra = data.guides[0].clone();
            extra.id = "agent".into();
            extra.file_path = "guides/agent.md".into();
            fs::write(root.join(&extra.file_path), "external").unwrap();
            data.guides.push(extra);
        }
        if let BentoCard::FileVault { data, .. } = &mut board.cards[1] {
            let mut extra = data.files[0].clone();
            extra.id = "external".into();
            extra.relative_path = "files/params/external.yaml".into();
            fs::write(root.join(&extra.relative_path), "external").unwrap();
            data.files.push(extra);
        }
        fs::write(&path, serde_json::to_vec_pretty(&board).unwrap()).unwrap();
        let scan = scan_external_disk_changes(root, &snap, &cfg).unwrap();
        assert!(!scan.changed_files.is_empty());
        if let BentoCard::Guide { data, .. } = &mut snap.cards[0] {
            data.guides.clear();
            data.active_guide_id = None;
        }
        // Delete the known file module before the scan has been accepted.
        snap.cards.pop();
        save_vault_to_disk(root, &snap).unwrap();
        save_vault_to_disk(root, &snap).unwrap();
        assert!(!root.join("files/params/app.yaml").exists());
        assert!(root.join("files/params/external.yaml").is_file());
        assert!(!root.join("guides/deploy.md").exists());
        let mut accepted = scan_external_disk_changes(root, &snap, &cfg).unwrap().snapshot;
        assert_eq!(accepted.cards.len(), 1);
        assert!(matches!(&accepted.cards[0], BentoCard::Guide { data, .. }
            if data.guides.len() == 1 && data.guides[0].id == "agent"));
        acknowledge_frontend_snapshot(root, &accepted);
        if let BentoCard::Guide { data, .. } = &mut accepted.cards[0] {
            data.guides.clear();
        }
        save_vault_to_disk(root, &accepted).unwrap();
        assert!(!root.join("guides/agent.md").exists());
        assert!(scan_external_disk_changes(root, &accepted, &cfg).unwrap().changed_files.is_empty());
    }

    #[test]
    fn deleting_after_partial_body_write_does_not_leave_a_new_guide_on_disk() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut snap = sample_snapshot(root);
        let mut empty = snap.clone();
        empty.cards.clear();
        initialize_vault_on_disk(root, &empty).unwrap();
        let external = root.join("files/params/app.yaml");
        fs::create_dir_all(external.parent().unwrap()).unwrap();
        fs::write(&external, "unregistered").unwrap();
        assert!(save_vault_to_disk(root, &snap).is_err());
        assert!(root.join("guides/deploy.md").exists());
        snap.cards.clear();
        save_vault_to_disk(root, &snap).unwrap();
        assert!(!root.join("guides/deploy.md").exists());
        assert_eq!(fs::read(&external).unwrap(), b"unregistered");
    }

    #[test]
    fn failed_unlink_is_retried_without_resurrecting_a_partially_published_card() {
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut snap = sample_snapshot(root);
        let guide = snap.cards.remove(0);
        save_vault_to_disk(root, &snap).unwrap();
        // A directory in place of the file fails unlink even under an elevated test account.
        let blocked = root.join("files/params/app.yaml");
        fs::remove_file(&blocked).unwrap();
        fs::create_dir(&blocked).unwrap();
        snap.cards = vec![guide];
        assert!(save_vault_to_disk(root, &snap).unwrap_err().contains("app.yaml"));
        assert!(root.join("guides/deploy.md").is_file());
        fs::remove_dir(&blocked).unwrap();
        fs::write(&blocked, "port: 5244\n").unwrap();
        snap.cards.clear();
        save_vault_to_disk(root, &snap).unwrap();
        assert!(!blocked.exists());
        assert!(!root.join("guides/deploy.md").exists());
        assert!(load_vault_from_disk(root, &DeviceConfig::default()).unwrap().cards.is_empty());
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

        // Simulate external MCP/CLI Agent adding a brand-new guide AND editing an existing guide on disk
        let agent_md = dir.path().join("guides/agent-added.md");
        fs::write(&agent_md, "# Added by Agent").unwrap();
        let existing_guide_md = dir.path().join("guides/deploy.md");
        fs::write(&existing_guide_md, "# Edited by Agent on Disk").unwrap();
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

        // Desktop performs stale save #1, then a READ-ONLY disk load runs (simulating upload-only WebDAV sync
        // or rejected external scan where frontend did NOT apply disk snapshot), then stale save #2 ->
        // MUST STILL preserve Agent's new guide AND Agent's edit to deploy.md (P0-B)!
        let mut desktop_snap = snap.clone();
        desktop_snap.theme = "dark".into();
        save_vault_to_disk(dir.path(), &desktop_snap).unwrap();

        let cfg = DeviceConfig {
            vault_root_path: Some(dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        let _readonly_after_upload_sync = load_vault_from_disk_readonly(dir.path(), &cfg).unwrap();

        desktop_snap.theme = "system".into();
        save_vault_to_disk(dir.path(), &desktop_snap).unwrap();

        assert_eq!(fs::read(&extra).unwrap(), b"pdf-bytes");
        assert_eq!(fs::read(&conflict).unwrap(), b"remote-yaml");
        assert!(board_conflict.is_file());
        assert_eq!(fs::read_to_string(&agent_md).unwrap(), "# Added by Agent");
        assert_eq!(
            fs::read_to_string(&existing_guide_md).unwrap(),
            "# Edited by Agent on Disk"
        );

        let reloaded = load_vault_from_disk(dir.path(), &cfg).unwrap();
        if let BentoCard::Guide { data, .. } = &reloaded.cards[0] {
            assert!(data.guides.iter().any(|g| g.id == "g-agent-1"));
            assert_eq!(data.guides[0].markdown, "# Edited by Agent on Disk");
        } else {
            panic!("expected Guide card");
        }

        // Verify verify_vault_completeness_on_disk rejects a vault missing a referenced guide
        let incomplete_dir = tempdir().unwrap();
        let snap_inc = sample_snapshot(incomplete_dir.path());
        save_vault_to_disk(incomplete_dir.path(), &snap_inc).unwrap();
        verify_vault_completeness_on_disk(incomplete_dir.path()).unwrap();
        fs::remove_file(incomplete_dir.path().join("guides/deploy.md")).unwrap();
        assert!(verify_vault_completeness_on_disk(incomplete_dir.path()).is_err());

        // Verify commit_staged_vault_pull commits manifest inside transaction AND rolls back all files on failure (P1-1 / P1-2)
        let staging_dir = tempdir().unwrap();
        let target_dir = tempdir().unwrap();
        let snap_stg = sample_snapshot(staging_dir.path());
        save_vault_to_disk(staging_dir.path(), &snap_stg).unwrap();
        fs::remove_file(staging_dir.path().join("vault.json")).unwrap();
        let rels = vec![
            "guides/deploy.md".to_string(),
            "boards/b1.json".to_string(),
            "vault.json".to_string(),
        ];
        let mut stg_manifest = SyncManifest {
            version: 1,
            ..Default::default()
        };
        assert!(commit_staged_vault_pull(
            staging_dir.path(),
            target_dir.path(),
            &rels,
            &mut stg_manifest
        )
        .is_err());
        assert!(!target_dir.path().join("guides/deploy.md").exists());
        assert!(!target_dir.path().join("boards/b1.json").exists());
        assert!(!manifest_path(target_dir.path()).exists());
        assert!(!target_dir.path().join("vault.json").exists());

        // Verify P0-C (Shortcuts item preservation + Cheatsheet 3-way row merge) & P0-D (6 MiB conflictSourceRelativePath copy)
        let merge_dir = tempdir().unwrap();
        let mut m_snap = sample_snapshot(merge_dir.path());
        m_snap.cards.push(BentoCard::Shortcuts {
            id: "c-sc".into(),
            board_id: "b1".into(),
            title: "快捷".into(),
            subtitle: None,
            icon: "Zap".into(),
            accent: "amber".into(),
            tags: vec![],
            created_at: now_iso(),
            updated_at: now_iso(),
            desktop_layout: DesktopGridRect { x: 0, y: 3, w: 6, h: 2 },
            mobile_layout: MobileGridItem { order: 2, col_span: 2, height: "compact".into() },
            data: crate::models::ShortcutsCardData {
                items: vec![crate::models::ShortcutItem {
                    id: "sc-1".into(),
                    kind: "snippet".into(),
                    label: "初始".into(),
                    value: "echo 1".into(),
                    note: None,
                    icon: None,
                    tags: None,
                }],
            },
        });
        m_snap.cards.push(BentoCard::Cheatsheet {
            id: "c-tbl".into(),
            board_id: "b1".into(),
            title: "速查".into(),
            subtitle: None,
            icon: "Table".into(),
            accent: "emerald".into(),
            tags: vec![],
            created_at: now_iso(),
            updated_at: now_iso(),
            desktop_layout: DesktopGridRect { x: 6, y: 3, w: 6, h: 2 },
            mobile_layout: MobileGridItem { order: 3, col_span: 2, height: "regular".into() },
            data: crate::models::CheatsheetCardData {
                table_path: "tables/t1.json".into(),
                view_mode: "table".into(),
                columns: vec![crate::models::CheatsheetColumn {
                    id: "k".into(),
                    label: "项".into(),
                    copyable: None,
                    monospace: None,
                }],
                rows: vec![crate::models::CheatsheetRow {
                    id: "r1".into(),
                    cells: [("k".into(), "base".into())].into_iter().collect(),
                    note: None,
                    tags: None,
                }],
            },
        });
        save_vault_to_disk(merge_dir.path(), &m_snap).unwrap();

        // Simulate Agent adding a shortcut item to existing c-sc AND adding row r-agent to tables/t1.json
        let mb1_path = merge_dir.path().join("boards/b1.json");
        let mut mb1: BoardDiskFile =
            serde_json::from_str(&fs::read_to_string(&mb1_path).unwrap()).unwrap();
        if let Some(BentoCard::Shortcuts { data, .. }) = mb1.cards.iter_mut().find(|c| matches!(c, BentoCard::Shortcuts { id, .. } if id == "c-sc")) {
            data.items.push(crate::models::ShortcutItem {
                id: "sc-agent".into(),
                kind: "snippet".into(),
                label: "Agent 快捷项".into(),
                value: "echo agent".into(),
                note: None,
                icon: None,
                tags: None,
            });
        }
        fs::write(&mb1_path, serde_json::to_string_pretty(&mb1).unwrap()).unwrap();
        let mt1_path = merge_dir.path().join("tables/t1.json");
        let mut mt1: TableDiskFile =
            serde_json::from_str(&fs::read_to_string(&mt1_path).unwrap()).unwrap();
        mt1.rows.push(crate::models::CheatsheetRow {
            id: "r-agent".into(),
            cells: [("k".into(), "from-agent".into())].into_iter().collect(),
            note: None,
            tags: None,
        });
        fs::write(&mt1_path, serde_json::to_string_pretty(&mt1).unwrap()).unwrap();

        // Desktop adds row r-desktop to the SAME table AND materializes a 6 MiB non-inlined conflict copy!
        let big_remote = vec![b'Z'; 6 * 1024 * 1024];
        fs::write(merge_dir.path().join("files/params/app.yaml"), &big_remote).unwrap();
        let mut m_desktop = m_snap.clone();
        if let Some(BentoCard::Cheatsheet { data, .. }) = m_desktop.cards.iter_mut().find(|c| matches!(c, BentoCard::Cheatsheet { id, .. } if id == "c-tbl")) {
            data.rows.push(crate::models::CheatsheetRow {
                id: "r-desktop".into(),
                cells: [("k".into(), "from-desktop".into())].into_iter().collect(),
                note: None,
                tags: None,
            });
        }
        if let Some(BentoCard::FileVault { data, .. }) = m_desktop.cards.iter_mut().find(|c| matches!(c, BentoCard::FileVault { id, .. } if id == "c-files")) {
            data.files[0].text_content = Some("local-small-overwrite\n".into());
            data.files.push(VaultFileItem {
                id: "f1-conflict".into(),
                name: "app.conflict-remote-1.yaml".into(),
                relative_path: "files/params/app.conflict-remote-1.yaml".into(),
                extension: "yaml".into(),
                category: "config".into(),
                mime_type: "application/x-yaml".into(),
                size_bytes: big_remote.len() as u64,
                note: "conflict".into(),
                tags: vec!["冲突副本".into()],
                updated_at: now_iso(),
                sync_state: "synced".into(),
                pinned_offline: false,
                pinned_top: Some(false),
                open_count: Some(0),
                last_opened_at: None,
                text_content: None,
                preview_data_url: None,
                binary_base64: None,
                conflict_source_relative_path: Some("files/params/app.yaml".into()),
            });
        }
        save_vault_to_disk(merge_dir.path(), &m_desktop).unwrap();

        let m_cfg = DeviceConfig {
            vault_root_path: Some(merge_dir.path().to_string_lossy().into_owned()),
            ..Default::default()
        };
        let m_reloaded = load_vault_from_disk(merge_dir.path(), &m_cfg).unwrap();
        // 1. Agent's shortcut item survived!
        let sc_card = m_reloaded.cards.iter().find(|c| matches!(c, BentoCard::Shortcuts { id, .. } if id == "c-sc")).unwrap();
        if let BentoCard::Shortcuts { data, .. } = sc_card {
            assert!(data.items.iter().any(|i| i.id == "sc-agent"));
        }
        // 2. BOTH r-agent and r-desktop survived in tables/t1.json!
        let tbl_card = m_reloaded.cards.iter().find(|c| matches!(c, BentoCard::Cheatsheet { id, .. } if id == "c-tbl")).unwrap();
        if let BentoCard::Cheatsheet { data, .. } = tbl_card {
            assert!(data.rows.iter().any(|r| r.id == "r-agent"));
            assert!(data.rows.iter().any(|r| r.id == "r-desktop"));
        }
        // 3. 6 MiB remote bytes were copied into app.conflict-remote-1.yaml BEFORE app.yaml was overwritten!
        assert_eq!(
            fs::read_to_string(merge_dir.path().join("files/params/app.yaml")).unwrap(),
            "local-small-overwrite\n"
        );
        assert_eq!(
            fs::metadata(merge_dir.path().join("files/params/app.conflict-remote-1.yaml"))
                .unwrap()
                .len(),
            big_remote.len() as u64
        );

        let guide_path = merge_dir.path().join("guides/deploy.md");
        let before = fs::read(&guide_path).unwrap();
        fs::write(&mt1_path, "{broken").unwrap();
        if let BentoCard::Guide { data, .. } = &mut m_desktop.cards[0] {
            data.guides[0].markdown = "# do not publish".into();
        }
        assert!(save_vault_to_disk(merge_dir.path(), &m_desktop).is_err());
        assert_eq!(fs::read(guide_path).unwrap(), before);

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
