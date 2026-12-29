use crate::models::{
    BentoCard, DeviceConfig, GuideItem, ManifestEntry, SyncConflictItem, SyncRunResult,
    VaultFileItem, VaultSnapshot, WebDavConfig, WebDavTestResult,
};
use crate::storage::{
    atomic_write, build_sync_status, classify_file_by_ext, conflicts_dir, ensure_vault_dirs,
    file_mtime_ms, list_syncable_local_files, load_manifest, load_vault_from_disk,
    normalize_rel_path, now_iso, safe_join, save_manifest, save_vault_to_disk, sha256_bytes,
};
use percent_encoding::{percent_decode_str, utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::{Client, Method, StatusCode};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs;
use std::path::Path;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::Mutex as AsyncMutex;
use url::Url;

static WEBDAV_OP_LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();

async fn lock_webdav_op() -> tokio::sync::MutexGuard<'static, ()> {
    WEBDAV_OP_LOCK
        .get_or_init(|| AsyncMutex::new(()))
        .lock()
        .await
}

pub fn webdav_remote_identity(cfg: &WebDavConfig) -> String {
    let endpoint_norm = match Url::parse(cfg.endpoint_url.trim()) {
        Ok(u) => {
            let scheme = u.scheme().to_ascii_lowercase();
            let host = u.host_str().unwrap_or("").to_ascii_lowercase();
            let port = u.port().map(|p| format!(":{}", p)).unwrap_or_default();
            // Preserve exact URL path case (WebDAV servers on Linux/Nextcloud/Alist can be case-sensitive)
            let path = u.path().trim_end_matches('/');
            format!("{}://{}{}{}", scheme, host, port, path)
        }
        Err(_) => cfg.endpoint_url.trim().trim_end_matches('/').to_string(),
    };
    format!(
        "{}|{}|{}",
        endpoint_norm,
        cfg.remote_base_path.trim().trim_matches('/'),
        cfg.username.trim()
    )
}

fn normalize_etag_token(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("W/\"") || trimmed.starts_with("w/\"") {
        // Preserve weak ETag indicator verbatim
        Some(trimmed.to_string())
    } else {
        let stripped = trimmed.trim_matches('"').trim();
        if stripped.is_empty() {
            None
        } else {
            Some(stripped.to_string())
        }
    }
}

fn strong_if_match_header(etag: &str) -> Option<String> {
    let trimmed = etag.trim();
    if trimmed.is_empty() || trimmed.starts_with("W/") || trimmed.starts_with("w/") {
        // RFC 9110 §13.1.1: If-Match uses strong comparison; never send weak ETags in If-Match
        return None;
    }
    if trimmed.starts_with('"') && trimmed.ends_with('"') {
        Some(trimmed.to_string())
    } else {
        Some(format!("\"{}\"", trimmed))
    }
}

fn is_protocol_sync_path(rel: &str) -> bool {
    rel == "vault.json"
        || rel.starts_with("boards/")
        || rel.starts_with("guides/")
        || rel.starts_with("tables/")
        || rel.starts_with("files/")
        || rel.starts_with("assets/")
}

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
                        if let Some(clean) = normalize_etag_token(&text) {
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

/// Lists all remote BentoVault protocol files recursively using breadth-first `Depth: 1`
/// PROPFIND requests. Returns `(files, root_existed, incomplete_listing)`.
pub async fn list_remote_files_recursive(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
) -> Result<(HashMap<String, RemoteEntry>, bool, bool), String> {
    let base_path_decoded = percent_decode_str(base.path()).decode_utf8_lossy().into_owned();
    let mut files: HashMap<String, RemoteEntry> = HashMap::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    let mut visited_dirs: HashSet<String> = HashSet::new();
    let mut root_existed = true;
    let mut incomplete_listing = false;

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
            if dir_rel.is_empty() {
                root_existed = false;
            } else {
                // An enumerated subdirectory vanished / returned 404 mid-scan -> do NOT propagate deletions
                incomplete_listing = true;
            }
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
                if matches!(
                    rel.as_str(),
                    "boards" | "guides" | "tables" | "files" | "assets"
                ) || is_protocol_sync_path(&rel)
                {
                    if visited_dirs.insert(rel.clone()) {
                        queue.push_back(rel);
                    }
                }
            } else if is_protocol_sync_path(&rel) {
                files.insert(rel, entry);
            }
        }
    }

    Ok((files, root_existed, incomplete_listing))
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
                    "WebDAV 连接成功 · 目录可正常访问".to_string()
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

enum PutCondition<'a> {
    Unconditional,
    IfNoneMatchStar,
    IfMatch(&'a str),
}

enum PutOutcome {
    Uploaded(Option<String>),
    PreconditionFailed,
}

enum DeleteOutcome {
    Deleted,
    PreconditionFailed,
}

async fn upload_bytes(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_path: &str,
    bytes: &[u8],
    dir_cache: &mut HashSet<String>,
    cond: PutCondition<'_>,
) -> Result<PutOutcome, String> {
    if let Some((parent, _)) = rel_path.rsplit_once('/') {
        ensure_remote_dir(client, cfg, base, parent, dir_cache).await?;
    } else {
        ensure_remote_dir(client, cfg, base, "", dir_cache).await?;
    }
    let url = join_remote_url(base, rel_path, false)?;
    let mut req = apply_auth(client.put(url), cfg).body(bytes.to_vec());
    match cond {
        PutCondition::Unconditional => {}
        PutCondition::IfNoneMatchStar => {
            req = req.header("If-None-Match", "*");
        }
        PutCondition::IfMatch(etag) => {
            if let Some(hdr) = strong_if_match_header(etag) {
                req = req.header("If-Match", hdr);
            }
        }
    }
    let resp = req.send().await.map_err(friendly_net_error)?;
    if resp.status() == StatusCode::PRECONDITION_FAILED {
        return Ok(PutOutcome::PreconditionFailed);
    }
    if !resp.status().is_success() {
        return Err(friendly_http_status(resp.status()));
    }
    let etag = resp
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .and_then(normalize_etag_token);
    Ok(PutOutcome::Uploaded(etag))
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
        .and_then(normalize_etag_token);
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?.to_vec();
    Ok((bytes, etag))
}

async fn delete_remote(
    client: &Client,
    cfg: &WebDavConfig,
    base: &Url,
    rel_path: &str,
    expected_etag: Option<&str>,
) -> Result<DeleteOutcome, String> {
    let url = join_remote_url(base, rel_path, false)?;
    let mut req = apply_auth(client.delete(url), cfg);
    if let Some(hdr) = expected_etag.and_then(strong_if_match_header) {
        req = req.header("If-Match", hdr);
    }
    let resp = req.send().await.map_err(friendly_net_error)?;
    if resp.status() == StatusCode::PRECONDITION_FAILED {
        return Ok(DeleteOutcome::PreconditionFailed);
    }
    if resp.status().is_success() || resp.status() == StatusCode::NOT_FOUND {
        Ok(DeleteOutcome::Deleted)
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
        return remote.size != entry.size;
    }
    // Neither matching ETag nor matching Last-Modified metadata is available:
    // conservatively verify contents by SHA-256 rather than missing same-size edits.
    true
}

fn record_conflict_entry(
    root: &Path,
    snapshot: &VaultSnapshot,
    device_cfg: &DeviceConfig,
    manifest: &mut crate::models::SyncManifest,
    rel: &str,
    local_bytes: &[u8],
    rem_bytes: &[u8],
    remote_modified: Option<String>,
    remote_etag: Option<String>,
) -> Result<(), String> {
    let conflict_id = format!("conflict-{}", &sha256_bytes(rel.as_bytes())[..12]);
    let conflict_blob = conflicts_dir(root).join(format!("{}.bin", conflict_id));
    atomic_write(&conflict_blob, rem_bytes)?;

    let (card_id, board_id, title) = lookup_conflict_context(snapshot, rel);
    let conflict_copy_path = build_conflict_copy_rel_path(rel, "WebDAV");
    let item = SyncConflictItem {
        id: conflict_id,
        relative_path: rel.to_string(),
        card_id,
        board_id,
        title,
        local_device: device_cfg.device_name.clone(),
        remote_device: "WebDAV-远端".to_string(),
        local_updated_at: now_iso(),
        remote_updated_at: remote_modified.unwrap_or_else(now_iso),
        remote_etag,
        local_preview: preview_snippet(local_bytes),
        remote_preview: preview_snippet(rem_bytes),
        conflict_copy_path,
    };
    manifest.conflicts.retain(|c| c.relative_path != rel);
    manifest.conflicts.push(item);
    Ok(())
}

/// First-time pull from an existing WebDAV repository using an isolated staging directory.
/// - Never writes a blank `vault.json` first.
/// - Refuses to silently overwrite a non-empty folder's conflicting files or initialize a wrong empty remote.
/// - Validates the pulled vault completely before committing into `<VaultRoot>`.
pub async fn pull_initial_vault_from_webdav(
    root: &Path,
    device_cfg: &DeviceConfig,
) -> Result<SyncRunResult, String> {
    let _op_guard = lock_webdav_op().await;
    if root.join("vault.json").is_file() {
        return Err("目标目录已存在 BentoVault 仓库（vault.json），请直接打开而非覆盖拉取".to_string());
    }

    let cfg = &device_cfg.webdav;
    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let (remote_files, _root_existed, incomplete_listing) =
        list_remote_files_recursive(&client, cfg, &base).await?;

    if incomplete_listing {
        return Err("远端 WebDAV 目录扫描不完整，请稍后重试拉取".to_string());
    }
    if !remote_files.contains_key("vault.json") {
        return Err(
            "远端 WebDAV 目录中未检测到 BentoVault 仓库（缺少 vault.json），请检查远端路径或改用「创建空白仓库」"
                .to_string(),
        );
    }

    let mut sorted_paths: Vec<String> = remote_files.keys().cloned().collect();
    sorted_paths.sort();

    // Refuse to silently overwrite pre-existing user files in a non-empty target folder
    for rel in &sorted_paths {
        let dest = safe_join(root, rel)?;
        if dest.exists() {
            return Err(format!(
                "目标目录中已存在同名文件（{}），为防止覆盖现有数据，请改选空目录再从 WebDAV 拉取",
                rel
            ));
        }
    }

    let staging = root
        .join(".bentovault")
        .join(format!(".pull-staging-{}", std::process::id()));
    let _ = fs::remove_dir_all(&staging);
    ensure_vault_dirs(&staging)?;

    let threshold_bytes = cfg.large_file_threshold_mb.saturating_mul(1024 * 1024);
    let mut manifest = crate::models::SyncManifest {
        version: 1,
        remote_identity: Some(webdav_remote_identity(cfg)),
        last_synced_at: None,
        files: HashMap::new(),
        conflicts: Vec::new(),
    };

    let mut downloaded_rels: Vec<String> = Vec::new();
    let mut remote_only_indexed = 0usize;

    let stage_result: Result<(), String> = async {
        for rel in &sorted_paths {
            let rem = &remote_files[rel];
            let should_defer = rel.starts_with("files/") && rem.size > threshold_bytes;
            if should_defer {
                manifest.files.insert(
                    rel.clone(),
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
                let (bytes, etag) = download_bytes(&client, cfg, &base, rel).await?;
                let stage_dest = safe_join(&staging, rel)?;
                atomic_write(&stage_dest, &bytes)?;
                let meta = fs::metadata(&stage_dest).map_err(|e| e.to_string())?;
                manifest.files.insert(
                    rel.clone(),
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
                downloaded_rels.push(rel.clone());
            }
        }
        // Validate complete vault structure in staging BEFORE touching root
        save_manifest(&staging, &manifest)?;
        load_vault_from_disk(&staging, device_cfg)?;
        Ok(())
    }
    .await;

    if let Err(e) = stage_result {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    ensure_vault_dirs(root)?;
    for rel in &downloaded_rels {
        let stage_src = safe_join(&staging, rel)?;
        let final_dst = safe_join(root, rel)?;
        let bytes = fs::read(&stage_src)
            .map_err(|e| format!("提交暂存拉取文件失败 ({}): {}", rel, e))?;
        atomic_write(&final_dst, &bytes)?;
        if let Ok(meta) = fs::metadata(&final_dst) {
            if let Some(entry) = manifest.files.get_mut(rel) {
                entry.mtime_ms = file_mtime_ms(&meta);
            }
        }
    }

    manifest.last_synced_at = Some(now_iso());
    save_manifest(root, &manifest)?;
    let _ = fs::remove_dir_all(&staging);

    let reloaded = load_vault_from_disk(root, device_cfg)?;
    let status = build_sync_status(cfg, &manifest);

    Ok(SyncRunResult {
        status,
        snapshot: reloaded,
        uploaded: 0,
        downloaded: downloaded_rels.len(),
        deleted_local: 0,
        deleted_remote: 0,
        remote_only_indexed,
    })
}

/// Executes 3-way incremental WebDAV synchronization using `.bentovault/sync-manifest.json`.
pub async fn sync_vault_with_webdav(
    root: &Path,
    snapshot: &VaultSnapshot,
    device_cfg: &DeviceConfig,
) -> Result<SyncRunResult, String> {
    let _op_guard = lock_webdav_op().await;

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

    // Ensure current UI state is flushed cleanly to transparent plaintext files first
    if root.join("vault.json").is_file() || !snapshot.boards.is_empty() {
        save_vault_to_disk(root, snapshot)?;
    }

    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let current_identity = webdav_remote_identity(cfg);

    let local_files = list_syncable_local_files(root)?;
    let (remote_files, _root_existed, incomplete_listing) =
        list_remote_files_recursive(&client, cfg, &base).await?;

    // Handle target switches and conservative v0.1.0 legacy manifest migration:
    // - Different remote_identity -> reset baseline so switching servers NEVER deletes local files
    // - Legacy manifest missing remote_identity -> conservative first-pass re-baseline (no deletions!)
    let mut allow_delete_propagation = !incomplete_listing;
    match manifest.remote_identity.as_deref() {
        Some(prev_id) if prev_id != current_identity => {
            manifest.files.clear();
            manifest.conflicts.clear();
            allow_delete_propagation = false;
        }
        None if !manifest.files.is_empty() => {
            manifest.files.clear();
            allow_delete_propagation = false;
        }
        _ => {}
    }
    manifest.remote_identity = Some(current_identity);

    // Safety guard against broken/unmounted remote WebDAV returning an empty listing
    // for a previously populated same-target repository.
    if remote_files.is_empty() && manifest.files.len() >= 2 {
        return Err(format!(
            "检测到远端 WebDAV 目录为空或已被清空，但本地同步记录包含 {} 个文件。为防止因网盘/挂载异常误删本地仓库，已中止本次同步，请先检查远端服务。",
            manifest.files.len()
        ));
    }

    let mut dir_cache: HashSet<String> = HashSet::new();
    ensure_remote_dir(&client, cfg, &base, "", &mut dir_cache).await?;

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
            // Case 1: New local file (never synced before) -> conditional create (If-None-Match: *)
            (Some((path, size, mtime_ms)), None, None) => {
                let bytes = fs::read(path).map_err(|e| format!("读取本地文件失败 ({}): {}", rel, e))?;
                let sha = sha256_bytes(&bytes);
                match upload_bytes(
                    &client,
                    cfg,
                    &base,
                    &rel,
                    &bytes,
                    &mut dir_cache,
                    PutCondition::IfNoneMatchStar,
                )
                .await?
                {
                    PutOutcome::Uploaded(etag) => {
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
                    PutOutcome::PreconditionFailed => {
                        let (rem_bytes, rem_etag) = download_bytes(&client, cfg, &base, &rel).await?;
                        if sha256_bytes(&rem_bytes) == sha {
                            manifest.files.insert(
                                rel,
                                ManifestEntry {
                                    sha256: sha,
                                    size: *size,
                                    mtime_ms: *mtime_ms,
                                    remote_etag: rem_etag,
                                    remote_modified: None,
                                    synced_at: now_iso(),
                                    remote_only: false,
                                },
                            );
                        } else {
                            record_conflict_entry(
                                root,
                                snapshot,
                                device_cfg,
                                &mut manifest,
                                &rel,
                                &bytes,
                                &rem_bytes,
                                None,
                                rem_etag,
                            )?;
                        }
                    }
                }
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
                if allow_delete_propagation && sha == entry.sha256 {
                    // Unmodified locally -> propagate remote deletion cleanly, checking remove result
                    fs::remove_file(path)
                        .map_err(|e| format!("同步删除本地文件失败 ({}): {}", rel, e))?;
                    manifest.files.remove(&rel);
                    deleted_local += 1;
                } else if !allow_delete_propagation && sha == entry.sha256 {
                    // Incomplete listing or migration pass: keep local file intact without deleting
                    continue;
                } else {
                    // Modified locally -> NEVER delete! Re-upload local edits with If-None-Match: *.
                    match upload_bytes(
                        &client,
                        cfg,
                        &base,
                        &rel,
                        &bytes,
                        &mut dir_cache,
                        PutCondition::IfNoneMatchStar,
                    )
                    .await?
                    {
                        PutOutcome::Uploaded(etag) => {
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
                        PutOutcome::PreconditionFailed => {
                            let (rem_bytes, rem_etag) =
                                download_bytes(&client, cfg, &base, &rel).await?;
                            record_conflict_entry(
                                root,
                                snapshot,
                                device_cfg,
                                &mut manifest,
                                &rel,
                                &bytes,
                                &rem_bytes,
                                None,
                                rem_etag,
                            )?;
                        }
                    }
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
                    // Unmodified remotely -> conditional DELETE with If-Match ETag
                    match delete_remote(&client, cfg, &base, &rel, rem.etag.as_deref()).await? {
                        DeleteOutcome::Deleted => {
                            manifest.files.remove(&rel);
                            deleted_remote += 1;
                        }
                        DeleteOutcome::PreconditionFailed => {
                            // Remote was modified after PROPFIND -> download newer remote copy instead of deleting!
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
                    let cond = match rem.etag.as_deref() {
                        Some(t) => PutCondition::IfMatch(t),
                        None => PutCondition::Unconditional,
                    };
                    match upload_bytes(
                        &client,
                        cfg,
                        &base,
                        &rel,
                        &bytes,
                        &mut dir_cache,
                        cond,
                    )
                    .await?
                    {
                        PutOutcome::Uploaded(etag) => {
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
                        }
                        PutOutcome::PreconditionFailed => {
                            // Another device updated the remote file between PROPFIND and PUT
                            let (rem_bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                            let rem_sha = sha256_bytes(&rem_bytes);
                            if rem_sha == local_sha {
                                manifest.files.insert(
                                    rel,
                                    ManifestEntry {
                                        sha256: local_sha,
                                        size: *size,
                                        mtime_ms: *mtime_ms,
                                        remote_etag: etag,
                                        remote_modified: rem.last_modified.clone(),
                                        synced_at: now_iso(),
                                        remote_only: false,
                                    },
                                );
                            } else {
                                record_conflict_entry(
                                    root,
                                    snapshot,
                                    device_cfg,
                                    &mut manifest,
                                    &rel,
                                    &bytes,
                                    &rem_bytes,
                                    rem.last_modified.clone(),
                                    etag,
                                )?;
                            }
                        }
                    }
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
                    let resolved_etag = etag.or_else(|| rem.etag.clone());
                    if rem_sha == local_sha {
                        manifest.files.insert(
                            rel,
                            ManifestEntry {
                                sha256: local_sha,
                                size: *size,
                                mtime_ms: *mtime_ms,
                                remote_etag: resolved_etag,
                                remote_modified: rem.last_modified.clone(),
                                synced_at: now_iso(),
                                remote_only: false,
                            },
                        );
                    } else {
                        record_conflict_entry(
                            root,
                            snapshot,
                            device_cfg,
                            &mut manifest,
                            &rel,
                            &bytes,
                            &rem_bytes,
                            rem.last_modified.clone(),
                            resolved_etag,
                        )?;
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
    let _op_guard = lock_webdav_op().await;
    let cfg = &device_cfg.webdav;
    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let rel = normalize_rel_path(&file.relative_path)?;
    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
    let dest = safe_join(root, &rel)?;
    atomic_write(&dest, &bytes)?;

    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
    let mut manifest = load_manifest(root);
    manifest.remote_identity = Some(webdav_remote_identity(cfg));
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
    let _op_guard = lock_webdav_op().await;
    let mut manifest = load_manifest(root);
    let Some(pos) = manifest.conflicts.iter().position(|c| c.id == conflict_id) else {
        return Ok(snapshot.clone());
    };
    let conflict = manifest.conflicts[pos].clone();
    let blob_path = conflicts_dir(root).join(format!("{}.bin", conflict.id));
    let remote_bytes = fs::read(&blob_path).ok();

    let mut next_snapshot = snapshot.clone();
    let rel = normalize_rel_path(&conflict.relative_path)?;
    let local_disk_path = safe_join(root, &rel)?;

    match strategy {
        "keep-remote" => {
            let bytes = remote_bytes
                .as_ref()
                .ok_or_else(|| "远端冲突缓存文件已丢失，无法采纳远端版本".to_string())?;
            atomic_write(&local_disk_path, bytes)?;
            let meta = fs::metadata(&local_disk_path)
                .map_err(|e| format!("读取写入后的远端文件失败: {}", e))?;
            manifest.files.insert(
                rel.clone(),
                ManifestEntry {
                    sha256: sha256_bytes(bytes),
                    size: meta.len(),
                    mtime_ms: file_mtime_ms(&meta),
                    remote_etag: conflict.remote_etag.clone(),
                    remote_modified: Some(conflict.remote_updated_at.clone()),
                    synced_at: now_iso(),
                    remote_only: false,
                },
            );
        }
        "keep-both" => {
            let bytes = remote_bytes
                .as_ref()
                .ok_or_else(|| "远端冲突缓存文件已丢失，无法保留双方副本".to_string())?;
            let copy_rel = normalize_rel_path(&conflict.conflict_copy_path)?;
            let copy_disk = safe_join(root, &copy_rel)?;
            atomic_write(&copy_disk, bytes)?;

            let mut registered_in_snapshot = false;
            if let Some(card_id) = &conflict.card_id {
                for card in &mut next_snapshot.cards {
                    match card {
                        BentoCard::Guide { id, data, .. } if id == card_id => {
                            if let Ok(md_text) = String::from_utf8(bytes.clone()) {
                                data.guides.push(GuideItem {
                                    id: format!("guide-conflict-{}", chrono::Utc::now().timestamp_millis()),
                                    title: format!(
                                        "{}（{} 冲突副本）",
                                        conflict.title, conflict.remote_device
                                    ),
                                    file_path: copy_rel.clone(),
                                    summary: format!("保留自 {} 的并发冲突副本", conflict.remote_device),
                                    tags: vec!["冲突副本".to_string(), "WebDAV".to_string()],
                                    markdown: md_text,
                                    updated_at: conflict.remote_updated_at.clone(),
                                    linked_files: Some(Vec::new()),
                                });
                                registered_in_snapshot = true;
                            }
                        }
                        BentoCard::FileVault { id, data, .. } if id == card_id => {
                            let copy_name = Path::new(&copy_rel)
                                .file_name()
                                .and_then(|s| s.to_str())
                                .unwrap_or("conflict-copy")
                                .to_string();
                            let ext = Path::new(&copy_name)
                                .extension()
                                .and_then(|s| s.to_str())
                                .unwrap_or("")
                                .to_ascii_lowercase();
                            let (category, mime) = classify_file_by_ext(&ext);
                            let text_content = if matches!(category, "config" | "csv" | "code" | "text")
                                && bytes.len() <= 5 * 1024 * 1024
                            {
                                String::from_utf8(bytes.clone()).ok()
                            } else {
                                None
                            };
                            data.files.push(VaultFileItem {
                                id: format!("file-conflict-{}", chrono::Utc::now().timestamp_millis()),
                                name: copy_name,
                                relative_path: copy_rel.clone(),
                                extension: ext,
                                category: category.to_string(),
                                mime_type: mime.to_string(),
                                size_bytes: bytes.len() as u64,
                                note: format!("保留自 {} 的并发冲突副本", conflict.remote_device),
                                tags: vec!["冲突副本".to_string(), "WebDAV".to_string()],
                                updated_at: conflict.remote_updated_at.clone(),
                                sync_state: "synced".to_string(),
                                pinned_offline: false,
                                pinned_top: Some(false),
                                open_count: Some(0),
                                last_opened_at: None,
                                text_content,
                                preview_data_url: None,
                                binary_base64: None,
                            });
                            registered_in_snapshot = true;
                        }
                        _ => {}
                    }
                }
            }

            // Update sync baseline for BOTH original path and conflict copy so next sync on the
            // same WebDAV server does NOT trigger a duplicate conflict.
            if device_cfg.webdav.enabled && !device_cfg.webdav.endpoint_url.trim().is_empty() {
                let client = build_http_client(&device_cfg.webdav)?;
                let base = base_vault_url(&device_cfg.webdav)?;
                let mut cache = HashSet::new();

                // 1. Push original local file conditionally against conflict's remote_etag
                if local_disk_path.is_file() {
                    let local_bytes = fs::read(&local_disk_path)
                        .map_err(|e| format!("读取本地冲突文件失败 ({}): {}", rel, e))?;
                    let cond = match conflict.remote_etag.as_deref() {
                        Some(t) => PutCondition::IfMatch(t),
                        None => PutCondition::Unconditional,
                    };
                    match upload_bytes(
                        &client,
                        &device_cfg.webdav,
                        &base,
                        &rel,
                        &local_bytes,
                        &mut cache,
                        cond,
                    )
                    .await?
                    {
                        PutOutcome::Uploaded(etag) => {
                            let meta = fs::metadata(&local_disk_path)
                                .map_err(|e| format!("读取本地文件元信息失败: {}", e))?;
                            manifest.files.insert(
                                rel.clone(),
                                ManifestEntry {
                                    sha256: sha256_bytes(&local_bytes),
                                    size: meta.len(),
                                    mtime_ms: file_mtime_ms(&meta),
                                    remote_etag: etag,
                                    remote_modified: None,
                                    synced_at: now_iso(),
                                    remote_only: false,
                                },
                            );
                        }
                        PutOutcome::PreconditionFailed => {
                            return Err(
                                "处理冲突期间远端文件再次被其他设备修改，请重新同步后再解决此冲突"
                                    .to_string(),
                            );
                        }
                    }
                }

                // 2. Upload newly created conflict copy cleanly
                if let PutOutcome::Uploaded(copy_etag) = upload_bytes(
                    &client,
                    &device_cfg.webdav,
                    &base,
                    &copy_rel,
                    bytes,
                    &mut cache,
                    PutCondition::IfNoneMatchStar,
                )
                .await?
                {
                    if let Ok(meta) = fs::metadata(&copy_disk) {
                        manifest.files.insert(
                            copy_rel.clone(),
                            ManifestEntry {
                                sha256: sha256_bytes(bytes),
                                size: meta.len(),
                                mtime_ms: file_mtime_ms(&meta),
                                remote_etag: copy_etag,
                                remote_modified: None,
                                synced_at: now_iso(),
                                remote_only: false,
                            },
                        );
                    }
                }
            } else {
                // Offline resolution: set baseline to the conflicting remote version so local
                // wins cleanly as a one-sided modification when WebDAV reconnects.
                manifest.files.insert(
                    rel.clone(),
                    ManifestEntry {
                        sha256: sha256_bytes(bytes),
                        size: bytes.len() as u64,
                        mtime_ms: 0,
                        remote_etag: conflict.remote_etag.clone(),
                        remote_modified: Some(conflict.remote_updated_at.clone()),
                        synced_at: now_iso(),
                        remote_only: false,
                    },
                );
            }

            if registered_in_snapshot {
                save_vault_to_disk(root, &next_snapshot)?;
            }
        }
        _ => {
            // keep-local: require local file exists, push conditionally with conflict's remote_etag
            if !local_disk_path.is_file() {
                return Err(format!("本地文件不存在，无法保留本地版本 ({})", rel));
            }
            if device_cfg.webdav.enabled && !device_cfg.webdav.endpoint_url.trim().is_empty() {
                let client = build_http_client(&device_cfg.webdav)?;
                let base = base_vault_url(&device_cfg.webdav)?;
                let bytes = fs::read(&local_disk_path)
                    .map_err(|e| format!("读取本地冲突文件失败 ({}): {}", rel, e))?;
                let mut cache = HashSet::new();
                let cond = match conflict.remote_etag.as_deref() {
                    Some(t) => PutCondition::IfMatch(t),
                    None => PutCondition::Unconditional,
                };
                match upload_bytes(
                    &client,
                    &device_cfg.webdav,
                    &base,
                    &rel,
                    &bytes,
                    &mut cache,
                    cond,
                )
                .await?
                {
                    PutOutcome::Uploaded(etag) => {
                        let meta = fs::metadata(&local_disk_path)
                            .map_err(|e| format!("读取本地文件元信息失败: {}", e))?;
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
                    PutOutcome::PreconditionFailed => {
                        return Err(
                            "处理冲突期间远端文件再次被其他设备修改，请重新同步后再解决此冲突"
                                .to_string(),
                        );
                    }
                }
            } else {
                let rem_bytes = remote_bytes
                    .as_ref()
                    .ok_or_else(|| "离线模式下缺少冲突基线缓存，请先启用 WebDAV 后再保留本地版本".to_string())?;
                manifest.files.insert(
                    rel,
                    ManifestEntry {
                        sha256: sha256_bytes(rem_bytes),
                        size: rem_bytes.len() as u64,
                        mtime_ms: 0,
                        remote_etag: conflict.remote_etag.clone(),
                        remote_modified: Some(conflict.remote_updated_at.clone()),
                        synced_at: now_iso(),
                        remote_only: false,
                    },
                );
            }
        }
    }

    // Only mark conflict resolved and delete cached blob AFTER disk + remote + manifest succeed
    manifest.conflicts.remove(pos);
    save_manifest(root, &manifest)?;
    let _ = fs::remove_file(&blob_path);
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
                    let mut if_match: Option<String> = None;
                    let mut if_none_match_star = false;
                    for line in lines {
                        if let Some((k, v)) = line.split_once(':') {
                            if k.eq_ignore_ascii_case("content-length") {
                                content_len = v.trim().parse().unwrap_or(0);
                            } else if k.eq_ignore_ascii_case("if-match") {
                                if_match = Some(v.trim().trim_matches('"').to_string());
                            } else if k.eq_ignore_ascii_case("if-none-match")
                                && v.trim() == "*"
                            {
                                if_none_match_star = true;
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
                            let mut guard = st.lock().unwrap();
                            let mismatch = (if_none_match_star && guard.files.contains_key(&clean))
                                || if let Some(expected) = &if_match {
                                    guard
                                        .files
                                        .get(&clean)
                                        .map(|(_, cur)| cur != expected)
                                        .unwrap_or(false)
                                } else {
                                    false
                                };
                            if mismatch {
                                (
                                    "HTTP/1.1 412 Precondition Failed",
                                    String::new(),
                                    Vec::new(),
                                )
                            } else {
                                let etag = sha256_bytes(&body)[..12].to_string();
                                guard.files.insert(clean, (body, etag.clone()));
                                (
                                    "HTTP/1.1 201 Created",
                                    format!("ETag: \"{}\"\r\n", etag),
                                    Vec::new(),
                                )
                            }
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
                            let mut guard = st.lock().unwrap();
                            let mismatch = if let Some(expected) = &if_match {
                                guard
                                    .files
                                    .get(&clean)
                                    .map(|(_, cur)| cur != expected)
                                    .unwrap_or(false)
                            } else {
                                false
                            };
                            if mismatch {
                                (
                                    "HTTP/1.1 412 Precondition Failed",
                                    String::new(),
                                    Vec::new(),
                                )
                            } else {
                                guard.files.remove(&clean);
                                ("HTTP/1.1 204 No Content", String::new(), Vec::new())
                            }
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
            ..Default::default()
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

        // 5b. Immediately re-syncing on the SAME WebDAV server after keep-both MUST produce ZERO duplicate conflicts!
        let r_same = sync_vault_with_webdav(dir.path(), &resolved, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r_same.status.conflicts.len(), 0);
        assert_eq!(r_same.status.kind, "synced");

        // 6. Switching WebDAV remote target to a new empty folder NEVER deletes local files!
        let mut new_cfg = device_cfg.clone();
        new_cfg.webdav.remote_base_path = "/BentoVault-NewServer".into();
        let mut new_snap = r_same.snapshot.clone();
        new_snap.webdav = new_cfg.webdav.clone();
        let r5 = sync_vault_with_webdav(dir.path(), &new_snap, &new_cfg)
            .await
            .unwrap();
        assert_eq!(r5.deleted_local, 0);
        assert!(r5.uploaded >= 3);
        assert!(dir.path().join("guides/sync.md").is_file());
        assert!(dir.path().join("vault.json").is_file());

        // 6b. Legacy v0.1.0 manifest (remote_identity = None) pointing at a different populated remote MUST NOT delete local files!
        let mut legacy_manifest = load_manifest(dir.path());
        legacy_manifest.remote_identity = None;
        save_manifest(dir.path(), &legacy_manifest).unwrap();
        remote_state
            .lock()
            .unwrap()
            .files
            .insert("/dav/BentoVault-Other/vault.json".into(), (b"{}".to_vec(), "other-etag".into()));
        let mut other_cfg = device_cfg.clone();
        other_cfg.webdav.remote_base_path = "/BentoVault-Other".into();
        let mut other_snap = r5.snapshot.clone();
        other_snap.webdav = other_cfg.webdav.clone();
        let r_legacy = sync_vault_with_webdav(dir.path(), &other_snap, &other_cfg)
            .await
            .unwrap();
        assert_eq!(r_legacy.deleted_local, 0);
        assert!(dir.path().join("guides/sync.md").is_file());

        // 7. Initial pull on a brand-new device downloads populated remote vault with ZERO false conflicts!
        let dev2_dir = tempdir().unwrap();
        let mut dev2_cfg = new_cfg.clone();
        dev2_cfg.vault_root_path = Some(dev2_dir.path().to_string_lossy().into_owned());
        dev2_cfg.device_name = "Device-2".into();
        let pulled = pull_initial_vault_from_webdav(dev2_dir.path(), &dev2_cfg)
            .await
            .unwrap();
        assert_eq!(pulled.status.conflicts.len(), 0);
        assert_eq!(pulled.snapshot.vault_name, "SyncTest");
        assert_eq!(
            fs::read_to_string(dev2_dir.path().join("guides/sync.md")).unwrap(),
            "local-v2"
        );

        // 7b. Initial pull from an empty remote path MUST fail explicitly instead of writing blank data!
        let empty_pull_dir = tempdir().unwrap();
        let mut empty_remote_cfg = new_cfg.clone();
        empty_remote_cfg.webdav.remote_base_path = "/DoesNotExist".into();
        assert!(pull_initial_vault_from_webdav(empty_pull_dir.path(), &empty_remote_cfg)
            .await
            .is_err());

        // 7c. Initial pull into a non-empty folder with conflicting file MUST abort without overwriting!
        let clash_dir = tempdir().unwrap();
        fs::create_dir_all(clash_dir.path().join("guides")).unwrap();
        fs::write(clash_dir.path().join("guides/sync.md"), "precious-local").unwrap();
        assert!(pull_initial_vault_from_webdav(clash_dir.path(), &dev2_cfg)
            .await
            .is_err());
        assert_eq!(
            fs::read_to_string(clash_dir.path().join("guides/sync.md")).unwrap(),
            "precious-local"
        );
    }

    #[tokio::test]
    async fn file_vault_keep_both_persists_and_keep_local_propagates_upload_error() {
        let (endpoint, remote_state) = spawn_mock_webdav().await;
        let dir = tempdir().unwrap();

        let webdav = WebDavConfig {
            enabled: true,
            endpoint_url: endpoint,
            remote_base_path: "/VaultConflict".into(),
            username: "tester".into(),
            password: "secret".into(),
            auto_sync_on_open: true,
            auto_push_on_edit: true,
            allow_self_signed_tls: false,
            large_file_threshold_mb: 100,
        };
        let device_cfg = DeviceConfig {
            vault_root_path: Some(dir.path().to_string_lossy().into_owned()),
            device_name: "Win-A".into(),
            webdav: webdav.clone(),
            ..Default::default()
        };
        let snap = VaultSnapshot {
            version: 1,
            vault_name: "ConflictTest".into(),
            vault_root_path: dir.path().to_string_lossy().into_owned(),
            theme: "light".into(),
            active_board_id: "b1".into(),
            boards: vec![Board {
                id: "b1".into(),
                name: "参数".into(),
                icon: "Cpu".into(),
                description: None,
                order: 0,
                created_at: now_iso(),
                updated_at: now_iso(),
            }],
            cards: vec![BentoCard::FileVault {
                id: "cf".into(),
                board_id: "b1".into(),
                title: "核心参数".into(),
                subtitle: None,
                icon: "FolderKanban".into(),
                accent: "sky".into(),
                tags: vec![],
                created_at: now_iso(),
                updated_at: now_iso(),
                desktop_layout: DesktopGridRect { x: 0, y: 0, w: 6, h: 3 },
                mobile_layout: MobileGridItem {
                    order: 0,
                    col_span: 2,
                    height: "regular".into(),
                },
                data: FileVaultCardData {
                    folder_path: "files/params".into(),
                    sort_mode: Some("frequent".into()),
                    files: vec![VaultFileItem {
                        id: "f1".into(),
                        name: "pid.yaml".into(),
                        relative_path: "files/params/pid.yaml".into(),
                        extension: "yaml".into(),
                        category: "config".into(),
                        mime_type: "application/x-yaml".into(),
                        size_bytes: 6,
                        note: "PID".into(),
                        tags: vec![],
                        updated_at: now_iso(),
                        sync_state: "synced".into(),
                        pinned_offline: true,
                        pinned_top: Some(false),
                        open_count: Some(0),
                        last_opened_at: None,
                        text_content: Some("kp: 1\n".into()),
                        preview_data_url: None,
                        binary_base64: None,
                    }],
                },
            }],
            webdav: webdav.clone(),
            sync_status: SyncStatus::default(),
        };

        let r1 = sync_vault_with_webdav(dir.path(), &snap, &device_cfg)
            .await
            .unwrap();

        // Trigger conflict on files/params/pid.yaml
        let mut edited = r1.snapshot.clone();
        if let BentoCard::FileVault { data, .. } = &mut edited.cards[0] {
            data.files[0].text_content = Some("kp: 2-local\n".into());
        }
        remote_state.lock().unwrap().files.insert(
            "/dav/VaultConflict/files/params/pid.yaml".into(),
            (b"kp: 3-remote\n".to_vec(), "etag-rem-3".into()),
        );
        let r2 = sync_vault_with_webdav(dir.path(), &edited, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r2.status.conflicts.len(), 1);
        let cid = r2.status.conflicts[0].id.clone();

        // 1. keep-local with unreachable server MUST fail and keep conflict intact for retry
        let mut broken_cfg = device_cfg.clone();
        broken_cfg.webdav.endpoint_url = "http://127.0.0.1:1/dav".into();
        let err = resolve_conflict_on_disk(dir.path(), &r2.snapshot, &broken_cfg, &cid, "keep-local")
            .await;
        assert!(err.is_err());
        assert_eq!(load_manifest(dir.path()).conflicts.len(), 1);

        // 2. keep-both registers FileVault conflict copy AND survives subsequent save + reload + SAME-SERVER re-sync!
        let resolved =
            resolve_conflict_on_disk(dir.path(), &r2.snapshot, &device_cfg, &cid, "keep-both")
                .await
                .unwrap();
        save_vault_to_disk(dir.path(), &resolved).unwrap();
        let reloaded = load_vault_from_disk(dir.path(), &device_cfg).unwrap();
        if let BentoCard::FileVault { data, .. } = &reloaded.cards[0] {
            assert_eq!(data.files.len(), 2);
            assert_eq!(data.files[0].text_content.as_deref(), Some("kp: 2-local\n"));
            assert_eq!(data.files[1].text_content.as_deref(), Some("kp: 3-remote\n"));
            assert!(dir.path().join(&data.files[1].relative_path).is_file());
        } else {
            panic!("expected FileVault card");
        }
        let r3_same = sync_vault_with_webdav(dir.path(), &reloaded, &device_cfg)
            .await
            .unwrap();
        assert_eq!(r3_same.status.conflicts.len(), 0);
        assert_eq!(r3_same.status.kind, "synced");
    }
}
