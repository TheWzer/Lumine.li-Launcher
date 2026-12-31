use crate::public_api;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri::State;

fn disk_serial_hwid() -> Option<String> {
    #[cfg(target_os = "windows")]
    let output = std::process::Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_DiskDrive | Select-Object -First 1 -ExpandProperty SerialNumber",
        ])
        .output()
        .ok()?;

    #[cfg(target_os = "linux")]
    let output = std::process::Command::new("lsblk")
        .args(["-dn", "-o", "SERIAL"])
        .output()
        .ok()?;

    #[cfg(target_os = "macos")]
    let output = std::process::Command::new("ioreg")
        .args(["-r", "-c", "IOBlockStorageDevice", "-d", "2"])
        .output()
        .ok()?;

    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    return None;

    #[cfg(target_os = "macos")]
    let value = String::from_utf8_lossy(&output.stdout)
        .lines()
        .find_map(|line| {
            let (_, serial) = line.split_once("Serial Number")?;
            let serial = serial.split_once('=')?.1.trim().trim_matches('"');
            (!serial.is_empty()).then_some(serial.to_owned())
        });

    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let value = String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(str::trim)
        .find(|serial| !serial.is_empty())
        .map(str::to_owned);

    value.filter(|serial| {
        !serial.eq_ignore_ascii_case("unknown")
            && !serial.eq_ignore_ascii_case("none")
            && serial.len() <= 255
    })
}

fn launcher_hwid() -> Result<String, String> {
    // Keep the Azuriom/CentralCorp hwDiskId identity used by the Electron launcher,
    // so existing registrations and admin HWID bans continue to match.
    disk_serial_hwid()
        .or_else(|| machine_uid::get().ok())
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| "Не удалось получить идентификатор диска для HWID".into())
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Account {
    pub access_token: String,
    pub client_token: String,
    pub uuid: String,
    pub name: String,
    pub email: String,
    pub user_properties: String,
    pub meta: AccountMeta,
    pub user_info: UserInfo,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct AccountMeta {
    pub kind: String,
    pub offline: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct UserInfo {
    pub role: Value,
    pub money: Value,
    pub verified: bool,
    pub banned: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum AuthResult {
    Authenticated { account: Account },
    TwoFactorRequired,
    Rejected { reason: String, message: String },
}

#[derive(Default)]
pub struct AuthSession(pub Mutex<Option<Account>>);

fn parse_auth_response(data: Value) -> Result<AuthResult, String> {
    match data.get("status").and_then(Value::as_str) {
        Some("pending") if data.get("reason").and_then(Value::as_str) == Some("2fa") => {
            Ok(AuthResult::TwoFactorRequired)
        }
        Some("error") => Ok(AuthResult::Rejected {
            reason: data
                .get("reason")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .into(),
            message: data
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("Ошибка авторизации")
                .into(),
        }),
        Some(_) | None if data.get("access_token").is_some() => {
            let uuid = required_string(&data, "uuid")?;
            if data.get("banned").and_then(Value::as_bool) == Some(true) {
                return Ok(AuthResult::Rejected {
                    reason: "user_banned".into(),
                    message: "Ваш аккаунт заблокирован.".into(),
                });
            }
            let account = Account {
                access_token: required_string(&data, "access_token")?,
                client_token: uuid.clone(),
                uuid,
                name: required_string(&data, "username")?,
                email: String::new(),
                user_properties: "{}".into(),
                meta: AccountMeta {
                    kind: "AZauth".into(),
                    offline: false,
                },
                user_info: UserInfo {
                    role: data.get("role").cloned().unwrap_or(Value::Null),
                    money: data.get("money").cloned().unwrap_or(Value::Null),
                    verified: data
                        .get("email_verified")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    banned: data.get("banned").and_then(Value::as_bool).unwrap_or(false),
                },
            };
            if !account.user_info.verified {
                return Ok(AuthResult::Rejected {
                    reason: "email_unverified".into(),
                    message: "Подтвердите адрес электронной почты.".into(),
                });
            }
            Ok(AuthResult::Authenticated { account })
        }
        _ => Err("Некорректный ответ сервера авторизации".into()),
    }
}

fn required_string(data: &Value, key: &str) -> Result<String, String> {
    data.get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("В ответе авторизации отсутствует {key}"))
}

fn token_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new("com.lumine.launcher", "azauth-session").map_err(|error| error.to_string())
}

fn base_url() -> Result<reqwest::Url, String> {
    public_api::base_url()
}

async fn checked_json(response: reqwest::Response) -> Result<Value, String> {
    let status = response.status();
    let data: Value = response.json().await.map_err(|error| error.to_string())?;
    if !status.is_success() {
        return Err(data
            .get("error")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .unwrap_or_else(|| format!("API вернул HTTP {status}")));
    }
    Ok(data)
}

#[tauri::command]
pub async fn login(
    state: State<'_, AuthSession>,
    username: String,
    password: String,
    code: Option<String>,
    remember: bool,
) -> Result<AuthResult, String> {
    let url = base_url()?
        .join("api/auth/authenticate")
        .map_err(|error| error.to_string())?;
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|error| error.to_string())?
        .post(url)
        .json(&json!({"email": username, "password": password, "code": code}))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    let response = checked_json(response).await?;
    let mut result = parse_auth_response(response)?;
    if let AuthResult::Authenticated { account } = &mut result {
        let hwid = launcher_hwid()?;
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .map_err(|error| error.to_string())?;
        let check = client
            .post(
                base_url()?
                    .join("api/centralcorp/hwid/check")
                    .map_err(|error| error.to_string())?,
            )
            .json(&json!({"hwDiskId": hwid}))
            .send()
            .await
            .map_err(|error| error.to_string())?;
        let check = checked_json(check).await?;
        if check.get("banned").and_then(Value::as_bool) == Some(true) {
            return Ok(AuthResult::Rejected {
                reason: "hwid_banned".into(),
                message: "Ваше железо заблокировано. Обратитесь к администрации.".into(),
            });
        }
        let registration = client
            .post(
                base_url()?
                    .join("api/centralcorp/hwid/register")
                    .map_err(|error| error.to_string())?,
            )
            .json(&json!({"hwDiskId": hwid, "uuid": account.uuid}))
            .send()
            .await
            .map_err(|error| error.to_string())?;
        let registration = checked_json(registration).await?;
        if registration.get("banned").and_then(Value::as_bool) == Some(true) {
            return Ok(AuthResult::Rejected {
                reason: "hwid_banned".into(),
                message: "Ваше железо заблокировано. Обратитесь к администрации.".into(),
            });
        }
        if account.user_info.verified == false {
            return Ok(AuthResult::Rejected {
                reason: "email_unverified".into(),
                message: "Подтвердите адрес электронной почты.".into(),
            });
        }
        if account.user_info.banned {
            return Ok(AuthResult::Rejected {
                reason: "user_banned".into(),
                message: "Ваш аккаунт заблокирован.".into(),
            });
        }
        if let Ok(info_url) = base_url().and_then(|base| {
            base.join(&format!(
                "api/centralcorp/account-info?uuid={}",
                account.uuid
            ))
            .map_err(|error| error.to_string())
        }) {
            if let Ok(response) = client.get(info_url).send().await {
                if let Ok(info) = response.json::<Value>().await {
                    account.email = info
                        .get("email")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .into();
                }
            }
        }
        if remember {
            token_entry()?
                .set_password(&serde_json::to_string(account).map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?;
        } else {
            match token_entry()?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(error) => return Err(error.to_string()),
            }
        }
        *state.0.lock().map_err(|error| error.to_string())? = Some(account.clone());
    }
    Ok(result)
}

#[tauri::command]
pub async fn current_account(state: State<'_, AuthSession>) -> Result<Option<Account>, String> {
    if let Some(account) = state.0.lock().map_err(|error| error.to_string())?.clone() {
        return Ok(Some(account));
    }
    let saved = match token_entry()?.get_password() {
        Ok(data) => serde_json::from_str::<Account>(&data).ok(),
        Err(keyring::Error::NoEntry) => None,
        Err(error) => return Err(error.to_string()),
    };
    let Some(saved) = saved else { return Ok(None) };
    let response: Value = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|error| error.to_string())?
        .post(
            base_url()?
                .join("api/auth/verify")
                .map_err(|error| error.to_string())?,
        )
        .json(&json!({"access_token": saved.access_token}))
        .send()
        .await
        .map_err(|error| error.to_string())?
        .json()
        .await
        .map_err(|error| error.to_string())?;
    let account = match parse_auth_response(response)? {
        AuthResult::Authenticated { account } => account,
        _ => {
            let _ = token_entry()?.delete_credential();
            return Ok(None);
        }
    };
    *state.0.lock().map_err(|error| error.to_string())? = Some(account.clone());
    Ok(Some(account))
}

#[tauri::command]
pub fn logout(state: State<'_, AuthSession>) -> Result<(), String> {
    *state.0.lock().map_err(|error| error.to_string())? = None;
    match token_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(error) => Err(error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_successful_azauth_response() {
        let response = serde_json::json!({
            "status": "success",
            "access_token": "secret-token",
            "uuid": "player-uuid",
            "username": "Player",
            "id": 7,
            "banned": false,
            "money": 120,
            "role": {"name": "Member"},
            "email_verified": true
        });

        let AuthResult::Authenticated { account } = parse_auth_response(response).unwrap() else {
            panic!("expected authenticated account");
        };
        assert_eq!(account.uuid, "player-uuid");
        assert_eq!(account.name, "Player");
        assert_eq!(account.access_token, "secret-token");
        assert!(account.user_info.verified);
    }

    #[test]
    fn parses_verify_response_without_status() {
        let response = serde_json::json!({
            "access_token":"refreshed", "uuid":"player-uuid", "username":"Player",
            "money":50, "role":{"name":"Member"}, "email_verified":true
        });
        let AuthResult::Authenticated { account } = parse_auth_response(response).unwrap() else {
            panic!("expected authenticated account");
        };
        assert_eq!(account.access_token, "refreshed");
    }

    #[test]
    fn identifies_pending_two_factor_authentication() {
        let response = serde_json::json!({"status":"pending","reason":"2fa"});
        assert_eq!(
            parse_auth_response(response).unwrap(),
            AuthResult::TwoFactorRequired
        );
    }

    #[test]
    fn parses_banned_account_flag() {
        let response = serde_json::json!({
            "status":"success", "access_token":"secret", "uuid":"id", "username":"Player",
            "banned":true, "email_verified":true
        });
        assert_eq!(
            parse_auth_response(response).unwrap(),
            AuthResult::Rejected {
                reason: "user_banned".into(),
                message: "Ваш аккаунт заблокирован.".into()
            }
        );
    }

    #[test]
    fn preserves_azauth_error_reason() {
        let response = serde_json::json!({
            "status":"error",
            "reason":"invalid_credentials",
            "message":"Invalid credentials"
        });
        assert_eq!(
            parse_auth_response(response).unwrap(),
            AuthResult::Rejected {
                reason: "invalid_credentials".into(),
                message: "Invalid credentials".into()
            }
        );
    }
}
