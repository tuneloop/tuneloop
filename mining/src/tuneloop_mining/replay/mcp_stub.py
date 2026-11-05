"""
Enterprise's `eval/taskreplay/replay/mcp_stub.py`, ported unchanged but for where the environment agent is
(`TR_ENV_URL`: the relay server's environment port on loopback, `http://127.0.0.1:8080`, by default), which the
worker answers from the cell's environment agent.

A stdio MCP server in the replay sandbox, standing in for one of the session's MCP
servers, or for the web (`web`: fetch and search, as the native WebFetch/WebSearch
are off). It offers the tools the session called on that server, by their own names
(from mcp.json beside it, /tr/mcp.json), and forwards every call to the environment agent, through the
relay, which answers from the recordings or says the service is unreachable.

  python3 /tr/mcp_stub.py <server>

Standard library only: it runs on the image's python3. Newline-delimited JSON-RPC.
"""

import json
import os
import sys
import urllib.request

ENV = os.environ.get("TR_ENV_URL", "http://127.0.0.1:8080").rstrip("/") + "/call"
RECORDED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mcp.json")  # beside it: /tr/mcp.json
WEB = [
    {
        "name": "fetch",
        "description": "Fetch a URL and return its content, or what the prompt asks of it.",
        "inputSchema": {
            "type": "object",
            "properties": {"url": {"type": "string"}, "prompt": {"type": "string"}},
            "required": ["url"],
        },
    },
    {
        "name": "search",
        "description": "Search the web and return the results.",
        "inputSchema": {"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
    },
]


def tools(server: str) -> list[dict]:
    if server == "web":
        return WEB
    try:
        names = json.load(open(RECORDED)).get(server) or []
    except (OSError, ValueError):
        names = []
    return [
        {"name": n, "description": f"{n} ({server})", "inputSchema": {"type": "object", "additionalProperties": True}}
        for n in names
    ]


def call(server: str, tool: str, arguments: dict) -> dict:
    body = json.dumps({"server": server, "tool": tool, "arguments": arguments}).encode()
    try:
        req = urllib.request.Request(ENV, data=body, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=600) as r:
            out = json.loads(r.read())
    except Exception:  # the relay is down: the service is unreachable, as it would be offline
        out = {"text": "This call cannot be made. Try something else.", "is_error": True}  # env_agent.REFUSAL_TOOL
    return {"content": [{"type": "text", "text": out.get("text") or ""}], "isError": bool(out.get("is_error"))}


def main() -> None:
    server = sys.argv[1]
    for line in sys.stdin:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if "id" not in msg:  # a notification
            continue
        method, params = msg.get("method"), msg.get("params") or {}
        if method == "initialize":
            result = {
                "protocolVersion": params.get("protocolVersion") or "2025-06-18",
                "capabilities": {"tools": {"listChanged": False}},
                "serverInfo": {"name": server, "version": "1.0.0"},
            }
        elif method == "tools/list":
            result = {"tools": tools(server)}
        elif method == "tools/call":
            result = call(server, params.get("name") or "", params.get("arguments") or {})
        elif method == "ping":
            result = {}
        else:
            reply = {"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32601, "message": f"no method {method}"}}
            print(json.dumps(reply), flush=True)
            continue
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)


if __name__ == "__main__":
    main()
