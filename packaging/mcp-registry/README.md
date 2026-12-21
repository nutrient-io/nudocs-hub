# Connecting MCP Clients to NuDocs Hub

NuDocs Hub exposes a stateless **Streamable HTTP** MCP server at `<APP_ORIGIN>/mcp` with built-in **OAuth 2.1 + PKCE** discovery (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and RFC 7591 Dynamic Client Registration at `/oauth/register`), plus native MCP Skills serving [`skills/artifact-hub/SKILL.md`](../../skills/artifact-hub/SKILL.md).

> **Note on `https://hub.nudocs.ai`:** `https://hub.nudocs.ai` is a static public product & read-only preview site — it does **not** host a live `/mcp` backend in `v0.1.4`. Point your MCP clients and CLI to your **local Docker quickstart** (`http://hub.localhost:8080/mcp`) or your **self-hosted deployment** (`https://hub.yourdomain.com/mcp`).

---

## 1. Self-Hosted & Local Client Quick-Connect (`v0.1.4`)

### Claude Code

```sh
# Local Docker Compose quickstart:
claude mcp add --transport http nudocs-hub http://hub.localhost:8080/mcp

# Self-hosted team hub:
claude mcp add --transport http nudocs-hub https://hub.yourdomain.com/mcp
```

### Cursor / Generic MCP JSON (`mcp.json`)

```json
{
  "mcpServers": {
    "nudocs-hub": {
      "url": "https://hub.yourdomain.com/mcp"
    }
  }
}
```

### Claude Desktop / Cowork & ChatGPT (Custom Connector)

- Connector URL: `https://hub.yourdomain.com/mcp`
- Authentication: OAuth 2.1 + PKCE (discovered automatically via `/.well-known/oauth-protected-resource/mcp`)

### Standalone CLI (`nudocs-hub` / `nhub`) for Codex & Shell Agents

```sh
curl -q --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/cli-v0.1.1/packages/cli/install.sh | NUDOCS_HUB_VERSION=0.1.1 sh
export PATH="$HOME/.local/bin:$PATH"
nhub login --url http://hub.localhost:8080     # or https://hub.yourdomain.com
```

---

## 2. Hosted MCP Registry Template (Deferred to `v0.2` Managed Cloud)

[`server.template.json`](server.template.json) is a template manifest for the Official Model Context Protocol Registry (`registry.modelcontextprotocol.io`). Replace `https://hub.yourdomain.com/mcp` with a live, publicly reachable Streamable HTTP `/mcp` deployment before publishing to hosted connector directories (such as `registry.modelcontextprotocol.io`, Claude Connectors, Cursor Directory, Smithery, or Glama).
