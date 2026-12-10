// Apps the chat bar can use: the user's claude.ai connectors (Gmail, Google Drive, Google Docs, Google Calendar,
// and Composio for Canvas and 1000+ other apps). No API key: the Claude CLI loads them through the user's own
// claude.ai sign-in.
//
// The CLI loads every MCP server it can see, so Cloak passes `deniedMcpServers` for all the ones not switched on in
// Settings > Connected apps. A PreToolUse hook (an HTTP call to a tiny server here) lets read-only calls run on
// their own; anything else falls through to the normal permission check, is denied (--permission-prompts none) and
// becomes an approval card. Approving lets exactly that call through once.
const http = require("http");
const { execFile } = require("child_process");
const { findClaude, cliEnv } = require("./claude");
const { mcpReadOnly } = require("./permissions");

// `claude mcp list` -> [{ name, status }], e.g. { name: "claude.ai Gmail", status: "Connected" }. null if it failed.
function listServers(cwd) {
  return new Promise((resolve) => {
    const exe = findClaude();
    if (!exe) return resolve(null);
    execFile(exe, ["mcp", "list"], { cwd, timeout: 120_000, windowsHide: true, shell: /\.(cmd|bat)$/i.test(exe), env: cliEnv() },
      (err, out) => resolve(err && !out ? null : parseList(String(out))));
  });
}
// Lines look like "claude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected".
const parseList = (out) => out.split(/\r?\n/).map((l) => /^(\S[^:]*): (.+) - (.+)$/.exec(l.trim())).filter(Boolean)
  .map(([, name, , status]) => ({ name, status: status.replace(/^[^\w(]+/, "").trim() }));

const stable = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort()) : x));

class Gate {
  constructor() {
    this.once = new Set(); // approved calls (tool + input) allowed through one time
    this.port = 0;
  }
  start() {
    if (this.ready) return this.ready;
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => { body += d; if (body.length > 2e6) req.destroy(); });
      req.on("end", () => {
        let allow = false;
        try {
          const { tool_name: name, tool_input: input } = JSON.parse(body);
          const key = stable([name, input]);
          allow = this.once.delete(key) || mcpReadOnly(name, input);
        } catch {}
        res.setHeader("content-type", "application/json");
        // No decision = the normal permission check, which denies it and reports it back for an approval card.
        res.end(JSON.stringify(allow ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } } : {}));
      });
    });
    this.ready = new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => resolve((this.port = this.server.address().port))));
    return this.ready;
  }
  allowOnce(name, input) { this.once.add(stable([name, input])); }
  stop() { this.server?.close(); }

  // The CLI's --settings for a chat with these apps on. known: every server name `claude mcp list` showed.
  // shortcut: a server added after the last list refresh isn't denied until the next refresh (Cloak start or opening Settings).
  settings(known, on) {
    return {
      deniedMcpServers: known.filter((n) => !on.includes(n)).map((serverName) => ({ serverName })),
      hooks: { PreToolUse: [{ matcher: "mcp__.*", hooks: [{ type: "http", url: `http://127.0.0.1:${this.port}/gate`, timeout: 10 }] }] },
    };
  }
}

// What Claude is told about the apps it has.
function instructions(on) {
  if (!on.length) return "";
  const names = on.map((n) => n.replace(/^claude\.ai /, ""));
  const composio = names.includes("Composio");
  return `\n\nConnected apps: you can use the user's ${names.join(", ")} through their tools (named mcp__claude_ai_<App>__...; if they're deferred, load them with ToolSearch first). When the user asks about their email, files, docs, calendar${composio ? ", Canvas (their school LMS) or another app" : ""}, use these tools instead of saying you can't. They connect in the background and can take a few seconds after a restart: if you don't see an app's tools, search for them with ToolSearch (e.g. "gmail", "composio"); if they still aren't there, say the app is still connecting and to ask again in a moment. Never say an app listed here isn't connected.${names.includes("Google Drive") ? " To make a new Google Doc, Sheet or Slides file, use Google Drive's create_file with the Google type (Google Docs' own tools only read and edit existing docs)." : ""}${composio ? ` Canvas and other apps go through Composio: find the right action with COMPOSIO_SEARCH_TOOLS, then run it with COMPOSIO_MULTI_EXECUTE_TOOL. Run read actions on their own, not batched with actions that change something.` : ""}
Reading runs on its own. Anything that sends, creates, changes or deletes something in an app (sending or replying to an email, creating or editing a doc, submitting on Canvas) is denied until the user approves it on a card, like the actions above. So prepare it fully and call the tool with the final content; the card shows the user exactly what will happen. Never claim it's done until it actually ran.`;
}

module.exports = { listServers, parseList, Gate, instructions, stable };
