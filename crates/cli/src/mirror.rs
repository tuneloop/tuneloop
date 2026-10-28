//! The repo mirror: an organization's repos, cloned where `router mine` can
//! read their history (docs/session-analytics.md, E4: the App and a repo
//! mirror).
//!
//! Each repo is a bare partial clone (`git clone --mirror --filter=blob:none`):
//! every ref, GitHub's `refs/pull/*` included, and every commit and tree, but a
//! file's contents only when something reads them. That is what resolving a
//! task's starting commit reads -- which commits exist, their parents, where a
//! branch stood at a time, whether a path exists at a commit -- and none of it
//! reads a file.
//!
//! Through the `git` command rather than a library: it is what developers'
//! machines ran to make the history being read. The installation token reaches
//! git as configuration in the environment, per command, so it is never
//! written into a remote URL, a config file or a process's arguments. A
//! partial clone fetches the contents it lacks on later commands too, which is
//! why every command carries it.

use std::path::{Path, PathBuf};
use std::time::SystemTime;

use anyhow::{bail, Context, Result};
use base64::Engine;

/// Where an organization's mirrors live: `<root>/<org>/<owner>/<name>.git`.
pub struct Mirrors {
    root: PathBuf,
}

/// One repo's mirror.
pub struct Mirror {
    path: PathBuf,
    /// The installation token, for the fetches a partial clone makes later.
    token: Option<String>,
}

impl Mirrors {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// The repo's mirror, cloned if it is not here yet and fetched if it is.
    /// `full_name` is `owner/name`; `url` is what to clone, and `token` the
    /// installation token for it (none for a local one).
    pub async fn open(
        &self,
        org_id: &str,
        full_name: &str,
        url: &str,
        token: Option<&str>,
    ) -> Result<Mirror> {
        let path = self.root.join(org_id).join(format!("{full_name}.git"));
        let mirror = Mirror {
            path,
            token: token.map(str::to_string),
        };
        if mirror.path.join("HEAD").exists() {
            // The URL again, in case the repo was renamed or moved since.
            must(
                mirror.at(["remote", "set-url", "origin", url]),
                "point the mirror at its repo",
            )
            .await?;
            must(
                mirror.at(["fetch", "--prune", "--quiet", "origin"]),
                "fetch the mirror",
            )
            .await?;
        } else {
            let parent = mirror.path.parent().expect("under the root");
            std::fs::create_dir_all(parent)
                .with_context(|| format!("making {}", parent.display()))?;
            let mut clone = git(token);
            clone
                .args(["clone", "--mirror", "--filter=blob:none", "--quiet", url])
                .arg(&mirror.path);
            must(clone, "clone the mirror").await?;
        }
        Ok(mirror)
    }
}

impl Mirror {
    /// The full hash of `rev` -- a hash, a short one, or a ref -- when it names
    /// a commit this mirror has.
    pub async fn commit(&self, rev: &str) -> Result<Option<String>> {
        let rev = format!("{rev}^{{commit}}");
        run(
            self.at(["rev-parse", "--verify", "--quiet", &rev]),
            "resolve a commit",
        )
        .await
    }

    /// A commit's parents, first parent first.
    pub async fn parents(&self, sha: &str) -> Result<Vec<String>> {
        let line = must(
            self.at(["rev-list", "--parents", "-n", "1", sha]),
            "read a commit's parents",
        )
        .await?;
        Ok(line
            .split_whitespace()
            .skip(1)
            .map(str::to_string)
            .collect())
    }

    /// Where `branch` stood at `at`: its newest first-parent commit committed
    /// by then. `None` when the branch is unknown or was younger than `at`.
    pub async fn tip_at(&self, branch: &str, at: SystemTime) -> Result<Option<String>> {
        let unix = at
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_secs());
        let before = format!("--before={unix}");
        let branch = format!("refs/heads/{branch}");
        let tip = run(
            self.at(["rev-list", "-1", "--first-parent", &before, &branch]),
            "find a branch's tip",
        )
        .await?;
        Ok(tip.filter(|sha| !sha.is_empty()))
    }

    /// Whether `path` existed at commit `sha`. Reads trees only.
    pub async fn has_path(&self, sha: &str, path: &str) -> Result<bool> {
        // `ls-tree`, not `cat-file -e`: the latter checks the file's contents
        // exist, which on a partial clone fetches them.
        let entry = run(self.at(["ls-tree", sha, "--", path]), "look up a path").await?;
        Ok(entry.is_some_and(|e| !e.is_empty()))
    }

    /// Make `branch` the default: what the repo's `HEAD` names.
    pub async fn point_head(&self, branch: &str) -> Result<()> {
        if branch.is_empty() {
            bail!("no default branch to point the mirror at");
        }
        let target = format!("refs/heads/{branch}");
        must(
            self.at(["symbolic-ref", "HEAD", &target]),
            "set the default branch",
        )
        .await?;
        Ok(())
    }

    /// The branch the repo's `HEAD` names: its default branch.
    pub async fn default_branch(&self) -> Result<Option<String>> {
        run(
            self.at(["symbolic-ref", "--short", "HEAD"]),
            "read the default branch",
        )
        .await
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// `git` in this mirror, with its token.
    fn at<const N: usize>(&self, args: [&str; N]) -> tokio::process::Command {
        let mut command = git(self.token.as_deref());
        command.arg("-C").arg(&self.path).args(args);
        command
    }
}

/// Which of `mirrors` holds the commit `rev` names, and its full hash: what a
/// session's commit hash says about which repo it was in.
pub async fn holding<'m>(mirrors: &'m [Mirror], rev: &str) -> Result<Option<(&'m Mirror, String)>> {
    for mirror in mirrors {
        if let Some(sha) = mirror.commit(rev).await? {
            return Ok(Some((mirror, sha)));
        }
    }
    Ok(None)
}

/// Bring an organization's mirrors up to date: each repo the installation
/// reaches cloned if it is new here, fetched if not. One repo that will not
/// clone does not stop the others; each says how it went.
///
/// `token` is the installation token, which each mirror keeps for the fetches
/// a partial clone makes later. It lapses after an hour, so a mirror used for
/// longer is opened again with a fresh one.
pub async fn sync(
    mirrors: &Mirrors,
    org_id: &str,
    repos: &[crate::github::Repo],
    token: Option<&str>,
) -> Vec<(crate::github::Repo, Result<Mirror>)> {
    let mut synced = Vec::with_capacity(repos.len());
    for repo in repos {
        let mirror = match mirrors
            .open(org_id, &repo.full_name, &repo.clone_url, token)
            .await
        {
            // A fetch moves branches but not which one is the default, so a
            // renamed default would keep its old name here. GitHub's listing
            // says what it is now.
            Ok(mirror) => mirror
                .point_head(&repo.default_branch)
                .await
                .map(|()| mirror),
            Err(error) => Err(error),
        };
        synced.push((repo.clone(), mirror));
    }
    synced
}

/// `git` with the token as an `Authorization` header, set through the
/// environment (`GIT_CONFIG_*`, git 2.31 and later).
fn git(token: Option<&str>) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("git");
    command.env("GIT_TERMINAL_PROMPT", "0").kill_on_drop(true);
    if let Some(token) = token {
        let basic =
            base64::engine::general_purpose::STANDARD.encode(format!("x-access-token:{token}"));
        command
            .env("GIT_CONFIG_COUNT", "1")
            .env("GIT_CONFIG_KEY_0", "http.extraHeader")
            .env(
                "GIT_CONFIG_VALUE_0",
                format!("Authorization: Basic {basic}"),
            );
    }
    command
}

/// Run it, and its standard output; a failure is an error naming what it was
/// for, with git's own words.
async fn must(mut command: tokio::process::Command, what: &str) -> Result<String> {
    let output = command
        .output()
        .await
        .with_context(|| format!("running git to {what}"))?;
    if !output.status.success() {
        bail!(
            "git could not {what}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        );
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Run it, and its standard output when it succeeds; `None` when git says no.
async fn run(mut command: tokio::process::Command, what: &str) -> Result<Option<String>> {
    let output = command
        .output()
        .await
        .with_context(|| format!("running git to {what}"))?;
    if !output.status.success() {
        return Ok(None);
    }
    Ok(Some(
        String::from_utf8_lossy(&output.stdout).trim().to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    /// A scratch directory of the test's own, removed when it ends.
    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let unique = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!("tl-mirror-{name}-{unique}"));
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    /// A repo standing in for GitHub's: commits at the times given, a
    /// feature branch, and partial clones allowed, as GitHub allows them.
    struct Upstream {
        dir: PathBuf,
    }

    impl Upstream {
        fn new(scratch: &Scratch, name: &str) -> Self {
            let dir = scratch.0.join(name);
            std::fs::create_dir_all(&dir).unwrap();
            let upstream = Self { dir };
            upstream.git(&["init", "-q", "-b", "main"]);
            upstream.git(&["config", "uploadpack.allowFilter", "true"]);
            upstream.git(&["config", "uploadpack.allowAnySHA1InWant", "true"]);
            upstream
        }

        fn git(&self, args: &[&str]) -> String {
            self.git_at(args, 1_790_000_000)
        }

        fn git_at(&self, args: &[&str], unix: u64) -> String {
            let date = format!("@{unix} +0000");
            let out = Command::new("git")
                .args(args)
                .current_dir(&self.dir)
                .env("GIT_AUTHOR_NAME", "t")
                .env("GIT_AUTHOR_EMAIL", "t@t")
                .env("GIT_COMMITTER_NAME", "t")
                .env("GIT_COMMITTER_EMAIL", "t@t")
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .output()
                .unwrap();
            assert!(
                out.status.success(),
                "git {args:?}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        }

        /// Write `path`, commit it at `unix`, and return the commit.
        fn commit(&self, path: &str, unix: u64) -> String {
            let file = self.dir.join(path);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(&file, format!("{path} at {unix}\n")).unwrap();
            self.git_at(&["add", path], unix);
            self.git_at(&["commit", "-q", "-m", path], unix);
            self.git(&["rev-parse", "HEAD"])
        }

        fn url(&self) -> String {
            format!("file://{}", self.dir.display())
        }
    }

    fn at(unix: u64) -> SystemTime {
        std::time::UNIX_EPOCH + std::time::Duration::from_secs(unix)
    }

    #[tokio::test]
    async fn a_mirror_answers_what_resolving_a_starting_commit_asks() {
        let scratch = Scratch::new("answers");
        let up = Upstream::new(&scratch, "router");
        let first = up.commit("src/a.rs", 1_790_000_000);
        let second = up.commit("src/b.rs", 1_790_001_000);
        up.git(&["checkout", "-q", "-b", "feature"]);
        let on_feature = up.commit("src/c.rs", 1_790_002_000);
        up.git(&["checkout", "-q", "main"]);

        let mirrors = Mirrors::new(scratch.0.join("mirrors"));
        let mirror = mirrors
            .open("org_alpha", "tuneloop/router", &up.url(), None)
            .await
            .expect("cloned");
        assert!(mirror.path().ends_with("org_alpha/tuneloop/router.git"));

        assert_eq!(mirror.commit(&second).await.unwrap(), Some(second.clone()));
        assert_eq!(
            mirror.commit(&second[..7]).await.unwrap(),
            Some(second.clone()),
            "a short hash, as Claude Code shows one"
        );
        assert_eq!(
            mirror.commit("feature").await.unwrap(),
            Some(on_feature.clone())
        );
        assert_eq!(mirror.commit(&"0".repeat(40)).await.unwrap(), None);

        assert_eq!(
            mirror.parents(&second).await.unwrap(),
            std::slice::from_ref(&first)
        );
        assert!(
            mirror.parents(&first).await.unwrap().is_empty(),
            "a root commit"
        );

        assert_eq!(
            mirror.tip_at("main", at(1_790_000_500)).await.unwrap(),
            Some(first.clone())
        );
        assert_eq!(
            mirror.tip_at("main", at(1_799_000_000)).await.unwrap(),
            Some(second.clone())
        );
        assert_eq!(
            mirror.tip_at("main", at(1_780_000_000)).await.unwrap(),
            None,
            "before it began"
        );
        assert_eq!(
            mirror.tip_at("nope", at(1_799_000_000)).await.unwrap(),
            None
        );

        assert!(mirror.has_path(&second, "src/b.rs").await.unwrap());
        assert!(
            !mirror.has_path(&first, "src/b.rs").await.unwrap(),
            "not yet written"
        );
        assert!(
            mirror.has_path(&second, "src").await.unwrap(),
            "a folder too"
        );

        assert_eq!(
            mirror.default_branch().await.unwrap().as_deref(),
            Some("main")
        );
    }

    #[tokio::test]
    async fn opening_a_mirror_again_fetches_what_is_new_and_pull_request_heads() {
        let scratch = Scratch::new("fetch");
        let up = Upstream::new(&scratch, "router");
        up.commit("src/a.rs", 1_790_000_000);
        let mirrors = Mirrors::new(scratch.0.join("mirrors"));
        mirrors
            .open("org_alpha", "tuneloop/router", &up.url(), None)
            .await
            .unwrap();

        let later = up.commit("src/b.rs", 1_790_001_000);
        // GitHub keeps a pull request's head under refs/pull/, where a deleted
        // branch's commits stay reachable.
        up.git(&["update-ref", "refs/pull/7/head", &later]);
        up.git(&["reset", "-q", "--hard", "HEAD~1"]);

        let mirror = mirrors
            .open("org_alpha", "tuneloop/router", &up.url(), None)
            .await
            .unwrap();
        assert_eq!(
            mirror.commit("refs/pull/7/head").await.unwrap(),
            Some(later.clone())
        );
        assert_eq!(mirror.commit(&later).await.unwrap(), Some(later));
    }

    /// The queries read commits and trees. A file's contents stay on the
    /// server, which is what keeps a large repo's mirror small.
    #[tokio::test]
    async fn the_queries_fetch_no_file_contents() {
        let scratch = Scratch::new("lazy");
        let up = Upstream::new(&scratch, "router");
        let first = up.commit("src/a.rs", 1_790_000_000);
        let second = up.commit("src/b.rs", 1_790_001_000);
        let mirrors = Mirrors::new(scratch.0.join("mirrors"));
        let mirror = mirrors
            .open("org_alpha", "tuneloop/router", &up.url(), None)
            .await
            .unwrap();
        // Objects the clone knows of and does not have: the files' contents.
        let missing = || {
            let out = Command::new("git")
                .args(["rev-list", "--objects", "--all", "--missing=print"])
                .current_dir(mirror.path())
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout)
                .lines()
                .filter(|l| l.starts_with('?'))
                .count()
        };
        assert_eq!(missing(), 2, "both files' contents left on the server");

        mirror.commit(&second[..7]).await.unwrap();
        mirror.parents(&second).await.unwrap();
        mirror.tip_at("main", at(1_790_000_500)).await.unwrap();
        assert!(mirror.has_path(&second, "src/b.rs").await.unwrap());
        assert!(!mirror.has_path(&first, "src/b.rs").await.unwrap());
        assert_eq!(missing(), 2, "still none fetched");
    }

    #[tokio::test]
    async fn syncing_mirrors_every_repo_and_says_which_would_not_clone() {
        let scratch = Scratch::new("sync");
        let router = Upstream::new(&scratch, "router");
        let tip = router.commit("src/a.rs", 1_790_000_000);
        let web = Upstream::new(&scratch, "web");
        web.commit("app.ts", 1_790_000_000);
        let repo = |name: &str, url: String| crate::github::Repo {
            full_name: format!("acme/{name}"),
            default_branch: "main".into(),
            clone_url: url,
            archived: false,
        };
        let repos = vec![
            repo("router", router.url()),
            repo("gone", format!("file://{}/nowhere", scratch.0.display())),
            repo("web", web.url()),
        ];
        let mirrors = Mirrors::new(scratch.0.join("mirrors"));

        let synced = sync(&mirrors, "org_alpha", &repos, None).await;
        let names: Vec<(&str, bool)> = synced
            .iter()
            .map(|(r, m)| (r.full_name.as_str(), m.is_ok()))
            .collect();
        assert_eq!(
            names,
            [
                ("acme/router", true),
                ("acme/gone", false),
                ("acme/web", true)
            ]
        );

        // Again, after the repo moved on: fetched, not cloned afresh.
        let later = router.commit("src/b.rs", 1_790_001_000);
        let synced = sync(&mirrors, "org_alpha", &repos[..1], None).await;
        let mirror = synced[0].1.as_ref().unwrap();
        assert_eq!(mirror.commit("main").await.unwrap(), Some(later));
        assert_eq!(
            mirror
                .parents(&mirror.commit("main").await.unwrap().unwrap())
                .await
                .unwrap(),
            [tip]
        );
    }

    /// A fetch moves branches, not which one is the default: a repo whose
    /// default was renamed would keep answering with the old name. Syncing
    /// takes the default from GitHub's own listing.
    #[tokio::test]
    async fn syncing_follows_a_renamed_default_branch() {
        let scratch = Scratch::new("rename");
        let up = Upstream::new(&scratch, "router");
        up.commit("src/a.rs", 1_790_000_000);
        let repo = |default: &str| crate::github::Repo {
            full_name: "acme/router".into(),
            default_branch: default.into(),
            clone_url: up.url(),
            archived: false,
        };
        let mirrors = Mirrors::new(scratch.0.join("mirrors"));
        let synced = sync(&mirrors, "org_alpha", &[repo("main")], None).await;
        assert_eq!(
            synced[0]
                .1
                .as_ref()
                .unwrap()
                .default_branch()
                .await
                .unwrap()
                .as_deref(),
            Some("main")
        );

        up.git(&["branch", "-m", "main", "trunk"]);
        let synced = sync(&mirrors, "org_alpha", &[repo("trunk")], None).await;
        let mirror = synced[0].1.as_ref().unwrap();
        assert_eq!(
            mirror.default_branch().await.unwrap().as_deref(),
            Some("trunk")
        );
        assert!(mirror.commit("trunk").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn the_repo_holding_a_commit_is_the_one_whose_history_has_it() {
        let scratch = Scratch::new("holding");
        let router = Upstream::new(&scratch, "router");
        router.commit("src/a.rs", 1_790_000_000);
        let web = Upstream::new(&scratch, "web");
        let in_web = web.commit("app.ts", 1_790_000_000);
        let mirrors = Mirrors::new(scratch.0.join("mirrors"));
        let both = vec![
            mirrors
                .open("org_alpha", "acme/router", &router.url(), None)
                .await
                .unwrap(),
            mirrors
                .open("org_alpha", "acme/web", &web.url(), None)
                .await
                .unwrap(),
        ];

        let (mirror, sha) = holding(&both, &in_web[..8]).await.unwrap().expect("found");
        assert!(mirror.path().ends_with("acme/web.git"));
        assert_eq!(sha, in_web);
        assert!(holding(&both, &"f".repeat(40)).await.unwrap().is_none());
    }
}
