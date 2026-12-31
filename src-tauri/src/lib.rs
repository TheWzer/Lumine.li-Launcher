use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use sha2::Sha256;
use std::{
    collections::{HashMap, VecDeque},
    io::{BufRead, BufReader, Cursor, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tokio::io::AsyncReadExt;

mod auth;
mod public_api;

#[derive(Clone, Deserialize, Serialize)]
struct ManifestFile {
    path: PathBuf,
    size: u64,
    #[serde(rename = "hash")]
    sha1: String,
    url: String,
}

fn validate_server_id(server_id: &str) -> Result<(), String> {
    if server_id.is_empty()
        || !server_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
    {
        return Err("Некорректный идентификатор сервера".into());
    }
    Ok(())
}

fn parse_manifest(value: serde_json::Value) -> Result<Vec<ManifestFile>, String> {
    let files: Vec<ManifestFile> = serde_json::from_value(value).map_err(|e| e.to_string())?;
    for file in &files {
        let url = reqwest::Url::parse(&file.url).map_err(|error| error.to_string())?;
        if file.path.as_os_str().is_empty()
            || file
                .path
                .components()
                .any(|component| !matches!(component, Component::Normal(_)))
            || Path::new(&file.path).is_absolute()
        {
            return Err(format!("Недопустимый путь файла: {}", file.path.display()));
        }
        if url.scheme() != "https" {
            return Err(format!("Недопустимая ссылка файла: {}", file.url));
        }
    }
    Ok(files)
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(default)]
struct Preferences {
    ram: u32,
    opacity: u32,
    blur: u32,
    accent: String,
    check_updates: bool,
    launches: HashMap<String, LaunchProfile>,
    optional_selections: HashMap<String, HashMap<String, bool>>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
struct LaunchProfile {
    executable: String,
    directory: String,
    args: Vec<String>,
}

impl Default for Preferences {
    fn default() -> Self {
        Self {
            ram: 6,
            opacity: 46,
            blur: 26,
            accent: "lumine".into(),
            check_updates: true,
            launches: HashMap::new(),
            optional_selections: HashMap::new(),
        }
    }
}

#[derive(Default)]
struct GameProcess(Mutex<Option<Child>>);

#[derive(Clone, Serialize)]
struct GameEvent {
    kind: String,
    message: String,
}

#[derive(Default)]
struct GameEvents(Mutex<VecDeque<GameEvent>>);

fn emit_game(app: &AppHandle, kind: &str, message: String) {
    if let Ok(mut events) = app.state::<GameEvents>().0.lock() {
        if events.len() >= 2000 {
            events.pop_front();
        }
        events.push_back(GameEvent {
            kind: kind.into(),
            message,
        });
    }
}

#[tauri::command]
fn take_game_events(state: State<'_, GameEvents>) -> Result<Vec<GameEvent>, String> {
    let mut events = state.0.lock().map_err(|e| e.to_string())?;
    Ok(events.drain(..).collect())
}

#[derive(Clone, Serialize)]
struct LaunchProgress {
    current: usize,
    total: usize,
    file: String,
    downloaded_bytes: u64,
    total_bytes: u64,
    stage: String,
}

fn runtime_download_url(os: &str, arch: &str) -> Result<String, String> {
    if !matches!(os, "windows" | "linux" | "mac") || !matches!(arch, "x64" | "aarch64" | "x86") {
        return Err("Платформа не поддерживается для загрузки Java 17".into());
    }
    if os == "windows" && arch == "aarch64" {
        return Err("Java 17 runtime для Windows ARM64 недоступна".into());
    }
    Ok(format!(
        "https://api.adoptium.net/v3/binary/latest/17/ga/{os}/{arch}/jre/hotspot/normal/eclipse"
    ))
}

fn normalize_forge_build(game_version: &str, build: &str) -> String {
    if build.contains('-') {
        build.to_owned()
    } else {
        format!("{game_version}-{build}")
    }
}

fn forge_version_id(game_version: &str, build: &str) -> String {
    let normalized = normalize_forge_build(game_version, build);
    if normalized.starts_with(&format!("{game_version}-forge-")) {
        return normalized;
    }
    let build_number = normalized
        .strip_prefix(&format!("{game_version}-"))
        .unwrap_or(&normalized);
    format!("{game_version}-forge-{build_number}")
}

fn current_runtime_platform() -> Result<(&'static str, &'static str), String> {
    let os = if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else {
        return Err("Операционная система не поддерживается для Java 17".into());
    };
    let arch = if cfg!(target_arch = "x86_64") {
        "x64"
    } else if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else if cfg!(target_arch = "x86") {
        "x86"
    } else {
        return Err("Архитектура не поддерживается для Java 17".into());
    };
    Ok((os, arch))
}

fn safe_archive_path(root: &Path, path: &Path) -> Result<PathBuf, String> {
    if path
        .components()
        .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err("Архив Java содержит небезопасный путь".into());
    }
    Ok(root.join(path))
}

async fn ensure_java_17(app: &AppHandle, runtime_dir: &Path) -> Result<PathBuf, String> {
    let executable = runtime_dir
        .join("bin")
        .join(if cfg!(windows) { "java.exe" } else { "java" });
    if executable.is_file() {
        return Ok(executable);
    }
    let (os, arch) = current_runtime_platform()?;
    let url = runtime_download_url(os, arch)?;
    emit_game(app, "output", "Загружается встроенная Java 17".into());
    let archive = reqwest::Client::new()
        .get(url)
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .bytes()
        .await
        .map_err(|error| error.to_string())?;
    let staging = runtime_dir.with_extension("installing");
    if staging.exists() {
        std::fs::remove_dir_all(&staging).map_err(|error| error.to_string())?;
    }
    std::fs::create_dir_all(&staging).map_err(|error| error.to_string())?;
    if os == "windows" {
        let mut zip =
            zip::ZipArchive::new(Cursor::new(archive)).map_err(|error| error.to_string())?;
        for index in 0..zip.len() {
            let mut entry = zip.by_index(index).map_err(|error| error.to_string())?;
            let relative = entry.name().replace('\\', "/");
            let path = Path::new(&relative);
            let stripped = path.components().skip(1).collect::<PathBuf>();
            if stripped.as_os_str().is_empty() {
                continue;
            }
            let destination = safe_archive_path(&staging, &stripped)?;
            if entry.is_dir() {
                std::fs::create_dir_all(destination).map_err(|error| error.to_string())?;
            } else {
                if let Some(parent) = destination.parent() {
                    std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let mut output =
                    std::fs::File::create(destination).map_err(|error| error.to_string())?;
                std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
            }
        }
    } else {
        let decoder = flate2::read::GzDecoder::new(Cursor::new(archive));
        let mut tar = tar::Archive::new(decoder);
        for entry in tar.entries().map_err(|error| error.to_string())? {
            let mut entry = entry.map_err(|error| error.to_string())?;
            let path = entry
                .path()
                .map_err(|error| error.to_string())?
                .to_path_buf();
            let stripped = path.components().skip(1).collect::<PathBuf>();
            if stripped.as_os_str().is_empty() {
                continue;
            }
            let destination = safe_archive_path(&staging, &stripped)?;
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            entry
                .unpack(&destination)
                .map_err(|error| error.to_string())?;
        }
    }
    if runtime_dir.exists() {
        std::fs::remove_dir_all(runtime_dir).map_err(|error| error.to_string())?;
    }
    std::fs::rename(&staging, runtime_dir).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = std::fs::metadata(&executable)
            .map_err(|error| error.to_string())?
            .permissions();
        permissions.set_mode(0o755);
        std::fs::set_permissions(&executable, permissions).map_err(|error| error.to_string())?;
    }
    Ok(executable)
}

fn metadata_download_url(value: &serde_json::Value) -> Result<&str, String> {
    value["url"]
        .as_str()
        .ok_or_else(|| "В metadata отсутствует URL загрузки".to_owned())
}

#[derive(Clone, Deserialize)]
struct VersionArtifact {
    path: String,
    url: String,
}

fn runtime_os_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "macos") {
        "osx"
    } else {
        "linux"
    }
}

fn runtime_arch_name() -> &'static str {
    if cfg!(target_arch = "x86_64") {
        "x86_64"
    } else if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else {
        "x86"
    }
}

async fn backend_profile_directory_list(
    client: &reqwest::Client,
    server_id: &str,
) -> Result<Vec<(String, String, u64, String)>, String> {
    let servers: serde_json::Value = client
        .get(
            public_api::base_url()?
                .join("api/centralcorp/options")
                .map_err(|error| error.to_string())?,
        )
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let Some(profile_slug) = servers
        .get("servers")
        .and_then(serde_json::Value::as_array)
        .and_then(|items| {
            items.iter().find(|item| {
                item["id"].as_u64().map(|id| id.to_string()).as_deref() == Some(server_id)
            })
        })
        .and_then(|item| item.get("profile_slug"))
        .and_then(serde_json::Value::as_str)
    else {
        return Ok(Vec::new());
    };
    let profile: serde_json::Value = client
        .get(
            public_api::base_url()?
                .join(&format!("profile/by/name/{profile_slug}"))
                .map_err(|error| error.to_string())?,
        )
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let mut files = Vec::new();
    for (directory, prefix) in [("client", ""), ("assets", "assets/")] {
        if let Some(entries) = profile
            .pointer(if directory == "client" {
                "/clientDir/files"
            } else {
                "/assetDir/files"
            })
            .and_then(serde_json::Value::as_array)
        {
            for entry in entries {
                let path = entry
                    .get("path")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("Backend profile manifest is missing path")?;
                let sha1 = entry
                    .get("sha1")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("Backend profile manifest is missing sha1")?
                    .to_owned();
                let size = entry
                    .get("size")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or("Backend profile manifest has invalid size")?;
                let url = entry
                    .get("url")
                    .and_then(serde_json::Value::as_str)
                    .ok_or("Backend profile manifest is missing URL")?
                    .to_owned();
                files.push((format!("{prefix}{path}"), sha1, size, url));
            }
        }
    }
    Ok(files)
}

fn metadata_rules_allow(rules: Option<&serde_json::Value>, os: &str, arch: &str) -> bool {
    let features = HashMap::from([
        ("is_demo_user", false),
        ("has_custom_resolution", true),
        ("has_quick_plays_support", false),
        ("is_quick_play_singleplayer", false),
        ("is_quick_play_multiplayer", false),
        ("is_quick_play_realms", false),
    ]);
    let Some(rules) = rules.and_then(serde_json::Value::as_array) else {
        return true;
    };
    let mut allowed = false;
    for rule in rules {
        let os_matches = rule.get("os").is_none_or(|condition| {
            condition
                .get("name")
                .and_then(serde_json::Value::as_str)
                .is_none_or(|name| name == os)
                && condition
                    .get("arch")
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|pattern| {
                        if pattern == "x86" {
                            arch == "x86" || arch == "x86_64"
                        } else {
                            pattern == arch
                        }
                    })
        });
        let features_match = rule
            .get("features")
            .and_then(serde_json::Value::as_object)
            .is_none_or(|required| {
                required.iter().all(|(name, expected)| {
                    expected.as_bool().is_some_and(|expected| {
                        features.get(name.as_str()).copied().unwrap_or(false) == expected
                    })
                })
            });
        if os_matches && features_match {
            allowed = rule["action"] == "allow";
        }
    }
    allowed
}

fn resolve_launch_arguments(arguments: &[String], values: &HashMap<String, String>) -> Vec<String> {
    arguments
        .iter()
        .map(|argument| {
            let mut resolved = argument.clone();
            for (key, value) in values {
                resolved = resolved.replace(&format!("${{{key}}}"), value);
            }
            resolved
        })
        .collect()
}

type VerificationSnapshot = HashMap<PathBuf, String>;

fn verification_snapshot(
    game_dir: &Path,
    rules: &[String],
) -> Result<VerificationSnapshot, String> {
    let mut snapshot = HashMap::new();
    for rule in rules {
        let relative = safe_relative_path(rule.trim_matches('/'))?;
        let root = game_dir.join(relative);
        if root.exists() {
            collect_verification_files(game_dir, &root, &mut snapshot)?;
        }
    }
    Ok(snapshot)
}

fn collect_verification_files(
    game_dir: &Path,
    current: &Path,
    snapshot: &mut VerificationSnapshot,
) -> Result<(), String> {
    let metadata = std::fs::symlink_metadata(current).map_err(|error| error.to_string())?;
    if metadata.file_type().is_symlink() {
        return Err(format!(
            "Обнаружена ссылка внутри защищённого пути {}",
            current.display()
        ));
    }
    let relative = current
        .strip_prefix(game_dir)
        .map_err(|error| error.to_string())?
        .to_path_buf();
    if metadata.is_file() {
        let bytes = std::fs::read(current).map_err(|error| error.to_string())?;
        snapshot.insert(relative, format!("file:{:x}", Sha256::digest(bytes)));
        return Ok(());
    }
    if !metadata.is_dir() {
        return Ok(());
    }
    snapshot.insert(relative, "directory".into());
    for entry in std::fs::read_dir(current).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        collect_verification_files(game_dir, &path, snapshot)?;
    }
    Ok(())
}

fn version_argument_strings(
    value: &serde_json::Value,
    os: &str,
    arch: &str,
) -> Result<Vec<String>, String> {
    let entries = value
        .as_array()
        .ok_or_else(|| "В metadata отсутствуют аргументы запуска".to_owned())?;
    let mut result = Vec::new();
    for entry in entries {
        if !metadata_rules_allow(entry.get("rules"), os, arch) {
            continue;
        }
        let value = entry.get("value").unwrap_or(entry);
        if let Some(value) = value.as_str() {
            result.push(value.to_owned());
        } else if let Some(values) = value.as_array() {
            result.extend(
                values
                    .iter()
                    .filter_map(|item| item.as_str().map(str::to_owned)),
            );
        }
    }
    Ok(result)
}

fn safe_relative_path(path: &str) -> Result<PathBuf, String> {
    let path = Path::new(path);
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|part| !matches!(part, Component::Normal(_)))
    {
        return Err("Metadata содержит небезопасный путь файла".into());
    }
    Ok(path.to_path_buf())
}

async fn download_to(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    progress: Option<(&str, usize, usize, &str, u64, u64, Option<Arc<AtomicU64>>)>,
) -> Result<u64, String> {
    if path.is_file() {
        return Ok(0);
    }
    let mut last_error = String::new();
    for attempt in 1..=4 {
        match download_once(
            app,
            client,
            url,
            path,
            progress.as_ref().map(|value| {
                (
                    value.0,
                    value.1,
                    value.2,
                    value.3,
                    value.4,
                    value.5,
                    value.6.clone(),
                )
            }),
        )
        .await
        {
            Ok(downloaded) => return Ok(downloaded),
            Err(error) => {
                last_error = error;
                if attempt < 4 {
                    emit_game(
                        app,
                        "warn",
                        format!("Загрузка оборвалась, повтор {attempt}/3: {url}"),
                    );
                    tokio::time::sleep(Duration::from_secs(attempt as u64)).await;
                }
            }
        }
    }
    Err(format!(
        "Загрузка не удалась после 4 попыток: {url}: {last_error}"
    ))
}

async fn download_once(
    app: &AppHandle,
    client: &reqwest::Client,
    url: &str,
    path: &Path,
    progress: Option<(&str, usize, usize, &str, u64, u64, Option<Arc<AtomicU64>>)>,
) -> Result<u64, String> {
    let response = client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache, no-store")
        .header(reqwest::header::PRAGMA, "no-cache")
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| format!("Не удалось начать загрузку {url}: {error}"))?;
    let total_bytes = response.content_length().unwrap_or(0);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temp = path.with_extension("download-part");
    let mut output = std::fs::File::create(&temp).map_err(|error| error.to_string())?;
    let mut response = response;
    let mut downloaded = 0u64;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|error| format!("Ошибка передачи файла {url}: {error}"))?
    {
        output
            .write_all(&chunk)
            .map_err(|error| error.to_string())?;
        downloaded += chunk.len() as u64;
        if let Some((stage, current, total, file, completed_before, overall_total, ref aggregate)) =
            progress
        {
            let progress_bytes = if let Some(aggregate) = aggregate {
                aggregate.load(Ordering::Relaxed) + downloaded
            } else {
                completed_before + downloaded
            };
            let _ = app.emit(
                "launch-progress",
                LaunchProgress {
                    current,
                    total,
                    file: file.into(),
                    downloaded_bytes: progress_bytes,
                    total_bytes: overall_total,
                    stage: stage.into(),
                },
            );
        } else if total_bytes > 0 {
            emit_game(
                app,
                "output",
                format!("Загрузка: {downloaded} / {total_bytes} байт"),
            );
        }
    }
    output.sync_all().map_err(|error| error.to_string())?;
    std::fs::rename(temp, path).map_err(|error| error.to_string())?;
    if let Some((_, _, _, _, _, _, Some(aggregate))) = progress {
        aggregate.fetch_add(downloaded, Ordering::Relaxed);
    }
    Ok(downloaded)
}

async fn install_profile_libraries(
    app: &AppHandle,
    client: &reqwest::Client,
    game_dir: &Path,
    metadata: &serde_json::Value,
) -> Result<(), String> {
    let libraries = metadata["libraries"]
        .as_array()
        .ok_or_else(|| "Minecraft metadata без libraries".to_owned())?;
    let (os, arch) = current_runtime_platform()?;
    let runtime_os = if os == "mac" { "osx" } else { os };
    let total_bytes = libraries
        .iter()
        .filter(|library| metadata_rules_allow(library.get("rules"), runtime_os, arch))
        .flat_map(|library| {
            let downloads = &library["downloads"];
            let mut artifacts = Vec::new();
            if let Some(artifact) = downloads.get("artifact") {
                artifacts.push(artifact);
            }
            if let Some(classifier) = library
                .get("natives")
                .and_then(|natives| natives.get(runtime_os))
                .and_then(serde_json::Value::as_str)
            {
                let classifier =
                    classifier.replace("${arch}", if arch == "x64" { "64" } else { "32" });
                if let Some(artifact) = downloads
                    .get("classifiers")
                    .and_then(|items| items.get(&classifier))
                {
                    artifacts.push(artifact);
                }
            }
            artifacts
        })
        .filter_map(|artifact| artifact["size"].as_u64())
        .sum();
    let mut downloaded_bytes = 0u64;
    for (index, library) in libraries.iter().enumerate() {
        if !metadata_rules_allow(library.get("rules"), runtime_os, arch) {
            continue;
        }
        let downloads = &library["downloads"];
        if let Some(artifact_value) = downloads.get("artifact") {
            let artifact: VersionArtifact = serde_json::from_value(artifact_value.clone())
                .map_err(|error| error.to_string())?;
            let size = artifact_value["size"].as_u64().unwrap_or(0);
            let relative = safe_relative_path(&artifact.path)?;
            let destination = game_dir.join("libraries").join(relative);
            if !destination.is_file() {
                downloaded_bytes += download_to(
                    app,
                    client,
                    &artifact.url,
                    &destination,
                    Some((
                        "libraries",
                        index + 1,
                        libraries.len(),
                        &artifact.path,
                        downloaded_bytes,
                        total_bytes,
                        None,
                    )),
                )
                .await?;
            } else {
                downloaded_bytes += size;
            }
            let _ = app.emit(
                "launch-progress",
                LaunchProgress {
                    current: index + 1,
                    total: libraries.len(),
                    file: artifact.path,
                    downloaded_bytes,
                    total_bytes,
                    stage: "libraries".into(),
                },
            );
        }
        let Some(classifier) = library
            .get("natives")
            .and_then(|natives| natives.get(runtime_os))
            .and_then(serde_json::Value::as_str)
        else {
            continue;
        };
        let classifier = classifier.replace("${arch}", if arch == "x64" { "64" } else { "32" });
        let Some(artifact) = downloads
            .get("classifiers")
            .and_then(|items| items.get(&classifier))
        else {
            continue;
        };
        let size = artifact["size"].as_u64().unwrap_or(0);
        let artifact: VersionArtifact =
            serde_json::from_value(artifact.clone()).map_err(|error| error.to_string())?;
        let native_jar = game_dir
            .join("libraries")
            .join(safe_relative_path(&artifact.path)?);
        if !native_jar.is_file() {
            downloaded_bytes += download_to(
                app,
                client,
                &artifact.url,
                &native_jar,
                Some((
                    "libraries",
                    index + 1,
                    libraries.len(),
                    &artifact.path,
                    downloaded_bytes,
                    total_bytes,
                    None,
                )),
            )
            .await?;
        } else {
            downloaded_bytes += size;
        }
        let _ = app.emit(
            "launch-progress",
            LaunchProgress {
                current: index + 1,
                total: libraries.len(),
                file: artifact.path.clone(),
                downloaded_bytes,
                total_bytes,
                stage: "libraries".into(),
            },
        );
        let bytes = std::fs::read(native_jar).map_err(|error| error.to_string())?;
        let mut archive =
            zip::ZipArchive::new(Cursor::new(bytes)).map_err(|error| error.to_string())?;
        let excludes = library
            .get("extract")
            .and_then(|extract| extract.get("exclude"))
            .and_then(serde_json::Value::as_array);
        for index in 0..archive.len() {
            let mut entry = archive.by_index(index).map_err(|error| error.to_string())?;
            let name = entry.name().replace('\\', "/");
            if entry.is_dir()
                || name.starts_with("META-INF/")
                || excludes.is_some_and(|items| {
                    items
                        .iter()
                        .any(|item| item.as_str().is_some_and(|prefix| name.starts_with(prefix)))
                })
            {
                continue;
            }
            let destination = game_dir.join("natives").join(safe_relative_path(&name)?);
            if let Some(parent) = destination.parent() {
                std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
            }
            let mut output =
                std::fs::File::create(destination).map_err(|error| error.to_string())?;
            std::io::copy(&mut entry, &mut output).map_err(|error| error.to_string())?;
        }
    }
    Ok(())
}

async fn install_vanilla(
    app: &AppHandle,
    client: &reqwest::Client,
    game_dir: &Path,
    version: &str,
) -> Result<serde_json::Value, String> {
    let manifest: serde_json::Value = client
        .get("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let metadata_url = manifest["versions"]
        .as_array()
        .and_then(|versions| versions.iter().find(|item| item["id"] == version))
        .and_then(|item| item["url"].as_str())
        .ok_or_else(|| format!("Minecraft {version} отсутствует в официальном manifest"))?;
    let metadata: serde_json::Value = client
        .get(metadata_url)
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let metadata_path = game_dir
        .join("versions")
        .join(version)
        .join(format!("{version}.json"));
    if let Some(parent) = metadata_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(
        &metadata_path,
        serde_json::to_vec_pretty(&metadata).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let client_url = metadata_download_url(&metadata["downloads"]["client"])?;
    let client_size = metadata["downloads"]["client"]["size"]
        .as_u64()
        .unwrap_or(0);
    download_to(
        app,
        client,
        client_url,
        &game_dir
            .join("versions")
            .join(version)
            .join(format!("{version}.jar")),
        Some(("client", 1, 1, "Minecraft client", 0, client_size, None)),
    )
    .await?;
    install_profile_libraries(app, client, game_dir, &metadata).await?;
    let index: serde_json::Value = client
        .get(
            metadata["assetIndex"]["url"]
                .as_str()
                .ok_or("Minecraft metadata без asset index URL")?,
        )
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let index_id = metadata["assetIndex"]["id"]
        .as_str()
        .ok_or("Minecraft metadata без asset index id")?;
    let index_path = game_dir
        .join("assets/indexes")
        .join(format!("{index_id}.json"));
    if let Some(parent) = index_path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(
        index_path,
        serde_json::to_vec(&index).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    let objects = index["objects"]
        .as_object()
        .ok_or("Некорректный asset index")?;
    let total_asset_bytes: u64 = objects
        .values()
        .filter_map(|object| object["size"].as_u64())
        .sum();
    let mut downloaded_asset_bytes = 0;
    for (index, (name, object)) in objects.iter().enumerate() {
        let hash = object["hash"].as_str().ok_or("Некорректный asset hash")?;
        let size = object["size"].as_u64().unwrap_or(0);
        let relative = format!("{}/{}", &hash[..2], hash);
        let destination = game_dir.join("assets/objects").join(&relative);
        if !destination.is_file() {
            let url = format!("https://resources.download.minecraft.net/{relative}");
            download_to(
                app,
                client,
                &url,
                &destination,
                Some((
                    "assets",
                    index + 1,
                    objects.len(),
                    name,
                    downloaded_asset_bytes,
                    total_asset_bytes,
                    None,
                )),
            )
            .await
            .map_err(|error| format!("Не удалось загрузить asset {name}: {error}"))?;
        }
        downloaded_asset_bytes += size;
        let _ = app.emit(
            "launch-progress",
            LaunchProgress {
                current: index + 1,
                total: objects.len(),
                file: name.clone(),
                downloaded_bytes: downloaded_asset_bytes,
                total_bytes: total_asset_bytes,
                stage: "assets".into(),
            },
        );
    }
    let _ = app;
    Ok(metadata)
}

async fn install_forge(
    app: &AppHandle,
    client: &reqwest::Client,
    java: &Path,
    game_dir: &Path,
    game_version: &str,
    build: &str,
) -> Result<(), String> {
    let forge_build = normalize_forge_build(game_version, build);
    let installer_url = format!("https://maven.minecraftforge.net/net/minecraftforge/forge/{forge_build}/forge-{forge_build}-installer.jar");
    let installer = game_dir
        .join(".launcher")
        .join(format!("forge-{forge_build}-installer.jar"));
    download_to(app, client, &installer_url, &installer, None).await?;
    let profile = serde_json::json!({"profiles": {game_version: {"name": game_version, "type": "custom", "lastVersionId": game_version, "gameDir": game_dir}}, "selectedProfile": game_version, "clientToken": "00000000-0000-0000-0000-000000000000", "authenticationDatabase": {}, "launcherVersion": {"name": "launcher", "format": 21, "profilesFormat": 1}});
    std::fs::write(
        game_dir.join("launcher_profiles.json"),
        serde_json::to_vec(&profile).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    emit_game(
        app,
        "output",
        format!("Устанавливается Forge {forge_build}; это может занять несколько минут"),
    );
    let _ = app.emit(
        "launch-progress",
        LaunchProgress {
            current: 0,
            total: 0,
            file: forge_build.clone(),
            downloaded_bytes: 0,
            total_bytes: 0,
            stage: "forge".into(),
        },
    );
    let output = tauri::async_runtime::spawn_blocking({
        let app = app.clone();
        let java = java.to_path_buf();
        let installer = installer.clone();
        let game_dir = game_dir.to_path_buf();
        move || {
            let mut child = Command::new(java)
                .arg("-jar")
                .arg(installer)
                .arg("--installClient")
                .arg(game_dir)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|error| error.to_string())?;
            let stdout = child.stdout.take();
            let stderr = child.stderr.take();
            if let Some(stdout) = stdout {
                let app = app.clone();
                std::thread::spawn(move || {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        emit_game(&app, "output", line);
                    }
                });
            }
            if let Some(stderr) = stderr {
                let app = app.clone();
                std::thread::spawn(move || {
                    for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                        emit_game(&app, "error", line);
                    }
                });
            }
            let status = child.wait().map_err(|error| error.to_string())?;
            Ok::<_, String>(status)
        }
    })
    .await
    .map_err(|error| error.to_string())??;
    if !output.success() {
        return Err(format!("Forge installer завершился с кодом {output}"));
    }
    let _ = app.emit(
        "launch-progress",
        LaunchProgress {
            current: 1,
            total: 1,
            file: format!("Forge {forge_build} установлен"),
            downloaded_bytes: 1,
            total_bytes: 1,
            stage: "forge-done".into(),
        },
    );
    Ok(())
}

async fn install_server_manifest(
    app: &AppHandle,
    client: &reqwest::Client,
    game_dir: &Path,
    manifest: &[ManifestFile],
    update_rules: &[String],
    exclusions: &[String],
    optional_rules: &[(String, Vec<String>, bool)],
    selected_optionals: &[String],
    verify_rules: &[String],
) -> Result<(), String> {
    let mut skipped_optional = 0usize;
    let mut eligible = Vec::new();
    for (name, paths, _) in optional_rules {
        if selected_optionals.iter().any(|selected| selected == name) {
            continue;
        }
        for rule in paths {
            if exclusions
                .iter()
                .any(|excluded| path_matches(rule, excluded))
            {
                continue;
            }
            let relative = safe_relative_path(rule.trim_matches('/'))?;
            let destination = game_dir.join(relative);
            if destination.is_file() {
                std::fs::remove_file(destination).map_err(|error| error.to_string())?;
                skipped_optional += 1;
            } else if destination.is_dir() {
                std::fs::remove_dir_all(destination).map_err(|error| error.to_string())?;
                skipped_optional += 1;
            }
        }
    }
    for file in manifest {
        let relative = file.path.to_string_lossy().replace('\\', "/");
        if exclusions.iter().any(|rule| path_matches(&relative, rule)) {
            continue;
        }
        if let Some((name, _paths, _enabled_by_default)) = optional_rules
            .iter()
            .find(|(_, paths, _)| paths.iter().any(|rule| path_matches(&relative, rule)))
        {
            let enabled = selected_optionals.iter().any(|selected| selected == name);
            if !enabled {
                continue;
            }
        }
        eligible.push((
            file,
            update_rules
                .iter()
                .any(|rule| path_matches(&relative, rule))
                || verify_rules
                    .iter()
                    .any(|rule| path_matches(&relative, rule))
                || optional_rules
                    .iter()
                    .any(|(_, paths, _)| paths.iter().any(|rule| path_matches(&relative, rule))),
        ));
    }
    let expected: std::collections::HashSet<PathBuf> = eligible
        .iter()
        .filter(|(_, forced)| *forced)
        .map(|(file, _)| file.path.clone())
        .collect();
    for rule in update_rules.iter().chain(verify_rules.iter()) {
        let relative = safe_relative_path(rule.trim_matches('/'))?;
        let root = game_dir.join(&relative);
        if root.is_file() {
            if !expected.contains(&relative)
                && !exclusions
                    .iter()
                    .any(|excluded| path_matches(&relative.to_string_lossy(), excluded))
            {
                std::fs::remove_file(&root).map_err(|error| error.to_string())?;
            }
        } else if root.is_dir() {
            remove_unlisted_update_files(game_dir, &root, &expected, exclusions)?;
        }
    }
    if skipped_optional > 0 {
        emit_game(
            app,
            "output",
            format!("Удалены выключенные optional-файлы: {skipped_optional}"),
        );
    }
    let total_bytes: u64 = eligible.iter().map(|(file, _)| file.size).sum();
    let total = eligible.len();
    let mut downloaded_bytes = 0u64;
    let _ = app.emit(
        "launch-progress",
        LaunchProgress {
            current: 0,
            total,
            file: "Файлы профиля".into(),
            downloaded_bytes: 0,
            total_bytes,
            stage: "profile".into(),
        },
    );
    let mut pending = Vec::new();
    for (index, (file, force_update)) in eligible.iter().enumerate() {
        let destination = game_dir.join(&file.path);
        if destination.is_file() {
            if !force_update {
                downloaded_bytes = downloaded_bytes.saturating_add(file.size);
                continue;
            }
            let (existing_size, existing_hash) = file_sha1(&destination).await?;
            if existing_size == file.size && existing_hash.eq_ignore_ascii_case(&file.sha1) {
                downloaded_bytes += file.size;
                let _ = app.emit(
                    "launch-progress",
                    LaunchProgress {
                        current: index + 1,
                        total,
                        file: file.path.display().to_string(),
                        downloaded_bytes,
                        total_bytes,
                        stage: "profile".into(),
                    },
                );
                continue;
            }
            std::fs::remove_file(&destination).map_err(|error| {
                format!(
                    "Файл {} повреждён и не удалось удалить его перед повторной загрузкой: {error}",
                    file.path.display()
                )
            })?;
        }
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        pending.push((index, (*file).clone(), destination));
    }
    let progress_bytes = Arc::new(AtomicU64::new(downloaded_bytes));
    let semaphore = Arc::new(tokio::sync::Semaphore::new(4));
    let mut downloads = tokio::task::JoinSet::new();
    for (index, file, destination) in pending {
        let app = app.clone();
        let client = client.clone();
        let semaphore = semaphore.clone();
        let progress_bytes = progress_bytes.clone();
        downloads.spawn(async move {
            let _permit = semaphore
                .acquire_owned()
                .await
                .map_err(|error| error.to_string())?;
            let label = file.path.display().to_string();
            let mut download_url = reqwest::Url::parse(&file.url)
                .map_err(|error| format!("Некорректный URL файла {}: {error}", file.path.display()))?;
            download_url
                .query_pairs_mut()
                .append_pair("launcher_sha1", &file.sha1);
            let download_url = download_url.to_string();
            download_to(
                &app,
                &client,
                &download_url,
                &destination,
                Some((
                    "profile",
                    index + 1,
                    total,
                    &label,
                    0,
                    total_bytes,
                    Some(progress_bytes),
                )),
            )
            .await
            .map_err(|error| format!("{}: {error}", file.path.display()))?;
            let (size, hash) = file_sha1(&destination).await?;
            if size != file.size || !hash.eq_ignore_ascii_case(&file.sha1) {
                return Err(format!(
                    "Проверка загруженного файла не пройдена: {} (размер {}/{}, SHA-1 получен {}, ожидался {})",
                    file.path.display(),
                    size,
                    file.size,
                    hash,
                    file.sha1
                ));
            }
            Ok::<_, String>((index + 1, label))
        });
    }
    let mut completed = 0usize;
    while let Some(result) = downloads.join_next().await {
        match result {
            Ok(Ok((index, file))) => {
                completed += 1;
                let _ = app.emit(
                    "launch-progress",
                    LaunchProgress {
                        current: index.max(completed),
                        total,
                        file,
                        downloaded_bytes: progress_bytes.load(Ordering::Relaxed),
                        total_bytes,
                        stage: "profile".into(),
                    },
                );
            }
            Ok(Err(error)) => {
                downloads.abort_all();
                return Err(error);
            }
            Err(error) => {
                downloads.abort_all();
                return Err(format!(
                    "Ошибка параллельной загрузки файлов клиента: {error}"
                ));
            }
        }
    }
    Ok(())
}

fn remove_unlisted_update_files(
    game_dir: &Path,
    current: &Path,
    expected: &std::collections::HashSet<PathBuf>,
    exclusions: &[String],
) -> Result<(), String> {
    for entry in std::fs::read_dir(current).map_err(|error| error.to_string())? {
        let entry = entry.map_err(|error| error.to_string())?;
        let path = entry.path();
        let kind = entry.file_type().map_err(|error| error.to_string())?;
        if kind.is_symlink() {
            return Err(format!("Ссылка внутри update-пути: {}", path.display()));
        }
        if kind.is_dir() {
            remove_unlisted_update_files(game_dir, &path, expected, exclusions)?;
            if std::fs::read_dir(&path)
                .map_err(|error| error.to_string())?
                .next()
                .is_none()
            {
                let _ = std::fs::remove_dir(&path);
            }
        } else if kind.is_file() {
            let relative = path
                .strip_prefix(game_dir)
                .map_err(|error| error.to_string())?;
            let name = relative.to_string_lossy().replace('\\', "/");
            if !expected.contains(relative)
                && !exclusions.iter().any(|rule| path_matches(&name, rule))
            {
                std::fs::remove_file(path).map_err(|error| error.to_string())?;
            }
        }
    }
    Ok(())
}

fn path_matches(path: &str, rule: &str) -> bool {
    let path = path.trim_matches('/');
    let rule = rule.trim_matches('/');
    !rule.is_empty()
        && (path == rule
            || path
                .strip_prefix(rule)
                .is_some_and(|tail| tail.starts_with('/')))
}

async fn file_sha1(path: &Path) -> Result<(u64, String), String> {
    let mut file = tokio::fs::File::open(path)
        .await
        .map_err(|error| error.to_string())?;
    let mut digest = Sha1::new();
    let mut size = 0u64;
    let mut buffer = vec![0u8; 1024 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .await
            .map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        size += count as u64;
        digest.update(&buffer[..count]);
    }
    Ok((size, format!("{:x}", digest.finalize())))
}

fn profile_optional_rules(entries: &[serde_json::Value]) -> Vec<(String, Vec<String>, bool)> {
    entries
        .iter()
        .map(|entry| {
            let name = entry
                .get("name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("Дополнительные файлы")
                .to_owned();
            let enabled_by_default =
                entry.get("mark").and_then(serde_json::Value::as_bool) == Some(true);
            let paths = entry
                .get("actions")
                .and_then(serde_json::Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|action| action.get("files").and_then(serde_json::Value::as_object))
                .flat_map(|files| files.keys().cloned())
                .collect();
            (name, paths, enabled_by_default)
        })
        .collect()
}

#[tauri::command]
async fn prepare_game(
    app: AppHandle,
    window: WebviewWindow,
    server_id: String,
    game_version: String,
    loader_type: String,
    loader_build: String,
    loader_enable: bool,
    update: Vec<String>,
    update_exclusions: Vec<String>,
    update_optional: Vec<serde_json::Value>,
    optional_files: Vec<String>,
    verify_paths: Vec<String>,
) -> Result<String, String> {
    validate_server_id(&server_id)?;
    if loader_enable && (loader_type != "forge" || loader_build.is_empty()) {
        return Err(
            "Для выбранного сервера не указана поддерживаемая версия загрузчика Forge.".into(),
        );
    }
    if game_version.is_empty() || game_version.contains('/') || game_version.contains('\\') {
        return Err("Некорректная версия Minecraft".into());
    }
    let mut manifest_url = public_api::base_url()?
        .join("api/centralcorp/files")
        .map_err(|e| e.to_string())?;
    manifest_url
        .query_pairs_mut()
        .append_pair("server_id", &server_id);
    let client = reqwest::Client::builder()
        // This client also streams large profile files (including 200+ MB packs).
        // reqwest's timeout covers the whole body, not just connecting to the server.
        .timeout(Duration::from_secs(15 * 60))
        .build()
        .map_err(|e| e.to_string())?;
    let manifest_value = client
        .get(manifest_url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json::<serde_json::Value>()
        .await
        .map_err(|e| e.to_string())?;
    let profile_files = backend_profile_directory_list(&client, &server_id).await?;
    let mut profile_entries = Vec::new();
    for (path, sha1, size, url) in profile_files {
        profile_entries.push(ManifestFile {
            path: safe_relative_path(&path)?,
            sha1,
            url,
            size,
        });
    }
    let manifest = if profile_entries.is_empty() {
        parse_manifest(manifest_value)?
    } else {
        profile_entries
    };
    let game_dir = window
        .app_handle()
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("minecraft")
        .join(&server_id);
    std::fs::create_dir_all(&game_dir).map_err(|e| e.to_string())?;
    let optional_rules = profile_optional_rules(&update_optional);
    install_server_manifest(
        &app,
        &client,
        &game_dir,
        &manifest,
        &update,
        &update_exclusions,
        &optional_rules,
        &optional_files,
        &verify_paths,
    )
    .await?;
    let runtime_dir = window
        .app_handle()
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("runtime")
        .join("java-17");
    let java = ensure_java_17(&app, &runtime_dir).await?;
    let vanilla_metadata = install_vanilla(&app, &client, &game_dir, &game_version).await?;
    if loader_enable {
        let forge_id = forge_version_id(&game_version, &loader_build);
        let forge_metadata_path = game_dir
            .join("versions")
            .join(&forge_id)
            .join(format!("{forge_id}.json"));
        let forge_build_id = normalize_forge_build(&game_version, &loader_build);
        let forge_client_jar = game_dir
            .join("libraries/net/minecraftforge/forge")
            .join(&forge_build_id)
            .join(format!("forge-{forge_build_id}-client.jar"));
        let cached_forge_metadata = std::fs::read(&forge_metadata_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok())
            .filter(|metadata| {
                metadata["id"] == forge_id
                    && metadata["inheritsFrom"] == game_version
                    && forge_client_jar.is_file()
            });
        let forge_metadata = if let Some(metadata) = cached_forge_metadata {
            emit_game(
                &app,
                "output",
                format!("Используется установленный Forge {forge_id}"),
            );
            metadata
        } else {
            install_forge(
                &app,
                &client,
                &java,
                &game_dir,
                &game_version,
                &loader_build,
            )
            .await?;
            serde_json::from_slice(&std::fs::read(&forge_metadata_path).map_err(|error| {
                format!(
                    "Forge установился, но файл профиля не найден: {} ({error})",
                    forge_metadata_path.display()
                )
            })?)
            .map_err(|error| {
                format!(
                    "Не удалось прочитать профиль Forge {}: {error}",
                    forge_metadata_path.display()
                )
            })?
        };
        install_profile_libraries(&app, &client, &game_dir, &vanilla_metadata).await?;
        install_profile_libraries(&app, &client, &game_dir, &forge_metadata).await?;
    }
    Ok(game_dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn launch_game(
    app: AppHandle,
    state: State<'_, GameProcess>,
    auth_session: State<'_, auth::AuthSession>,
    game_directory: String,
    game_version: String,
    loader_type: String,
    loader_build: String,
    username: String,
    uuid: String,
    ram: u32,
    verify_paths: Vec<String>,
) -> Result<(), String> {
    let access_token = auth_session
        .0
        .lock()
        .map_err(|error| error.to_string())?
        .as_ref()
        .map(|account| account.access_token.clone())
        .ok_or_else(|| "Сессия входа истекла. Войди в лаунчер заново.".to_owned())?;
    let game_dir = PathBuf::from(game_directory);
    let protected_snapshot = verification_snapshot(&game_dir, &verify_paths)?;
    let (version_id, metadata) = if loader_type == "forge" {
        let id = forge_version_id(&game_version, &loader_build);
        let path = game_dir
            .join("versions")
            .join(&id)
            .join(format!("{id}.json"));
        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        (id, metadata)
    } else {
        let path = game_dir
            .join("versions")
            .join(&game_version)
            .join(format!("{game_version}.json"));
        let metadata: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        (game_version.clone(), metadata)
    };
    let parent_id = metadata
        .get("inheritsFrom")
        .and_then(|value| value.as_str());
    let parent = if let Some(parent_id) = parent_id {
        let path = game_dir
            .join("versions")
            .join(parent_id)
            .join(format!("{parent_id}.json"));
        serde_json::from_slice::<serde_json::Value>(
            &std::fs::read(path).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?
    } else {
        serde_json::Value::Null
    };
    let main_class = metadata["mainClass"]
        .as_str()
        .or(parent["mainClass"].as_str())
        .ok_or("В профиле отсутствует mainClass")?;
    let mut classpath = Vec::new();
    for profile in [&parent, &metadata] {
        if let Some(libraries) = profile["libraries"].as_array() {
            for library in libraries {
                if let Some(path) = library
                    .pointer("/downloads/artifact/path")
                    .and_then(|value| value.as_str())
                {
                    let relative = safe_relative_path(path)?;
                    let full = game_dir.join("libraries").join(relative);
                    if full.is_file() {
                        classpath.push(full.to_string_lossy().into_owned());
                    }
                }
            }
        }
    }
    if loader_type != "forge" {
        let jar_version = parent_id.unwrap_or(&version_id);
        classpath.push(
            game_dir
                .join("versions")
                .join(jar_version)
                .join(format!("{jar_version}.jar"))
                .to_string_lossy()
                .into_owned(),
        );
    }
    let separator = if cfg!(windows) { ";" } else { ":" };
    let asset_id = parent["assetIndex"]["id"]
        .as_str()
        .or(metadata["assetIndex"]["id"].as_str())
        .ok_or("В профиле отсутствует asset index")?;
    let natives_dir = game_dir.join("natives");
    std::fs::create_dir_all(&natives_dir).map_err(|error| error.to_string())?;
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let java_bin = app_data.join("runtime/java-17/bin");
    // java.exe is a console-subsystem executable on Windows: closing its console
    // also terminates Minecraft. javaw.exe runs the same JVM without opening one.
    let java = if cfg!(windows) {
        java_bin.join("javaw.exe")
    } else {
        java_bin.join("java")
    };
    if !java.is_file() {
        return Err(format!(
            "Java runtime executable was not found: {}. Reinstall the launcher runtime.",
            java.display()
        ));
    }
    let mut values = HashMap::from([
        ("auth_player_name".into(), username.clone()),
        ("version_name".into(), version_id.clone()),
        (
            "game_directory".into(),
            game_dir.to_string_lossy().into_owned(),
        ),
        (
            "assets_root".into(),
            game_dir.join("assets").to_string_lossy().into_owned(),
        ),
        ("assets_index_name".into(), asset_id.to_owned()),
        ("auth_uuid".into(), uuid.clone()),
        ("auth_access_token".into(), access_token),
        ("user_type".into(), "msa".into()),
        ("version_type".into(), "release".into()),
        (
            "natives_directory".into(),
            natives_dir.to_string_lossy().into_owned(),
        ),
        ("launcher_name".into(), "LumineLauncher".into()),
        ("launcher_version".into(), "4.1.5".into()),
        ("classpath".into(), classpath.join(separator)),
        ("classpath_separator".into(), separator.into()),
        (
            "library_directory".into(),
            game_dir.join("libraries").to_string_lossy().into_owned(),
        ),
        ("resolution_width".into(), "1280".into()),
        ("resolution_height".into(), "720".into()),
        ("clientid".into(), "".into()),
        ("auth_xuid".into(), "".into()),
    ]);
    let asset_map: serde_json::Value = std::fs::read(
        game_dir
            .join("assets/indexes")
            .join(format!("{asset_id}.json")),
    )
    .ok()
    .and_then(|bytes| serde_json::from_slice(&bytes).ok())
    .unwrap_or(serde_json::Value::Null);
    if let Some(objects) = asset_map["objects"].as_object() {
        for (name, object) in objects {
            if let Some(hash) = object["hash"].as_str() {
                let path = game_dir.join("assets/objects").join(&hash[..2]).join(hash);
                values.insert(format!("asset:{name}"), path.to_string_lossy().into_owned());
            }
        }
    }
    let mut command_args = vec![
        format!("-Xmx{}M", ram.clamp(2, 12) * 1024),
        format!("-Djava.library.path={}", natives_dir.display()),
    ];
    for profile in [&parent, &metadata] {
        if let Some(arguments) = profile.pointer("/arguments/jvm") {
            command_args.extend(resolve_launch_arguments(
                &version_argument_strings(arguments, runtime_os_name(), runtime_arch_name())?,
                &values,
            ));
        }
    }
    let authlib = game_dir.join("authlib-injector.jar");
    if authlib.is_file() {
        let authlib = authlib.to_string_lossy().replace('\\', "/");
        let authlib_url = public_api::base_url()?
            .join("api/apiextender/authlib")
            .map_err(|error| error.to_string())?;
        command_args.push(format!("-javaagent:{authlib}={authlib_url}"));
        command_args.push("-Dauthlibinjector.side=client".into());
        command_args.push("-Dauthlibinjector.mojang.strict=false".into());
    }
    command_args.push(main_class.into());
    let mut has_game_arguments = false;
    for profile in [&parent, &metadata] {
        if let Some(arguments) = profile.pointer("/arguments/game") {
            has_game_arguments = true;
            command_args.extend(resolve_launch_arguments(
                &version_argument_strings(arguments, runtime_os_name(), runtime_arch_name())?,
                &values,
            ));
        }
    }
    if !has_game_arguments {
        return Err("Профиль не содержит поддерживаемых game arguments".into());
    }
    let mut slot = state.0.lock().map_err(|error| error.to_string())?;
    if slot.is_some() {
        return Err("Игра уже запущена".into());
    }
    let mut command = Command::new(java);
    command
        .args(command_args)
        .current_dir(&game_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("Не удалось запустить Java: {error}"))?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    *slot = Some(child);
    drop(slot);
    fn read_output<R: std::io::Read + Send + 'static>(
        app: AppHandle,
        stream: R,
        kind: &'static str,
    ) {
        std::thread::spawn(move || {
            for line in BufReader::new(stream).lines().map_while(Result::ok) {
                emit_game(&app, kind, line);
            }
        });
    }
    if let Some(stream) = stdout {
        read_output(app.clone(), stream, "output");
    }
    if let Some(stream) = stderr {
        read_output(app.clone(), stream, "error");
    }
    emit_game(&app, "started", "Minecraft запускается".into());
    std::thread::spawn(move || {
        let mut last_verify = Instant::now();
        let mut integrity_failed = false;
        loop {
            if !integrity_failed
                && !verify_paths.is_empty()
                && last_verify.elapsed() >= Duration::from_secs(2)
            {
                last_verify = Instant::now();
                let integrity_error=match verification_snapshot(&game_dir,&verify_paths) {
                Ok(current) if current==protected_snapshot => None,
                Ok(_) => Some("Проверка updateVerify: защищённый файл изменён, удалён или добавлен. Minecraft будет закрыт.".to_owned()),
                Err(error) => Some(format!("Проверка updateVerify не прошла: {error}")),
            };
                if let Some(message) = integrity_error {
                    integrity_failed = true;
                    emit_game(&app, "error", message);
                    if let Ok(mut slot) = app.state::<GameProcess>().0.lock() {
                        if let Some(child) = slot.as_mut() {
                            let _ = child.kill();
                        }
                    }
                }
            }
            let state = app.state::<GameProcess>();
            let mut slot = match state.0.lock() {
                Ok(slot) => slot,
                Err(_) => return,
            };
            match slot.as_mut().map(Child::try_wait) {
                Some(Ok(None)) => {}
                Some(result) => {
                    *slot = None;
                    drop(slot);
                    emit_game(
                        &app,
                        "finished",
                        match result {
                            Ok(Some(status)) => format!("Игра завершена: {status}"),
                            Err(error) => error.to_string(),
                            Ok(None) => unreachable!(),
                        },
                    );
                    return;
                }
                None => return,
            }
            drop(slot);
            std::thread::sleep(Duration::from_millis(300));
        }
    });
    Ok(())
}

#[tauri::command]
fn stop_game(state: State<'_, GameProcess>) -> Result<(), String> {
    let mut slot = state.0.lock().map_err(|e| e.to_string())?;
    if let Some(child) = slot.as_mut() {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn preferences_path(window: &WebviewWindow) -> Result<PathBuf, String> {
    window
        .app_handle()
        .path()
        .app_config_dir()
        .map(|dir| dir.join("preferences.json"))
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn load_preferences(window: WebviewWindow) -> Result<Preferences, String> {
    let path = preferences_path(&window)?;
    match std::fs::read(path) {
        Ok(data) => serde_json::from_slice(&data).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Preferences::default()),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_preferences(window: WebviewWindow, mut preferences: Preferences) -> Result<(), String> {
    preferences.ram = preferences.ram.clamp(2, 12);
    preferences.opacity = preferences.opacity.min(100);
    preferences.blur = preferences.blur.min(40);
    if !matches!(preferences.accent.as_str(), "lumine" | "ice" | "graphite") {
        preferences.accent = "lumine".into();
    }
    let path = preferences_path(&window)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let data = serde_json::to_vec_pretty(&preferences).map_err(|e| e.to_string())?;
    std::fs::write(path, data).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_servers() -> Result<serde_json::Value, String> {
    serde_json::from_str(include_str!("../../src/assets/servers.json")).map_err(|e| e.to_string())
}

#[tauri::command]
fn list_news() -> Result<serde_json::Value, String> {
    serde_json::from_str(include_str!("../../src/assets/news.json")).map_err(|e| e.to_string())
}

#[tauri::command]
fn window_action(window: WebviewWindow, action: String) -> Result<(), String> {
    match action.as_str() {
        "minimize" => window.minimize(),
        "drag" => window.start_dragging(),
        "close" => window.close(),
        _ => return Err("Неизвестное действие".into()),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_site(url: String) -> Result<(), String> {
    let allowed = [
        "https://lumine.li/news",
        "https://lumine.li/shop",
        "https://lumine.li/wiki",
        "https://lumine.li/support",
        "https://github.com/TheWzer/Lumine.li-Launcher/blob/main/PRIVACY.md",
    ];
    if !allowed.contains(&url.trim_end_matches('/')) {
        return Err("Неизвестная ссылка".into());
    }
    #[cfg(target_os = "linux")]
    let mut command = Command::new("xdg-open");
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    command
        .arg(url)
        .spawn()
        .map(|_| ())
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn open_update_download(url: String) -> Result<(), String> {
    let download = reqwest::Url::parse(&url).map_err(|error| error.to_string())?;
    let base = public_api::base_url()?;
    let expected_path = base
        .join("api/updates/download/")
        .map_err(|error| error.to_string())?;
    if download.origin() != base.origin()
        || !download.path().starts_with(expected_path.path())
        || !matches!(download.scheme(), "https" | "http")
    {
        return Err("Ссылка обновления не принадлежит API лаунчера".into());
    }
    #[cfg(target_os = "linux")]
    let mut command = Command::new("xdg-open");
    #[cfg(target_os = "macos")]
    let mut command = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut command = {
        let mut command = Command::new("rundll32");
        command.arg("url.dll,FileProtocolHandler");
        command
    };
    command
        .arg(download.as_str())
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn install_launcher_update(app: AppHandle) -> Result<bool, String> {
    use tauri_plugin_updater::UpdaterExt;

    let updater = app
        .updater_builder()
        .timeout(Duration::from_secs(30 * 60))
        .build()
        .map_err(|error| error.to_string())?;
    let Some(update) = updater.check().await.map_err(|error| error.to_string())? else {
        return Ok(false);
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|error| error.to_string())?;

    #[cfg(target_os = "windows")]
    {
        // On Windows, the updater launches the installer and exits the current app.
        Ok(true)
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        app.restart()
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(GameProcess::default())
        .manage(GameEvents::default())
        .manage(auth::AuthSession::default())
        .invoke_handler(tauri::generate_handler![
            load_preferences,
            save_preferences,
            list_servers,
            list_news,
            window_action,
            prepare_game,
            launch_game,
            stop_game,
            take_game_events,
            open_site,
            open_update_download,
            install_launcher_update,
            auth::login,
            auth::current_account,
            auth::logout,
            public_api::launcher_version,
            public_api::player_texture_url,
            public_api::fetch_servers,
            public_api::fetch_news,
            public_api::fetch_server_status,
            public_api::check_launcher_update
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Ok(mut slot) = app.state::<GameProcess>().0.lock() {
                    if let Some(child) = slot.as_mut() {
                        let _ = child.kill();
                        let _ = child.wait();
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn older_preferences_load_without_launch_profiles() {
        let preferences: Preferences =
            serde_json::from_str(r#"{"ram":8,"opacity":46,"blur":26,"accent":"lumine"}"#).unwrap();
        assert_eq!(preferences.ram, 8);
        assert!(preferences.launches.is_empty());
    }

    #[test]
    fn bundled_data_is_valid_json() {
        assert!(list_servers().unwrap().is_array());
        assert!(list_news().unwrap().is_array());
    }

    #[test]
    fn manifest_accepts_hash_field_from_centralcorp_api() {
        let manifest = parse_manifest(serde_json::json!([{
            "path": "mods/example.jar",
            "size": 12,
            "hash": "0123456789abcdef0123456789abcdef01234567",
            "url": "https://lumine.li/storage/example.jar"
        }]))
        .unwrap();
        assert_eq!(manifest[0].sha1, "0123456789abcdef0123456789abcdef01234567");
    }

    #[test]
    fn manifest_rejects_paths_outside_the_game_directory() {
        let manifest = serde_json::json!([{
            "path": "../outside.txt",
            "size": 1,
            "hash": "",
            "url": "https://lumine.li/outside.txt"
        }]);
        assert!(parse_manifest(manifest).is_err());
    }

    #[test]
    fn launch_arguments_replace_values_without_splitting_arguments() {
        let values = HashMap::from([
            ("auth_player_name".to_owned(), "Test User".to_owned()),
            ("game_directory".to_owned(), "/tmp/game dir".to_owned()),
        ]);
        let args = resolve_launch_arguments(
            &[
                "--username".to_owned(),
                "${auth_player_name}".to_owned(),
                "--gameDir".to_owned(),
                "${game_directory}".to_owned(),
            ],
            &values,
        );
        assert_eq!(
            args,
            ["--username", "Test User", "--gameDir", "/tmp/game dir"]
        );
    }

    #[test]
    fn metadata_rules_use_the_last_matching_os_action() {
        let rules = serde_json::json!([
            {"action": "allow"},
            {"action": "disallow", "os": {"name": "windows"}},
            {"action": "allow", "os": {"name": "linux"}}
        ]);
        assert!(!metadata_rules_allow(Some(&rules), "windows", "x86_64"));
        assert!(metadata_rules_allow(Some(&rules), "linux", "x86_64"));
        assert!(metadata_rules_allow(Some(&rules), "macos", "aarch64"));
    }

    #[test]
    fn forge_build_adds_minecraft_version_when_missing() {
        assert_eq!(normalize_forge_build("1.18.2", "40.3.6"), "1.18.2-40.3.6");
        assert_eq!(
            normalize_forge_build("1.18.2", "1.18.2-40.3.6"),
            "1.18.2-40.3.6"
        );
    }

    #[test]
    fn runtime_download_uses_platform_specific_archive() {
        assert!(runtime_download_url("windows", "x64")
            .unwrap()
            .ends_with("/windows/x64/jre/hotspot/normal/eclipse"));
        assert!(runtime_download_url("linux", "x64")
            .unwrap()
            .ends_with("/linux/x64/jre/hotspot/normal/eclipse"));
        assert!(runtime_download_url("mac", "aarch64")
            .unwrap()
            .ends_with("/mac/aarch64/jre/hotspot/normal/eclipse"));
    }

    #[test]
    fn runtime_download_rejects_unknown_platforms() {
        assert!(runtime_download_url("plan9", "x64").is_err());
        assert!(runtime_download_url("windows", "mips").is_err());
    }

    #[test]
    fn server_ids_cannot_escape_the_client_directory() {
        assert!(validate_server_id("../../outside").is_err());
        assert!(validate_server_id("6").is_ok());
    }

    #[test]
    fn manifest_rejects_non_https_download_urls() {
        let manifest = serde_json::json!([{
            "path": "mods/example.jar",
            "size": 1,
            "hash": "",
            "url": "http://lumine.li/example.jar"
        }]);
        assert!(parse_manifest(manifest).is_err());
    }
}
