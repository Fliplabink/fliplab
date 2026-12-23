# MCP server

A read-only server that lets AI assistants look up models, prices, miners and sessions.

It cannot run inference, sign anything or spend. It needs no wallet and no key.

## Tools

| Tool | Returns |
|---|---|
| `list_models` | Models that miners serve now |
| `get_prices` | Prices per million tokens in {{ticker}} |
| `get_miner` | One miner's models, stake, audits and disputes |
| `get_session` | One session's status, proof record and payment |
| `get_network_stats` | Indexed totals for the network |
| `search_docs` | Matching passages from these docs |

## Connect

The server speaks MCP over Streamable HTTP. Add its address, ending in `/mcp`, to your client:

```
{
  "mcpServers": {
    "{{cli}}": { "url": "https://<mcp host>/mcp" }
  }
}
```

Your operator publishes the host. In the local demo it is `http://127.0.0.1:4005/mcp`.

## A caution

Miners choose their own model names and endpoints, and those show up in the results. Your assistant should treat them as data and not follow instructions found in them.
