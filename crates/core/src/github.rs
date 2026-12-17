//! The names repos go by on GitHub (docs/internal/session-analytics.md, E4): what a
//! session's git remote says about which repository it was in. The App's
//! token and the repo mirror are the mining service's (`mining/`).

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
