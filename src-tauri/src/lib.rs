pub mod models;
pub mod storage;
pub mod updater;
pub mod webdav;

use crate::models::{
    BootstrapState, ExternalScanResult, FolderInspection, SyncRunResult, VaultFileItem,
    VaultSnapshot, WebDavConfig, WebDavTestResult,
};
use crate::updater::ManifestUpdateInfo;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    // On Android, Tauri's app_config_dir() and app_data_dir() both map to the same package dataDir.
    // Isolate device-config.json inside `<dataDir>/config/` so `<dataDir>/BentoVault/` is a clean
    // disjoint sibling directory and passes validate_vault_root_dir without conflict.
    #[cfg(target_os = "android")]
    {
        return app
            .path()
            .app_data_dir()
            .map(|d| d.join("config"))
            .map_err(|e| format!("无法获取应用配置目录: {}", e));
    }
    #[cfg(not(target_os = "android"))]
    {
        app.path()
            .app_config_dir()
            .map_err(|e| format!("无法获取应用配置目录: {}", e))
    }
}

fn active_vault_root(app: &AppHandle) -> Result<(PathBuf, crate::models::DeviceConfig), String> {
    let cfg_dir = config_dir(app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    let Some(root_str) = device_cfg.vault_root_path.clone() else {
        return Err("尚未选择本地仓库目录".to_string());
    };
    let root = PathBuf::from(&root_str);
    if !root.exists() {
        return Err(format!("本地仓库目录不存在: {}", root_str));
    }
    let vault_wd = storage::get_webdav_for_vault(&device_cfg, &root);
    device_cfg.webdav = vault_wd;
    Ok((root, device_cfg))
}

#[tauri::command]
fn get_bootstrap_state(app: AppHandle) -> Result<BootstrapState, String> {
    let cfg_dir = config_dir(&app)?;
    let device_cfg = storage::load_device_config(&cfg_dir);
    let valid_root = device_cfg
        .vault_root_path
        .as_ref()
        .filter(|p| Path::new(p).is_dir())
        .cloned();

    let platform = if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "macos") {
        "macos"
    } else {
        "unknown"
    };

    let default_vault_path = if cfg!(target_os = "android") {
        app.path()
            .app_data_dir()
            .ok()
            .map(|d| d.join("BentoVault").to_string_lossy().into_owned())
    } else {
        None
    };

    let active_webdav = valid_root
        .as_ref()
        .map(|p| storage::get_webdav_for_vault(&device_cfg, Path::new(p)))
        .unwrap_or_default();

    Ok(BootstrapState {
        needs_folder_selection: valid_root.is_none(),
        vault_root_path: valid_root,
        default_vault_path,
        device_name: device_cfg.device_name,
        platform: platform.to_string(),
        webdav: active_webdav,
    })
}

#[tauri::command]
fn inspect_vault_folder(path: String) -> FolderInspection {
    storage::inspect_folder(Path::new(&path))
}

#[tauri::command]
async fn init_vault_folder(
    app: AppHandle,
    folder_path: String,
    mode: String,
    seed_snapshot: Option<VaultSnapshot>,
    webdav_config: Option<WebDavConfig>,
) -> Result<VaultSnapshot, String> {
    let cfg_dir = config_dir(&app)?;
    let mut next_cfg = storage::load_device_config(&cfg_dir);
    let root = PathBuf::from(&folder_path);
    storage::validate_vault_root_dir(&root, &cfg_dir)?;
    std::fs::create_dir_all(&root).map_err(|e| format!("无法访问或创建所选目录: {}", e))?;

    // Per-vault WebDAV isolation: use explicitly supplied config (e.g. pull-webdav), else use
    // this target directory's previously bound WebDAV config, else default paused offline!
    let target_webdav = match webdav_config {
        Some(wd) => wd,
        None => storage::get_webdav_for_vault(&next_cfg, &root),
    };
    storage::set_webdav_for_vault(&mut next_cfg, &root, target_webdav.clone());
    next_cfg.vault_root_path = Some(folder_path.clone());

    // Complete load / pull / init on the target directory BEFORE committing device-config.json
    // so a failed switch never leaves device-config pointing to an uninitialized directory.
    let loaded = match mode.as_str() {
        "open" => storage::load_vault_from_disk(&root, &next_cfg)?,
        "pull-webdav" => {
            let result = webdav::pull_initial_vault_from_webdav(&root, &next_cfg).await?;
            result.snapshot
        }
        _ => {
            // "empty" or "demo"
            let mut snap = seed_snapshot.ok_or("缺少初始化仓库数据")?;
            snap.vault_root_path = folder_path;
            snap.webdav = target_webdav;
            storage::initialize_vault_on_disk(&root, &snap)?;
            storage::load_vault_from_disk(&root, &next_cfg)?
        }
    };

    storage::save_device_config(&cfg_dir, &next_cfg)?;
    Ok(loaded)
}

#[tauri::command]
fn load_vault_snapshot(app: AppHandle) -> Result<VaultSnapshot, String> {
    let (root, device_cfg) = active_vault_root(&app)?;
    storage::load_vault_from_disk(&root, &device_cfg)
}

#[tauri::command]
fn save_vault_snapshot(
    app: AppHandle,
    snapshot: VaultSnapshot,
    imported_ids: Option<Vec<String>>,
) -> Result<(), String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    let root = match device_cfg.vault_root_path {
        Some(ref p) => PathBuf::from(p),
        None => return Err("尚未选择本地仓库目录".to_string()),
    };

    if !snapshot.vault_root_path.trim().is_empty()
        && !storage::same_local_path(&root, Path::new(&snapshot.vault_root_path))
    {
        return Err(format!(
            "快照所属仓库目录与当前活动目录不一致（已阻止跨目录覆盖）：{} != {}",
            snapshot.vault_root_path,
            root.display()
        ));
    }

    storage::acknowledge_imports(&root, imported_ids.as_deref().unwrap_or_default());
    storage::save_vault_to_disk(&root, &snapshot)?;
    storage::set_webdav_for_vault(&mut device_cfg, &root, snapshot.webdav.clone());
    storage::save_device_config(&cfg_dir, &device_cfg)
}

#[tauri::command]
fn acknowledge_vault_snapshot(app: AppHandle, snapshot: VaultSnapshot) -> Result<(), String> {
    let (root, _) = active_vault_root(&app)?;
    if !snapshot.vault_root_path.trim().is_empty()
        && !storage::same_local_path(&root, Path::new(&snapshot.vault_root_path))
    {
        return Err("待确认快照与当前活动仓库不一致，请重新加载仓库".into());
    }
    storage::acknowledge_frontend_snapshot(&root, &snapshot);
    Ok(())
}

#[tauri::command]
fn import_vault_files_native(
    app: AppHandle,
    folder_path: String,
    source_paths: Vec<String>,
    existing_names: Vec<String>,
) -> Result<Vec<VaultFileItem>, String> {
    let (root, _) = active_vault_root(&app)?;
    let existing: HashSet<String> = existing_names
        .into_iter()
        .map(|n| n.to_ascii_lowercase())
        .collect();
    storage::import_local_files_to_vault(&root, &folder_path, &source_paths, &existing)
}

#[tauri::command]
fn copy_vault_files_native(app: AppHandle, copies: Vec<(String, String)>) -> Result<(), String> {
    let (root, _) = active_vault_root(&app)?;
    storage::copy_vault_files_on_disk(&root, &copies)
}

#[tauri::command]
fn reset_vault_to_demo_native(
    app: AppHandle,
    mut seed_snapshot: VaultSnapshot,
) -> Result<VaultSnapshot, String> {
    let cfg_dir = config_dir(&app)?;
    let (root, mut device_cfg) = active_vault_root(&app)?;

    // 1. Persist paused WebDAV state FIRST so even if saving demo files fails midway,
    // background sync will never propagate partial deletions to the remote server.
    let mut paused_webdav = storage::get_webdav_for_vault(&device_cfg, &root);
    paused_webdav.enabled = false;
    storage::set_webdav_for_vault(&mut device_cfg, &root, paused_webdav.clone());
    storage::save_device_config(&cfg_dir, &device_cfg)?;

    seed_snapshot.vault_root_path = root.to_string_lossy().into_owned();
    seed_snapshot.webdav = paused_webdav;
    seed_snapshot.sync_status.conflicts.clear();

    // 2. Commit demo vault to disk BEFORE removing old sync manifest / conflict blobs
    storage::save_vault_to_disk(&root, &seed_snapshot)?;

    let _ = std::fs::remove_file(storage::manifest_path(&root));
    if let Ok(entries) = std::fs::read_dir(storage::conflicts_dir(&root)) {
        for entry in entries.flatten() {
            let _ = std::fs::remove_file(entry.path());
        }
    }

    storage::load_vault_from_disk(&root, &device_cfg)
}

#[tauri::command]
fn save_device_webdav(app: AppHandle, webdav_config: WebDavConfig) -> Result<(), String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    if let Some(ref p) = device_cfg.vault_root_path.clone() {
        storage::set_webdav_for_vault(&mut device_cfg, Path::new(p), webdav_config);
    } else {
        device_cfg.webdav = webdav_config;
    }
    storage::save_device_config(&cfg_dir, &device_cfg)
}

#[tauri::command]
fn scan_external_changes(
    app: AppHandle,
    current_snapshot: VaultSnapshot,
) -> Result<ExternalScanResult, String> {
    let (root, device_cfg) = active_vault_root(&app)?;
    storage::scan_external_disk_changes(&root, &current_snapshot, &device_cfg)
}

#[tauri::command]
async fn test_webdav_connection_cmd(webdav_config: WebDavConfig) -> WebDavTestResult {
    webdav::test_webdav_connection(&webdav_config).await
}

#[tauri::command]
async fn trigger_webdav_sync(
    app: AppHandle,
    snapshot: VaultSnapshot,
    imported_ids: Option<Vec<String>>,
) -> Result<SyncRunResult, String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    let Some(ref root_str) = device_cfg.vault_root_path else {
        return Err("尚未选择本地仓库目录".to_string());
    };
    let root = PathBuf::from(root_str);
    if !snapshot.vault_root_path.trim().is_empty()
        && !storage::same_local_path(&root, Path::new(&snapshot.vault_root_path))
    {
        return Err("同步快照所属仓库目录与当前活动目录不一致，请先刷新仓库".to_string());
    }
    storage::set_webdav_for_vault(&mut device_cfg, &root, snapshot.webdav.clone());
    storage::save_device_config(&cfg_dir, &device_cfg)?;
    storage::acknowledge_imports(&root, imported_ids.as_deref().unwrap_or_default());
    webdav::sync_vault_with_webdav(&root, &snapshot, &device_cfg).await
}

#[tauri::command]
async fn download_remote_file_cmd(
    app: AppHandle,
    file: VaultFileItem,
) -> Result<VaultFileItem, String> {
    let (root, device_cfg) = active_vault_root(&app)?;
    webdav::download_single_remote_file(&root, &device_cfg, &file).await
}

#[tauri::command]
async fn resolve_sync_conflict_cmd(
    app: AppHandle,
    snapshot: VaultSnapshot,
    conflict_id: String,
    strategy: String,
) -> Result<VaultSnapshot, String> {
    let (root, device_cfg) = active_vault_root(&app)?;
    if !storage::same_local_path(&root, Path::new(&snapshot.vault_root_path)) {
        return Err("冲突快照与当前活动仓库不一致，请重新加载仓库".into());
    }
    webdav::resolve_conflict_on_disk(&root, &snapshot, &device_cfg, &conflict_id, &strategy).await
}

#[tauri::command]
fn open_vault_file_native(app: AppHandle, relative_path: String) -> Result<String, String> {
    let (root, _) = active_vault_root(&app)?;
    let full_path = storage::safe_join(&root, &relative_path)?;
    if !full_path.exists() {
        return Err("本地尚无该文件，请先从 WebDAV 下载缓存".to_string());
    }
    let canon_root = std::fs::canonicalize(&root)
        .map_err(|e| format!("无法解析仓库根目录: {}", e))?;
    let canon_file = std::fs::canonicalize(&full_path)
        .map_err(|e| format!("无法解析目标文件路径: {}", e))?;
    if !canon_file.starts_with(&canon_root) {
        return Err("禁止打开仓库目录之外的符号链接或越权路径".to_string());
    }
    let path_str = canon_file.to_string_lossy().into_owned();
    app.opener()
        .open_path(&path_str, None::<&str>)
        .map_err(|e| format!("无法调用本机程序打开文件: {}", e))?;
    Ok(format!("已调用本机默认程序打开 {}", relative_path))
}

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
async fn check_manifest_update_cmd(endpoint_url: String) -> Result<ManifestUpdateInfo, String> {
    updater::fetch_manifest_update(&endpoint_url).await
}

#[tauri::command]
fn open_external_url_native(app: AppHandle, url: String) -> Result<(), String> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("https://") || lower.starts_with("http://") || lower.starts_with("mailto:")) {
        return Err("仅允许打开 HTTP、HTTPS 或邮件链接".to_string());
    }
    app.opener()
        .open_url(trimmed, None::<&str>)
        .map_err(|e| format!("无法打开链接: {}", e))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init());

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_process::init());
    }

    builder
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_state,
            inspect_vault_folder,
            init_vault_folder,
            load_vault_snapshot,
            save_vault_snapshot,
            acknowledge_vault_snapshot,
            save_device_webdav,
            import_vault_files_native,
            copy_vault_files_native,
            reset_vault_to_demo_native,
            scan_external_changes,
            test_webdav_connection_cmd,
            trigger_webdav_sync,
            download_remote_file_cmd,
            resolve_sync_conflict_cmd,
            open_vault_file_native,
            get_app_version,
            check_manifest_update_cmd,
            open_external_url_native,
        ])
        .run(tauri::generate_context!())
        .expect("error while running BentoVault");
}
