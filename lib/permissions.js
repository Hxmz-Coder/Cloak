// What Claude may do on its own, and how blocked actions become approval cards.
//
// Runs automatically: reading files in your user folder, searching (Glob/Grep), web search, and shell
// commands the CLI itself classifies as read-only (e.g. `dir`, `git status`).
// Needs your OK: shell commands that change things, creating/editing files, fetching web pages
// (a fetch can send data out in its URL). Approve once, or "always" to widen what runs on its own.
const path = require("path");

const TOOLS = "Read,Glob,Grep,WebSearch,WebFetch,Bash,Edit,Write";
const AUTO_ALLOWED = ["Read", "Glob", "Grep", "WebSearch"];

// Never offered as "always allow": too destructive to stop asking about.
const NEVER_ALWAYS = /^(rm|del|erase|rmdir|rd|remove-item|format|diskpart|shutdown|restart-computer|stop-computer|reg|regedit|bcdedit|takeown|icacls|cipher|sudo|curl|wget|invoke-webrequest|iwr|powershell|pwsh|cmd)$/i;

// C:\Users\me\x -> //c/Users/me/x (the CLI's permission-rule form for absolute Windows paths)
const toRulePath = (p) => "//" + p.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase());

function firstWord(cmd) {
  const w = (cmd || "").trim().split(/\s+/)[0] || "";
  return path.basename(w.replace(/["']/g, "")).replace(/\.(exe|cmd|bat)$/i, "");
}

// Turns one entry of the CLI's `permission_denials` into an approval card.
function describeDenial(d, i) {
  const input = d.tool_input || {};
  const base = { id: d.tool_use_id || `a${i}`, tool: d.tool_name };
  switch (d.tool_name) {
    case "Bash": {
      const cmd = input.command || "";
      const word = firstWord(cmd);
      const canAlways = word && !NEVER_ALWAYS.test(word) && !/[;&|`$><]/.test(cmd);
      return {
        ...base,
        title: input.description || "Run a command",
        detail: cmd,
        rule: `Bash(${cmd})`,
        alwaysRule: canAlways ? `Bash(${word}:*)` : null,
        alwaysLabel: canAlways ? `Always allow \`${word}\` commands` : null,
      };
    }
    case "Edit":
    case "Write":
    case "NotebookEdit": {
      const fp = input.file_path || input.notebook_path || "";
      const dir = path.dirname(fp);
      return {
        ...base,
        title: d.tool_name === "Write" ? "Create or overwrite a file" : "Edit a file",
        detail: fp,
        rule: `Edit(${toRulePath(fp)})`,
        alwaysRule: `Edit(${toRulePath(dir)}/**)`,
        alwaysLabel: `Always allow edits in ${path.basename(dir) || dir}`,
      };
    }
    case "WebFetch": {
      let host = "";
      try { host = new URL(input.url).hostname; } catch {}
      return {
        ...base,
        title: "Open a web page",
        detail: input.url || "",
        rule: host ? `WebFetch(domain:${host})` : "WebFetch",
        alwaysRule: host ? `WebFetch(domain:${host})` : null,
        alwaysLabel: host ? `Always allow ${host}` : null,
      };
    }
    default:
      if (d.tool_name.startsWith("mcp__")) return describeMcp(base, d.tool_name, input);
      return { ...base, title: `Use ${d.tool_name}`, detail: JSON.stringify(input).slice(0, 200), rule: d.tool_name, alwaysRule: null, alwaysLabel: null };
  }
}

// ---------- connected apps (MCP tools, see lib/connectors.js) ----------
// A tool reads if its name starts with a read verb (Google's: search_threads, read_file_content, list_events).
const READ_TOOL = /^(get|list|search|read|fetch|find|query|lookup|view|download|suggest)(_|$)/i;
// Composio runs app actions by slug (CANVAS_LIST_ASSIGNMENTS, GMAIL_SEND_EMAIL). Read-only only with a read word
// and no word that changes anything; anything unclear asks.
const SLUG_READ = /(^|_)(GET|LIST|FETCH|SEARCH|FIND|READ|RETRIEVE|QUERY|LOOKUP|VIEW|DESCRIBE)(_|$)/;
const SLUG_WRITE = /(^|_)(CREATE|SEND|UPDATE|DELETE|REMOVE|SUBMIT|POST|PUT|PATCH|ADD|EDIT|MODIFY|MOVE|COPY|UPLOAD|REPLY|FORWARD|SET|TRASH|MARK|INSERT|REPLACE|SHARE|APPLY|ARCHIVE|ENABLE|DISABLE|INVITE|ACCEPT|DECLINE|START|STOP|RUN|EXECUTE|CANCEL|PUBLISH|UNPUBLISH|GRADE|ENROLL|SAVE|WRITE|IMPORT|RENAME|STAR|LABEL|MUTE|BLOCK)(_|$)/;
const slugReadOnly = (s) => SLUG_READ.test(s) && !SLUG_WRITE.test(s);
// Composio's own helper tools that only look things up.
const COMPOSIO_READ = ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_SEARCH_SKILLS", "COMPOSIO_WAIT_FOR_CONNECTIONS"];

// True if this MCP call only reads, so it may run without asking. Everything else goes to an approval card.
function mcpReadOnly(name, input = {}) {
  const tool = String(name).split("__").pop();
  if (tool === "COMPOSIO_MULTI_EXECUTE_TOOL") {
    const list = Array.isArray(input.tools) ? input.tools : [];
    return list.length > 0 && list.every((t) => slugReadOnly(String(t?.tool_slug || "").toUpperCase()));
  }
  if (tool.startsWith("COMPOSIO_")) return COMPOSIO_READ.includes(tool);
  return READ_TOOL.test(tool);
}

// mcp__claude_ai_Google_Drive__create_file -> "Google Drive"
const mcpApp = (name) => String(name).split("__")[1].replace(/^claude_ai_/, "").replace(/_/g, " ");
const words = (s) => s.toLowerCase().replace(/_/g, " ").replace(/^\w/, (c) => c.toUpperCase());
const brief = (args) => Object.entries(args || {}).filter(([, v]) => v !== "" && v != null)
  .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join("\n").slice(0, 600);
// No "always allow": every send, change or delete in an app waits for the user's OK. Approving lets exactly this
// call (same tool, same input) through once; lib/connectors.js checks it, so `rule` is empty.
function describeMcp(base, name, input) {
  const tool = name.split("__").pop();
  const runs = tool === "COMPOSIO_MULTI_EXECUTE_TOOL" && Array.isArray(input.tools) ? input.tools : null;
  return {
    ...base,
    title: `${mcpApp(name)}: ${runs ? runs.map((t) => words(String(t.tool_slug || ""))).join(", ") : words(tool)}`,
    detail: runs ? runs.map((t) => `${t.tool_slug}\n${brief(t.arguments)}`).join("\n\n").slice(0, 900) : brief(input),
    mcp: { name, input },
    rule: null, alwaysRule: null, alwaysLabel: null,
  };
}

module.exports = { TOOLS, AUTO_ALLOWED, describeDenial, mcpReadOnly, mcpApp };
