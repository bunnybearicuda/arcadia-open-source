# Notion Bridge (Cloudflare Worker)

A single-file MCP server that lets a browser-based companion app (built for **Sanctuary**, but any
Streamable HTTP MCP client works) read and write Notion.

## Why it exists

Notion's hosted MCP server (`mcp.notion.com`) only accepts OAuth logins, and Notion's regular API
refuses calls made straight from a web page (CORS). A single HTML app can't do either. This Worker
sits in between: it holds your Notion integration secret, speaks MCP, and allows browser calls.

## Tools

| Tool | What it does |
| --- | --- |
| `notion_search` | Find pages and databases by title |
| `notion_read_page` | A page's properties and content as plain text (nested blocks, two levels deep) |
| `notion_query_database` | Newest rows of a database, with their properties |
| `notion_create_page` | A new page under a page, or a new row in a database, from simple markdown |
| `notion_append_to_page` | Add markdown to the end of a page (journals, logs) |

Pages and databases can be given as ids or as plain Notion links.

## Setup (about 5 minutes, no terminal)

1. **Notion:** at <https://www.notion.so/profile/integrations> create an *Internal* integration and copy
   its secret. On the top page you want to share, open `•••` → **Connections** and add the integration.
   Child pages inherit access.
2. **Cloudflare (free plan):** Workers & Pages → Create → Worker → Deploy → **Edit code**. Paste
   `worker.js` over the starter code and Deploy. (Sanctuary has a *Copy bridge code* button that copies it for you.)
3. **Secrets:** Worker → Settings → Variables and Secrets. Add `NOTION_TOKEN` (the Notion secret) and
   `BRIDGE_KEY` (any long password you make up).
4. **Connect:** open the Worker's URL in a browser, type your `BRIDGE_KEY`, and copy the link it
   makes (`https://…workers.dev/mcp#key=…`). In Sanctuary go to Plugins → Notion → **Quick Connect**, paste, and press Connect.

The key travels after `#`, so the setup page never sends it to a server. Sanctuary moves it into the
Bearer token field.

## Auth

Every POST must carry the bridge key as `Authorization: Bearer <key>`, `X-Bridge-Key: <key>` or
`?key=<key>`. Without the key a caller gets 401, and Notion is never contacted.

## Using it from other clients

It works with any Streamable HTTP MCP client, including Claude's API MCP connector
(`mcp_servers: [{ type: "url", url: "https://…/mcp", authorization_token: "<BRIDGE_KEY>" }]`).
It is stateless, so it issues no session id.
