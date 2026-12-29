pub mod models;
pub mod storage;
pub mod updater;
pub mod webdav;

use crate::models::{
    BootstrapState, ExternalScanResult, FolderInspection, SyncRunResult, VaultFileItem,
    VaultSnapshot, WebDavConfig, WebDavTestResult,
};
use crate::updater::ManifestUpdateInfo;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map_err(|e| format!("无法获取应用配置目录: {}", e))
}

fn active_vault_root(app: &AppHandle) -> Result<(PathBuf, crate::models::DeviceConfig), String> {
    let cfg_dir = config_dir(app)?;
    let device_cfg = storage::load_device_config(&cfg_dir);
    let Some(root_str) = device_cfg.vault_root_path.clone() else {
        return Err("尚未选择本地仓库目录".to_string());
    };
    let root = PathBuf::from(&root_str);
    if !root.exists() {
        return Err(format!("本地仓库目录不存在: {}", root_str));
    }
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

    Ok(BootstrapState {
        needs_folder_selection: valid_root.is_none(),
        vault_root_path: valid_root,
        device_name: device_cfg.device_name,
        platform: platform.to_string(),
        webdav: device_cfg.webdav,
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
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    let root = PathBuf::from(&folder_path);
    std::fs::create_dir_all(&root).map_err(|e| format!("无法访问或创建所选目录: {}", e))?;

    if let Some(wd) = webdav_config {
        device_cfg.webdav = wd;
    }
    device_cfg.vault_root_path = Some(folder_path.clone());
    storage::save_device_config(&cfg_dir, &device_cfg)?;

    match mode.as_str() {
        "open" => storage::load_vault_from_disk(&root, &device_cfg),
        "pull-webdav" => {
            storage::ensure_vault_dirs(&root)?;
            let blank = seed_snapshot.ok_or("缺少基础仓库骨架")?;
            let result = webdav::sync_vault_with_webdav(&root, &blank, &device_cfg).await?;
            Ok(result.snapshot)
        }
        _ => {
            // "empty" or "demo"
            let mut snap = seed_snapshot.ok_or("缺少初始化仓库数据")?;
            snap.vault_root_path = folder_path;
            snap.webdav = device_cfg.webdav.clone();
            storage::save_vault_to_disk(&root, &snap)?;
            storage::load_vault_from_disk(&root, &device_cfg)
        }
    }
}

#[tauri::command]
fn load_vault_snapshot(app: AppHandle) -> Result<VaultSnapshot, String> {
    let (root, device_cfg) = active_vault_root(&app)?;
    storage::load_vault_from_disk(&root, &device_cfg)
}

#[tauri::command]
fn save_vault_snapshot(app: AppHandle, snapshot: VaultSnapshot) -> Result<(), String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    device_cfg.webdav = snapshot.webdav.clone();
    storage::save_device_config(&cfg_dir, &device_cfg)?;

    let root = match device_cfg.vault_root_path {
        Some(ref p) => PathBuf::from(p),
        None => return Err("尚未选择本地仓库目录".to_string()),
    };
    storage::save_vault_to_disk(&root, &snapshot)
}

#[tauri::command]
fn save_device_webdav(app: AppHandle, webdav_config: WebDavConfig) -> Result<(), String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    device_cfg.webdav = webdav_config;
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
) -> Result<SyncRunResult, String> {
    let cfg_dir = config_dir(&app)?;
    let mut device_cfg = storage::load_device_config(&cfg_dir);
    device_cfg.webdav = snapshot.webdav.clone();
    storage::save_device_config(&cfg_dir, &device_cfg)?;

    let Some(ref root_str) = device_cfg.vault_root_path else {
        return Err("尚未选择本地仓库目录".to_string());
    };
    let root = PathBuf::from(root_str);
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
    webdav::resolve_conflict_on_disk(&root, &snapshot, &device_cfg, &conflict_id, &strategy).await
}

#[tauri::command]
fn open_vault_file_native(app: AppHandle, relative_path: String) -> Result<String, String> {
    let (root, _) = active_vault_root(&app)?;
    let full_path = storage::safe_join(&root, &relative_path)?;
    if !full_path.exists() {
        return Err("本地尚无该文件，请先从 WebDAV 下载缓存".to_string());
    }
    let path_str = full_path.to_string_lossy().into_owned();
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
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("仅允许打开 HTTP/HTTPS 下载链接".to_string());
    }
    app.opener()
        .open_url(&url, None::<&str>)
        .map_err(|e| format!("无法打开下载链接: {}", e))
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
            save_device_webdav,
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
