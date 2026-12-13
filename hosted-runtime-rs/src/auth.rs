use crate::package::{Deployment, hash};
use anyhow::{Context, Result, ensure};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use axum::http::{HeaderMap, header};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, TimeDelta, Utc};
use ring::rand::{SecureRandom, SystemRandom};
use std::{
    collections::HashMap,
    env,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use url::Url;

const AUTH_TTL: i64 = 12 * 60 * 60;
const RUNTIME_TTL: i64 = 12 * 60 * 60;
const MAX_SESSIONS: usize = 128;
const MAX_RUNTIME_TOKENS: usize = 12;

pub struct Config {
    pub origin: String,
    pub secure: bool,
    pub email: String,
    password_hash: String,
    pin_hash: Option<String>,
}

impl Config {
    pub fn from_env(deployment: &Deployment) -> Result<Self> {
        let configured =
            env::var("APP_ORIGIN").context("Set APP_ORIGIN to the exact deployment origin")?;
        let url = Url::parse(&configured).map_err(|_| anyhow::anyhow!("Invalid APP_ORIGIN"))?;
        let secure = url.scheme() == "https";
        let local = env::var("SCAMATIC_LOCAL_TEST").as_deref() == Ok("1")
            && url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
        ensure!(
            (secure || local)
                && url.username().is_empty()
                && url.password().is_none()
                && url.path() == "/"
                && url.query().is_none()
                && url.fragment().is_none(),
            "APP_ORIGIN must be the exact HTTPS deployment origin"
        );
        let email = env::var("SCADA_ADMIN_EMAIL")
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let password = env::var("SCADA_ADMIN_PASSWORD").unwrap_or_default();
        ensure!(
            email.len() <= 256
                && email
                    .split_once('@')
                    .is_some_and(|(name, host)| !name.is_empty() && host.contains('.'))
                && !email.contains(char::is_whitespace)
                && (10..=256).contains(&password.len()),
            "Set a target email and a password of 10–256 bytes"
        );
        let pin_hash = if deployment.project.pin_required {
            let pin = env::var("SCADA_RUNTIME_PIN").unwrap_or_default();
            ensure!(
                pin.len() == 6
                    && pin.bytes().all(|b| b.is_ascii_digit())
                    && !pin.bytes().all(|b| b == pin.as_bytes()[0])
                    && !["012345678901234", "987654321098765"]
                        .iter()
                        .any(|sequence| sequence.contains(&pin)),
                "Set a non-sequential six-digit target PIN"
            );
            Some(hash_secret(&pin)?)
        } else {
            None
        };
        Ok(Self {
            origin: url.origin().ascii_serialization(),
            secure,
            email,
            password_hash: hash_secret(&password)?,
            pin_hash,
        })
    }

    pub async fn password_valid(&self, supplied: String) -> bool {
        verify(self.password_hash.clone(), supplied).await
    }

    pub async fn pin_valid(&self, supplied: String) -> bool {
        match &self.pin_hash {
            Some(hash) => verify(hash.clone(), supplied).await,
            None => true,
        }
    }

    pub fn cookies(&self, session: &str, csrf: &str, age: i64) -> [String; 2] {
        let secure = if self.secure { "; Secure" } else { "" };
        [
            format!(
                "scada_session={session}; Path=/; Max-Age={age}; SameSite=Lax; HttpOnly{secure}"
            ),
            format!("scada_csrf={csrf}; Path=/; Max-Age={age}; SameSite=Lax{secure}"),
        ]
    }
}

fn hash_secret(secret: &str) -> Result<String> {
    let salt = SaltString::encode_b64(&random_bytes()?[..16])
        .map_err(|_| anyhow::anyhow!("Cannot generate a password salt"))?;
    Argon2::default()
        .hash_password(secret.as_bytes(), &salt)
        .map(|result| result.to_string())
        .map_err(|_| anyhow::anyhow!("Cannot initialize credential verification"))
}

async fn verify(hash: String, supplied: String) -> bool {
    tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash).is_ok_and(|parsed| {
            Argon2::default()
                .verify_password(supplied.as_bytes(), &parsed)
                .is_ok()
        })
    })
    .await
    .unwrap_or(false)
}

pub fn random_token() -> Result<String> {
    Ok(URL_SAFE_NO_PAD.encode(random_bytes()?))
}

fn random_bytes() -> Result<[u8; 32]> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| anyhow::anyhow!("Cannot generate a session token"))?;
    Ok(bytes)
}

pub fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|header| header.to_str().ok())
        .flat_map(|header| header.split(';'))
        .find_map(|entry| {
            entry
                .trim()
                .split_once('=')
                .filter(|(key, _)| *key == name)
                .map(|(_, value)| value.to_owned())
        })
        .filter(|token| {
            token.len() == 43
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        })
}

pub fn header_value<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name).and_then(|value| value.to_str().ok())
}

#[derive(Clone)]
pub struct Principal {
    pub key: String,
    csrf_hash: String,
    pub unlocked: bool,
}

impl Principal {
    pub fn csrf_valid(&self, headers: &HeaderMap, config: &Config) -> bool {
        header_value(headers, "origin") == Some(config.origin.as_str())
            && header_value(headers, "x-csrf-token").is_some_and(|token| {
                token.len() == 43
                    && bool::from(hash(token).as_bytes().ct_eq(self.csrf_hash.as_bytes()))
            })
    }
}

struct Session {
    expires: DateTime<Utc>,
    csrf_hash: String,
    unlocked: bool,
    runtimes: HashMap<String, DateTime<Utc>>,
}

#[derive(Default)]
pub struct Sessions {
    entries: Mutex<HashMap<String, Session>>,
}

impl Sessions {
    pub async fn issue(&self, config: &Config) -> Result<[String; 2]> {
        let session = random_token()?;
        let csrf = random_token()?;
        let now = Utc::now();
        let mut entries = self.entries.lock().await;
        entries.retain(|_, record| record.expires > now);
        ensure!(entries.len() < MAX_SESSIONS, "Session capacity reached");
        entries.insert(
            hash(&session),
            Session {
                expires: now + TimeDelta::seconds(AUTH_TTL),
                csrf_hash: hash(&csrf),
                unlocked: config.pin_hash.is_none(),
                runtimes: HashMap::new(),
            },
        );
        Ok(config.cookies(&session, &csrf, AUTH_TTL))
    }

    pub async fn principal(&self, headers: &HeaderMap) -> Option<Principal> {
        let key = hash(cookie(headers, "scada_session")?);
        let entries = self.entries.lock().await;
        let session = entries
            .get(&key)
            .filter(|session| session.expires > Utc::now())?;
        Some(Principal {
            key,
            csrf_hash: session.csrf_hash.clone(),
            unlocked: session.unlocked,
        })
    }

    pub async fn revoke(&self, key: &str) {
        self.entries.lock().await.remove(key);
    }

    pub async fn unlock(&self, key: &str) {
        if let Some(session) = self.entries.lock().await.get_mut(key) {
            session.unlocked = true;
        }
    }

    pub async fn runtime(&self, key: &str) -> Result<(String, String)> {
        let token = random_token()?;
        let now = Utc::now();
        let mut entries = self.entries.lock().await;
        let session = entries
            .get_mut(key)
            .filter(|item| item.expires > now && item.unlocked)
            .context("Session is no longer active")?;
        session.runtimes.retain(|_, expires| *expires > now);
        if session.runtimes.len() >= MAX_RUNTIME_TOKENS {
            if let Some(oldest) = session
                .runtimes
                .iter()
                .min_by_key(|(_, expires)| *expires)
                .map(|(key, _)| key.clone())
            {
                session.runtimes.remove(&oldest);
            }
        }
        let expires = session.expires.min(now + TimeDelta::seconds(RUNTIME_TTL));
        session.runtimes.insert(hash(&token), expires);
        Ok((token, expires.to_rfc3339()))
    }

    pub async fn runtime_valid(&self, key: &str, token: &str) -> bool {
        if token.len() != 43 {
            return false;
        }
        let now = Utc::now();
        self.entries
            .lock()
            .await
            .get(key)
            .filter(|session| session.unlocked && session.expires > now)
            .and_then(|session| session.runtimes.get(&hash(token)))
            .is_some_and(|expires| *expires > now)
    }
}

pub struct AttemptLimit {
    entries: Mutex<(Instant, u16)>,
}

impl AttemptLimit {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new((Instant::now(), 0)),
        }
    }

    pub async fn admit(&self, max: u16, interval: Duration) -> bool {
        let mut state = self.entries.lock().await;
        if state.0.elapsed() >= interval {
            *state = (Instant::now(), 0);
        }
        if state.1 >= max {
            return false;
        }
        state.1 += 1;
        true
    }
}
