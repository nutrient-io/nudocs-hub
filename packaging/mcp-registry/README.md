# Connecting MCP Clients to NuDocs Hub

NuDocs Hub exposes a stateless **Streamable HTTP** MCP server at `<APP_ORIGIN>/mcp` with built-in **OAuth 2.1 + PKCE** discovery (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`, and RFC 7591 Dynamic Client Registration at `/oauth/register`), plus native MCP Skills serving [`skills/artifact-hub/SKILL.md`](../../skills/artifact-hub/SKILL.md).

> [hub.nudocs.ai](https://hub.nudocs.ai) hosts the product site and read-only previews. For a live `/mcp` endpoint, [start Hub locally](../../README.md#quick-start) or connect to a [self-hosted deployment](../../docs/SELF-HOSTING.md). The examples use port 8080. Substitute your chosen port or team origin.

---

## 1. Self-Hosted & Local Client Quick-Connect (`v0.1.5`)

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

[CLI 0.1.3](https://github.com/nutrient-io/nudocs-hub/releases/tag/cli-v0.1.3) starts Hub 0.1.5 with `nhub up`. For an existing CLI-managed project, [review the upgrade steps](../../packages/cli/README.md#local-troubleshooting-and-upgrades) before installing. If Hub is already running, connect to its origin without the `/mcp` suffix.

To install the CLI and connect to a running Hub, use its address in the login command below.

```sh
curl -q --proto '=https' --proto-redir '=https' -fsSL https://raw.githubusercontent.com/nutrient-io/nudocs-hub/cli-v0.1.3/packages/cli/install.sh | NUDOCS_HUB_VERSION=0.1.3 sh
export PATH="$HOME/.local/bin:$PATH"
nhub login --url http://hub.localhost:8080     # or your team origin
nhub whoami
```

---

## 2. Hosted MCP Registry Template (Deferred to `v0.2` Managed Cloud)

[`server.template.json`](server.template.json) is a template manifest for the Official Model Context Protocol Registry (`registry.modelcontextprotocol.io`). Replace `https://hub.yourdomain.com/mcp` with a live, publicly reachable Streamable HTTP `/mcp` deployment before publishing to hosted connector directories (such as `registry.modelcontextprotocol.io`, Claude Connectors, Cursor Directory, Smithery, or Glama).
