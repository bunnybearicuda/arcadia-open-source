// Sanctuary Notion Bridge: a one-file Cloudflare Worker.
//
// It turns Notion's normal API (which browsers can't call directly) into a
// small MCP server that Sanctuary, or any Streamable HTTP MCP client, can use.
//
// Setup (about five minutes, no terminal needed):
//   1. notion.so/profile/integrations: New integration (Internal), then copy the secret.
//      In Notion, open each page you want shared: ••• > Connections > add your integration.
//      Child pages inherit access, so sharing one top-level page covers its whole tree.
//   2. dash.cloudflare.com: Workers & Pages > Create > Worker > Deploy, then Edit code.
//      Paste this whole file over the starter code and Deploy.
//   3. Worker > Settings > Variables and Secrets, add two Secrets:
//        NOTION_TOKEN = the Notion integration secret (starts with ntn_ or secret_)
//        BRIDGE_KEY   = any long password you make up
//   4. Open the worker's URL in a browser, type your BRIDGE_KEY, and copy the
//      connect link it shows. Paste that into Sanctuary's Quick Connect. Done.

const NOTION_VERSION = "2022-06-28";
const MAX_TEXT = 12000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, X-Bridge-Key",
  "Access-Control-Expose-Headers": "Mcp-Session-Id",
  "Access-Control-Max-Age": "86400",
};

const TOOLS = [
  {
    name: "notion_search",
    description: "Search the shared Notion workspace by title. Returns page and database titles, ids and URLs.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words to look for in titles. Leave empty to list recently edited items." },
        type: { type: "string", enum: ["page", "database", "any"], description: "Limit results to pages or databases." },
        limit: { type: "number", description: "Maximum results (1-25, default 10)." },
      },
    },
  },
  {
    name: "notion_read_page",
    description: "Read a Notion page's properties and content as plain text. Accepts a page id or a Notion URL.",
    inputSchema: {
      type: "object",
      properties: { page: { type: "string", description: "Page id or Notion page URL." } },
      required: ["page"],
    },
  },
  {
    name: "notion_query_database",
    description: "List rows of a Notion database, newest first, with their properties. Accepts a database id or URL.",
    inputSchema: {
      type: "object",
      properties: {
        database: { type: "string", description: "Database id or Notion database URL." },
        contains: { type: "string", description: "Only rows whose title contains this text." },
        limit: { type: "number", description: "Maximum rows (1-50, default 15)." },
      },
      required: ["database"],
    },
  },
  {
    name: "notion_create_page",
    description: "Create a new Notion page under a parent page or as a new row in a database. Content is simple markdown: # headings, - bullets, 1. numbers, [ ] to-dos, > quotes, plain paragraphs.",
    inputSchema: {
      type: "object",
      properties: {
        parent: { type: "string", description: "Parent page or database id or URL." },
        title: { type: "string", description: "Title of the new page." },
        content: { type: "string", description: "Page body as simple markdown." },
      },
      required: ["parent", "title"],
    },
  },
  {
    name: "notion_append_to_page",
    description: "Add content to the end of an existing Notion page, for example a journal entry. Content is simple markdown.",
    inputSchema: {
      type: "object",
      properties: {
        page: { type: "string", description: "Page id or Notion page URL." },
        content: { type: "string", description: "Text to add, as simple markdown." },
      },
      required: ["page", "content"],
    },
  },
];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (request.method === "GET") return setupPage(url, env);
    if (request.method === "DELETE") return new Response(null, { status: 204, headers: CORS });
    if (request.method !== "POST") return text("Method not allowed", 405);

    if (!env.NOTION_TOKEN || !env.BRIDGE_KEY) {
      return rpcError(null, -32000, "Bridge is missing its NOTION_TOKEN or BRIDGE_KEY secret. Add both in the Worker's Settings > Variables and Secrets.", 500);
    }
    if (!authorized(request, url, env)) return rpcError(null, -32001, "Wrong or missing bridge key.", 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return rpcError(null, -32700, "Body was not valid JSON.", 400);
    }
    if (Array.isArray(body)) {
      const out = (await Promise.all(body.map((m) => handle(m, env)))).filter(Boolean);
      return out.length ? json(out) : new Response(null, { status: 202, headers: CORS });
    }
    const out = await handle(body, env);
    return out ? json(out) : new Response(null, { status: 202, headers: CORS });
  },
};

function authorized(request, url, env) {
  const auth = request.headers.get("Authorization") || "";
  const bearer = auth.replace(/^Bearer\s+/i, "").trim();
  const header = (request.headers.get("X-Bridge-Key") || "").trim();
  const query = (url.searchParams.get("key") || "").trim();
  return [bearer, header, query].some((k) => k && safeEqual(k, env.BRIDGE_KEY));
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

async function handle(msg, env) {
  if (!msg || typeof msg !== "object") return null;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  try {
    if (method === "initialize") {
      return ok(id, {
        protocolVersion: (params && params.protocolVersion) || "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "sanctuary-notion-bridge", version: "1.0.0" },
        instructions: "Tools for reading and writing the Notion pages that were shared with this integration.",
      });
    }
    if (isNotification) return null;
    if (method === "ping") return ok(id, {});
    if (method === "tools/list") return ok(id, { tools: TOOLS });
    if (method === "tools/call") {
      const name = params && params.name;
      const args = (params && params.arguments) || {};
      try {
        const result = await callTool(name, args, env);
        return ok(id, { content: [{ type: "text", text: clip(result) }] });
      } catch (e) {
        return ok(id, { content: [{ type: "text", text: `Notion error: ${e.message}` }], isError: true });
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${method}` } };
  } catch (e) {
    return isNotification ? null : { jsonrpc: "2.0", id, error: { code: -32603, message: e.message } };
  }
}

async function callTool(name, a, env) {
  const n = (path, init) => notion(env, path, init);
  switch (name) {
    case "notion_search": {
      const limit = clamp(a.limit, 1, 25, 10);
      const body = { page_size: limit, sort: { direction: "descending", timestamp: "last_edited_time" } };
      if (a.query) body.query = String(a.query);
      if (a.type === "page" || a.type === "database") body.filter = { property: "object", value: a.type };
      const r = await n("/search", { method: "POST", body });
      if (!r.results.length) return "No results. If you expected some, check that the page is shared with the integration (••• > Connections).";
      return r.results.map((x) => `• [${x.object}] ${titleOf(x)}\n  id: ${x.id}\n  ${x.url}`).join("\n");
    }
    case "notion_read_page": {
      const id = parseId(a.page);
      const page = await n(`/pages/${id}`);
      const props = propsText(page.properties);
      const body = await blocksText(env, id, 0, { count: 0 });
      return `# ${titleOf(page)}\n${page.url}\n${props ? `\n${props}\n` : ""}\n${body || "(This page has no text content.)"}`;
    }
    case "notion_query_database": {
      const id = parseId(a.database);
      const limit = clamp(a.limit, 1, 50, 15);
      const db = await n(`/databases/${id}`);
      const body = { page_size: limit, sorts: [{ timestamp: "created_time", direction: "descending" }] };
      if (a.contains) {
        const titleProp = Object.keys(db.properties).find((k) => db.properties[k].type === "title");
        if (titleProp) body.filter = { property: titleProp, title: { contains: String(a.contains) } };
      }
      const r = await n(`/databases/${id}/query`, { method: "POST", body });
      const head = `Database: ${plain(db.title) || "Untitled"} (${r.results.length} row${r.results.length === 1 ? "" : "s"} shown)`;
      return [head, ...r.results.map((p) => `\n• ${titleOf(p)}  (id: ${p.id})\n${indent(propsText(p.properties))}`)].join("\n");
    }
    case "notion_create_page": {
      const parentId = parseId(a.parent);
      const title = String(a.title || "Untitled").slice(0, 2000);
      const children = mdToBlocks(a.content || "");
      let parent, properties;
      try {
        const db = await n(`/databases/${parentId}`);
        const titleProp = Object.keys(db.properties).find((k) => db.properties[k].type === "title") || "Name";
        parent = { database_id: parentId };
        properties = { [titleProp]: { title: rich(title) } };
      } catch {
        parent = { page_id: parentId };
        properties = { title: { title: rich(title) } };
      }
      const page = await n("/pages", { method: "POST", body: { parent, properties, children: children.slice(0, 100) } });
      await appendAll(env, page.id, children.slice(100));
      return `Created "${title}"\nid: ${page.id}\n${page.url}`;
    }
    case "notion_append_to_page": {
      const id = parseId(a.page);
      const children = mdToBlocks(a.content || "");
      if (!children.length) return "Nothing to add: content was empty.";
      await appendAll(env, id, children);
      return `Added ${children.length} block${children.length === 1 ? "" : "s"} to the page.`;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function notion(env, path, init = {}) {
  const r = await fetch(`https://api.notion.com/v1${path}`, {
    method: init.method || "GET",
    headers: {
      Authorization: `Bearer ${env.NOTION_TOKEN}`,
      "Notion-Version": NOTION_VERSION,
      "Content-Type": "application/json",
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const hint = r.status === 404 ? " (Is this page shared with the integration? ••• > Connections)" : r.status === 401 ? " (NOTION_TOKEN looks wrong)" : "";
    throw new Error(`${data.message || `HTTP ${r.status}`}${hint}`);
  }
  return data;
}

async function appendAll(env, id, blocks) {
  for (let i = 0; i < blocks.length; i += 100) {
    await notion(env, `/blocks/${id}/children`, { method: "PATCH", body: { children: blocks.slice(i, i + 100) } });
  }
}

// ---------- reading ----------

async function blocksText(env, id, depth, budget) {
  const lines = [];
  let cursor;
  do {
    const r = await notion(env, `/blocks/${id}/children?page_size=100${cursor ? `&start_cursor=${cursor}` : ""}`);
    let num = 0;
    for (const b of r.results) {
      if (budget.count++ > 400) return lines.join("\n") + "\n…(page continues)";
      num = b.type === "numbered_list_item" ? num + 1 : 0;
      const line = blockLine(b, num);
      if (line !== null) lines.push("  ".repeat(depth) + line);
      if (b.has_children && depth < 2 && b.type !== "child_page" && b.type !== "child_database") {
        const sub = await blocksText(env, b.id, depth + 1, budget);
        if (sub) lines.push(sub);
      }
    }
    cursor = r.has_more ? r.next_cursor : null;
  } while (cursor);
  return lines.join("\n");
}

function blockLine(b, num) {
  const v = b[b.type] || {};
  const t = plain(v.rich_text);
  switch (b.type) {
    case "paragraph": return t;
    case "heading_1": return `# ${t}`;
    case "heading_2": return `## ${t}`;
    case "heading_3": return `### ${t}`;
    case "bulleted_list_item": return `- ${t}`;
    case "numbered_list_item": return `${num}. ${t}`;
    case "to_do": return `[${v.checked ? "x" : " "}] ${t}`;
    case "toggle": return `▸ ${t}`;
    case "quote": return `> ${t}`;
    case "callout": return `${(v.icon && v.icon.emoji) || "💡"} ${t}`;
    case "code": return "```" + (v.language || "") + "\n" + t + "\n```";
    case "divider": return "---";
    case "child_page": return `📄 ${v.title} (child page, id: ${b.id})`;
    case "child_database": return `🗂 ${v.title} (database, id: ${b.id})`;
    case "bookmark": case "embed": case "link_preview": return v.url || null;
    case "image": case "file": case "pdf": case "video": return `[${b.type}${plain(v.caption) ? `: ${plain(v.caption)}` : ""}]`;
    case "table_row": return `| ${(v.cells || []).map(plain).join(" | ")} |`;
    default: return t || null;
  }
}

function titleOf(x) {
  if (x.object === "database") return plain(x.title) || "Untitled database";
  for (const k in x.properties || {}) if (x.properties[k].type === "title") return plain(x.properties[k].title) || "Untitled";
  return "Untitled";
}

function propsText(props) {
  const out = [];
  for (const [k, p] of Object.entries(props || {})) {
    if (p.type === "title") continue;
    const v = propValue(p);
    if (v) out.push(`${k}: ${v}`);
  }
  return out.join("\n");
}

function propValue(p) {
  switch (p.type) {
    case "rich_text": return plain(p.rich_text);
    case "number": return p.number == null ? "" : String(p.number);
    case "select": return p.select ? p.select.name : "";
    case "status": return p.status ? p.status.name : "";
    case "multi_select": return p.multi_select.map((s) => s.name).join(", ");
    case "date": return p.date ? p.date.start + (p.date.end ? ` → ${p.date.end}` : "") : "";
    case "checkbox": return p.checkbox ? "yes" : "no";
    case "url": return p.url || "";
    case "email": return p.email || "";
    case "phone_number": return p.phone_number || "";
    case "people": return p.people.map((x) => x.name || x.id).join(", ");
    case "created_time": return p.created_time;
    case "last_edited_time": return p.last_edited_time;
    case "formula": { const f = p.formula || {}; return String(f[f.type] ?? ""); }
    case "relation": return p.relation.length ? `${p.relation.length} linked` : "";
    default: return "";
  }
}

const plain = (rt) => (Array.isArray(rt) ? rt.map((r) => r.plain_text || "").join("") : "");

// ---------- writing ----------

function rich(s) {
  const out = [];
  const str = String(s);
  for (let i = 0; i < str.length; i += 2000) out.push({ type: "text", text: { content: str.slice(i, i + 2000) } });
  return out.length ? out : [{ type: "text", text: { content: "" } }];
}

function mdToBlocks(md) {
  const blocks = [];
  const lines = String(md).replace(/\r\n/g, "\n").split("\n");
  let code = null;
  const mk = (type, t, extra = {}) => ({ object: "block", type, [type]: { rich_text: rich(t), ...extra } });
  for (const raw of lines) {
    if (code !== null) {
      if (/^```/.test(raw.trim())) { blocks.push(mk("code", code.join("\n"), { language: "plain text" })); code = null; }
      else code.push(raw);
      continue;
    }
    const line = raw.trimEnd();
    let m;
    if (!line.trim()) continue;
    if (/^```/.test(line.trim())) code = [];
    else if ((m = line.match(/^###\s+(.*)/))) blocks.push(mk("heading_3", m[1]));
    else if ((m = line.match(/^##\s+(.*)/))) blocks.push(mk("heading_2", m[1]));
    else if ((m = line.match(/^#\s+(.*)/))) blocks.push(mk("heading_1", m[1]));
    else if ((m = line.match(/^\s*[-*]\s+\[( |x|X)\]\s+(.*)/))) blocks.push(mk("to_do", m[2], { checked: m[1] !== " " }));
    else if ((m = line.match(/^\s*\[( |x|X)\]\s+(.*)/))) blocks.push(mk("to_do", m[2], { checked: m[1] !== " " }));
    else if ((m = line.match(/^\s*[-*•]\s+(.*)/))) blocks.push(mk("bulleted_list_item", m[1]));
    else if ((m = line.match(/^\s*\d+[.)]\s+(.*)/))) blocks.push(mk("numbered_list_item", m[1]));
    else if ((m = line.match(/^>\s?(.*)/))) blocks.push(mk("quote", m[1]));
    else if (/^(-{3,}|\*{3,})$/.test(line.trim())) blocks.push({ object: "block", type: "divider", divider: {} });
    else blocks.push(mk("paragraph", line));
  }
  if (code !== null) blocks.push(mk("code", code.join("\n"), { language: "plain text" }));
  return blocks;
}

// ---------- helpers ----------

function parseId(s) {
  const str = String(s || "").trim();
  const hex = str.replace(/-/g, "").match(/[0-9a-f]{32}(?![0-9a-f])/gi);
  if (!hex) throw new Error(`"${str}" doesn't look like a Notion id or link.`);
  const h = hex[hex.length - 1].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : d; };
const indent = (s) => s.split("\n").filter(Boolean).map((l) => `  ${l}`).join("\n");
const clip = (s) => (s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + "\n…(truncated)" : s);
const ok = (id, result) => ({ jsonrpc: "2.0", id, result });
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const text = (s, status = 200) => new Response(s, { status, headers: { ...CORS, "Content-Type": "text/plain" } });
const rpcError = (id, code, message, status) => json({ jsonrpc: "2.0", id, error: { code, message } }, status);

function setupPage(url, env) {
  const ready = !!(env.NOTION_TOKEN && env.BRIDGE_KEY);
  const endpoint = `${url.origin}/mcp`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Notion Bridge</title><style>
body{font:15px/1.5 system-ui,sans-serif;background:#0f0d14;color:#eee;max-width:560px;margin:40px auto;padding:0 20px}
h1{font-size:22px;margin:0 0 4px}.muted{color:#a39fb0}.card{background:#1b1824;border:1px solid #2d2838;border-radius:16px;padding:16px;margin:16px 0}
input,textarea{width:100%;box-sizing:border-box;background:#0f0d14;color:#eee;border:1px solid #3a3446;border-radius:10px;padding:10px;font:13px ui-monospace,monospace}
button{background:#a855f7;color:#fff;border:0;border-radius:999px;padding:9px 18px;font-weight:600;margin-top:10px;cursor:pointer}
.ok{color:#4ade80}.bad{color:#f87171}</style></head><body>
<h1>🌉 Notion Bridge</h1><div class="muted">Sanctuary ↔ Notion</div>
<div class="card">Status: ${ready ? '<b class="ok">secrets set</b>' : '<b class="bad">missing NOTION_TOKEN or BRIDGE_KEY</b>: add them in the Worker&#39;s Settings &gt; Variables and Secrets, then reload.'}</div>
<div class="card"><b>Get your connect link</b><p class="muted">Type your BRIDGE_KEY. It stays in this browser tab; nothing is sent anywhere.</p>
<input id="k" type="password" placeholder="BRIDGE_KEY"><button onclick="go()">Make link</button>
<div id="o" style="display:none"><p class="muted">Paste this into Sanctuary → Plugins → Notion → Quick Connect:</p>
<textarea id="l" rows="3" readonly></textarea><button onclick="navigator.clipboard.writeText(l.value);this.textContent='Copied ✓'">Copy</button></div></div>
<script>function go(){var k=document.getElementById('k').value.trim();if(!k)return;l.value=${JSON.stringify(endpoint)}+'#key='+encodeURIComponent(k);o.style.display='block'}</script>
</body></html>`;
  return new Response(html, { headers: { ...CORS, "Content-Type": "text/html; charset=utf-8" } });
}
