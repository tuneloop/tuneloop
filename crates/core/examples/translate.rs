//! Translate a captured request body on stdin and describe the result.
//!
//! `router show <id> --request | cargo run -p tuneloop-core --example translate`
//!
//! `--to chat` runs the Anthropic -> chat-completions conversion instead of the
//! default Responses -> Anthropic one, and `--to-responses` the Anthropic ->
//! Responses one. `--emit` prints the converted body on stdout rather than the
//! summary, so a real captured request can be piped straight at a provider to
//! see whether it is accepted.
//!
//! Exists because the interesting failures in a conversion only appear against
//! real client bodies — a hand-written fixture has whatever shape the author
//! imagined, which is how three capture bugs got past a mock built from the
//! documented Responses shape.

use std::io::Read;

use tuneloop_core::translate::{
    anthropic_to_chat_completions, anthropic_to_responses, responses_to_anthropic, Upstream,
};

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let to_chat = args.iter().any(|a| a == "--to-chat" || a == "chat");
    let to_responses = args.iter().any(|a| a == "--to-responses");
    let emit = args.iter().any(|a| a == "--emit");
    let model = args
        .iter()
        .position(|a| a == "--model")
        .and_then(|i| args.get(i + 1))
        .cloned();

    let mut body = Vec::new();
    if let Err(error) = std::io::stdin().read_to_end(&mut body) {
        eprintln!("reading stdin: {error}");
        std::process::exit(1);
    }

    let result = if to_chat {
        anthropic_to_chat_completions(&body, model.as_deref().unwrap_or("glm-5.3"))
    } else if to_responses {
        // Reasoning is carried back only to the provider that issued it.
        let provider = args
            .iter()
            .position(|a| a == "--provider")
            .and_then(|i| args.get(i + 1))
            .map_or("example", String::as_str);
        let model = model.as_deref().unwrap_or("gpt-6-astra");
        anthropic_to_responses(&body, &Upstream::new(provider, model))
    } else {
        responses_to_anthropic(&body, model.as_deref().unwrap_or("claude-haiku-4-5"))
    };
    let translated = match result {
        Ok(translated) => translated,
        Err(error) => {
            eprintln!("translating: {error}");
            std::process::exit(1);
        }
    };

    if emit {
        use std::io::Write;
        std::io::stdout().write_all(&translated.body).ok();
        return;
    }

    let value: serde_json::Value = match serde_json::from_slice(&translated.body) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("the conversion produced invalid JSON: {error}");
            std::process::exit(1);
        }
    };

    let count = |key: &str| {
        value
            .get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0)
    };

    println!(
        "  {} bytes in, {} bytes out",
        body.len(),
        translated.body.len()
    );
    if to_responses {
        let empty = Vec::new();
        let kinds = |key: &str| -> Vec<String> {
            value
                .get(key)
                .and_then(|v| v.as_array())
                .unwrap_or(&empty)
                .iter()
                .map(|item| {
                    item["type"]
                        .as_str()
                        .or(item["role"].as_str())
                        .unwrap_or("?")
                        .to_string()
                })
                .collect()
        };
        println!("  model       {}", value["model"]);
        println!("  input       {:?}", kinds("input"));
        println!("  tools       {:?}", kinds("tools"));
        println!("  dropped     {:?}", translated.dropped);
        return;
    }
    println!("  model       {}", value["model"]);
    println!("  max_tokens  {}", value["max_tokens"]);
    println!("  stream      {}", translated.stream);
    println!(
        "  system      {} blocks, {} bytes",
        count("system"),
        value
            .get("system")
            .and_then(|v| v.as_array())
            .map(|blocks| blocks
                .iter()
                .filter_map(|b| b.get("text").and_then(|t| t.as_str()))
                .map(str::len)
                .sum::<usize>())
            .unwrap_or(0)
    );
    println!("  messages    {}", count("messages"));
    println!("  tools       {}", count("tools"));
    if to_chat {
        let empty = Vec::new();
        let messages = value
            .get("messages")
            .and_then(|v| v.as_array())
            .unwrap_or(&empty);
        let roles: Vec<&str> = messages
            .iter()
            .map(|m| m["role"].as_str().unwrap_or("?"))
            .collect();
        let with_tool_calls = messages
            .iter()
            .filter(|m| m.get("tool_calls").is_some())
            .count();
        let with_reasoning = messages
            .iter()
            .filter(|m| m.get("reasoning_content").is_some())
            .count();
        println!("  roles       {roles:?}");
        println!("  tool_calls  {with_tool_calls} messages carry them");
        println!("  reasoning   {with_reasoning} messages carry reasoning_content");
        println!("  stream_opts {}", value["stream_options"]);
        println!("  dropped     {:?}", translated.dropped);
        return;
    }

    let empty = Vec::new();
    for tool in value
        .get("tools")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty)
    {
        println!(
            "    {:<20} description {} chars, schema {}",
            tool["name"].as_str().unwrap_or("?"),
            tool["description"].as_str().unwrap_or("").len(),
            serde_json::to_string(&tool["input_schema"])
                .unwrap_or_default()
                .len(),
        );
    }

    let mut roles: Vec<(&str, usize)> = Vec::new();
    for message in value
        .get("messages")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty)
    {
        let role = message["role"].as_str().unwrap_or("?");
        let blocks = message["content"].as_array().map(|a| a.len()).unwrap_or(0);
        roles.push((role, blocks));
    }
    println!("  message roles (blocks): {roles:?}");
    println!("  dropped     {:?}", translated.dropped);
}
