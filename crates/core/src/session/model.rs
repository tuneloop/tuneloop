//! The session model, as JSON.
//!
//! A port of enterprise's `packages/core/src/core/model.ts`: the contract every
//! analysis job reads and every adapter produces. The rebuilt session is stored
//! as this document (`session_blobs`), and the readers downstream are written
//! against its field names, so serde renames to them here rather than the
//! readers learning a second spelling.
//!
//! Only what an adapter here fills in is declared. The transcript-only fields
//! (`isMeta`, `seq`) are absent because nothing on the wire carries them;
//! `seq` is assigned downstream. `uuid` and `parentUuid` are the rebuild's
//! own, from where it placed each message, and `requestId` is the gateway's.
//! A local import (`control-plane/packages/import`) writes this document too,
//! from a transcript: its `requestId` and `turnKind` name turns rather than
//! requests ([`super::imported`]).

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Cache creation split by TTL: disjoint, so the total write is the sum.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_create_5m: u64,
    pub cache_create_1h: u64,
    pub cache_read: u64,
}

impl TokenUsage {
    pub fn add(&mut self, other: &TokenUsage) {
        self.input += other.input;
        self.output += other.output;
        self.cache_create_5m += other.cache_create_5m;
        self.cache_create_1h += other.cache_create_1h;
        self.cache_read += other.cache_read;
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentBlock {
    Text {
        text: String,
    },
    Thinking {
        text: String,
    },
    ToolUse {
        id: String,
        name: String,
        input: Value,
    },
    ToolResult {
        #[serde(rename = "toolUseId")]
        tool_use_id: String,
        #[serde(rename = "isError")]
        is_error: bool,
        content: Value,
    },
    /// An image the developer sent, without its bytes: its media type, and
    /// the sha256 of its bytes (the blob store's name for them), by which a
    /// reader finds them in the request that carried the message
    /// (`requestId`). No hash for one sent by reference (a URL, a file id):
    /// no request holds its bytes.
    Image {
        #[serde(rename = "mediaType", default, skip_serializing_if = "Option::is_none")]
        media_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
    },
    /// A file the developer sent (a PDF, a text file), kept as an image is.
    Document {
        #[serde(rename = "mediaType", default, skip_serializing_if = "Option::is_none")]
        media_type: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        sha256: Option<String>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    User(UserMessage),
    Assistant(AssistantMessage),
    System(SystemEvent),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserMessage {
    /// This event's id, and the id of the one it follows on its branch:
    /// enterprise's `uuid` and `parentUuid`. A rewind's new branch follows the
    /// message it went back to; the first message after a compaction or a
    /// break follows none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    pub is_sidechain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// Part of a branch a rewind left, which the conversation did not go on
    /// with. Written only when true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub abandoned: bool,
    /// The captured request that first carried it (`requests.id`). On a
    /// message that opens a turn, that request is where the classifier's
    /// labels for the turn are. A transcript has no requests, so an import's
    /// names the turn the message opens or goes with instead, by the id of
    /// the turn's first message, on the messages the developer sent only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// Whose turn the message opens, `user` or `subagent`, as
    /// `requests.turn_kind` names the two kinds that open one. An import's
    /// alone: a captured turn's kind is its row's, so the rebuild never writes
    /// it and a captured document is the bytes it always was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_kind: Option<String>,
    pub text: String,
    pub blocks: Vec<ContentBlock>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantMessage {
    /// This event's id, and the id of the one it follows on its branch:
    /// enterprise's `uuid` and `parentUuid`. A rewind's new branch follows the
    /// message it went back to; the first message after a compaction or a
    /// break follows none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    pub is_sidechain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// Part of a branch a rewind left, which the conversation did not go on
    /// with. Written only when true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub abandoned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The captured request this is the reply to (`requests.id`): what ties
    /// a reply's cost to the block it is in (docs/internal/artifacts.md §3). Absent on
    /// a message that was not served here, such as one a client sent as
    /// history that capture never saw answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    pub blocks: Vec<ContentBlock>,
    pub usage: TokenUsage,
    /// What the gateway recorded this turn costing. `model.ts` reserves this
    /// for a source that computes its own cost; the gateway is one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemEvent {
    /// On a mark that starts a history again -- a compaction, a break, a
    /// gap -- the last message before it, as Claude Code's `compact_boundary`
    /// records it: the conversation goes on through it, the context does not.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logical_parent_uuid: Option<String>,
    /// This event's id, and the id of the one it follows on its branch:
    /// enterprise's `uuid` and `parentUuid`. A rewind's new branch follows the
    /// message it went back to; the first message after a compaction or a
    /// break follows none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_uuid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    pub is_sidechain: bool,
    /// The subagent whose thread it is in, as on its messages.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// Part of a branch a rewind left, which the conversation did not go on
    /// with. Written only when true.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub abandoned: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subtype: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Vendor-neutral classification of a tool call.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CanonicalAction {
    FileWrite,
    FileRead,
    Shell,
    Search,
    TaskSpawn,
    McpCall,
    Web,
    Todo,
    Skill,
    Other,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Target {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    pub ok: bool,
    pub is_error: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw: Option<Value>,
}

/// A `tool_use` joined to its `tool_result`, classified.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    /// For a call made inside another -- a call in Codex's `exec` program --
    /// the `tool_use` it was made in. That one is then not a call of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
    pub name: String,
    pub action: CanonicalAction,
    pub input: Value,
    pub target: Target,
    pub result: ToolResult,
    pub is_sidechain: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Project {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

/// A subagent spawned in this session, linked to the call that spawned it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentMeta {
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_use_id: Option<String>,
}

/// What a session declared about its git state, as the wire showed it: where
/// it started, and each opening request's headers. The gateway's own; a
/// transcript has none. Read by task mining (`mining/`), which resolves the
/// start against the organization's repo mirror. What the session's commands
/// did is in its calls, which mining reads itself.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start: Option<GitStart>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub events: Vec<GitEvent>,
}

/// Where a session's evidence for its starting state came from, best first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GitSource {
    /// `x-tuneloop-repo`, `x-tuneloop-commit`, `x-tuneloop-branch`: declared
    /// by the client.
    TuneloopHeader,
    /// Codex's `x-codex-turn-metadata.workspaces`, on every user turn.
    CodexHeader,
    /// A Codex rollout's own record of its checkout (`session_meta.git`):
    /// written by a local import (`control-plane/packages/import`), never by
    /// the rebuild.
    CodexSessionMeta,
    /// The git status block Claude Code puts in its first user message.
    ClaudeCodeGitStatus,
    /// The working directory alone, from the agent's system prompt.
    WorkingDirectory,
}

/// Where a session started: its checkout, as well as the wire says.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStart {
    pub source: GitSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// A remote URL, as the client gave it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The commit, as given: full, or short as Claude Code shows it. With
    /// `source` `git_commit` it is the session's own first commit, and the
    /// start is its parent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    /// Uncommitted work in the checkout, when the evidence says.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dirty_files: Vec<String>,
}

/// A point in the session that fixed or moved a checkout's state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitEvent {
    pub source: GitSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ts: Option<String>,
    /// The request whose headers it was read from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    /// The subagent whose thread it was in; absent on the main thread.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
    /// The checkout it is about, when the evidence names one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dirty: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Raw {
    pub path: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    /// Namespaced, `<source>:<session id>`.
    pub id: String,
    pub session_id: String,
    pub source: String,
    pub provider: String,
    pub project: Project,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at: Option<String>,
    pub models: Vec<String>,
    pub tokens: TokenUsage,
    pub events: Vec<Event>,
    pub tool_calls: Vec<ToolCall>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagents: Option<Vec<SubagentMeta>>,
    /// What it said about its git state (`GitState`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<GitState>,
    pub raw: Raw,
}
