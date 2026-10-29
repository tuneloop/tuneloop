//! The GitHub calls `router mine` makes as an organization's App: an
//! installation token, and the repos the installation reaches.
//!
//! What each request is and how each answer reads are plain functions, tested
//! without a network; `Github` only sends them.

use std::time::{Duration, SystemTime};

use anyhow::{bail, Context, Result};
use serde_json::Value;
use tuneloop_core::github::app_jwt;
use tuneloop_core::sealed::ConfigKey;
use tuneloop_core::store::GithubApp;

use crate::http;

/// github.com's API. A setting, for GitHub Enterprise Server later.
pub const API: &str = "https://api.github.com";

/// The API version requests are written against.
const VERSION: &str = "2026-03-10";

/// Repos per page: GitHub's maximum.
const PER_PAGE: usize = 100;

/// A repo the installation reaches.
#[derive(Debug, Clone, PartialEq)]
pub struct Repo {
    /// `owner/name`, as GitHub spells it.
    pub full_name: String,
    pub default_branch: String,
    pub clone_url: String,
    pub archived: bool,
}

/// An installation token and when it lapses.
#[derive(Debug, Clone)]
pub struct Token {
    pub token: String,
    pub expires_at: SystemTime,
}

/// The installation token request: `(url, body)`. All the installation's
/// repos, with all the App's (read-only) permissions.
pub fn token_request(api: &str, installation_id: i64) -> (String, Vec<u8>) {
    (
        format!("{api}/app/installations/{installation_id}/access_tokens"),
        Vec::new(),
    )
}

/// The token GitHub answered with.
pub fn token_of(answer: &Value) -> Result<Token> {
    let (Some(token), Some(expires_at)) = (answer["token"].as_str(), answer["expires_at"].as_str())
    else {
        bail!("GitHub answered with no token: {answer}");
    };
    let expires_at = tuneloop_core::time::unix_of_iso8601(expires_at)
        .with_context(|| format!("a token expiring at `{expires_at}`"))?;
    Ok(Token {
        token: token.to_string(),
        expires_at: std::time::UNIX_EPOCH + Duration::from_secs(expires_at),
    })
}

/// One page of the installation's repos.
pub fn repos_url(api: &str, page: usize) -> String {
    format!("{api}/installation/repositories?per_page={PER_PAGE}&page={page}")
}

/// The repos on one page, and whether there is another.
pub fn repos_of(answer: &Value, page: usize) -> Result<(Vec<Repo>, bool)> {
    let Some(listed) = answer["repositories"].as_array() else {
        bail!("GitHub answered with no repositories: {answer}");
    };
    let repos = listed
        .iter()
        .map(|r| {
            let field = |name: &str| {
                r[name]
                    .as_str()
                    .map(str::to_string)
                    .with_context(|| format!("a repository with no `{name}`"))
            };
            Ok(Repo {
                full_name: field("full_name")?,
                default_branch: field("default_branch")?,
                clone_url: field("clone_url")?,
                archived: r["archived"].as_bool().unwrap_or(false),
            })
        })
        .collect::<Result<Vec<_>>>()?;
    let total = answer["total_count"].as_u64().unwrap_or(0) as usize;
    Ok((repos, page * PER_PAGE < total))
}

/// The headers every request carries, with this bearer.
fn headers(bearer: &str) -> [(&'static str, String); 4] {
    [
        ("authorization", format!("Bearer {bearer}")),
        ("accept", "application/vnd.github+json".to_string()),
        ("x-github-api-version", VERSION.to_string()),
        // GitHub refuses a request with no user agent.
        ("user-agent", "tuneloop-router".to_string()),
    ]
}

/// An organization's App, ready to make calls as.
pub struct Github<'a> {
    client: &'a http::Client,
    api: String,
    client_id: String,
    installation_id: i64,
    pem: String,
}

impl<'a> Github<'a> {
    /// The App, its key opened. Refused while it has no installation: there
    /// is nothing it can reach yet.
    pub fn new(
        client: &'a http::Client,
        app: &GithubApp,
        key: &ConfigKey,
        org_id: &str,
    ) -> Result<Self> {
        let Some(installation_id) = app.installation_id else {
            bail!(
                "the GitHub App `{}` is registered but not installed",
                app.app_slug
            );
        };
        let pem = key
            .open(&app.private_key, org_id)
            .map_err(|e| anyhow::anyhow!("opening the GitHub App's key: {e}"))?;
        Ok(Self {
            client,
            api: API.to_string(),
            client_id: app.client_id.clone(),
            installation_id,
            pem,
        })
    }

    /// An installation token, good for an hour.
    pub async fn token(&self) -> Result<Token> {
        let now = SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let jwt = app_jwt(&self.client_id, &self.pem, now)?;
        let (url, body) = token_request(&self.api, self.installation_id);
        let headers = headers(&jwt);
        let headers: Vec<(&str, &str)> = headers.iter().map(|(n, v)| (*n, v.as_str())).collect();
        let answer = self
            .client
            .send(::http::Method::POST, &url, &headers, body)
            .await
            .context("asking GitHub for an installation token")?;
        token_of(&answer)
    }

    /// Every repo the installation reaches, archived ones included.
    pub async fn repos(&self, token: &Token) -> Result<Vec<Repo>> {
        let headers = headers(&token.token);
        let headers: Vec<(&str, &str)> = headers.iter().map(|(n, v)| (*n, v.as_str())).collect();
        let mut repos = Vec::new();
        for page in 1.. {
            let answer = self
                .client
                .send(
                    ::http::Method::GET,
                    &repos_url(&self.api, page),
                    &headers,
                    Vec::new(),
                )
                .await
                .context("listing the GitHub App's repos")?;
            let (more, next) = repos_of(&answer, page)?;
            repos.extend(more);
            if !next {
                break;
            }
        }
        Ok(repos)
    }
}

/// Whether a token has this long left. A clone or fetch can take a while, so
/// a token about to lapse is replaced rather than used.
pub fn fresh(token: &Token, margin: Duration) -> bool {
    token
        .expires_at
        .duration_since(SystemTime::now())
        .is_ok_and(|left| left > margin)
}

/// A token as `router github-token` prints it, for a process that runs git
/// itself (the mining service): the token and when it lapses.
pub fn token_json(token: &Token) -> String {
    let millis = token
        .expires_at
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64);
    serde_json::json!({
        "token": token.token,
        "expires_at": tuneloop_core::time::iso8601_of(millis),
    })
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_token_prints_as_json_with_its_expiry() {
        let token = Token {
            token: "ghs_abc".into(),
            expires_at: std::time::UNIX_EPOCH + Duration::from_secs(1_793_217_600),
        };
        let printed: Value = serde_json::from_str(&token_json(&token)).unwrap();
        assert_eq!(
            printed,
            json!({"token": "ghs_abc", "expires_at": "2026-10-28T20:00:00.000Z"})
        );
    }

    #[test]
    fn a_token_is_asked_for_the_installation_and_read_with_its_expiry() {
        let (url, body) = token_request(API, 456);
        assert_eq!(
            url,
            "https://api.github.com/app/installations/456/access_tokens"
        );
        assert!(
            body.is_empty(),
            "all its repos, with all the App's permissions"
        );

        let token = token_of(&json!({
            "token": "ghs_abc", "expires_at": "2026-10-28T20:00:00Z",
            "permissions": {"contents": "read"}
        }))
        .unwrap();
        assert_eq!(token.token, "ghs_abc");
        assert_eq!(
            token.expires_at,
            std::time::UNIX_EPOCH + Duration::from_secs(1_793_217_600)
        );
        assert!(token_of(&json!({"message": "Bad credentials"})).is_err());
    }

    #[test]
    fn repos_are_read_a_page_at_a_time_until_a_short_one() {
        assert_eq!(
            repos_url(API, 2),
            "https://api.github.com/installation/repositories?per_page=100&page=2"
        );
        let repo = |n: usize| {
            json!({"full_name": format!("acme/r{n}"), "default_branch": "main",
                   "clone_url": format!("https://github.com/acme/r{n}.git"), "archived": n == 0})
        };
        let full: Vec<Value> = (0..100).map(repo).collect();
        let (repos, more) =
            repos_of(&json!({"total_count": 101, "repositories": full}), 1).unwrap();
        assert_eq!(repos.len(), 100);
        assert!(more);
        assert_eq!(
            repos[0],
            Repo {
                full_name: "acme/r0".into(),
                default_branch: "main".into(),
                clone_url: "https://github.com/acme/r0.git".into(),
                archived: true
            }
        );
        let (repos, more) =
            repos_of(&json!({"total_count": 101, "repositories": [repo(100)]}), 2).unwrap();
        assert_eq!((repos.len(), more), (1, false));
        assert!(repos_of(&json!({"message": "Not Found"}), 1).is_err());
    }

    #[test]
    fn a_token_about_to_lapse_is_not_fresh() {
        let token = |in_s: u64| Token {
            token: "t".into(),
            expires_at: SystemTime::now() + Duration::from_secs(in_s),
        };
        assert!(fresh(&token(3600), Duration::from_secs(600)));
        assert!(!fresh(&token(300), Duration::from_secs(600)));
    }
}
