//! An organization's GitHub App: the token it signs, and the names repos go by
//! (docs/session-analytics.md, E4: the App and a repo mirror).
//!
//! The App's private key is the only GitHub credential kept (`org_github`,
//! sealed). Everything else is minted from it when needed: a JWT the key signs,
//! good for ten minutes, buys an installation token good for an hour. Neither
//! is stored.

use base64::Engine;

/// How long the App's JWT is good for. GitHub refuses one that expires more
/// than ten minutes after it is issued, and `iat` is set a minute early.
const JWT_LIFETIME_S: u64 = 9 * 60;

/// `iat` this far in the past, against the clocks disagreeing, as GitHub's
/// guide asks.
const CLOCK_DRIFT_S: u64 = 60;

#[derive(Debug, thiserror::Error)]
pub enum JwtError {
    #[error("the App's private key is not a PEM RSA key")]
    NotPem,
    #[error("the App's private key was refused: {0}")]
    Rejected(String),
    #[error("signing failed")]
    Signing,
}

/// The JWT the App authenticates as: RS256, issued by its client ID (which
/// GitHub recommends over the numeric id), a minute in the past to allow for
/// clock drift, and expiring inside GitHub's ten minutes. `pem` is the key
/// GitHub handed over at registration (PKCS#1), or the same in PKCS#8.
pub fn app_jwt(client_id: &str, pem: &str, now: u64) -> Result<String, JwtError> {
    let der = pem_der(pem).ok_or(JwtError::NotPem)?;
    let key = ring::signature::RsaKeyPair::from_der(&der)
        .or_else(|_| ring::signature::RsaKeyPair::from_pkcs8(&der))
        .map_err(|e| JwtError::Rejected(e.to_string()))?;

    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let iat = now.saturating_sub(CLOCK_DRIFT_S);
    let header = b64.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    // Written by hand so the claims keep this order (`json!` sorts its keys),
    // the order the control plane's `appJwt` writes them in: the same key and
    // time then sign the same token on both sides.
    let claims = b64.encode(format!(
        r#"{{"iat":{iat},"exp":{},"iss":{}}}"#,
        iat + JWT_LIFETIME_S,
        serde_json::Value::from(client_id)
    ));
    let signed = format!("{header}.{claims}");

    let mut signature = vec![0; key.public().modulus_len()];
    key.sign(
        &ring::signature::RSA_PKCS1_SHA256,
        &ring::rand::SystemRandom::new(),
        signed.as_bytes(),
        &mut signature,
    )
    .map_err(|_| JwtError::Signing)?;
    Ok(format!("{signed}.{}", b64.encode(signature)))
}

/// The DER inside a PEM block: its base64 lines between the markers.
fn pem_der(pem: &str) -> Option<Vec<u8>> {
    let mut lines = pem.lines().map(str::trim).filter(|l| !l.is_empty());
    if !lines.next()?.starts_with("-----BEGIN") {
        return None;
    }
    let body: String = lines.take_while(|l| !l.starts_with("-----END")).collect();
    base64::engine::general_purpose::STANDARD.decode(body).ok()
}

/// A repository as GitHub names it: the host, and `owner/name` in lower case
/// (GitHub's names are case-insensitive, so this is what two spellings match
/// on).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoName {
    pub host: String,
    pub full_name: String,
}

/// The repository a git remote names, in any of the forms a developer's
/// machine shows one: `git@host:owner/name.git`, `ssh://git@host/owner/name`,
/// `https://[user[:token]@]host/owner/name[.git]`, or a bare `host/owner/name`.
/// `None` for anything else, including a path with more than two segments: a
/// GitLab subgroup is not GitHub's shape.
pub fn repo_of_remote(remote: &str) -> Option<RepoName> {
    let remote = remote.trim();
    // `user@host:owner/name`, the scp-like form, has no scheme and a colon
    // before the path.
    let (host, path) = match remote.split_once("://") {
        Some((_, rest)) => {
            let (authority, path) = rest.split_once('/')?;
            let host = authority.rsplit('@').next()?;
            (host.split(':').next()?, path)
        }
        None => match remote.split_once(':') {
            Some((user_host, path)) if user_host.contains('@') => {
                (user_host.rsplit('@').next()?, path)
            }
            _ => remote.split_once('/')?,
        },
    };
    if !host.contains('.') {
        return None;
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let segments: Vec<&str> = path.split('/').collect();
    let [owner, name] = segments[..] else {
        return None;
    };
    if owner.is_empty() || name.is_empty() {
        return None;
    }
    Some(RepoName {
        host: host.to_ascii_lowercase(),
        full_name: format!("{owner}/{name}").to_ascii_lowercase(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A key made for these tests alone (`openssl genrsa -traditional 2048`),
    /// in the PKCS#1 form GitHub hands over, and the same key in PKCS#8.
    const TEST_KEY: &str = include_str!("../data/github-app-test-key.pem");
    const TEST_KEY_PKCS8: &str = include_str!("../data/github-app-test-key.pkcs8.pem");

    fn b64(part: &str) -> Vec<u8> {
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(part)
            .expect("base64url without padding")
    }

    /// The public half of the test key, for checking a signature: the key
    /// pair's own, so nothing outside this file is trusted.
    fn public_key(pem: &str) -> Vec<u8> {
        use ring::signature::KeyPair;
        let der = pem_body(pem);
        let pair = ring::signature::RsaKeyPair::from_der(&der)
            .or_else(|_| ring::signature::RsaKeyPair::from_pkcs8(&der))
            .expect("the test key");
        pair.public_key().as_ref().to_vec()
    }

    fn pem_body(pem: &str) -> Vec<u8> {
        let body: String = pem.lines().filter(|l| !l.starts_with("-----")).collect();
        base64::engine::general_purpose::STANDARD
            .decode(body)
            .unwrap()
    }

    #[test]
    fn the_apps_jwt_is_rs256_from_its_client_id_and_inside_githubs_ten_minutes() {
        let now = 1_793_000_000;
        let jwt = app_jwt("Iv23liTest", TEST_KEY, now).expect("signed");
        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);

        let header: serde_json::Value = serde_json::from_slice(&b64(parts[0])).unwrap();
        assert_eq!(header, serde_json::json!({"alg": "RS256", "typ": "JWT"}));
        let claims: serde_json::Value = serde_json::from_slice(&b64(parts[1])).unwrap();
        assert_eq!(claims["iss"], "Iv23liTest");
        let (iat, exp) = (
            claims["iat"].as_u64().unwrap(),
            claims["exp"].as_u64().unwrap(),
        );
        assert_eq!(iat, now - 60, "a minute early, for clock drift");
        assert!(
            exp > now && exp - iat <= 600,
            "GitHub refuses more than ten minutes"
        );

        let signed = format!("{}.{}", parts[0], parts[1]);
        ring::signature::UnparsedPublicKey::new(
            &ring::signature::RSA_PKCS1_2048_8192_SHA256,
            public_key(TEST_KEY),
        )
        .verify(signed.as_bytes(), &b64(parts[2]))
        .expect("signed by the App's key");
    }

    /// The control plane signs the App's JWT too (`appJwt` in
    /// `control-plane/packages/store/src/github.ts`). RS256 is deterministic,
    /// so for the same key, client id and time the two must write the same
    /// token, byte for byte. Regenerate the fixture with
    /// `npx tsx -e "…appJwt('Iv23liTest', pem, 1793000000)"` from
    /// `control-plane/` if either side's claims change on purpose.
    #[test]
    fn the_control_plane_signs_the_same_jwt() {
        let from_typescript = include_str!("../data/github-app-test-jwt.txt").trim();
        assert_eq!(
            app_jwt("Iv23liTest", TEST_KEY, 1_793_000_000).unwrap(),
            from_typescript
        );
    }

    #[test]
    fn a_pkcs8_key_signs_the_same_and_anything_else_is_refused() {
        assert!(app_jwt("Iv23liTest", TEST_KEY_PKCS8, 1_793_000_000).is_ok());
        assert!(matches!(
            app_jwt("Iv23liTest", "not a key", 1_793_000_000),
            Err(JwtError::NotPem)
        ));
        let broken = TEST_KEY.replace("MII", "AAA");
        assert!(app_jwt("Iv23liTest", &broken, 1_793_000_000).is_err());
    }

    #[test]
    fn a_remote_names_its_repo_in_every_form_a_machine_shows() {
        let github = |full_name: &str| {
            Some(RepoName {
                host: "github.com".into(),
                full_name: full_name.into(),
            })
        };
        for remote in [
            "git@github.com:Tuneloop/Router.git",
            "git@github.com:tuneloop/router",
            "ssh://git@github.com/tuneloop/router.git",
            "ssh://git@github.com:22/tuneloop/router.git",
            "https://github.com/tuneloop/router",
            "https://github.com/tuneloop/router.git/",
            "https://x-access-token:ghs_abc@github.com/tuneloop/router.git",
            "github.com/tuneloop/router",
        ] {
            assert_eq!(
                repo_of_remote(remote),
                github("tuneloop/router"),
                "{remote}"
            );
        }
        assert_eq!(
            repo_of_remote("git@ghe.acme.internal:platform/api.git"),
            Some(RepoName {
                host: "ghe.acme.internal".into(),
                full_name: "platform/api".into()
            })
        );
        for remote in [
            "",
            "origin",
            "/Users/x/projects/router",
            "https://gitlab.com/group/sub/repo.git",
        ] {
            assert_eq!(repo_of_remote(remote), None, "{remote}");
        }
    }
}
