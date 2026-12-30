use crate::models::{
    BentoCard, DeviceConfig, GuideItem, ManifestEntry, SyncConflictItem, SyncRunResult,
    VaultFileItem, VaultSnapshot, WebDavConfig, WebDavTestResult,
};
use crate::storage::{
    acquire_vault_writer, atomic_write, build_sync_status, classify_file_by_ext, commit_staged_vault_pull, conflicts_dir,
    ensure_vault_dirs, file_mtime_ms, list_syncable_local_files, load_manifest,
    load_vault_from_disk, load_vault_from_disk_readonly, normalize_rel_path, now_iso, safe_join,
    save_manifest, save_vault_to_disk, sha256_bytes, verify_vault_completeness_on_disk, write_new_file,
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

fn decoded_path_from_href(href: &str) -> Result<String, String> {
    let path_part = if let Ok(parsed) = Url::parse(href.trim()) {
        parsed.path().to_string()
    } else {
        href.trim().split('?').next().unwrap_or("").to_string()
    };
    if !path_part.starts_with('/') {
        return Err(format!("无法确认 WebDAV 条目路径 {}", href));
    }
    let raw = path_part.as_bytes();
    for (i, byte) in raw.iter().enumerate() {
        if *byte == b'%' && !(raw.get(i + 1).is_some_and(u8::is_ascii_hexdigit)
            && raw.get(i + 2).is_some_and(u8::is_ascii_hexdigit)) {
            return Err(format!("无效的 WebDAV 路径编码 {}", href));
        }
    }
    percent_decode_str(&path_part).decode_utf8()
        .map(|s| s.into_owned())
        .map_err(|_| format!("WebDAV 目录路径编码无效 {}", href))
}

fn status_code(line: &str) -> Result<u16, String> {
    let mut parts = line.split_whitespace();
    if !matches!(parts.next(), Some("HTTP/1.0" | "HTTP/1.1" | "HTTP/2" | "HTTP/2.0" | "HTTP/3" | "HTTP/3.0")) {
        return Err(format!("无效 WebDAV 状态 {}", line));
    }
    parts.next().filter(|s| s.len() == 3 && s.bytes().all(|b| b.is_ascii_digit())).and_then(|s| s.parse().ok()).ok_or_else(|| format!("无效 WebDAV 状态 {}", line))
}

#[derive(Debug, Clone)]
pub struct PropfindParseResult {
    pub entries: Vec<RemoteEntry>,
    /// True ONLY when every response (including the queried directory's self-entry) carried an
    /// explicit 2xx status. When false, callers MUST treat the listing as incomplete and disable
    /// deletion propagation and manifest pruning (P0-E).
    pub verified_complete: bool,
}

/// Namespace-agnostic WebDAV PROPFIND XML response parser.
/// Strictly requires a `<multistatus>` document, rejects bare `<response>` blocks without any
/// `<propstat>` or `<status>`, rejects non-2xx response-level or error propstat statuses
/// (e.g. HTTP 207 carrying 403/500), and marks `verified_complete = false` if any response lacked
/// an explicit 2xx status so ambiguous listings can NEVER trigger deletion propagation.
pub fn parse_propfind_xml(
    xml: &str,
    base_url_path_decoded: &str,
    expected_dir_rel: &str,
) -> Result<PropfindParseResult, String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);

    let base_norm = base_url_path_decoded.trim_matches('/');
    let expected_norm = expected_dir_rel.trim_matches('/');
    let mut buf = Vec::new();
    let mut entries = Vec::new();

    let mut elements = Vec::<String>::new();
    let mut saw_multistatus = false;
    let mut closed_multistatus = false;
    let mut seen_paths = HashSet::new();
    let mut href_count = 0usize;
    let mut saw_self_entry = false;
    let mut saw_child_under_expected = false;
    let mut all_responses_verified_ok = true;
    let mut self_entry_verified_ok = false;
    let mut response_count = 0usize;
    let mut in_response = false;
    let mut in_propstat = false;
    let mut in_resourcetype = false;
    let mut current_tag = String::new();

    let mut href = String::new();
    let mut resp_status = String::new();
    let mut propstat_status = String::new();
    let mut propstat_count = 0usize;
    let mut propstat_status_count = 0usize;
    let mut propstat_ok_count = 0usize;
    let mut is_dir = false;
    let mut etag: Option<String> = None;
    let mut size: u64 = 0;
    let mut last_modified: Option<String> = None;

    loop {
        let event = match reader.read_event_into(&mut buf) {
            Ok(Event::CData(e)) => {
                let decoded = e.decode().map_err(|e| format!("WebDAV CDATA 编码无效: {}", e))?;
                Ok(Event::Text(quick_xml::events::BytesText::new(&decoded).into_owned()))
            }
            other => other,
        };
        match event {
            Ok(Event::Start(e)) => {
                let name = local_name(e.name().as_ref());
                let parent = elements.last().map(String::as_str);
                if (parent.is_none() && name != "multistatus")
                    || (name == "multistatus" && parent.is_some())
                    || (name == "response" && parent != Some("multistatus"))
                    || (matches!(name.as_str(), "propstat" | "href") && parent != Some("response"))
                    || (name == "status" && !matches!(parent, Some("response" | "propstat")))
                    || matches!(parent, Some("href" | "status"))
                    || (name == "status" && if in_propstat { !propstat_status.is_empty() } else { !resp_status.is_empty() }) {
                    return Err("WebDAV 目录响应元素嵌套或状态无效".into());
                }
                elements.push(name.clone());
                if name == "multistatus" {
                    if saw_multistatus { return Err("WebDAV 目录响应存在重复根元素".into()); }
                    saw_multistatus = true;
                } else if name == "response" {
                    if !saw_multistatus || closed_multistatus || in_response {
                        return Err("WebDAV 目录响应结构无效".into());
                    }
                    href_count = 0;
                    response_count += 1;
                    in_response = true;
                    in_propstat = false;
                    in_resourcetype = false;
                    href.clear();
                    resp_status.clear();
                    propstat_status.clear();
                    propstat_count = 0;
                    propstat_status_count = 0;
                    propstat_ok_count = 0;
                    is_dir = false;
                    etag = None;
                    size = 0;
                    last_modified = None;
                } else if in_response {
                    if name == "href" {
                        href_count += 1;
                    } else if name == "propstat" {
                        in_propstat = true;
                        propstat_count += 1;
                        propstat_status.clear();
                    } else if name == "resourcetype" {
                        in_resourcetype = true;
                    } else if in_resourcetype && name == "collection" {
                        is_dir = true;
                    }
                    current_tag = name;
                }
            }
            Ok(Event::Empty(e)) => {
                let name = local_name(e.name().as_ref());
                if elements.is_empty() || matches!(elements.last().map(String::as_str), Some("href" | "status"))
                    || matches!(name.as_str(), "response" | "multistatus" | "href" | "propstat" | "status") {
                    return Err(format!("WebDAV 目录响应缺少 {} 内容", name));
                } else if in_response && in_resourcetype && name == "collection" {
                    is_dir = true;
                }
            }
            Ok(Event::Text(e)) => {
                if !in_response {
                    continue;
                }
                let text = e.unescape().map_err(|e| format!("无法解码 WebDAV 响应: {}", e))?;
                match current_tag.as_str() {
                    "href" => href.push_str(&text),
                    "status" if !in_propstat => resp_status.push_str(&text),
                    "status" if in_propstat => propstat_status.push_str(&text),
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
                elements.pop();
                if name == "multistatus" {
                    closed_multistatus = true;
                } else if name == "resourcetype" {
                    in_resourcetype = false;
                } else if name == "propstat" {
                    in_propstat = false;
                    let ps = propstat_status.trim();
                    if !ps.is_empty() {
                        propstat_status_count += 1;
                        let code = status_code(ps)?;
                        if (200..300).contains(&code) {
                            propstat_ok_count += 1;
                        } else if code != 404 {
                            return Err(format!(
                                "WebDAV 属性响应包含错误状态（{}）: {}",
                                href, ps
                            ));
                        }
                    }
                    propstat_status.clear();
                } else if name == "response" && in_response {
                    in_response = false;
                    let st_trimmed = resp_status.trim();
                    if !st_trimmed.is_empty() && !(200..300).contains(&status_code(st_trimmed)?) {
                        return Err(format!(
                            "WebDAV 目录响应包含错误状态（{}）: {}",
                            href, st_trimmed
                        ));
                    }
                    if propstat_count == 0 && st_trimmed.is_empty() {
                        return Err(format!(
                            "WebDAV 目录响应缺少有效状态与属性（{}），已中止以防误判为空目录",
                            href
                        ));
                    }
                    if propstat_status_count > 0 && propstat_ok_count == 0 {
                        return Err(format!(
                            "WebDAV 目录条目缺少成功的属性响应（{}）",
                            href
                        ));
                    }
                    let response_verified_ok =
                        (!st_trimmed.is_empty() || propstat_ok_count > 0) && propstat_status_count == propstat_count;
                    if !response_verified_ok {
                        all_responses_verified_ok = false;
                    }
                    if href_count != 1 || href.trim().is_empty() {
                        return Err("WebDAV 条目缺少唯一有效路径，已停止同步".into());
                    }
                    {
                        let decoded = decoded_path_from_href(&href)?;
                        let trimmed = decoded.trim_matches('/');
                        let matched_rel: Option<String> = if base_norm.is_empty() {
                            Some(trimmed.to_string())
                        } else if trimmed == base_norm {
                            Some(String::new())
                        } else {
                            trimmed
                                .strip_prefix(&format!("{}/", base_norm))
                                .map(|rest| rest.to_string())
                        };
                        {
                            let rel = matched_rel.ok_or_else(|| format!("WebDAV 返回了仓库外的条目 {}", href))?;
                            if !seen_paths.insert(rel.clone()) ||
                                (!rel.is_empty() && normalize_rel_path(&rel)? != rel) ||
                                (!expected_norm.is_empty() && rel != expected_norm &&
                                 !rel.starts_with(&format!("{}/", expected_norm))) {
                                return Err(format!("WebDAV 返回了重复或不匹配的路径 {}", href));
                            }
                            if rel == expected_norm {
                                saw_self_entry = true;
                                if response_verified_ok {
                                    self_entry_verified_ok = true;
                                }
                            } else if expected_norm.is_empty() {
                                if !rel.is_empty() {
                                    saw_child_under_expected = true;
                                }
                            } else if rel.starts_with(&format!("{}/", expected_norm)) {
                                saw_child_under_expected = true;
                            }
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
                }
                current_tag.clear();
            }
            Ok(Event::Eof) => break,
            Err(err) => return Err(format!("解析 WebDAV PROPFIND XML 失败: {}", err)),
            _ => {}
        }
        buf.clear();
    }

    if !saw_multistatus || !closed_multistatus || in_response || in_propstat || response_count == 0 || (!saw_self_entry && !saw_child_under_expected) {
        return Err(format!(
            "WebDAV 服务器未返回针对目录「{}」的有效 207 Multi-Status 列举结果",
            if expected_norm.is_empty() { "/" } else { expected_norm }
        ));
    }

    let verified_complete = all_responses_verified_ok && self_entry_verified_ok;
    Ok(PropfindParseResult {
        entries,
        verified_complete,
    })
}

async fn propfind_depth_one(
    client: &Client,
    cfg: &WebDavConfig,
    dir_url: &Url,
    base_path_decoded: &str,
    expected_dir_rel: &str,
) -> Result<(StatusCode, Vec<RemoteEntry>, bool), String> {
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
        return Ok((status, Vec::new(), false));
    }
    if status != StatusCode::MULTI_STATUS {
        return Err(format!(
            "WebDAV PROPFIND 期望 207 Multi-Status，实际返回 {}（请检查反代或网关是否拦截了 WebDAV 请求）",
            status
        ));
    }
    let xml = resp.text().await.map_err(|e| e.to_string())?;
    let parsed = parse_propfind_xml(&xml, base_path_decoded, expected_dir_rel)?;
    Ok((status, parsed.entries, parsed.verified_complete))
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
        let (status, entries, verified_complete) =
            propfind_depth_one(client, cfg, &dir_url, &base_path_decoded, &dir_rel).await?;
        if status == StatusCode::NOT_FOUND {
            if dir_rel.is_empty() {
                root_existed = false;
            } else {
                // An enumerated subdirectory vanished / returned 404 mid-scan -> do NOT propagate deletions
                incomplete_listing = true;
            }
            continue;
        }
        if !verified_complete {
            // Directory response lacked explicit 2xx status -> keep files safe, disable deletion propagation
            incomplete_listing = true;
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

    match propfind_depth_one(&client, cfg, &base, &base_path_decoded, "").await {
        Ok((StatusCode::NOT_FOUND, _, _)) => {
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
            match propfind_depth_one(&client, cfg, &endpoint, &ep_decoded, "").await {
                Ok((st, _, _)) if st.is_success() || st == StatusCode::MULTI_STATUS => {
                    WebDavTestResult {
                        ok: true,
                        status_code: Some(st.as_u16()),
                        message: "WebDAV 连接成功（远端仓库目录尚不存在，首次同步将自动创建）"
                            .to_string(),
                        remote_has_vault: false,
                    }
                }
                Ok((st, _, _)) => WebDavTestResult {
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
        Ok((st, entries, _)) => {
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
    IfNoneMatchStar,
    IfMatch(&'a str),
    IfUnmodifiedSince(&'a str),
}

enum PutOutcome {
    Uploaded(Option<String>),
    PreconditionFailed,
}

enum DeleteOutcome {
    Deleted,
    PreconditionFailed,
}

fn protected_replace<'a>(etag: Option<&'a str>, modified: Option<&'a str>) -> Result<PutCondition<'a>, String> {
    if let Some(tag) = etag.filter(|t| strong_if_match_header(t).is_some()) {
        return Ok(PutCondition::IfMatch(tag));
    }
    if let Some(date) = modified.map(str::trim).filter(|s| {
        s.ends_with(" GMT") && chrono::DateTime::parse_from_rfc2822(s).is_ok()
    }) {
        return Ok(PutCondition::IfUnmodifiedSince(date));
    }
    Err("服务器未提供强 ETag 或有效 Last-Modified，已拒绝无条件覆盖。请保留副本或改用支持条件写入的服务。".into())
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
        PutCondition::IfNoneMatchStar => {
            req = req.header("If-None-Match", "*");
        }
        PutCondition::IfMatch(etag) => {
            let hdr = strong_if_match_header(etag).ok_or("缺少强 ETag，已拒绝无条件覆盖")?;
            req = req.header("If-Match", hdr);
        }
        PutCondition::IfUnmodifiedSince(http_date) => {
            req = req.header("If-Unmodified-Since", http_date);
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
    if resp.status() != StatusCode::OK {
        return Err(format!("WebDAV 未返回完整文件，已取消下载（{}）", resp.status()));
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
    let hdr = expected_etag.and_then(strong_if_match_header).ok_or("缺少强 ETag，已拒绝无条件删除")?;
    req = req.header("If-Match", hdr);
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

// Bind the UI choice to both versions that were actually shown. A newer
// conflict for the same path must not reuse a stale dialog or its cache file.
fn conflict_version_id(rel: &str, local: &[u8], remote: &[u8]) -> String {
    let versions = format!("{}:{}:{}", rel, sha256_bytes(local), sha256_bytes(remote));
    format!("conflict-{}", &sha256_bytes(versions.as_bytes())[..32])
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
    let conflict_id = conflict_version_id(rel, local_bytes, rem_bytes);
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
        pending_remote_deletes: HashMap::new(),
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
        // Strictly validate complete vault structure AND referenced files in staging BEFORE touching root
        save_manifest(&staging, &manifest)?;
        verify_vault_completeness_on_disk(&staging)?;
        load_vault_from_disk_readonly(&staging, device_cfg)?;
        Ok(())
    }
    .await;

    if let Err(e) = stage_result {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }

    // Transactionally commit staged files + sync-manifest.json (exclusive create_new, vault.json written last, rollback on error)
    if let Err(e) = commit_staged_vault_pull(&staging, root, &downloaded_rels, &mut manifest) {
        let _ = fs::remove_dir_all(&staging);
        return Err(e);
    }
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

/// Never hold the cross-process writer lock over a network round trip. Check the
/// version that was read before GET, then commit under the same lock as the Agent.
fn commit_download(root: &Path, dest: &Path, expected: Option<&[u8]>, bytes: &[u8]) -> Result<(), String> {
    let rel = dest.strip_prefix(root).map_err(|e| e.to_string())?;
    validate_protocol_payload(rel, bytes)?;
    let _writer = acquire_vault_writer(root)?;
    if let Some(previous) = expected {
        if fs::read(dest).map_err(|e| e.to_string())? != previous {
            return Err(format!("下载期间本地文件已被修改，请重新同步 {}", dest.display()));
        }
        atomic_write(dest, bytes)
    } else {
        write_new_file(dest, bytes)
    }
}

// Validate protocol JSON before replacing a working local copy. User files
// under files/ may be arbitrary binary payloads, including broken JSON drafts.
fn validate_protocol_payload(rel: &Path, bytes: &[u8]) -> Result<(), String> {
    use crate::models::{BoardDiskFile, TableDiskFile, VaultMetaDisk};
    let json = rel.extension().and_then(|ext| ext.to_str()) == Some("json");
    let result = if rel == Path::new("vault.json") {
        serde_json::from_slice::<VaultMetaDisk>(bytes).map(|_| ())
    } else if json && rel.starts_with("boards") {
        serde_json::from_slice::<BoardDiskFile>(bytes).map(|_| ())
    } else if json && rel.starts_with("tables") {
        serde_json::from_slice::<TableDiskFile>(bytes).map(|_| ())
    } else {
        return Ok(());
    };
    result.map_err(|e| format!("远端仓库文件损坏，已停止覆盖 {}: {}", rel.display(), e))
}

/// Executes 3-way incremental WebDAV synchronization using `.bentovault/sync-manifest.json`.
pub async fn sync_vault_with_webdav(
    root: &Path,
    snapshot: &VaultSnapshot,
    device_cfg: &DeviceConfig,
) -> Result<SyncRunResult, String> {
    let _op_guard = lock_webdav_op().await;

    let cfg = &device_cfg.webdav;
    if !cfg.enabled || cfg.endpoint_url.trim().is_empty() {
        let manifest = load_manifest(root);
        let status = build_sync_status(cfg, &manifest);
        let reloaded = load_vault_from_disk_readonly(root, device_cfg).unwrap_or_else(|_| snapshot.clone());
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
    let mut manifest = load_manifest(root);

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
    if manifest.remote_identity.as_deref() != Some(current_identity.as_str()) {
        manifest.pending_remote_deletes.clear();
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

    // A partial but well-formed PROPFIND can still omit existing objects.
    // Confirm absence on the object URL before applying any deletions.
    if allow_delete_propagation {
        if manifest.files.contains_key("vault.json") && !remote_files.contains_key("vault.json") {
            return Err("远端仓库缺少 vault.json，已暂停同步以保护本地数据".into());
        }
        for rel in manifest.files.keys().filter(|rel| !remote_files.contains_key(*rel)) {
            let url = join_remote_url(&base, rel, false)?;
            let response = apply_auth(client.get(url).header("Range", "bytes=0-0"), cfg)
                .send().await.map_err(friendly_net_error)?;
            if response.status() != StatusCode::NOT_FOUND {
                return Err(format!("远端目录与文件状态不一致，已取消同步以防误删 {}", rel));
            }
        }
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

    let mut checked_pending_deletes = false;
    for rel in sorted_paths {
        // Board paths sort before file paths. A pulled or externally restored
        // board can reference a previously deleted cloud file again.
        if !checked_pending_deletes && rel.starts_with("files/")
            && !manifest.pending_remote_deletes.is_empty()
        {
            let referenced = crate::storage::registered_file_paths(root)?;
            manifest.pending_remote_deletes.retain(|path, _| !referenced.contains(path));
            checked_pending_deletes = true;
        }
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
                    commit_download(root, &dest, None, &bytes)?;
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
                    let _writer = acquire_vault_writer(root)?;
                    if fs::read(path).map_err(|e| e.to_string())? != bytes {
                        return Err(format!("删除前本地文件已变化，请重新同步 {}", rel));
                    }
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
                    if allow_delete_propagation
                        && !manifest.conflicts.iter().any(|c| c.relative_path.starts_with("boards/"))
                    {
                        if let Some(tag) = manifest.pending_remote_deletes.remove(&rel) {
                            // Never treat an uncached file, changed ETag or a partial
                            // listing as permission to delete a remote object.
                            if rel.starts_with("files/")
                                && entry.remote_etag.as_ref() == Some(&tag)
                                && rem.etag.as_ref() == Some(&tag)
                                && strong_if_match_header(&tag).is_some()
                                && matches!(
                                    delete_remote(&client, cfg, &base, &rel, Some(&tag)).await?,
                                    DeleteOutcome::Deleted
                                )
                            {
                                manifest.files.remove(&rel);
                                deleted_remote += 1;
                                continue;
                            }
                        }
                    }
                    // Stay remote-only unless user pinned it offline
                    if pinned_offline.contains(&rel) {
                        let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                        let dest = safe_join(root, &rel)?;
                        commit_download(root, &dest, None, &bytes)?;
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
                } else if allow_delete_propagation && !is_remote_changed(rem, &entry) {
                    // Conservative policy (P1-4): NEVER issue an automatic unconditional DELETE when
                    // the WebDAV server lacks a strong ETag (prevents race-window deletion of another
                    // device's concurrent edit). Only propagate automatic deletion with strong If-Match!
                    let strong_etag = rem
                        .etag
                        .as_deref()
                        .and_then(|t| strong_if_match_header(t).map(|_| t));
                    if let Some(tag) = strong_etag {
                        match delete_remote(&client, cfg, &base, &rel, Some(tag)).await? {
                            DeleteOutcome::Deleted => {
                                manifest.files.remove(&rel);
                                deleted_remote += 1;
                            }
                            DeleteOutcome::PreconditionFailed => {
                                // Remote was modified after PROPFIND -> download newer remote copy instead of deleting!
                                let (bytes, etag) =
                                    download_bytes(&client, cfg, &base, &rel).await?;
                                let dest = safe_join(root, &rel)?;
                                commit_download(root, &dest, None, &bytes)?;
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
                        // Server lacks strong ETag: refuse automatic unconditional remote DELETE;
                        // check if remote diverged and pull if changed, otherwise leave remote intact.
                        let (live_bytes, live_etag) =
                            download_bytes(&client, cfg, &base, &rel).await?;
                        if sha256_bytes(&live_bytes) != entry.sha256 {
                            let dest = safe_join(root, &rel)?;
                            commit_download(root, &dest, None, &live_bytes)?;
                            let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
                            manifest.files.insert(
                                rel,
                                ManifestEntry {
                                    sha256: sha256_bytes(&live_bytes),
                                    size: meta.len(),
                                    mtime_ms: file_mtime_ms(&meta),
                                    remote_etag: live_etag.or_else(|| rem.etag.clone()),
                                    remote_modified: rem.last_modified.clone(),
                                    synced_at: now_iso(),
                                    remote_only: false,
                                },
                            );
                            downloaded += 1;
                        }
                    }
                } else {
                    // Incomplete listings and missing validators do not prove a
                    // remote edit. Don't restore an unchanged locally deleted file.
                    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
                    if sha256_bytes(&bytes) == entry.sha256 {
                        continue;
                    }
                    let dest = safe_join(root, &rel)?;
                    commit_download(root, &dest, None, &bytes)?;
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

            // Case 5: Missing on both sides -> prune stale manifest entry ONLY when listing is complete
            (None, None, Some(_)) => {
                if allow_delete_propagation {
                    manifest.files.remove(&rel);
                }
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
                    let strong_etag = rem
                        .etag
                        .as_deref()
                        .and_then(|t| strong_if_match_header(t).map(|_| t));
                    // If server lacks a strong ETag (weak or missing), verify live remote SHA-256
                    // matches our baseline before issuing a conditional PUT.
                    if strong_etag.is_none() {
                        if let Some(entry) = &prev_opt {
                            let (live_rem, live_etag) =
                                download_bytes(&client, cfg, &base, &rel).await?;
                            let live_sha = sha256_bytes(&live_rem);
                            if live_sha == local_sha {
                                manifest.files.insert(
                                    rel,
                                    ManifestEntry {
                                        sha256: local_sha,
                                        size: *size,
                                        mtime_ms: *mtime_ms,
                                        remote_etag: live_etag.or_else(|| rem.etag.clone()),
                                        remote_modified: rem.last_modified.clone(),
                                        synced_at: now_iso(),
                                        remote_only: false,
                                    },
                                );
                                continue;
                            } else if live_sha != entry.sha256 {
                                record_conflict_entry(
                                    root,
                                    snapshot,
                                    device_cfg,
                                    &mut manifest,
                                    &rel,
                                    &bytes,
                                    &live_rem,
                                    rem.last_modified.clone(),
                                    live_etag.or_else(|| rem.etag.clone()),
                                )?;
                                continue;
                            }
                        }
                    }
                    let cond = protected_replace(strong_etag, rem.last_modified.as_deref())?;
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
                    commit_download(root, &dest, Some(&bytes), &rem_bytes)?;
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

    manifest.pending_remote_deletes.retain(|rel, tag| {
        manifest.files.get(rel).is_some_and(|entry| {
            entry.remote_only && entry.remote_etag.as_ref() == Some(tag)
        })
    });
    manifest.last_synced_at = Some(now_iso());
    save_manifest(root, &manifest)?;

    let reloaded = if root.join("vault.json").is_file() {
        // Read-only load: frontend explicitly acknowledges ONLY when it applies a pulled snapshot (P0-B)
        load_vault_from_disk_readonly(root, device_cfg)?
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

fn require_current_remote(cfg: &WebDavConfig, manifest: &crate::models::SyncManifest) -> Result<(), String> {
    if manifest.remote_identity.as_deref() != Some(webdav_remote_identity(cfg).as_str()) {
        return Err("WebDAV 目标已变化或缺少同步基线，请先执行完整同步".into());
    }
    Ok(())
}

/// On-demand download of a `remote-only` large file from WebDAV into `<VaultRoot>/<relativePath>`.
pub async fn download_single_remote_file(
    root: &Path,
    device_cfg: &DeviceConfig,
    file: &VaultFileItem,
) -> Result<VaultFileItem, String> {
    let _op_guard = lock_webdav_op().await;
    let cfg = &device_cfg.webdav;
    if !cfg.enabled || cfg.endpoint_url.trim().is_empty() {
        return Err("WebDAV 已暂停，请启用并完成同步后再下载".into());
    }
    let mut manifest = load_manifest(root);
    require_current_remote(cfg, &manifest)?;
    let rel = normalize_rel_path(&file.relative_path)?;
    if !rel.starts_with("files/") || !manifest.files.get(&rel).is_some_and(|entry| entry.remote_only) {
        return Err("文件没有当前服务器的云端索引，请重新同步".into());
    }
    let client = build_http_client(cfg)?;
    let base = base_vault_url(cfg)?;
    let (bytes, etag) = download_bytes(&client, cfg, &base, &rel).await?;
    let dest = safe_join(root, &rel)?;
    commit_download(root, &dest, None, &bytes)?;

    let meta = fs::metadata(&dest).map_err(|e| e.to_string())?;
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
        return Err("该冲突已更新或已处理，请刷新仓库".into());
    };
    require_current_remote(&device_cfg.webdav, &manifest)?;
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
            validate_protocol_payload(Path::new(&rel), bytes)?;
            let _writer = acquire_vault_writer(root)?;
            let current = fs::read(&local_disk_path).map_err(|e| e.to_string())?;
            if conflict_version_id(&rel, &current, bytes) != conflict.id {
                return Err("本地文件或冲突副本已变化，请重新同步并核对后再采纳远端版本".into());
            }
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
            let base_copy_rel = normalize_rel_path(&conflict.conflict_copy_path)?;

            // Pick a non-colliding candidate relative path that does NOT already exist locally (P1-3)
            let make_candidate_rel = |attempt: usize| -> String {
                if attempt == 0 {
                    return base_copy_rel.clone();
                }
                match base_copy_rel.rsplit_once('.') {
                    Some((stem, ext)) if !ext.contains('/') => {
                        format!("{}-{}.{}", stem, attempt, ext)
                    }
                    _ => format!("{}-{}", base_copy_rel, attempt),
                }
            };

            let mut chosen_copy_rel: Option<String> = None;
            let mut uploaded_copy_etag: Option<String> = None;

            if device_cfg.webdav.enabled && !device_cfg.webdav.endpoint_url.trim().is_empty() {
                // Fail before creating any remote copy when the original cannot be safely replaced.
                protected_replace(conflict.remote_etag.as_deref(), Some(&conflict.remote_updated_at))?;
                if !local_disk_path.is_file() {
                    return Err(format!("本地原文件不存在，无法保留双方副本 ({})", rel));
                }
                let client = build_http_client(&device_cfg.webdav)?;
                let base = base_vault_url(&device_cfg.webdav)?;
                let mut cache = HashSet::new();

                // 1. Upload conflict copy FIRST with If-None-Match: *, auto-disambiguating if
                // either local disk or remote already has that copy path (P1-3).
                let mut last_collision: Option<String> = None;
                for attempt in 0..8 {
                    let cand = make_candidate_rel(attempt);
                    if safe_join(root, &cand)?.exists() {
                        last_collision = Some(cand);
                        continue;
                    }
                    match upload_bytes(
                        &client,
                        &device_cfg.webdav,
                        &base,
                        &cand,
                        bytes,
                        &mut cache,
                        PutCondition::IfNoneMatchStar,
                    )
                    .await?
                    {
                        PutOutcome::Uploaded(copy_etag) => {
                            chosen_copy_rel = Some(cand);
                            uploaded_copy_etag = copy_etag;
                            break;
                        }
                        PutOutcome::PreconditionFailed => {
                            last_collision = Some(cand);
                            continue;
                        }
                    }
                }
                let copy_rel = chosen_copy_rel.clone().ok_or_else(|| {
                    format!(
                        "远端或本地已存在多个同名冲突副本（最后尝试：{}），请手动整理后再重试",
                        last_collision.unwrap_or_else(|| base_copy_rel.clone())
                    )
                })?;

                // 2. Push original local file conditionally BEFORE writing local conflict copy or clearing conflict
                if local_disk_path.is_file() {
                    let local_bytes = fs::read(&local_disk_path)
                        .map_err(|e| format!("读取本地冲突文件失败 ({}): {}", rel, e))?;
                    let cond = match conflict.remote_etag.as_deref().and_then(|t| {
                        strong_if_match_header(t).map(|_| t)
                    }) {
                        Some(strong_tag) => PutCondition::IfMatch(strong_tag),
                        None => {
                            let (live_rem, _) =
                                download_bytes(&client, &device_cfg.webdav, &base, &rel).await?;
                            if sha256_bytes(&live_rem) != sha256_bytes(bytes) {
                                return Err(
                                    "处理冲突期间远端文件再次被其他设备修改，请重新同步后再解决此冲突"
                                        .to_string(),
                                );
                            }
                            protected_replace(None, Some(&conflict.remote_updated_at))?
                        }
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

                // 3. Exclusively create local copy file on disk (never clobbering any existing file!)
                let copy_disk = safe_join(root, &copy_rel)?;
                commit_download(root, &copy_disk, None, bytes)?;
                if let Ok(meta) = fs::metadata(&copy_disk) {
                    manifest.files.insert(
                        copy_rel.clone(),
                        ManifestEntry {
                            sha256: sha256_bytes(bytes),
                            size: meta.len(),
                            mtime_ms: file_mtime_ms(&meta),
                            remote_etag: uploaded_copy_etag,
                            remote_modified: None,
                            synced_at: now_iso(),
                            remote_only: false,
                        },
                    );
                }
            } else {
                // Offline resolution: pick first non-existing local path and write exclusively
                for attempt in 0..8 {
                    let cand = make_candidate_rel(attempt);
                    if !safe_join(root, &cand)?.exists() {
                        chosen_copy_rel = Some(cand);
                        break;
                    }
                }
                let copy_rel = chosen_copy_rel.clone().ok_or_else(|| {
                    format!("本地已存在多个同名冲突副本（{}），请手动整理后再重试", base_copy_rel)
                })?;
                let copy_disk = safe_join(root, &copy_rel)?;
                commit_download(root, &copy_disk, None, bytes)?;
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

            let copy_rel = chosen_copy_rel.unwrap();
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
                                conflict_source_relative_path: None,
                            });
                            registered_in_snapshot = true;
                        }
                        _ => {}
                    }
                }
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
                let cond = match conflict
                    .remote_etag
                    .as_deref()
                    .and_then(|t| strong_if_match_header(t).map(|_| t))
                {
                    Some(strong_tag) => PutCondition::IfMatch(strong_tag),
                    None => {
                        let rem_bytes = remote_bytes.as_ref().ok_or_else(|| {
                            "服务端未提供强 ETag 且缺少远端基线缓存，为防止覆盖远端更新，请先重新同步"
                                .to_string()
                        })?;
                        let (live_rem, _) =
                            download_bytes(&client, &device_cfg.webdav, &base, &rel).await?;
                        if sha256_bytes(&live_rem) != sha256_bytes(rem_bytes) {
                            return Err(
                                "处理冲突期间远端文件再次被其他设备修改，请重新同步后再解决此冲突"
                                    .to_string(),
                            );
                        }
                        protected_replace(None, Some(&conflict.remote_updated_at))?
                    }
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
    // Read-only load: frontend explicitly acknowledges ONLY if guard accepts this snapshot (P0-B)
    load_vault_from_disk_readonly(root, device_cfg)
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
    fn insufficient_or_malformed_listing_cannot_authorize_deletion() {
        let xml = r#"<multistatus xmlns="DAV:">
          <response><href>/vault/</href><propstat><prop><resourcetype><collection/></resourcetype></prop>
              <status>HTTP/1.1 200 OK</status></propstat></response>
          <response><href><![CDATA[/vault/file.txt]]></href><propstat><prop><resourcetype/></prop>
              <status>HTTP/1.1 200 OK</status></propstat></response></multistatus>"#;
        let parse = |s: &str| parse_propfind_xml(s, "/vault/", "");
        let parsed = parse(xml).unwrap();
        assert!(parsed.verified_complete);
        assert_eq!(parsed.entries[0].relative_path, "file.txt");
        for invalid in [
            xml.replace("<href><![CDATA[/vault/file.txt]]></href>", ""),
            xml.replace("<![CDATA[/vault/file.txt]]>", ""),
            xml.replace("/vault/file.txt", "/another/file.txt"),
            xml.replace("/vault/file.txt", "/vault/%FF"),
            xml.replace("/vault/file.txt", "/vault/%ZZ"),
            xml.replace("<href><![CDATA[/vault/file.txt]]></href>", "<href>/vault/<lost/>file.txt</href>"),
            xml.replace("HTTP/1.1 200 OK", "HTTP/x 200 OK"),
            xml.replace("HTTP/1.1 200 OK", "HTTP/1.1 200 OK</status><status>HTTP/1.1 403 Forbidden"),
            xml.replace("HTTP/1.1 200 OK", "HTTP/1.1 403 200 OK"),
            xml.replace("</multistatus>", ""),
            xml.replace("<status>HTTP/1.1 200 OK</status>", ""),
        ] {
            assert!(!parse(&invalid).is_ok_and(|listing| listing.verified_complete), "{invalid}");
        }
    }

    #[test]
    fn replacements_need_a_validator_and_downloads_do_not_clobber_new_local_edits() {
        assert!(protected_replace(None, None).is_err());
        assert!(protected_replace(Some(r#"W/"weak""#), Some("not a date")).is_err());
        assert!(matches!(protected_replace(Some("strong"), None), Ok(PutCondition::IfMatch(_))));
        assert!(matches!(protected_replace(Some(r#"W/"weak""#), Some("Sun, 06 Nov 1994 08:49:37 GMT")),
            Ok(PutCondition::IfUnmodifiedSince(_))));
        let dir = tempfile::tempdir().unwrap();
        let dest = dir.path().join("guides/changed.md");
        commit_download(dir.path(), &dest, None, b"other writer").unwrap();
        assert!(commit_download(dir.path(), &dest, Some(b"stale"), b"remote").is_err());
        assert!(commit_download(dir.path(), &dest, None, b"remote").is_err());
        assert_eq!(fs::read(&dest).unwrap(), b"other writer");
        for rel in ["vault.json", "boards/b1.json", "tables/data.json"] {
            let path = dir.path().join(rel);
            write_new_file(&path, b"local").unwrap();
            assert!(commit_download(dir.path(), &path, Some(b"local"), b"{broken").is_err());
            assert_eq!(fs::read(path).unwrap(), b"local");
        }
        assert!(validate_protocol_payload(Path::new("files/config.json"), b"{draft").is_ok());
    }

    #[test]
    fn parses_multistatus_xml_with_various_namespaces_and_utf8_names() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
        <D:multistatus xmlns:D="DAV:">
          <D:response>
            <D:href>/dav/BentoVault/</D:href>
            <D:propstat>
              <D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>
          <D:response>
            <D:href>/dav/BentoVault/guides/%E9%83%A8%E7%BD%B2%E6%89%8B%E5%86%8C.md</D:href>
            <D:propstat>
              <D:prop>
                <D:resourcetype/>
                <D:getetag>"abc-123"</D:getetag>
                <D:getcontentlength>42</D:getcontentlength>
              </D:prop>
              <D:status>HTTP/1.1 200 OK</D:status>
            </D:propstat>
          </D:response>
        </D:multistatus>"#;

        let parsed = parse_propfind_xml(xml, "/dav/BentoVault/", "").unwrap();
        assert!(parsed.verified_complete);
        assert_eq!(parsed.entries.len(), 1);
        assert_eq!(parsed.entries[0].relative_path, "guides/部署手册.md");
        assert!(!parsed.entries[0].is_dir);
        assert_eq!(parsed.entries[0].etag.as_deref(), Some("abc-123"));
        assert_eq!(parsed.entries[0].size, 42);
    }

    #[test]
    fn propfind_parser_rejects_html_empty_403_bare_and_marks_stateless_incomplete() {
        // 1. HTML gateway page (HTTP 200 disguised response)
        assert!(parse_propfind_xml("<html><body>OK</body></html>", "/dav/BentoVault/", "").is_err());

        // 2. Empty <multistatus/> with no responses
        assert!(parse_propfind_xml(
            r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"/>"#,
            "/dav/BentoVault/",
            ""
        )
        .is_err());

        // 3. HTTP 207 containing response-level 403 Forbidden
        let xml_403_resp = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/BentoVault/files/</d:href>
            <d:status>HTTP/1.1 403 Forbidden</d:status>
          </d:response>
        </d:multistatus>"#;
        assert!(parse_propfind_xml(xml_403_resp, "/dav/BentoVault/", "files").is_err());

        // 4. HTTP 207 containing propstat-level 403 Forbidden
        let xml_403_propstat = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/BentoVault/files/</d:href>
            <d:propstat>
              <d:prop><d:resourcetype/></d:prop>
              <d:status>HTTP/1.1 403 Forbidden</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;
        assert!(parse_propfind_xml(xml_403_propstat, "/dav/BentoVault/", "files").is_err());

        // 5. Response that contains an unrelated href (missing queried directory self-entry)
        let xml_wrong_dir = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/OtherFolder/</d:href>
            <d:propstat>
              <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
              <d:status>HTTP/1.1 200 OK</d:status>
            </d:propstat>
          </d:response>
        </d:multistatus>"#;
        assert!(parse_propfind_xml(xml_wrong_dir, "/dav/BentoVault/", "files").is_err());

        // 6. Bare <response><href>...</href></response> with NO status and NO propstat MUST be rejected (P0-E)!
        let xml_bare = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/BentoVault/guides/</d:href>
          </d:response>
        </d:multistatus>"#;
        assert!(parse_propfind_xml(xml_bare, "/dav/BentoVault/", "guides").is_err());

        // 7. <propstat> missing explicit 2xx <status> MUST mark verified_complete = false (disabling deletions, P0-E)!
        let xml_no_status = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response>
            <d:href>/dav/BentoVault/guides/</d:href>
            <d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat>
          </d:response>
        </d:multistatus>"#;
        let parsed = parse_propfind_xml(xml_no_status, "/dav/BentoVault/", "guides").unwrap();
        assert!(!parsed.verified_complete);
    }

    #[derive(Default)]
    struct MockDavState {
        omitted: Option<String>,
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
                                    "<d:response><d:href>{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                                    dir
                                ));
                                let mut seen_subdirs: HashSet<String> = HashSet::new();
                                for d in &guard.dirs {
                                    if let Some(rest) = d.strip_prefix(&prefix) {
                                        if let Some(first) = rest.split('/').next() {
                                            if !first.is_empty() && seen_subdirs.insert(first.to_string()) {
                                                xml.push_str(&format!(
                                                    "<d:response><d:href>{}/{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                                                    dir, first
                                                ));
                                            }
                                        }
                                    }
                                }
                                for (fpath, (data, etag)) in &guard.files {
                                    if guard.omitted.as_ref() == Some(fpath) { continue; }
                                    if let Some(rest) = fpath.strip_prefix(&prefix) {
                                        if !rest.contains('/') {
                                            xml.push_str(&format!(
                                                "<d:response><d:href>{}</d:href><d:propstat><d:prop><d:resourcetype/><d:getetag>\"{}\"</d:getetag><d:getcontentlength>{}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                                                fpath,
                                                etag,
                                                data.len()
                                            ));
                                        } else if let Some(first) = rest.split('/').next() {
                                            if seen_subdirs.insert(first.to_string()) {
                                                xml.push_str(&format!(
                                                    "<d:response><d:href>{}/{}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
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
    async fn changed_validator_alone_does_not_restore_a_deleted_file() {
        let (endpoint, remote) = spawn_mock_webdav().await;
        let dir = tempdir().unwrap();
        let root = dir.path();
        let mut cfg = DeviceConfig::default();
        cfg.webdav.enabled = true;
        cfg.webdav.endpoint_url = endpoint;
        cfg.webdav.remote_base_path = "/Retag".into();
        let mut snap = crate::storage::tests::sample_snapshot(root);
        sync_vault_with_webdav(root, &snap, &cfg).await.unwrap();
        let path = "/dav/Retag/guides/deploy.md";
        remote.lock().unwrap().files.get_mut(path).unwrap().1 = "retagged".into();
        snap.cards.remove(0);
        let result = sync_vault_with_webdav(root, &snap, &cfg).await.unwrap();
        assert_eq!(result.deleted_remote, 0);
        assert!(remote.lock().unwrap().files.contains_key(path));
        assert!(!root.join("guides/deploy.md").exists());
        assert_eq!(result.snapshot.cards.len(), 1);
    }

    #[tokio::test]
    async fn restored_reference_cancels_a_pending_lazy_file_deletion() {
        let (endpoint, remote) = spawn_mock_webdav().await;
        let first = tempdir().unwrap();
        let second = tempdir().unwrap();
        let mut cfg = DeviceConfig::default();
        cfg.webdav.enabled = true;
        cfg.webdav.endpoint_url = endpoint;
        cfg.webdav.remote_base_path = "/Restore".into();
        cfg.webdav.large_file_threshold_mb = 0;
        let mut snap = crate::storage::tests::sample_snapshot(first.path());
        if let BentoCard::FileVault { data, .. } = &mut snap.cards[1] {
            data.files[0].pinned_offline = false;
        }
        sync_vault_with_webdav(first.path(), &snap, &cfg).await.unwrap();
        let root = second.path();
        let mut pulled = pull_initial_vault_from_webdav(root, &cfg).await.unwrap().snapshot;
        let path = root.join("boards/b1.json");
        let before = fs::read(&path).unwrap();
        pulled.cards.pop();
        save_vault_to_disk(root, &pulled).unwrap();
        assert_eq!(load_manifest(root).pending_remote_deletes.len(), 1);
        // A restored board becomes the new baseline on reopen.
        fs::write(path, before).unwrap();
        let restored = load_vault_from_disk(root, &cfg).unwrap();
        let result = sync_vault_with_webdav(root, &restored, &cfg).await.unwrap();
        assert_eq!(result.deleted_remote, 0);
        assert!(load_manifest(root).pending_remote_deletes.is_empty());
        assert!(remote.lock().unwrap().files.contains_key("/dav/Restore/files/params/app.yaml"));
    }

    #[tokio::test]
    async fn deletion_survives_reopen_and_two_device_sync_with_lazy_files() {
        let (endpoint, remote) = spawn_mock_webdav().await;
        let first = tempdir().unwrap();
        let second = tempdir().unwrap();
        let cfg = |root: &Path| DeviceConfig {
            vault_root_path: Some(root.to_string_lossy().into_owned()),
            webdav: WebDavConfig {
                enabled: true,
                endpoint_url: endpoint.clone(),
                remote_base_path: "/DeleteTest".into(),
                large_file_threshold_mb: 0,
                ..Default::default()
            },
            ..Default::default()
        };
        let a = cfg(first.path());
        let b = cfg(second.path());
        let mut snap = crate::storage::tests::sample_snapshot(first.path());
        snap.webdav = a.webdav.clone();
        if let BentoCard::FileVault { data, .. } = &mut snap.cards[1] {
            data.files[0].pinned_offline = false;
            let mut other = data.files[0].clone();
            other.id = "other".into();
            other.relative_path = "files/params/other.yaml".into();
            other.name = "other.yaml".into();
            data.files.push(other);
        }
        let original = sync_vault_with_webdav(first.path(), &snap, &a).await.unwrap().snapshot;
        let mut pulled = pull_initial_vault_from_webdav(second.path(), &b).await.unwrap().snapshot;
        assert!(!second.path().join("files/params/app.yaml").exists());
        assert!(matches!(&pulled.cards[1], BentoCard::FileVault { data, .. }
            if data.files.iter().all(|f| f.sync_state == "remote-only")));
        pulled.cards.clear();
        save_vault_to_disk(second.path(), &pulled).unwrap();
        assert_eq!(load_manifest(second.path()).pending_remote_deletes.len(), 2);
        let reopened = load_vault_from_disk(second.path(), &b).unwrap();
        let other = "/dav/DeleteTest/files/params/other.yaml";
        remote.lock().unwrap().files.insert(other.into(), (b"new".to_vec(), "new-tag".into()));
        let pushed = sync_vault_with_webdav(second.path(), &reopened, &b).await.unwrap();
        assert_eq!(pushed.deleted_remote, 2); // guide and unchanged uncached file
        assert!(pushed.snapshot.cards.is_empty());
        assert!(load_manifest(second.path()).pending_remote_deletes.is_empty());
        let again = sync_vault_with_webdav(second.path(), &pushed.snapshot, &b).await.unwrap();
        assert_eq!(again.deleted_remote, 0);
        assert!(remote.lock().unwrap().files.contains_key(other));
        let refreshed = sync_vault_with_webdav(first.path(), &original, &a).await.unwrap();
        assert!(refreshed.snapshot.cards.is_empty());
        assert!(!first.path().join("files/params/app.yaml").exists());
        assert!(!first.path().join("guides/deploy.md").exists());
        assert_eq!(fs::read(first.path().join("files/params/other.yaml")).unwrap(), b"new");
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

        let original = fs::read(dir.path().join("guides/sync.md")).unwrap();
        remote_state.lock().unwrap().omitted = Some("/dav/BentoVault/guides/sync.md".into());
        assert!(sync_vault_with_webdav(dir.path(), &r2.snapshot, &device_cfg)
            .await.unwrap_err().contains("防误删"));
        assert_eq!(fs::read(dir.path().join("guides/sync.md")).unwrap(), original);
        remote_state.lock().unwrap().omitted = None;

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
        let firmware: VaultFileItem = serde_json::from_value(serde_json::json!({
            "id": "fw", "name": "firmware.bin", "relativePath": "files/params/firmware.bin",
            "extension": "bin", "category": "binary", "mimeType": "application/octet-stream",
            "sizeBytes": 1200000, "updatedAt": now_iso(), "syncState": "remote-only"
        })).unwrap();
        let manifest = crate::storage::manifest_path(dir.path());
        let before = fs::read(&manifest).unwrap();
        let mut paused = device_cfg.clone();
        paused.webdav.enabled = false;
        assert!(download_single_remote_file(dir.path(), &paused, &firmware)
            .await.unwrap_err().contains("暂停"));
        let mut changed = device_cfg.clone();
        changed.webdav.remote_base_path = "/Other".into();
        assert!(download_single_remote_file(dir.path(), &changed, &firmware)
            .await.unwrap_err().contains("目标"));
        let mut absent = firmware.clone();
        absent.relative_path = "files/params/untracked.bin".into();
        assert!(download_single_remote_file(dir.path(), &device_cfg, &absent)
            .await.unwrap_err().contains("索引"));
        assert_eq!(fs::read(&manifest).unwrap(), before);
        assert!(!dir.path().join(&firmware.relative_path).exists());
        let cached = download_single_remote_file(dir.path(), &device_cfg, &firmware).await.unwrap();
        assert_eq!(cached.sync_state, "synced");
        assert_eq!(fs::read(dir.path().join(&firmware.relative_path)).unwrap(), vec![0x5A; 1_200_000]);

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
                        conflict_source_relative_path: None,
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

        let local_path = dir.path().join("files/params/pid.yaml");
        let previous = fs::read(&local_path).unwrap();
        fs::write(&local_path, b"changed after preview").unwrap();
        assert!(resolve_conflict_on_disk(dir.path(), &r2.snapshot, &device_cfg, &cid, "keep-remote")
            .await.unwrap_err().contains("已变化"));
        assert_eq!(fs::read(&local_path).unwrap(), b"changed after preview");
        assert_eq!(load_manifest(dir.path()).conflicts.len(), 1);
        fs::write(&local_path, previous).unwrap();

        // 1. keep-local with a changed target must keep the conflict intact for retry
        let mut broken_cfg = device_cfg.clone();
        broken_cfg.webdav.endpoint_url = "http://127.0.0.1:1/dav".into();
        let err = resolve_conflict_on_disk(dir.path(), &r2.snapshot, &broken_cfg, &cid, "keep-local")
            .await;
        assert!(err.is_err());
        assert_eq!(load_manifest(dir.path()).conflicts.len(), 1);

        // 1b. If remote pid.yaml changed concurrently (ETag mismatch -> 412), keep-both MUST fail
        // WITHOUT writing any local conflict copy or clearing the conflict record (P1-3)!
        let copy_rel_existing = r2.status.conflicts[0].conflict_copy_path.clone();
        remote_state.lock().unwrap().files.insert(
            "/dav/VaultConflict/files/params/pid.yaml".into(),
            (b"kp: 4-newer-remote\n".to_vec(), "etag-rem-4".into()),
        );
        let err_rel_412 =
            resolve_conflict_on_disk(dir.path(), &r2.snapshot, &device_cfg, &cid, "keep-both").await;
        assert!(err_rel_412.is_err());
        assert_eq!(load_manifest(dir.path()).conflicts.len(), 1);
        assert!(!dir.path().join(&copy_rel_existing).exists());
        // Restore expected remote ETag
        remote_state.lock().unwrap().files.insert(
            "/dav/VaultConflict/files/params/pid.yaml".into(),
            (b"kp: 3-remote\n".to_vec(), "etag-rem-3".into()),
        );

        // 1c. Pre-existing local file at attempt 0 (`copy_rel_existing`) AND pre-existing remote file
        // at attempt 1 (`*-1.yaml`) MUST BOTH remain untouched; keep-both automatically skips both
        // collisions and creates `*-2.yaml` cleanly (P1-3)!
        let precious_local_copy = dir.path().join(&copy_rel_existing);
        fs::write(&precious_local_copy, b"precious-local-file").unwrap();
        let copy_rel_attempt_1 = match copy_rel_existing.rsplit_once('.') {
            Some((stem, ext)) => format!("{}-1.{}", stem, ext),
            None => format!("{}-1", copy_rel_existing),
        };
        remote_state.lock().unwrap().files.insert(
            format!("/dav/VaultConflict/{}", copy_rel_attempt_1),
            (b"pre-existing-remote-copy".to_vec(), "etag-pre-copy".into()),
        );
        // Remove any backup copy left on remote by the 1b 412 test so copy_rel_existing is purely local
        remote_state
            .lock()
            .unwrap()
            .files
            .remove(&format!("/dav/VaultConflict/{}", copy_rel_existing));

        // 2. keep-both registers FileVault conflict copy AND survives subsequent save + reload + SAME-SERVER re-sync!
        let resolved =
            resolve_conflict_on_disk(dir.path(), &r2.snapshot, &device_cfg, &cid, "keep-both")
                .await
                .unwrap();
        assert_eq!(fs::read(&precious_local_copy).unwrap(), b"precious-local-file");
        assert_eq!(
            remote_state
                .lock()
                .unwrap()
                .files
                .get(&format!("/dav/VaultConflict/{}", copy_rel_attempt_1))
                .map(|(b, _)| b.clone()),
            Some(b"pre-existing-remote-copy".to_vec())
        );
        save_vault_to_disk(dir.path(), &resolved).unwrap();
        let reloaded = load_vault_from_disk(dir.path(), &device_cfg).unwrap();
        if let BentoCard::FileVault { data, .. } = &reloaded.cards[0] {
            assert_eq!(data.files.len(), 2);
            assert_eq!(data.files[0].text_content.as_deref(), Some("kp: 2-local\n"));
            assert_eq!(data.files[1].text_content.as_deref(), Some("kp: 3-remote\n"));
            assert_ne!(data.files[1].relative_path, copy_rel_existing);
            assert_ne!(data.files[1].relative_path, copy_rel_attempt_1);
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
