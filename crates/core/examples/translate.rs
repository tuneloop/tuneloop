//! Translate a captured request body on stdin and describe the result.
//!
//! `router show <id> --request | cargo run -p tuneloop-core --example translate`
//!
//! Exists because the interesting failures in a conversion only appear against
//! real client bodies — a hand-written fixture has whatever shape the author
//! imagined, which is how three capture bugs got past a mock built from the
//! documented Responses shape.

use std::io::Read;

use tuneloop_core::translate::responses_to_anthropic;

fn main() {
    let mut body = Vec::new();
    if let Err(error) = std::io::stdin().read_to_end(&mut body) {
        eprintln!("reading stdin: {error}");
        std::process::exit(1);
    }

    let translated = match responses_to_anthropic(&body, "claude-haiku-4-5") {
        Ok(translated) => translated,
        Err(error) => {
            eprintln!("translating: {error}");
            std::process::exit(1);
        }
    };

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
