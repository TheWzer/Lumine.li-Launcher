use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
struct ApiSettings {
    base_url: String,
}

pub(crate) fn base_url() -> Result<Url, String> {
    let settings: ApiSettings = serde_json::from_str(include_str!("../../src/assets/api.json"))
        .map_err(|e| e.to_string())?;
    let mut url = Url::parse(&settings.base_url).map_err(|e| e.to_string())?;
    if !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    Ok(url)
}

#[tauri::command]
pub fn launcher_version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

#[tauri::command]
pub fn player_texture_url(username: String, texture: String) -> Result<String, String> {
    if username.trim().is_empty() || !matches!(texture.as_str(), "skins" | "capes" | "avatars") {
        return Err("Некорректный запрос текстуры игрока".into());
    }
    let mut url = base_url()?;
    url.path_segments_mut()
        .map_err(|_| "Некорректный адрес API".to_owned())?
        .pop_if_empty()
        .push("api")
        .push("skin-api")
        .push(&texture)
        .push(username.trim());
    url.query_pairs_mut().append_pair(
        "t",
        &std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis()
            .to_string(),
    );
    Ok(url.into())
}

fn client() -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_secs(8))
        .user_agent("LumineLauncher/4.1.5")
        .build()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn fetch_servers() -> Result<Vec<Value>, String> {
    let url = base_url()?
        .join("api/centralcorp/options")
        .map_err(|e| e.to_string())?;
    let response: Value = client()?
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    response
        .get("servers")
        .and_then(Value::as_array)
        .cloned()
        .ok_or_else(|| "В ответе API отсутствует список серверов".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LauncherUpdateCheck {
    pub update_available: bool,
    pub current_version: String,
    pub latest_version: Option<String>,
    pub artifact: Option<String>,
    pub download_url: Option<String>,
}

fn launcher_update_platform() -> Result<&'static str, String> {
    #[cfg(target_os = "windows")]
    {
        return Ok("windows-x86_64-exe");
    }
    #[cfg(target_os = "macos")]
    {
        return if cfg!(target_arch = "aarch64") {
            Ok("macos-aarch64-updater")
        } else if cfg!(target_arch = "x86_64") {
            Ok("macos-x86_64-updater")
        } else {
            Err("Обновление лаунчера не собрано для этой архитектуры Mac".into())
        };
    }
    #[cfg(target_os = "linux")]
    {
        return if cfg!(target_arch = "x86_64") {
            Ok("linux-x86_64-appimage")
        } else {
            Err("Обновление лаунчера пока не собрано для этой архитектуры Linux".into())
        };
    }
    #[allow(unreachable_code)]
    Err("Проверка обновлений не поддерживается на этой платформе".into())
}

#[tauri::command]
pub async fn check_launcher_update() -> Result<LauncherUpdateCheck, String> {
    let current_version = env!("CARGO_PKG_VERSION").to_owned();
    let platform = launcher_update_platform()?;
    let mut url = base_url()?
        .join(&format!("api/updates/check/{platform}"))
        .map_err(|error| error.to_string())?;
    url.query_pairs_mut()
        .append_pair("version", &current_version);
    let response: Value = client()?
        .get(url)
        .send()
        .await
        .map_err(|error| error.to_string())?
        .error_for_status()
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let latest = response.get("latest").filter(|value| !value.is_null());
    Ok(LauncherUpdateCheck {
        update_available: response
            .get("updateAvailable")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        current_version,
        latest_version: latest
            .and_then(|value| value.get("version"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        artifact: latest
            .and_then(|value| value.get("artifact"))
            .and_then(Value::as_str)
            .map(str::to_owned),
        download_url: latest
            .and_then(|value| value.get("url"))
            .and_then(Value::as_str)
            .map(str::to_owned),
    })
}

#[derive(Deserialize)]
struct Rss {
    channel: Channel,
}
#[derive(Deserialize)]
struct Channel {
    #[serde(rename = "item", default)]
    items: Vec<News>,
}
#[derive(Deserialize, Serialize)]
pub struct News {
    #[serde(default)]
    title: String,
    #[serde(rename = "encoded", default)]
    content: String,
    #[serde(rename = "creator", default)]
    author: String,
    #[serde(rename = "pubDate", default)]
    publish_date: String,
}

fn parse_news(xml: &str) -> Result<Vec<News>, String> {
    let rss: Rss = quick_xml::de::from_str(xml).map_err(|e| e.to_string())?;
    Ok(rss.channel.items)
}

#[tauri::command]
pub async fn fetch_news() -> Result<Vec<News>, String> {
    let url = base_url()?.join("api/rss").map_err(|e| e.to_string())?;
    let xml = client()?
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .text()
        .await
        .map_err(|e| e.to_string())?;
    parse_news(&xml)
}

#[derive(Deserialize)]
struct StatusResponse {
    online: bool,
    players: Option<Players>,
}
#[derive(Deserialize)]
struct Players {
    online: Option<u32>,
    max: Option<u32>,
}
#[derive(Serialize)]
pub struct ServerStatus {
    online: bool,
    players: Option<u32>,
    max_players: Option<u32>,
    elapsed_ms: u128,
}

#[tauri::command]
pub async fn fetch_server_status(address: String) -> Result<ServerStatus, String> {
    let mut url = Url::parse("https://api.mcsrvstat.us/3/").map_err(|e| e.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "Некорректный адрес API")?
        .pop_if_empty()
        .push(&address);
    let started = Instant::now();
    let response: StatusResponse = client()?
        .get(url)
        .send()
        .await
        .map_err(|e| e.to_string())?
        .error_for_status()
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    Ok(ServerStatus {
        online: response.online,
        players: response.players.as_ref().and_then(|p| p.online),
        max_players: response.players.as_ref().and_then(|p| p.max),
        elapsed_ms: started.elapsed().as_millis(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rss_items_are_parsed() {
        let xml = r#"<rss><channel><item><title>News</title><content:encoded><![CDATA[<p>Hello</p>]]></content:encoded><dc:creator>Author</dc:creator><pubDate>Today</pubDate></item></channel></rss>"#;
        let news = parse_news(xml).unwrap();
        assert_eq!(news[0].title, "News");
        assert_eq!(news[0].content, "<p>Hello</p>");
        assert_eq!(news[0].author, "Author");
    }
}
