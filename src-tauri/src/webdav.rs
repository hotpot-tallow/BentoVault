use crate::models::{
    BentoCard, DeviceConfig, GuideItem, ManifestEntry, SyncConflictItem, SyncRunResult,
    VaultFileItem, VaultSnapshot, WebDavConfig, WebDavTestResult,
};
use crate::storage::{
    atomic_write, build_sync_status, conflicts_dir, file_mtime_ms, list_syncable_local_files,
    load_manifest, load_vault_from_disk, normalize_rel_path, now_iso, safe_join, save_manifest,
    save_vault_to_disk, sha256_bytes,
};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::{Client, Method, StatusCode};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::time::Duration;
use url::Url;

/// Encode WebDAV path segments safely (RFC 3986 unreserved characters kept raw).
const PATH_SEGMENT_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'_')
    .remove(b'.')
    .remove(b'~');

#[derive(Debug, Clone)]
pub struct RemoteEntry {
    pub relative_path: String,
    pub is_dir: bool,
    pub etag: Option<String>,
    pub size: u64,
    pub last_modified: Option<String>,
}

pub fn build_http_client(cfg: &WebDavConfig) -> Result<Client, String> {
    Client::builder()
        .danger_accept_invalid_certs(cfg.allow_self_signed_tls)
        .timeout(Duration::from_secs(60))
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| format!("初始化 HTTP 客户端失败: {}", e))
}

pub fn base_vault_url(cfg: &WebDavConfig) -> Result<Url, String> {
    let endpoint = cfg.endpoint_url.trim().trim_end_matches('/');
    if endpoint.is_empty() {
        return Err("请先填写 WebDAV 服务器地址".to_string());
    }
    let mut url = Url::parse(endpoint).map_err(|e| format!("WebDAV 地址无效: {}", e))?;
    let base_rel = cfg.remote_base_path.trim().trim_matches('/');
    let mut combined = url.path().trim_end_matches('/').to_string();
    if !base_rel.is_empty() {
        for seg in base_rel.split('/').filter(|s| !s.is_empty()) {
            combined.push('/');
            combined.push_str(&utf8_percent_encode(seg, PATH_SEGMENT_SET).to_string());
        }
    }
    if !combined.ends_with('/') {
        combined.push('/');
    }
    url.set_path(&combined);
    Ok(url)
}

pub fn join_remote_url(base: &Url, rel_path: &str, is_dir: bool) -> Result<Url, String> {
    let norm = normalize_rel_path(rel_path)?;
    let mut url = base.clone();
    let mut path = url.path().trim_end_matches('/').to_string();
    for seg in norm.split('/') {
        path.push('/');
        path.push_str(&utf8_percent_encode(seg, PATH_SEGMENT_SET).to_string());
    }
    if is_dir && !path.ends_with('/') {
        path.push('/');
    }
    url.set_path(&path);
    Ok(url)
}

fn apply_auth(req: reqwest::RequestBuilder, cfg: &WebDavConfig) -> reqwest::RequestBuilder {
    if !cfg.username.trim().is_empty() || !cfg.password.is_empty() {
        req.basic_auth(cfg.username.trim(), Some(&cfg.password))
    } else {
        req
    }
}

fn local_name(bytes: &[u8]) -> String {
    let s = String::from_utf8_lossy(bytes);
    match s.rsplit_once(':') {
        Some((_, right)) => right.to_ascii_lowercase(),
        None => s.to_ascii_lowercase(),
    }
}

fn decoded_path_from_href(href: &str) -> String {
    let path_part = if let Ok(parsed) = Url::parse(href.trim()) {
        parsed.path().to_string()
    } else {
        href.trim().split('?').next().unwrap_or("").to_string()
    };
    percent_decode_str(&path_part)
        .decode_utf8_lossy()
        .into_owned()
}

/// Namespace-agnostic WebDAV PROPFIND XML response parser.
/// Handles Alist, OpenList, Nextcloud, Synology, Apache, and Nginx XML variations.
pub fn parse_propfind_xml(xml: &str, base_url_path_decoded: &str) -> Result<Vec<RemoteEntry>, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let base_norm = base_url_path_decoded.trim_matches('/');
    let mut buf = Vec::new();
    let mut entries = Vec::new();

    let mut in_response = false;
    let mut in_resourcetype = false;
    let mut current_tag = String::new();

    let mut href = String::new();
    let mut is_dir = false;
    let mut etag: Option<String> = None;
    let mut size: u64 = 0;
    let mut last_modified: Option<String> = None;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "response" {
                    in_response = true;
                    in_resourcetype = false;
                    href.clear();
                    is_dir = false;
                    etag = None;
                    size = 0;
                    last_modified = None;
                } else if in_response {
                    if name == "resourcetype" {
                        in_resourcetype = true;
                    } else if in_resourcetype && name == "collection" {
                        is_dir = true;
                    }
                    current_tag = name;
                }
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                if in_response && in_resourcetype && name == "collection" {
                    is_dir = true;
                }
            }
            Ok(Event::Text(e)) => {
                if !in_response {
                    continue;
                }
                let text = e.unescape().map(|c| c.into_owned()).unwrap_or_default();
                match current_tag.as_str() {
                    "href" => href.push_str(&text),
                    "getetag" => {
                        let clean = text.trim().trim_matches('"').to_string();
                        if !clean.is_empty() {
                            etag = Some(clean);
                        }
                    }
                    "getcontentlength" => {
                        if let Ok(v) = text.trim().parse::<u64>() {
                            size = v;
                        }
                    }
                    "getlastmodified" => {
                        let clean = text.trim().to_string();
                        if !clean.is_empty() {
                            last_modified = Some(clean);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let name = local_name(e.name().as_ref());
                if name == "resourcetype" {
                    in_resourcetype = false;
                } else if name == "response" && in_response {
                    in_response = false;
                    if !href.is_empty() {
                        let decoded = decoded_path_from_href(&href);
                        let trimmed = decoded.trim_matches('/');
                        let rel = if base_norm.is_empty() {
                            trimmed.to_string()
                        } else if trimmed == base_norm {
                            String::new()
                        } else if let Some(rest) = trimmed.strip_prefix(&format!("{}/", base_norm)) {
                            rest.to_string()
                        } else {
                            // Server may return a path without leading mount prefix in edge cases
                            String::new()
                        };
                        if !rel.is_empty() {
                            entries.push(RemoteEntry {
                                relative_path: rel,
                                is_dir: is_dir || href.trim_end().ends_with('/'),
                                etag: etag.clone(),
                                size,
                                last_modified: last_modified.clone(),
                            });
                        }
                    }
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(format!("解析 WebDAV PROPFIND XML 失败: {}", err)),
            _ => {}
        }
        buf.clear();
    }

    Ok(entries)
}

async fn propfind_depth_one(
    client: &Client,
    cfg: &WebDavConfig,
    dir_url: &Url,
    base_path_decoded: &str,
) -> Result<(StatusCode, Vec<RemoteEntry>), String> {
    let method = Method::from_bytes(b"PROPFIND").map_err(|e| e.to_string())?;
    let body = r#"<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:">
  <d:prop>
    <d:resourcetype/>
    <d:getetag/>
    <d:getcontentlength/>
    <d:getlastmodified/>
  </d:prop>
</d:propfind>"#;

    let resp = apply_auth(client.request(method, dir_url.clone()), cfg)
        .header("Depth", "1")
        .header("Content-Type", "application/xml; charset=utf-8")
        .body(body)
        .send()
        .await
        .map_err(friendly_net_error)?;

    let status = resp.status();
    if status == StatusCode::NOT_FOUND {
        return Ok((status, Vec::new()));
    }
    if !(status.is_success() || status == StatusCode::MULTI_STATUS) {
        return Err(friendly_http_status(status));
    }
    let xml = resp.text().await.map_err(|e| e.to_string())?;
    let entries = parse_propfind_xml(&xml, base_path_decoded)?;
    Ok((status, entries))
}

fn friendly_net_error(err: reqwest::Error) -> String {
    let text = err.to_string();
    if err.is_timeout() {
        return "WebDAV 连接超时，请检查网络或服务器地址".to_string();
    }
    if text.contains("certificate") || text.contains("UnknownIssuer") || text.contains("TLS") {
        return "HTTPS 证书校验失败：若使用内网自签名证书，请开启「允许自签名 TLS 证书」"
            .to_string();
    }
    format!("WebDAV 网络请求失败: {}", text)
}

fn friendly_http_status(status: StatusCode) -> String {
    match status {
        StatusCode::UNAUTHORIZED => "401 鉴权失败：请检查 WebDAV 用户名或密码".to_string(),
        StatusCode::FORBIDDEN => "403 拒绝访问：当前账号缺少该目录的读写权限".to_string(),
        StatusCode::NOT_FOUND => "404 远端路径不存在".to_string(),
        StatusCode::METHOD_NOT_ALLOWED => {
            "405 服务器未放行 WebDAV 方法（PROPFIND / MKCOL），请检查反代配置".to_string()
        }
        other => format!("WebDAV 服务器返回异常状态码: {}", other),
    }
}

pub async fn ensure_remote_dir(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_dir: &str,
    created_cache: &mut HashSet<String>,
) -> Result<(), String> {
    let mkcol = Method::from_bytes(b"MKCOL").map_err(|e| e.to_string())?;

    if !created_cache.contains("") {
        // Ensure remote base path exists step-by-step
        let endpoint = Url::parse(cfg.endpoint_url.trim().trim_end_matches('/'))
            .map_err(|e| format!("WebDAV 地址无效: {}", e))?;
        let base_rel = cfg.remote_base_path.trim().trim_matches('/');
        if !base_rel.is_empty() {
            let mut accum = endpoint.path().trim_end_matches('/').to_string();
            for seg in base_rel.split('/').filter(|s| !s.is_empty()) {
                accum.push('/');
                accum.push_str(&utf8_percent_encode(seg, PATH_SEGMENT_SET).to_string());
                let mut u = endpoint.clone();
                u.set_path(&format!("{}/", accum));
                let resp = apply_auth(client.request(mkcol.clone(), u), cfg)
                    .send()
                    .await
                    .map_err(friendly_net_error)?;
                let st = resp.status();
                if !(st.is_success()
                    || st == StatusCode::METHOD_NOT_ALLOWED
                    || st == StatusCode::CONFLICT
                    || st == StatusCode::MOVED_PERMANENTLY)
                {
                    return Err(friendly_http_status(st));
                }
            }
        }
        created_cache.insert(String::new());
    }

    if rel_dir.is_empty() {
        return Ok(());
    }

    let norm = normalize_rel_path(rel_dir)?;
    let mut current = String::new();
    for seg in norm.split('/') {
        if !current.is_empty() {
            current.push('/');
        }
        current.push_str(seg);
        if created_cache.contains(&current) {
            continue;
        }
        let u = join_remote_url(base, &current, true)?;
        let resp = apply_auth(client.request(mkcol.clone(), u), cfg)
            .send()
            .await
            .map_err(friendly_net_error)?;
        let st = resp.status();
        if !(st.is_success()
            || st == StatusCode::METHOD_NOT_ALLOWED
            || st == StatusCode::MOVED_PERMANENTLY)
        {
            return Err(friendly_http_status(st));
        }
        created_cache.insert(current.clone());
    }
    Ok(())
}

/// Lists all remote files recursively using breadth-first `Depth: 1` PROPFIND requests
/// for maximum compatibility with Alist, OpenList, Nextcloud, and Nginx.
pub async fn list_remote_files_recursive(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
) -> Result<HashMap<String, RemoteEntry>, String> {
    let base_path_decoded = percent_decode_str(base.path()).decode_utf8_lossy().into_owned();
    let mut files: HashMap<String, RemoteEntry> = HashMap::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut visited_dirs: HashSet<String> = HashSet::new();

    queue.push_back(String::new());
    visited_dirs.insert(String::new());

    while let Some(dir_rel) = queue.pop_front() {
        let dir_url = if dir_rel.is_empty() {
            base.clone()
        } else {
            join_remote_url(base, &dir_rel, true)?
        };
        let (status, entries) = propfind_depth_one(client, cfg, &dir_url, &base_path_decoded).await?;
        if status == StatusCode::NOT_FOUND {
            continue;
        }
        for entry in entries {
            let rel = entry.relative_path.trim_matches('/').to_string();
            if rel.is_empty()
                || rel == dir_rel
                || rel.starts_with(".bentovault/")
                || rel == ".bentovault"
            {
                continue;
            }
            if entry.is_dir {
                if visited_dirs.insert(rel.clone()) {
                    queue.push_back(rel);
                }
            } else {
                files.insert(rel, entry);
            }
        }
    }

    Ok(files)
}

pub async fn test_webdav_connection(cfg: &WebDavConfig) -> WebDavTestResult {
    let client = match build_http_client(cfg) {
        Ok(c) => c,
        Err(msg) => {
            return WebDavTestResult {
                ok: false,
                status_code: None,
                message: msg,
                remote_has_vault: false,
            }
        }
    };
    let base = match base_vault_url(cfg) {
        Ok(u) => u,
        Err(msg) => {
            return WebDavTestResult {
                ok: false,
                status_code: None,
                message: msg,
                remote_has_vault: false,
            }
        }
    };
    let base_path_decoded = percent_decode_str(base.path()).decode_utf8_lossy().into_owned();

    match propfind_depth_one(&client, cfg, &base, &base_path_decoded).await {
        Ok((StatusCode::NOT_FOUND, _)) => {
            // Remote vault subfolder doesn't exist yet; verify root endpoint credentials
            let endpoint = match Url::parse(cfg.endpoint_url.trim()) {
                Ok(u) => u,
                Err(e) => {
                    return WebDavTestResult {
                        ok: false,
                        status_code: None,
                        message: format!("地址格式错误: {}", e),
                        remote_has_vault: false,
                    }
                }
            };
            let ep_decoded = percent_decode_str(endpoint.path())
                .decode_utf8_lossy()
                .into_owned();
            match propfind_depth_one(&client, cfg, &endpoint, &ep_decoded).await {
                Ok((st, _)) if st.is_success() || st == StatusCode::MULTI_STATUS => {
                    WebDavTestResult {
                        ok: true,
                        status_code: Some(st.as_u16()),
                        message: "WebDAV 连接成功（远端仓库目录尚不存在，首次同步将自动创建）"
                            .to_string(),
                        remote_has_vault: false,
                    }
                }
                Ok((st, _)) => WebDavTestResult {
                    ok: false,
                    status_code: Some(st.as_u16()),
                    message: friendly_http_status(st),
                    remote_has_vault: false,
                },
                Err(msg) => WebDavTestResult {
                    ok: false,
                    status_code: None,
                    message: msg,
                    remote_has_vault: false,
                },
            }
        }
        Ok((st, entries)) => {
            let has_vault = entries.iter().any(|e| e.relative_path == "vault.json");
            WebDavTestResult {
                ok: true,
                status_code: Some(st.as_u16()),
                message: if has_vault {
                    "WebDAV 连接成功 · 已检测到远端 BentoVault 仓库".to_string()
                } else {
                    "WebDAV 连接成功 · 目录可正常读写".to_string()
                },
                remote_has_vault: has_vault,
            }
        }
        Err(msg) => WebDavTestResult {
            ok: false,
            status_code: None,
            message: msg,
            remote_has_vault: false,
        },
    }
}

async fn upload_bytes(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_path: &str,
    bytes: &[u8],
    dir_cache: &mut HashSet<String>,
) -> Result<Option<String>, String> {
    if let Some((parent, _)) = rel_path.rsplit_once('/') {
        ensure_remote_dir(client, cfg, base, parent, dir_cache).await?;
    } else {
        ensure_remote_dir(client, cfg, base, "", dir_cache).await?;
    }
    let url = join_remote_url(base, rel_path, false)?;
    let resp = apply_auth(client.put(url), cfg)
        .body(bytes.to_vec())
        .send()
        .await
        .map_err(friendly_net_error)?;
    if !resp.status().is_success() {
        return Err(friendly_http_status(resp.status()));
    }
    let etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_matches('"').to_string())
        .filter(|s| !s.is_empty());
    Ok(etag)
}

async fn download_bytes(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_path: &str,
) -> Result<(Vec<u8>, Option<String>), String> {
    let url = join_remote_url(base, rel_path, false)?;
    let resp = apply_auth(client.get(url), cfg)
        .send()
        .await
        .map_err(friendly_net_error)?;
    if !resp.status().is_success() {
        return Err(friendly_http_status(resp.status()));
    }
    let etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().trim_matches('"').to_string())
        .filter(|s| !s.is_empty());
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    Ok((bytes, etag))
}

async fn delete_remote(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_path: &str,
) -> Result<(), String> {
    let url = join_remote_url(base, rel_path, false)?;
    let resp = apply_auth(client.delete(url), cfg)
        .send()
        .await
        .map_err(friendly_net_error)?;
    if resp.status().is_success() || resp.status() == StatusCode::NOT_FOUND {
        Ok(())
    } else {
        Err(friendly_http_status(resp.status()))
    }
}

fn collect_pinned_offline_paths(snapshot: &VaultSnapshot) -> HashSet<String> {
    let mut set = HashSet::new();
    for card in &snapshot.cards {
        if let BentoCard::FileVault { data, .. } = card {
            for f in &data.files {
                if f.pinned_offline {
                    set.insert(f.relative_path.clone());
                }
            }
        }
    }
    set
}

fn lookup_conflict_context(
    snapshot: &VaultSnapshot,
    rel_path: &str,
) -> (Option<String>, Option<String>, String) {
    for card in &snapshot.cards {
        match card {
            BentoCard::Guide {
                id,
                board_id,
                data,
                ..
            } => {
                if let Some(g) = data.guides.iter().find(|g| g.file_path == rel_path) {
                    return (Some(id.clone()), Some(board_id.clone()), g.title.clone());
                }
            }
            BentoCard::FileVault {
                id,
                board_id,
                data,
                ..
            } => {
                if let Some(f) = data.files.iter().find(|f| f.relative_path == rel_path) {
                    return (Some(id.clone()), Some(board_id.clone()), f.name.clone());
                }
            }
            BentoCard::Cheatsheet {
                id,
                board_id,
                title,
                data,
                ..
            } => {
                if data.table_path == rel_path {
                    return (Some(id.clone()), Some(board_id.clone()), title.clone());
                }
            }
            BentoCard::Shortcuts { .. } => {}
        }
    }
    (None, None, rel_path.to_string())
}

fn preview_snippet(bytes: &[u8]) -> String {
    match std::str::from_utf8(bytes) {
        Ok(s) => {
            let truncated: String = s.chars().take(1800).collect();
            if s.chars().count() > 1800 {
                format!("{}\n…（内容已截断预览）", truncated)
            } else {
                truncated
            }
        }
        Err(_) => format!("（二进制文件 · {} 字节，无法文本预览）", bytes.len()),
    }
}

fn build_conflict_copy_rel_path(rel_path: &str, device: &str) -> String {
    let safe_dev: String = device
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let ts = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    match rel_path.rsplit_once('.') {
        Some((stem, ext)) if !ext.contains('/') => {
            format!("{}.conflict-{}-{}.{}", stem, safe_dev, ts, ext)
        }
        _ => format!("{}.conflict-{}-{}", rel_path, safe_dev, ts),
    }
}

fn is_remote_changed(remote: &RemoteEntry, entry: &ManifestEntry) -> bool {
    if let (Some(r_etag), Some(m_etag)) = (&remote.etag, &entry.remote_etag) {
        return r_etag != m_etag;
    }
    if let (Some(r_mod), Some(m_mod)) = (&remote.last_modified, &entry.remote_modified) {
        if r_mod != m_mod {
            return true;
        }
    }
    remote.size != entry.size
}

/// Executes 3-way incremental WebDAV synchronization using `.bentovault/sync-manifest.json`.
pub async fn sync_vault_with_webdav(
    root: &Path,
    snapshot: &VaultSnapshot,
    device_cfg: &DeviceConfig,
) -> Result<SyncRunResult, String> {
    // Ensure current UI state is flushed cleanly to transparent plaintext files first
    if root.join("vault.json").is_file() || !snapshot.boards.is_empty() {
        save_vault_to_disk(root, snapshot)?;
    }

    let cfg = &device_cfg.webdav;
    let mut manifest = load_manifest(root);
    if !cfg.enabled || cfg.endpoint_url.trim().is_empty() {
        let status = build_sync_status(cfg, &manifest);
        let reloaded = load_vault_from_disk(root, device_cfg).unwrap_or_else(|_| snapshot.clone());
        return Ok(SyncRunResult {
            status,
            snapshot: reloaded,
            uploaded: 0,
            downloaded: 0,
            deleted_local: 0,
            deleted_remote: 0,
            remote_only_indexed: 0,
        });
    }

    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let mut dir_cache: HashSet<String> = HashSet::new();
    ensure_remote_dir(&client, cfg, &base, "", &mut dir_cache).await?;

    let local_files = list_syncable_local_files(root)?;
    let remote_files = list_remote_files_recursive(&client, cfg, &base).await?;
    let pinned_offline = collect_pinned_offline_paths(snapshot);
    let threshold_bytes = cfg.large_file_threshold_mb.saturating_mul(1024 * 1024);

    let mut all_paths: HashSet<String> = HashSet::new();
    all_paths.extend(local_files.keys().cloned());
    all_paths.extend(remote_files.keys().cloned());
    all_paths.extend(manifest.files.keys().cloned());

    let mut sorted_paths: Vec<String> = all_paths.into_iter().collect();
    sorted_paths.sort();

    let mut uploaded = 0usize;
    let mut downloaded = 0usize;
    let mut deleted_local = 0usize;
    let mut deleted_remote = 0usize;
    let mut remote_only_indexed = 0usize;

    for rel in sorted_paths {
        let local = local_files.get(&rel);
        let remote = remote_files.get(&rel);
        let prev = manifest.files.get(&rel).cloned();

        match (local, remote, prev) {
            // Case 1: New local file (never synced before) -> upload
            (Some((path, size, mtime_ms)), None, None) => {
                let bytes = fs::read(path).map_err(|e| format!("读取本地文件失败 ({}): {}", rel, e))?;
                let sha = sha256_bytes(&bytes);
                let etag = upload_bytes(&client, cfg, &base, &rel, &bytes, &mut dir_cache).await?;
                manifest.files.insert(
                    rel,
                    ManifestEntry {
                        sha256: sha,
                        size: *size,
                        mtime_ms: *mtime_ms,
                        remote_etag: etag,
                        remote_modified: None,
                        synced_at: now_iso(),
                        remote_only: false,
                    },
                );
                uploaded += 1;
            }

            // Case 2: New remote file (never synced before) -> download or index as remote-only if > threshold
            (None, Some(rem), None) => {
                let should_defer = rel.starts_with("files/")
                    && rem.size > threshold_bytes
                    && !pinned_offline.contains(&rel);
                if should_defer {
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: String::new(),
                            size: rem.size,
                            mtime_ms: 0,
                            remote_etag: rem.etag.clone(),
                            remote_modified: rem.last_modified.clone(),
                            synced_at: now_iso(),
                            remote_only: true,
                        },
                    );
                    remote_only_indexed += 1;
                } else {
                    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                    let dest = safe_join(root, &rel)?;
                    atomic_write(&dest, &bytes)?;
                    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: sha256_bytes(&bytes),
                            size: meta.len(),
                            mtime_ms: file_mtime_ms(&meta),
                            remote_etag: etag.or_else(|| rem.etag.clone()),
                            remote_modified: rem.last_modified.clone(),
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                    downloaded += 1;
                }
            }

            // Case 3: Deleted remotely (exists locally + was in manifest)
            (Some((path, size, mtime_ms)), None, Some(entry)) => {
                let bytes = fs::read(path).map_err(|e| e.to_string())?;
                let sha = sha256_bytes(&bytes);
                if sha == entry.sha256 {
                    // Unmodified locally -> propagate remote deletion cleanly
                    let _ = fs::remove_file(path);
                    manifest.files.remove(&rel);
                    deleted_local += 1;
                } else {
                    // Modified locally -> NEVER delete! Re-upload local edits.
                    let etag = upload_bytes(&client, cfg, &base, &rel, &bytes, &mut dir_cache).await?;
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: sha,
                            size: *size,
                            mtime_ms: *mtime_ms,
                            remote_etag: etag,
                            remote_modified: None,
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                    uploaded += 1;
                }
            }

            // Case 4: Deleted locally (exists remotely + was in manifest)
            (None, Some(rem), Some(entry)) => {
                if entry.remote_only {
                    // Stay remote-only unless user pinned it offline
                    if pinned_offline.contains(&rel) {
                        let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                        let dest = safe_join(root, &rel)?;
                        atomic_write(&dest, &bytes)?;
                        let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
                        manifest.files.insert(
                            rel,
                            ManifestEntry {
                                sha256: sha256_bytes(&bytes),
                                size: meta.len(),
                                mtime_ms: file_mtime_ms(&meta),
                                remote_etag: etag.or_else(|| rem.etag.clone()),
                                remote_modified: rem.last_modified.clone(),
                                synced_at: now_iso(),
                                remote_only: false,
                            },
                        );
                        downloaded += 1;
                    } else if is_remote_changed(rem, &entry) {
                        manifest.files.insert(
                            rel,
                            ManifestEntry {
                                size: rem.size,
                                remote_etag: rem.etag.clone(),
                                remote_modified: rem.last_modified.clone(),
                                synced_at: now_iso(),
                                ..entry
                            },
                        );
                    }
                } else if !is_remote_changed(rem, &entry) {
                    // Unmodified remotely -> propagate local deletion cleanly
                    delete_remote(&client, cfg, &base, &rel).await?;
                    manifest.files.remove(&rel);
                    deleted_remote += 1;
                } else {
                    // Remote was edited after our last sync -> download instead of deleting remote edits
                    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                    let dest = safe_join(root, &rel)?;
                    atomic_write(&dest, &bytes)?;
                    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: sha256_bytes(&bytes),
                            size: meta.len(),
                            mtime_ms: file_mtime_ms(&meta),
                            remote_etag: etag.or_else(|| rem.etag.clone()),
                            remote_modified: rem.last_modified.clone(),
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                    downloaded += 1;
                }
            }

            // Case 5: Missing on both sides -> prune stale manifest entry
            (None, None, Some(_)) => {
                manifest.files.remove(&rel);
            }

            // Case 6: Exists on both sides
            (Some((path, size, mtime_ms)), Some(rem), prev_opt) => {
                let bytes = fs::read(path).map_err(|e| e.to_string())?;
                let local_sha = sha256_bytes(&bytes);

                let (local_changed, remote_changed) = match &prev_opt {
                    Some(entry) => (local_sha != entry.sha256, is_remote_changed(rem, entry)),
                    None => (true, true),
                };

                if !local_changed && !remote_changed {
                    continue;
                }
                if local_changed && !remote_changed {
                    let etag = upload_bytes(&client, cfg, &base, &rel, &bytes, &mut dir_cache).await?;
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: local_sha,
                            size: *size,
                            mtime_ms: *mtime_ms,
                            remote_etag: etag.or_else(|| rem.etag.clone()),
                            remote_modified: rem.last_modified.clone(),
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                    uploaded += 1;
                } else if !local_changed && remote_changed {
                    let (rem_bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                    let dest = safe_join(root, &rel)?;
                    atomic_write(&dest, &rem_bytes)?;
                    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
                    manifest.files.insert(
                        rel,
                        ManifestEntry {
                            sha256: sha256_bytes(&rem_bytes),
                            size: meta.len(),
                            mtime_ms: file_mtime_ms(&meta),
                            remote_etag: etag.or_else(|| rem.etag.clone()),
                            remote_modified: rem.last_modified.clone(),
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                    downloaded += 1;
                } else {
                    // BOTH local and remote changed -> compare hashes before declaring conflict
                    let (rem_bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                    let rem_sha = sha256_bytes(&rem_bytes);
                    if rem_sha == local_sha {
                        manifest.files.insert(
                            rel,
                            ManifestEntry {
                                sha256: local_sha,
                                size: *size,
                                mtime_ms: *mtime_ms,
                                remote_etag: etag.or_else(|| rem.etag.clone()),
                                remote_modified: rem.last_modified.clone(),
                                synced_at: now_iso(),
                                remote_only: false,
                            },
                        );
                    } else {
                        // True conflict: keep local file intact, persist remote copy in .bentovault/conflicts/
                        let conflict_id = format!("conflict-{}", &sha256_bytes(rel.as_bytes())[..12]);
                        let conflict_blob = conflicts_dir(root).join(format!("{}.bin", conflict_id));
                        atomic_write(&conflict_blob, &rem_bytes)?;

                        let (card_id, board_id, title) = lookup_conflict_context(snapshot, &rel);
                        let conflict_copy_path = build_conflict_copy_rel_path(&rel, "WebDAV");
                        let item = SyncConflictItem {
                            id: conflict_id.clone(),
                            relative_path: rel.clone(),
                            card_id,
                            board_id,
                            title,
                            local_device: device_cfg.device_name.clone(),
                            remote_device: "WebDAV-远端".to_string(),
                            local_updated_at: now_iso(),
                            remote_updated_at: rem
                                .last_modified
                                .clone()
                                .unwrap_or_else(now_iso),
                            local_preview: preview_snippet(&bytes),
                            remote_preview: preview_snippet(&rem_bytes),
                            conflict_copy_path,
                        };
                        manifest.conflicts.retain(|c| c.relative_path != rel);
                        manifest.conflicts.push(item);
                    }
                }
            }
            (None, None, None) => {}
        }
    }

    manifest.last_synced_at = Some(now_iso());
    save_manifest(root, &manifest)?;

    let reloaded = if root.join("vault.json").is_file() {
        load_vault_from_disk(root, device_cfg)?
    } else {
        snapshot.clone()
    };
    let status = build_sync_status(cfg, &manifest);

    Ok(SyncRunResult {
        status,
        snapshot: reloaded,
        uploaded,
        downloaded,
        deleted_local,
        deleted_remote,
        remote_only_indexed,
    })
}

/// On-demand download of a `remote-only` large file from WebDAV into `<VaultRoot>/<relativePath>`.
pub async fn download_single_remote_file(
    root: &Path,
    device_cfg: &DeviceConfig,
    file: &VaultFileItem,
) -> Result<VaultFileItem, String> {
    let cfg = &device_cfg.webdav;
    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let rel = normalize_rel_path(&file.relative_path)?;
    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
    let dest = safe_join(root, &rel)?;
    atomic_write(&dest, &bytes)?;

    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
    let mut manifest = load_manifest(root);
    manifest.files.insert(
        rel,
        ManifestEntry {
            sha256: sha256_bytes(&bytes),
            size: meta.len(),
            mtime_ms: file_mtime_ms(&meta),
            remote_etag: etag,
            remote_modified: None,
            synced_at: now_iso(),
            remote_only: false,
        },
    );
    save_manifest(root, &manifest)?;

    let mut updated = file.clone();
    updated.sync_state = "synced".to_string();
    updated.size_bytes = meta.len();
    updated.updated_at = now_iso();
    if matches!(updated.category.as_str(), "config" | "csv" | "code" | "text")
        && bytes.len() <= 5 * 1024 * 1024
    {
        updated.text_content = String::from_utf8(bytes).ok();
    }
    Ok(updated)
}

/// Resolves a stored sync conflict (`keep-local`, `keep-remote`, or `keep-both`) cleanly on disk.
pub async fn resolve_conflict_on_disk(
    root: &Path,
    snapshot: &VaultSnapshot,
    device_cfg: &DeviceConfig,
    conflict_id: &str,
    strategy: &str,
) -> Result<VaultSnapshot, String> {
    let mut manifest = load_manifest(root);
    let Some(pos) = manifest.conflicts.iter().position(|c| c.id == conflict_id) else {
        return Ok(snapshot.clone());
    };
    let conflict = manifest.conflicts.remove(pos);
    let blob_path = conflicts_dir(root).join(format!("{}.bin", conflict.id));
    let remote_bytes = fs::read(&blob_path).ok();

    let mut next_snapshot = snapshot.clone();
    let rel = normalize_rel_path(&conflict.relative_path)?;
    let local_disk_path = safe_join(root, &rel)?;

    match strategy {
        "keep-remote" => {
            if let Some(bytes) = &remote_bytes {
                atomic_write(&local_disk_path, bytes)?;
                if let Ok(meta) = fs::metadata(&local_disk_path) {
                    manifest.files.insert(
                        rel.clone(),
                        ManifestEntry {
                            sha256: sha256_bytes(bytes),
                            size: meta.len(),
                            mtime_ms: file_mtime_ms(&meta),
                            remote_etag: None,
                            remote_modified: None,
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                }
            }
        }
        "keep-both" => {
            if let Some(bytes) = &remote_bytes {
                let copy_rel = normalize_rel_path(&conflict.conflict_copy_path)?;
                let copy_disk = safe_join(root, &copy_rel)?;
                atomic_write(&copy_disk, bytes)?;

                // If it belongs to a guide card, register the conflict copy visibly in that card
                if let (Some(card_id), Ok(md_text)) = (&conflict.card_id, String::from_utf8(bytes.clone())) {
                    for card in &mut next_snapshot.cards {
                        if let BentoCard::Guide { id, data, .. } = card {
                            if id == card_id {
                                data.guides.push(GuideItem {
                                    id: format!("guide-conflict-{}", chrono::Utc::now().timestamp()),
                                    title: format!("{}（{} 冲突副本）", conflict.title, conflict.remote_device),
                                    file_path: copy_rel.clone(),
                                    summary: format!("保留自 {} 的并发冲突副本", conflict.remote_device),
                                    tags: vec!["冲突副本".to_string(), "WebDAV".to_string()],
                                    markdown: md_text.clone(),
                                    updated_at: conflict.remote_updated_at.clone(),
                                    linked_files: Some(Vec::new()),
                                });
                            }
                        }
                    }
                    save_vault_to_disk(root, &next_snapshot)?;
                }
            }
        }
        _ => {
            // keep-local: keep local bytes, push local to WebDAV if enabled
            if device_cfg.webdav.enabled && local_disk_path.is_file() {
                if let (Ok(client), Ok(base), Ok(bytes)) = (
                    build_http_client(&device_cfg.webdav),
                    base_vault_url(&device_cfg.webdav),
                    fs::read(&local_disk_path),
                ) {
                    let mut cache = HashSet::new();
                    if let Ok(etag) =
                        upload_bytes(&client, &device_cfg.webdav, &base, &rel, &bytes, &mut cache)
                            .await
                    {
                        if let Ok(meta) = fs::metadata(&local_disk_path) {
                            manifest.files.insert(
                                rel,
                                ManifestEntry {
                                    sha256: sha256_bytes(&bytes),
                                    size: meta.len(),
                                    mtime_ms: file_mtime_ms(&meta),
                                    remote_etag: etag,
                                    remote_modified: None,
                                    synced_at: now_iso(),
                                    remote_only: false,
                                },
                            );
                        }
                    }
                }
            }
        }
    }

    let _ = fs::remove_file(&blob_path);
    save_manifest(root, &manifest)?;
    load_vault_from_disk(root, device_cfg)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{
        Board, DesktopGridRect, FileVaultCardData, GuideCardData, MobileGridItem, SyncStatus,
    };
    use std::sync::{Arc, Mutex};
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn parses_multistatus_xml_with_various_namespaces_and_utf8_names() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/BentoVault/</D:href>
            <D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop></D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/BentoVault/guides/%E9%83%A8%E7%BD%B2%E6%89%8B%E5%86%8C.md</D:href>
            <D:propstat>
              <D:prop>
                <D:resourcetype/>
                <D:getetag>"abc-123"</D:getetag>
                <D:getcontentlength>42</D:getcontentlength>
              </D:prop>
            </D:propstat>
          </D:response>
        </D:multistatus>"#;

        let entries = parse_propfind_xml(xml, "/dav/BentoVault/").unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].relative_path, "guides/部署手册.md");
        assert!(!entries[0].is_dir);
        assert_eq!(entries[0].etag.as_deref(), Some("abc-123"));
        assert_eq!(entries[0].size, 42);
    }

    #[derive(Default)]
    struct MockDavState {
        files: HashMap<String, (Vec<u8>, String)>,
        dirs: HashSet<String>,
    }

    async fn spawn_mock_webdav() -> (String, Arc<Mutex<MockDavState>>) {
        let state = Arc::new(Mutex::new(MockDavState::default()));
        state.lock().unwrap().dirs.insert("/dav".to_string());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let st_clone = state.clone();

        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let st = st_clone.clone();
                tokio::spawn(async move {
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let header_end;
                    loop {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                        if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                            header_end = pos + 4;
                            break;
                        }
                    }
                    let header_str = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                    let mut lines = header_str.lines();
                    let req_line = lines.next().unwrap_or("");
                    let parts: Vec<&str> = req_line.split_whitespace().collect();
                    if parts.len() < 2 {
                        return;
                    }
                    let method = parts[0];
                    let raw_path = parts[1];
                    let path = percent_decode_str(raw_path).decode_utf8_lossy().into_owned();
                    let mut content_len = 0usize;
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                    while buf.len() < header_end + content_len {
                        let Ok(n) = socket.read(&mut tmp).await else {
                            break;
                        };
                        if n == 0 {
                            break;
                        }
                        buf.extend_from_slice(&tmp[..n]);
                    }
                    let body = buf[header_end..header_end + content_len].to_vec();

                    let (status_line, extra_headers, resp_body): (&str, String, Vec<u8>) = match method {
                        "MKCOL" => {
                            let clean = path.trim_end_matches('/').to_string();
                            st.lock().unwrap().dirs.insert(clean);
                            ("HTTP/1.1 201 Created", String::new(), Vec::new())
                        }
                        "PUT" => {
                            let clean = path.trim_end_matches('/').to_string();
                            let etag = sha256_bytes(&body)[..12].to_string();
                            st.lock().unwrap().files.insert(clean, (body, etag.clone()));
                            (
                                "HTTP/1.1 201 Created",
                                format!("ETag: \"{}\"\r\n", etag),
                                Vec::new(),
                            )
                        }
                        "GET" => {
                            let clean = path.trim_end_matches('/').to_string();
                            let found = st.lock().unwrap().files.get(&clean).cloned();
                            match found {
                                Some((data, etag)) => (
                                    "HTTP/1.1 200 OK",
                                    format!("ETag: \"{}\"\r\n", etag),
                                    data,
                                ),
                                None => ("HTTP/1.1 404 Not Found", String::new(), Vec::new()),
                            }
                        }
                        "DELETE" => {
                            let clean = path.trim_end_matches('/').to_string();
                            st.lock().unwrap().files.remove(&clean);
                            ("HTTP/1.1 204 No Content", String::new(), Vec::new())
                        }
                        "PROPFIND" => {
                            let dir = path.trim_end_matches('/').to_string();
                            let guard = st.lock().unwrap();
                            let prefix = format!("{}/", dir);
                            let has_children = guard.files.keys().any(|k| k.starts_with(&prefix))
                                || guard.dirs.iter().any(|d| d.starts_with(&prefix));
                            if !guard.dirs.contains(&dir)
                                && !guard.files.contains_key(&dir)
                                && !has_children
                            {
                                ("HTTP/1.1 404 Not Found", String::new(), Vec::new())
                            } else {
                                let mut xml = String::from(
                                    r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">"#,
                                );
                                xml.push_str(&format!(
                                    "<d:response><d:href>{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>",
                                    dir
                                ));
                                let mut seen_subdirs: HashSet<String> = HashSet::new();
                                for d in &guard.dirs {
                                    if let Some(rest) = d.strip_prefix(&prefix) {
                                        if let Some(first) = rest.split('/').next() {
                                            if !first.is_empty() && seen_subdirs.insert(first.to_string()) {
                                                xml.push_str(&format!(
                                                    "<d:response><d:href>{}/{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>",
                                                    dir, first
                                                ));
                                            }
                                        }
                                    }
                                }
                                for (fpath, (data, etag)) in &guard.files {
                                    if let Some(rest) = fpath.strip_prefix(&prefix) {
                                        if !rest.contains('/') {
                                            xml.push_str(&format!(
                                                "<d:response><d:href>{}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"{}\"</d:getetag><d:getcontentlength>{}</d:getcontentlength></d:prop></d:propstat></d:response>",
                                                fpath,
                                                etag,
                                                data.len()
                                            ));
                                        } else if let Some(first) = rest.split('/').next() {
                                            if seen_subdirs.insert(first.to_string()) {
                                                xml.push_str(&format!(
                                                    "<d:response><d:href>{}/{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>",
                                                    dir, first
                                                ));
                                            }
                                        }
                                    }
                                }
                                xml.push_str("</d:multistatus>");
                                (
                                    "HTTP/1.1 207 Multi-Status",
                                    "Content-Type: application/xml\r\n".to_string(),
                                    xml.into_bytes(),
                                )
                            }
                        }
                        _ => ("HTTP/1.1 405 Method Not Allowed", String::new(), Vec::new()),
                    };

                    let header = format!(
                        "{}\r\n{}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        status_line,
                        extra_headers,
                        resp_body.len()
                    );
                    let _ = socket.write_all(header.as_bytes()).await;
                    let _ = socket.write_all(&resp_body).await;
                });
            }
        });

        (format!("http://127.0.0.1:{}/dav", addr.port()), state)
    }

    #[tokio::test]
    async fn three_way_sync_handles_upload_conflict_deletion_and_lazy_large_file() {
        let (endpoint, remote_state) = spawn_mock_webdav().await;
        let dir = tempdir().unwrap();

        let webdav = WebDavConfig {
            enabled: true,
            endpoint_url: endpoint,
            remote_base_path: "/BentoVault".into(),
            username: "tester".into(),
            password: "secret".into(),
            auto_sync_on_open: true,
            auto_push_on_edit: true,
            allow_self_signed_tls: false,
            large_file_threshold_mb: 1, // 1 MB threshold for fast unit testing
        };
        let device_cfg = DeviceConfig {
            vault_root_path: Some(dir.path().to_string_lossy().into_owned()),
            device_name: "Win-Test".into(),
            webdav: webdav.clone(),
        };

        let snap = VaultSnapshot {
            version: 1,
            vault_name: "SyncTest".into(),
            vault_root_path: dir.path().to_string_lossy().into_owned(),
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
                    id: "cg".into(),
                    board_id: "b1".into(),
                    title: "手册".into(),
                    subtitle: None,
                    icon: "BookOpen".into(),
                    accent: "indigo".into(),
                    tags: vec![],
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
                            title: "同步攻略".into(),
                            file_path: "guides/sync.md".into(),
                            summary: "".into(),
                            tags: vec![],
                            markdown: "v1".into(),
                            updated_at: now_iso(),
                            linked_files: Some(vec![]),
                        }],
                    },
                },
                BentoCard::FileVault {
                    id: "cf".into(),
                    board_id: "b1".into(),
                    title: "参数".into(),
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
                        files: vec![],
                    },
                },
            ],
            webdav: webdav.clone(),
            sync_status: SyncStatus::default(),
        };

        // 1. Initial upload
        let r1 = sync_vault_with_webdav(dir.path(), &snap, &device_cfg)
            .await
            .unwrap();
        assert!(r1.uploaded >= 3); // vault.json, boards/b1.json, guides/sync.md
        assert_eq!(r1.status.kind, "synced");

        // 2. Idempotent second sync -> zero transfers
        let r2 = sync_vault_with_webdav(dir.path(), &r1.snapshot, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r2.uploaded, 0);
        assert_eq!(r2.downloaded, 0);

        // 3. Inject >1MB remote large file -> indexed as remote-only, NOT downloaded!
        let big_bytes = vec![0x5Au8; 1_200_000];
        let big_etag = sha256_bytes(&big_bytes)[..12].to_string();
        remote_state.lock().unwrap().files.insert(
            "/dav/BentoVault/files/params/firmware.bin".into(),
            (big_bytes, big_etag),
        );
        let r3 = sync_vault_with_webdav(dir.path(), &r2.snapshot, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r3.remote_only_indexed, 1);
        assert!(!dir.path().join("files/params/firmware.bin").exists());

        // 4. Dual-device concurrent edit on guides/sync.md -> conflict copy created, local preserved!
        let mut edited = r3.snapshot.clone();
        if let BentoCard::Guide { data, .. } = &mut edited.cards[0] {
            data.guides[0].markdown = "local-v2".into();
        }
        remote_state.lock().unwrap().files.insert(
            "/dav/BentoVault/guides/sync.md".into(),
            (b"remote-v2".to_vec(), "remote-etag-v2".into()),
        );
        let r4 = sync_vault_with_webdav(dir.path(), &edited, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r4.status.kind, "conflict");
        assert_eq!(r4.status.conflicts.len(), 1);
        assert_eq!(
            fs::read_to_string(dir.path().join("guides/sync.md")).unwrap(),
            "local-v2"
        );

        // 5. Resolve conflict with keep-both -> local stays intact and remote copy is visible
        let conflict_id = r4.status.conflicts[0].id.clone();
        let resolved = resolve_conflict_on_disk(
            dir.path(),
            &r4.snapshot,
            &device_cfg,
            &conflict_id,
            "keep-both",
        )
        .await
        .unwrap();
        assert_eq!(resolved.sync_status.conflicts.len(), 0);
        if let BentoCard::Guide { data, .. } = &resolved.cards[0] {
            assert_eq!(data.guides.len(), 2);
            assert_eq!(data.guides[0].markdown, "local-v2");
            assert_eq!(data.guides[1].markdown, "remote-v2");
        } else {
            panic!("expected Guide card");
        }
    }
}
