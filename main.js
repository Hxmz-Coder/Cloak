const { app, BrowserWindow, globalShortcut, ipcMain, desktopCapturer, screen, Tray, Menu, nativeImage, clipboard, protocol, session, net, safeStorage, shell, dialog, powerMonitor } = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { pathToFileURL } = require("url");
const { runClaude, friendlyError, findClaude, setAuth, cliEnv } = require("./lib/claude");
const { spawn, execFileSync } = require("child_process");
const { ChatSession } = require("./lib/chat");
const { WEB_SEARCH_POLICY } = require("./lib/web-search");
const { TOOLS, AUTO_ALLOWED, describeDenial, mcpApp } = require("./lib/permissions");
const connectors = require("./lib/connectors");
const { ScreenMemory } = require("./lib/memory");
const { TaskStore, extractTaskBlocks, extractTaskEdits, scanSchema } = require("./lib/tasks");
const { MemoryStore, extractMemoryBlocks } = require("./lib/memories");
const { recall } = require("./lib/memory-recall");
const { Listener, ANSWER_RULES } = require("./lib/listen");
const { Talker } = require("./lib/talk");
const { Spotify } = require("./lib/spotify");
const launcher = require("./lib/launcher");
const { FocusChecker, FOCUS_DEFAULTS } = require("./lib/focus");
const premium = require("./lib/premium");
const hasPremium = (feature) => premium.unlocked(feature, loadConfig()); // everything, until Premium launches
const { WidgetStore, BUILD_SCHEMA, buildPrompt, checkJs } = require("./lib/widgets");
const { GENERAL_SHORTCUTS, modePrompt, normalizeModes, defaultModeFor, MODE_SCHEMA, modeBuildPrompt } = require("./lib/modes");
const { DEFAULT_NOTIFY, NotifyState, taskNotifications } = require("./lib/notify");
const codex = require("./lib/codex");
const { openTerminal: openTerminalWindow, shQuote } = require("./lib/terminal");
const { fixMacPath } = require("./lib/platform");

const IS_MAC = process.platform === "darwin";
fixMacPath(); // before anything looks for claude, codex or npm

// Custom widgets load from overlay://app/... (shared frame files) and overlay://widget/<id>/index.html.
protocol.registerSchemesAsPrivileged([{ scheme: "overlay", privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

// Data lives in %APPDATA%\cloak (on a Mac, ~/Library/Application Support/cloak). Earlier versions used %APPDATA%\overclaude (and before that
// %APPDATA%\claude-overlay); the newest one found is moved over once so everything carries across the rename.
app.setName("cloak");
// CLOAK_DATA_DIR points it at a different folder instead (e.g. a test or portable profile).
(() => {
  const custom = process.env.CLOAK_DATA_DIR || process.env.OVERCLAUDE_DATA_DIR;
  const dir = custom || path.join(app.getPath("appData"), "cloak");
  const old = ["overclaude", "claude-overlay"].map((n) => path.join(app.getPath("appData"), n)).find((p) => fs.existsSync(p));
  if (!custom && !fs.existsSync(dir) && old) {
    try {
      fs.cpSync(old, dir, { recursive: true, filter: (src) => !/[\\/](Cache|Code Cache|GPUCache|DawnCache|DawnGraphiteCache|Crashpad|blob_storage)([\\/]|$)/i.test(src) });
    } catch {}
  }
  app.setPath("userData", dir);
})();

// Started from inside a packaged (Microsoft Store style) app, such as a terminal in the Claude desktop app,
// Windows quietly redirects Cloak's saves to that app's private folder, splitting your data in two, and Cloak
// can't open terminal windows. If that's the case, start again normally (through Explorer) and quit this copy.
function relaunchedOutsidePackage() {
  if (process.env.CLOAK_DATA_DIR || process.env.OVERCLAUDE_DATA_DIR || process.platform !== "win32" || process.argv.includes("--cloak-relaunched")) return false;
  const pkgs = path.join(process.env.LOCALAPPDATA || "", "Packages");
  const name = `.cloak-probe-${process.pid}`;
  const probe = path.join(app.getPath("userData"), name);
  let hidden = null;
  try {
    fs.mkdirSync(app.getPath("userData"), { recursive: true });
    fs.writeFileSync(probe, "");
    hidden = fs.readdirSync(pkgs).map((p) => path.join(pkgs, p, "LocalCache", "Roaming", path.basename(app.getPath("userData")), name)).find((p) => fs.existsSync(p)) || null;
  } catch {}
  try { fs.rmSync(probe, { force: true }); } catch {}
  if (!hidden) return false;
  try { fs.rmSync(hidden, { force: true }); fs.rmdirSync(path.dirname(hidden)); } catch {} // the folder too, if the probe was all that was in it
  const bat = path.join(os.tmpdir(), "cloak-relaunch.bat");
  const args = [app.isPackaged ? "" : `"${app.getAppPath()}"`, "--cloak-relaunched"].filter(Boolean).join(" ");
  fs.writeFileSync(bat, `@start "" "${process.execPath}" ${args}\r\n`);
  spawn("explorer.exe", [bat], { detached: true, stdio: "ignore" }).unref();
  return true;
}
if (relaunchedOutsidePackage()) app.exit(0);

// Only one copy runs at a time; starting it again just opens the one that's already running.
if (!app.requestSingleInstanceLock()) app.exit(0);
app.on("second-instance", () => {
  if (!widget) return;
  showWidget(true);
  widget.webContents.send("open-bar");
});

const SYSTEM = `You are Claude, running on the user's Windows PC from a small widget at the top of their screen.

Work autonomously. When a request takes several steps, carry them all out without stopping to check in: read files, search, look things up, and keep going until it's done. Don't ask "should I continue?" for routine steps.

Some actions need the user's approval: shell commands that change things, creating or editing files, and opening web pages. When one of these is denied, that is expected: the widget automatically shows the user an Allow button for exactly that action, and if they allow it you'll be asked to retry. So finish everything else you can, then say in one short line what you're waiting on (e.g. "Waiting for your OK to create notes.txt."). Don't explain permission settings, don't suggest starting a new session or running it themselves, and never try to get around a block another way.

${WEB_SEARCH_POLICY}

Screenshots: when the user's message lists screenshot paths, open them with the Read tool before answering.

Task list: the user has a task list widget. To add tasks to it, put a fenced code block with the language "tasks" in your reply, one task per line as "category | title | due | time", where category is homework, email, unfinished or other, due is an optional YYYY-MM-DD date, and time is an optional 24-hour HH:MM (only with a due date). Put dates and times in those fields, not in the title. Example: "homework | Study for biology quiz | 2026-10-17 | 16:00". The widget removes the block and adds the tasks. Add tasks when the user asks, or when you notice something they clearly need to do later. Don't add duplicates of their open tasks.
To change tasks already on the list (the widget context shows each one's id), put a fenced code block with the language "task-edit" in your reply, one change per line:
done | <id>   (mark it done)
undo | <id>   (put a finished task back on the list)
delete | <id>
edit | <id> | title: <new title> | due: <YYYY-MM-DD or none> | time: <HH:MM or none> | category: <category>   (include only the fields that change)
Do this whenever the user asks to finish, check off, rename, reschedule, move or remove tasks, then confirm in one short line. If it's unclear which task they mean, ask.

Memory: the user can ask you to remember things. What they've asked you to remember is listed in the widget context with each message; use it. To save something new (when they ask you to remember it, or tell you a lasting fact or preference about themselves), put a fenced code block with the language "memory" in your reply, one fact per line, each a complete sentence that makes sense on its own later (e.g. "The user's biology exam is on Friday, October 23 at 3 PM."). The widget removes the block and saves it. Mention briefly that you'll remember it. Never save passwords or other secrets. Files the user saved to memory are listed there too, each with a summary and its path: open one with the Read tool when you need more than the summary. When the user asks you to recall memory, use the memory-first lookup in widget context; if it cannot answer, search normally for public information when useful, but never invent a missing personal memory.

Notes: the user keeps personal notes in a notes widget. They are the user's own writing; they're included in the widget context when the user mentions their notes. Only change them when the user asks. To add lines to the end, put a fenced code block with the language "notes-add" in your reply containing exactly the text to add. To change or remove something already there, put a fenced code block with the language "notes" containing the complete new notes (everything, not just the changed part; keep the rest exactly as it was). The widget removes the block and updates the notes.

Style: concise and direct. Use short markdown (bullets, code blocks) when it helps.`;

// ---------- which AI: Claude (through Claude Code) or ChatGPT (through OpenAI's Codex CLI) ----------
// Settings > General. Everything else in Cloak works the same with either.
const provider = () => (loadConfig().provider === "chatgpt" ? "chatgpt" : "claude");
const aiName = () => (provider() === "chatgpt" ? "ChatGPT" : "Claude");
const runAI = (opts) => (provider() === "chatgpt" ? codex.runCodex(opts) : runClaude(opts));
const aiError = (t) => (provider() === "chatgpt" ? codex.friendlyCodexError(t) : friendlyError(t));
// Codex can't hand back the actions it was blocked from, so it's asked to request them (see lib/codex.js).
const CODEX_APPROVALS = `You start with read-only access: you can read files, search the web and run commands that only look at things. Don't try anything that changes something (creating, editing or deleting files, installing software, commands that modify the system). Instead, finish everything else you can, then end your reply with one line per change, exactly in this form:
APPROVAL NEEDED: <short description of the change, e.g. Create notes.txt in Documents>
The widget turns each of those lines into an Allow button. If the user allows it, you'll be asked to go ahead with write access. Never try to get around this another way.`;
function systemPrompt() {
  if (provider() !== "chatgpt") return SYSTEM;
  return SYSTEM.replace("You are Claude,", "You are ChatGPT,")
    .replace(/Some actions need the user's approval:[\s\S]*?never try to get around a block another way\./, CODEX_APPROVALS)
    .replace("open them with the Read tool before answering", "they're attached to the message as images; look at them before answering")
    .replace("open one with the Read tool when you need more than the summary", "read the file at that path when you need more than the summary");
}
// Claude Code gets the instructions as a file argument; Codex reads AGENTS.md from its working folder.
// How long chat answers are (Settings > Claude & privacy > Answer length). It goes last, so it wins over a mode's
// instructions (Homework's step-by-step explanations stay, just compact). Cloak is for quick help; a long
// discussion belongs in a full Claude chat.
const REPLY_LENGTH = {
  short: `\n\nAnswer length (most important): keep every reply short. Lead with the answer, in 1-3 sentences or at most 4 short bullets, roughly 80 words or fewer. No preamble, no restating the question, no closing summary, no offers of more help. Code and commands can be as long as they need to be, with one line of explanation. If something truly needs a long explanation, give the short version and end with: "Want more depth? Click Continue in Claude."`,
  normal: `\n\nAnswer length: keep replies concise, usually under 150 words. No preamble or closing summary.`,
  detailed: "",
};
// Personalization (Settings > Claude & privacy): a tone preset and the user's own words about how Claude should talk.
// Both empty means Claude answers as it normally does, within the length above.
const REPLY_TONE = {
  friendly: "Tone: warm, friendly and encouraging.",
  professional: "Tone: professional and precise, like a good colleague's email.",
  casual: "Tone: relaxed and conversational, like texting a smart friend.",
  direct: "Tone: blunt and direct. No small talk or hedging.",
};
const stylePrompt = () => {
  const cfg = loadConfig();
  const custom = String(cfg.replyStyle || "").trim().slice(0, 600);
  const parts = [REPLY_TONE[cfg.replyTone], custom && `The user's own preferences for how you respond (follow them, even over the length above if they ask for more detail): ${custom}`].filter(Boolean);
  return parts.length ? "\n\n" + parts.join("\n") : "";
};
const replyLengthRule = () => (REPLY_LENGTH[loadConfig().replyLength] ?? REPLY_LENGTH.short) + stylePrompt();
function writeInstructions() {
  const text = systemPrompt() + (provider() === "claude" ? connectors.instructions(appsOn()) : "") + modePrompt(activeMode()) + replyLengthRule();
  fs.writeFileSync(path.join(workDir(), "system-prompt.txt"), text);
  fs.writeFileSync(path.join(workDir(), "AGENTS.md"), text);
}
const CODEX_EFFORT = { fast: "low", balanced: "medium", smart: "high" };
function makeChat() {
  if (provider() === "chatgpt") {
    return new codex.CodexChat(() => {
      const cfg = loadConfig();
      return { cwd: workDir(), effort: CODEX_EFFORT[cfg.chatSpeed] || "medium", addDirs: [os.homedir()], alwaysWrite: cfg.autoAllow.includes(codex.WRITE_RULE) };
    });
  }
  return new ChatSession(chatOptions);
}

// Main widget sizes (include a little transparent margin for the shadow). The pill's width follows its content.
const WIDGET = { pill: [160, 58], bar: [680, 150], chat: [680, 620], edit: [680, 400], notify: [420, 110] };

// Panels: hidden until Ctrl+Shift+Space, movable and resizable, reopen where you left them.
// Custom widgets Claude builds become panels too. Settings is a panel that only opens when you ask.
const PANELS = {
  tasks: { file: "tasks.html", size: [360, 440], min: [260, 200], label: "Tasks" },
  notes: { file: "notes.html", size: [380, 460], min: [260, 200], label: "Notes" },
  listen: { file: "listen.html", size: [400, 540], min: [300, 320], label: "Listen" },
  talk: { file: "talk.html", size: [360, 540], min: [300, 380], label: "Talk" },
  settings: { file: "settings.html", size: [800, 600], min: [800, 600], label: "Settings", standalone: true, fixed: true },
  welcome: { file: "welcome.html", size: [760, 580], min: [760, 580], label: "Welcome", standalone: true, fixed: true },
};
const DEFAULT_THEME = { accent: "#d97757", opacity: 0.95, background: "#161413", material: "classic", tint: "dark", icon: "cloak", iconData: null, corners: 2 };
const DEFAULT_HOTKEYS = { toggle: "CommandOrControl+Shift+Space", capture: "CommandOrControl+Shift+S", listen: "CommandOrControl+Alt+L" };

const DEFAULT_PILL = { label: "Claude", style: "island", clock: false, date: false, taskCount: false, nextTask: false, widgets: [], showMode: true, position: "center", spotify: false };

const AUTO_SCAN_EVERY_MS = 40 * 60_000;

let widget, tray;
const panels = {};     // name -> BrowserWindow
let memory, tasks, widgets, memories, listener, talker, spotify;
let building = false;
const widgetIdBySender = new Map(); // webContents id -> custom widget id
const widgetStatus = {};            // custom widget id -> status line it offers the pill
let chat;             // the chat bar's always-running Claude (lib/chat.js)
let capturing = false;
let scanning = false;
let pendingApprovals = new Map(); // id -> approval card from the last reply
let declinedNote = "";            // tells Claude next turn what the user declined
let notesScannedText = "";        // notes as of the last automatic scan, to skip unchanged notes

// ---------- config ----------
const userData = () => app.getPath("userData");
const workDir = () => path.join(userData(), "claude-chat");
const chatShotsDir = () => path.join(workDir(), "screenshots");
const configPath = () => path.join(userData(), "config.json");
const notesPath = () => path.join(userData(), "notes.md");

function loadConfig() {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configPath(), "utf8")); } catch {}
  return {
    memoryEnabled: true, autoScan: true, autoAllow: [], panelBounds: {}, panelEnabled: {}, mainHidden: false, ...cfg,
    pill: { ...DEFAULT_PILL, ...cfg.pill }, theme: { ...DEFAULT_THEME, ...cfg.theme }, hotkeys: { ...DEFAULT_HOTKEYS, ...cfg.hotkeys },
  };
}
function saveConfig(patch) {
  fs.writeFileSync(configPath(), JSON.stringify({ ...loadConfig(), ...patch }, null, 2));
}
// ---------- modes ----------
// Each mode has its own instructions and shortcut buttons (lib/modes.js). The shortcut list from before modes
// existed becomes the General mode's.
function getModes() {
  const cfg = loadConfig();
  if (!cfg.modes) {
    let legacy = cfg.shortcuts;
    if (legacy && cfg.shortcutsVersion !== 2) legacy = legacy.map(({ icon, ...s }) => s); // v1 had emoji icons
    const modes = normalizeModes(null, legacy);
    saveConfig({ modes, activeMode: cfg.activeMode || "general" });
    return modes;
  }
  return normalizeModes(cfg.modes);
}
function activeMode() {
  const modes = getModes();
  return modes.find((m) => m.id === loadConfig().activeMode) || modes[0];
}
const getShortcuts = (modeId) => (modeId ? getModes().find((m) => m.id === modeId) : activeMode())?.shortcuts || GENERAL_SHORTCUTS;
function saveModes(modes) {
  saveConfig({ modes });
  applyMode();
}
// Writes Claude's instructions for the active mode and tells every window. The chat restarts (keeping the
// conversation) the next time it's used, because its options include the mode.
function applyMode() {
  const mode = activeMode();
  writeInstructions();
  broadcast("mode-changed", { id: mode.id, name: mode.name, shortcuts: mode.shortcuts });
  rewarmChat();
  syncListenToMode();
}
// The chat's Claude process (about 180 MB) runs only while you're chatting: it starts when the chat bar opens, and
// is put away after a while without use. The conversation continues where it was the next time.
const CHAT_REST_AFTER_MS = 10 * 60_000;
let chatUsedAt = 0;
function warmChat() { chatUsedAt = Date.now(); chat?.warm(); }
// A setting changed: restart the process with it, but only if one is running (otherwise the next message picks it up).
function rewarmChat() { if (chat?.proc) chat.warm(); }
function restIdleChat() {
  if (chat?.proc && !chat.turn && Date.now() - chatUsedAt > CHAT_REST_AFTER_MS) chat.kill();
}
function setActiveMode(id) {
  if (!getModes().some((m) => m.id === id)) return false;
  const cur = loadConfig().activeMode || "general";
  if (id === "listen" && cur !== "listen") saveConfig({ modeBeforeListen: cur }); // Stop in the Listen panel goes back to it
  if (id === "talk" && cur !== "talk") saveConfig({ modeBeforeTalk: cur });
  saveConfig({ activeMode: id });
  applyMode();
  buildTray();
  return true;
}
function modeMenuItems() {
  const cur = activeMode().id;
  return getModes().map((m) => ({ label: m.name, type: "radio", checked: m.id === cur, click: () => setActiveMode(m.id) }));
}
const readNotes = () => { try { return fs.readFileSync(notesPath(), "utf8"); } catch { return ""; } };

// ---------- main widget ----------
function placeWidget(mode, size, busy = false) {
  let [w, h] = WIDGET[mode] || WIDGET.pill;
  if (mode === "bar" && size) h = Math.min(size, 360);
  if (mode === "pill" && size) {
    w = Math.max(56, Math.min(size, 560));
    if (busy) h += 24;
  }
  if (mode === "notify" && size) h = Math.max(70, Math.min(size, 240));
  const { workArea } = screen.getPrimaryDisplay();
  const pos = loadConfig().pill.position;
  const x = pos === "left" ? workArea.x + 12 : pos === "right" ? workArea.x + workArea.width - w - 12 : workArea.x + (workArea.width - w) / 2;
  widget.setBounds({ x: Math.round(x), y: workArea.y, width: w, height: h });
}

function makeWindow(file, size) {
  const win = new BrowserWindow({
    width: size[0], height: size[1], frame: false, transparent: true, resizable: false, // no native resize edge; panels resize from their own grip
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false, minimizable: false,
    webPreferences: { preload: path.join(__dirname, "preload.js"), contextIsolation: true, autoplayPolicy: "no-user-gesture-required" }, // notification chime
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); // macOS: also over full-screen apps
  win.loadFile(path.join(__dirname, file)); // absolute, so it works whatever folder Cloak was started from
  win.on("blur", () => { if (!capturing) win.webContents.send("blurred"); });
  return win;
}

// Custom widgets: sandboxed (no Node.js), separate session with no network, only the overlay:// pages.
function makeWidgetWindow(id, size) {
  const win = new BrowserWindow({
    width: size[0], height: size[1], frame: false, transparent: true, resizable: false, // no native resize edge; panels resize from their own grip
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, show: false, minimizable: false,
    webPreferences: { preload: path.join(__dirname, "widget-preload.js"), contextIsolation: true, sandbox: true, partition: "persist:widgets" },
  });
  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); // macOS: also over full-screen apps
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  widgetIdBySender.set(win.webContents.id, id);
  win.loadURL(`overlay://widget/${id}/index.html`);
  return win;
}

function setupWidgetSession() {
  const ses = session.fromPartition("persist:widgets");
  const APP_FILES = new Set(["theme.css", "panel.css", "panel.js", "theme.js"]);
  ses.protocol.handle("overlay", (req) => {
    const u = new URL(req.url);
    const parts = decodeURIComponent(u.pathname).split("/").filter(Boolean);
    if (u.host === "app" && parts.length === 1 && APP_FILES.has(parts[0])) return net.fetch(pathToFileURL(path.join(__dirname, parts[0])).toString());
    if (u.host === "widget" && parts.length === 2 && /^[a-z0-9-]+$/.test(parts[0]) && parts[1] === "index.html") {
      const file = widgets.indexFile(parts[0]);
      if (fs.existsSync(file)) return net.fetch(pathToFileURL(file).toString());
    }
    return new Response("Not found", { status: 404 });
  });
  // No network for widgets, and no camera/mic/location/etc.
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !/^(overlay|data|devtools):/i.test(d.url) }));
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
}

function showWidget(focus) {
  if (loadConfig().mainHidden) saveConfig({ mainHidden: false });
  if (widget.isMinimized()) widget.restore();
  if (focus) { widget.show(); widget.focus(); } else widget.showInactive();
}
function focusWidget() { showWidget(true); }

// ---------- panels (tasks, notes, settings, custom widgets) ----------
// Tasks and Notes can be changed by Claude: its version lives in widgets/tasks (or notes) and takes over the panel.
const EDITABLE_BUILTINS = new Set(["tasks", "notes"]);
const isCustomized = (name) => EDITABLE_BUILTINS.has(name) && !!widgets?.meta(name);
function panelSpec(name) {
  if (PANELS[name] && !isCustomized(name)) return PANELS[name];
  const meta = widgets.meta(name);
  return meta && { custom: true, size: meta.size, min: [220, 150], label: meta.name };
}
function defaultBounds(name) {
  const { workArea } = screen.getPrimaryDisplay();
  const [w, h] = panelSpec(name)?.size || [380, 440];
  if (name === "settings" || name === "welcome") return { x: Math.round(workArea.x + (workArea.width - w) / 2), y: Math.round(workArea.y + Math.max(60, (workArea.height - h) / 2)), width: w, height: h };
  if (name === "tasks" || name === "notes") {
    const x = workArea.x + workArea.width - w - 16 - (name === "notes" ? PANELS.tasks.size[0] + 12 : 0);
    return { x, y: workArea.y + 64, width: w, height: h };
  }
  // Custom widgets: start on the left, cascading so new ones don't stack exactly.
  const customs = widgets.list().filter((w) => !PANELS[w.id]).map((w) => w.id);
  const n = customs.includes(name) ? customs.indexOf(name) : customs.length;
  return { x: workArea.x + 24 + (n % 5) * 28, y: workArea.y + 64 + (n % 5) * 28, width: w, height: h };
}
function savedBounds(name) {
  const b = loadConfig().panelBounds[name];
  if (!b) return defaultBounds(name);
  if (panelSpec(name)?.fixed) b.width = panelSpec(name).size[0], b.height = panelSpec(name).size[1]; // fixed-size windows keep their size
  // Only reuse it if it's still on a connected screen (e.g. after unplugging a monitor).
  const onScreen = screen.getAllDisplays().some(({ workArea: a }) =>
    b.x + 40 < a.x + a.width && b.x + b.width - 40 > a.x && b.y >= a.y - 10 && b.y + 30 < a.y + a.height);
  return onScreen ? b : defaultBounds(name);
}
function createPanel(name) {
  const spec = panelSpec(name);
  if (!spec) return null;
  const win = spec.custom ? makeWidgetWindow(name, spec.size) : makeWindow(spec.file, spec.size);
  win.setBounds(savedBounds(name));
  let saveTimer;
  const remember = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (win.isDestroyed() || !win.isVisible() || overviewBounds.has(name)) return;
      const bounds = win.getBounds();
      saveConfig({ panelBounds: { ...loadConfig().panelBounds, [name]: bounds } });
    }, 400);
  };
  win.on("move", remember);
  if (!spec.fixed && !spec.standalone) win.on("will-move", () => {
    if (win.isVisible() && !panelHideTimers.has(name) && !win.webContents.isDestroyed()) {
      overviewBounds.delete(name);
      win.webContents.send("panel-moving");
    }
  });
  win.on("resize", remember);
  if (name === "listen" || name === "talk") win.webContents.setBackgroundThrottling(false); // keeps listening while minimized
  // Closed some other way than our hide (e.g. Alt+F4): forget it, or the next click hits a destroyed window.
  const wcId = win.webContents.id;
  win.on("closed", () => {
    clearTimeout(panelHideTimers.get(name));
    panelHideTimers.delete(name);
    overviewBounds.delete(name);
    widgetIdBySender.delete(wcId);
    if (panels[name] === win) { delete panels[name]; notifyPanels(); }
  });
  // Its page died (Windows can end hidden windows' processes while the PC sleeps): such a window still "opens" but
  // shows nothing. Throw it away; the next click builds a fresh one (Listen comes back right away if it was on).
  win.webContents.on("render-process-gone", (_e, d) => {
    if (d.reason === "clean-exit" || panels[name] !== win) return;
    destroyPanel(name);
    if (name === "listen" || name === "talk") syncListenToMode(); // rebuilt right away if it was listening or talking
  });
  panels[name] = win;
  return win;
}
// A window that can still draw: not destroyed, and its page process is alive.
const usable = (win) => !!win && !win.isDestroyed() && !win.webContents.isDestroyed() && !win.webContents.isCrashed();
// The panel's window, rebuilt if it can't draw any more.
function panelWindow(name) {
  if (panels[name] && !usable(panels[name])) destroyPanel(name);
  return panels[name] || createPanel(name);
}
// Really on screen. A minimized window (after sleep, or "show desktop") counts as hidden, so a click brings it back
// instead of "hiding" it.
const panelHideTimers = new Map();
const overviewBounds = new Map();
const isShowing = (name) => usable(panels[name]) && panels[name].isVisible() && !panels[name].isMinimized() && !panelHideTimers.has(name);
function destroyPanel(name) {
  const win = panels[name];
  if (!win) return;
  clearTimeout(panelHideTimers.get(name));
  panelHideTimers.delete(name);
  overviewBounds.delete(name);
  delete panels[name];
  widgetIdBySender.delete(win.webContents.id);
  win.destroy();
  notifyPanels();
}
// Keeps the widget buttons in the chat bar in sync (which widgets exist, which are open).
let notifyTimer;
function notifyPanels() {
  clearTimeout(notifyTimer);
  notifyTimer = setTimeout(() => widget?.webContents.send("panels-changed", panelList()), 50);
}
// Panels that Ctrl+Shift+Space brings up: Tasks, Notes and your custom widgets, unless you turned one off.
// (Panels are only loaded while they're in use, so this goes by what exists, not by which windows are open.)
const allPanelNames = () => ["tasks", "notes", "listen", "talk", ...widgets.list().filter((w) => !PANELS[w.id]).map((w) => w.id)];
const hotkeyPanels = () => allPanelNames().filter((n) => loadConfig().panelEnabled[n] !== false);

// ---------- memory: only keep a panel's page loaded while it's needed ----------
// Every panel is its own page process (60-90 MB each). They're created the first time they're shown, and a panel
// that has sat hidden for a few minutes is unloaded again, unless it's doing something in the background.
const UNLOAD_HIDDEN_AFTER_MS = 3 * 60_000;
const hiddenSince = new Map(); // name -> when it was first seen hidden
const backgroundCache = new Map(); // widget id -> { mtime, bg }
// A custom widget that talks to the pill, pops notifications or runs focus sessions (a Pomodoro) works while hidden.
function runsInBackground(id) {
  try {
    const file = widgets.indexFile(id);
    const mtime = fs.statSync(file).mtimeMs;
    const hit = backgroundCache.get(id);
    if (hit && hit.mtime === mtime) return hit.bg;
    const bg = /pill\s*\.\s*(notify|setStatus)|overlay\s*\.\s*focus\s*\(/.test(fs.readFileSync(file, "utf8"));
    backgroundCache.set(id, { mtime, bg });
    return bg;
  } catch { return false; }
}
function keepLoaded(name) {
  if (name === "listen") return !!listener?.listening || !!listener?.engine || !!listener?.manual;
  if (name === "talk") return !!talker?.active || (!!talker && talker.status !== "off");
  if (name === "settings") return building;
  if (!panelSpec(name)?.custom) return false;
  return runsInBackground(name) || (loadConfig().pill.widgets || []).includes(name) || (focus?.sessions?.get(name) || 0) > Date.now();
}
function unloadIdlePanels() {
  const now = Date.now();
  for (const name of Object.keys(panels)) {
    const w = panels[name];
    if (!usable(w)) continue;
    if (w.isVisible() || panelHideTimers.has(name) || capturing || keepLoaded(name)) { hiddenSince.delete(name); continue; }
    if (!hiddenSince.has(name)) hiddenSince.set(name, now);
    else if (now - hiddenSince.get(name) >= UNLOAD_HIDDEN_AFTER_MS) { hiddenSince.delete(name); destroyPanel(name); }
  }
  for (const name of hiddenSince.keys()) if (!panels[name]) hiddenSince.delete(name);
}
const anyPanelVisible = () => Object.keys(panels).some((n) => !panelSpec(n)?.standalone && isShowing(n));
function showPanel(name, focus) {
  const w = panelWindow(name);
  if (!w) return;
  const wasVisible = isShowing(name);
  const wasHiding = panelHideTimers.has(name);
  const wasOverview = overviewBounds.has(name);
  clearTimeout(panelHideTimers.get(name));
  panelHideTimers.delete(name);
  if (wasHiding) w.webContents.send("panel-hide-cancelled");
  if (w.isMinimized()) w.restore();
  overviewBounds.delete(name);
  w.setBounds(savedBounds(name));
  if (focus) { w.show(); w.focus(); } else w.showInactive();
  if (!w.webContents.isLoading()) w.webContents.send("panel-shown", !wasVisible || wasOverview);
  else w.webContents.once("did-finish-load", () => {
    if (panels[name] === w && isShowing(name)) w.webContents.send("panel-shown", !wasVisible || wasOverview);
  });
  notifyPanels();
}
function hidePanel(name, immediate = false) {
  const w = panels[name];
  if (!w) return;
  overviewBounds.delete(name);
  const wasHiding = panelHideTimers.has(name);
  if (wasHiding && !immediate) return;
  clearTimeout(panelHideTimers.get(name));
  panelHideTimers.delete(name);
  if (wasHiding) w.webContents.send("panel-hide-cancelled");
  if (!w.isVisible()) return;
  if (!immediate && ["glass", "starry"].includes(loadConfig().theme.material) && !panelSpec(name)?.standalone && !w.isMinimized() && !w.webContents.isLoading()) {
    w.webContents.send("panel-hiding");
    const timer = setTimeout(() => {
      panelHideTimers.delete(name);
      if (usable(w) && panels[name] === w) {
        w.hide();
        notifyPanels();
      }
    }, 190);
    panelHideTimers.set(name, timer);
    notifyPanels();
    return;
  }
  w.hide();
  notifyPanels();
}
function togglePanel(name) { isShowing(name) ? hidePanel(name) : showPanel(name); }

// Overview tiles are temporary: individual widgets always reopen at their own saved positions.
function showOverview(names) {
  const items = names.filter((name) => panelSpec(name) && !panelSpec(name).standalone);
  if (!items.length) return;
  const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  const gap = 14, margin = 24;
  const cols = Math.ceil(Math.sqrt(items.length * area.width / area.height));
  const rows = Math.ceil(items.length / cols);
  const tileW = Math.floor((area.width - margin * 2 - gap * (cols - 1)) / cols);
  const tileH = Math.floor((area.height - margin * 2 - gap * (rows - 1)) / rows);
  items.forEach((name, i) => {
    const w = panelWindow(name);
    if (!w) return;
    const original = savedBounds(name);
    clearTimeout(panelHideTimers.get(name));
    panelHideTimers.delete(name);
    w.webContents.send("panel-hide-cancelled");
    overviewBounds.set(name, original);
    const x = area.x + margin + (i % cols) * (tileW + gap);
    const y = area.y + margin + Math.floor(i / cols) * (tileH + gap);
    const [minW, minH] = panelSpec(name).min;
    const width = Math.min(tileW, Math.max(minW, original.width));
    const height = Math.min(tileH, Math.max(minH, original.height));
    w.setBounds({ x: x + Math.max(0, Math.floor((tileW - width) / 2)), y: y + Math.max(0, Math.floor((tileH - height) / 2)), width, height });
    if (w.isMinimized()) w.restore();
    w.showInactive();
    if (!w.webContents.isLoading()) w.webContents.send("panel-shown", true);
    else w.webContents.once("did-finish-load", () => { if (panels[name] === w && w.isVisible()) w.webContents.send("panel-shown", true); });
  });
  notifyPanels();
}

// After the PC wakes up or is unlocked: rebuild any window whose page didn't survive, and have the visible ones
// repaint (a graphics reset during sleep can leave see-through windows blank). Same for the top widget.
function recoverWindows() {
  for (const name of Object.keys(panels)) {
    if (!usable(panels[name])) { destroyPanel(name); if (name === "listen" || name === "talk") syncListenToMode(); }
    else if (panels[name].isVisible()) panels[name].webContents.invalidate();
  }
  if (widget && !widget.isDestroyed()) {
    if (widget.webContents.isCrashed()) widget.reload();
    else widget.webContents.invalidate();
  }
  notifyPanels();
}

// Ctrl+Shift+Space: bring everything up (including anything you minimized), or put it all away.
function toggleAll() {
  if (anyPanelVisible()) {
    Object.keys(panels).filter((n) => !panelSpec(n)?.standalone).forEach(hidePanel);
    widget.webContents.send("collapse");
    return;
  }
  for (const name of hotkeyPanels()) showPanel(name);
  focusWidget();
  widget.webContents.send("open-bar");
}

function openSettings(section) {
  showPanel("settings", true);
  if (!section) return;
  const wc = panels.settings.webContents;
  // The first time, the page is still loading and would miss the message.
  if (wc.isLoading()) wc.once("did-finish-load", () => wc.send("settings-section", section));
  else wc.send("settings-section", section);
}

// ---------- screenshots for chat ----------
async function captureScreen() {
  capturing = true;
  const wereVisible = Object.entries(panels).filter(([, w]) => w.isVisible()).map(([n]) => n);
  widget.hide();
  wereVisible.forEach((n) => hidePanel(n, true));
  await new Promise((r) => setTimeout(r, 220)); // let the widgets disappear before capturing
  try {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
    const scale = Math.min(1, 1568 / Math.max(display.size.width, display.size.height));
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) },
    });
    const src = sources.find((s) => s.display_id === String(display.id)) || sources[0];
    return src ? src.thumbnail.toPNG().toString("base64") : null;
  } finally {
    wereVisible.forEach((n) => panels[n]?.showInactive());
    focusWidget();
    capturing = false;
  }
}

// A screenshot for on-task checks: taken as-is, without hiding Cloak first (no flicker while you work).
async function quietScreenshot() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const scale = Math.min(1, 1280 / Math.max(display.size.width, display.size.height));
  const sources = await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) } });
  const src = sources.find((s) => s.display_id === String(display.id)) || sources[0];
  return src && !src.thumbnail.isEmpty() ? src.thumbnail.toPNG() : null;
}
// On-task checks (lib/focus.js): in Homework mode, or while a Pomodoro focus session runs.
let focus;
function makeFocusChecker() {
  return new FocusChecker({
    config: () => ({ ...FOCUS_DEFAULTS, ...loadConfig().focusChecks }),
    why: (pomodoro) => {
      const homework = activeMode().id === "homework";
      if (!homework && !pomodoro) return null;
      const next = tasks.open().filter((t) => t.due).sort((a, b) => (a.due + (a.time || "")).localeCompare(b.due + (b.time || "")))[0] || tasks.open()[0];
      return (homework ? "they're in Homework mode, doing schoolwork" : "they started a Pomodoro focus session") +
        (homework && pomodoro ? ", in a Pomodoro focus session" : "") + (next ? `; their next task is "${next.title}"` : "");
    },
    screenshot: quietScreenshot,
    dir: workDir(),
    runAI: (opts) => runAI({ persist: false, ...opts, ...(provider() === "claude" ? {} : { model: null }) }),
    notify: (n) => pushNotification({ ...n, target: { type: "tasks" } }),
  });
}

function clearChatScreenshots() {
  fs.rmSync(chatShotsDir(), { recursive: true, force: true });
  fs.mkdirSync(chatShotsDir(), { recursive: true });
}

// ---------- chat with Claude ----------
// Speed presets for chat (Settings > Claude & privacy).
const CHAT_SPEEDS = {
  fast: { model: "haiku", effort: "low" },
  balanced: { model: "sonnet", effort: "low" },
  smart: { model: "opus", effort: "medium" },
};
// ---------- connected apps (lib/connectors.js, Settings > Connected apps) ----------
const gate = new connectors.Gate();
const appsCfg = () => ({ known: [], on: [], servers: [], ...loadConfig().apps });
const appsOn = () => appsCfg().on;
// Re-reads which servers the CLI can see, so every one that isn't switched on stays denied.
async function refreshApps() {
  const servers = await connectors.listServers(workDir());
  if (!servers) return appsCfg();
  const known = [...new Set([...appsCfg().known, ...servers.map((x) => x.name)])];
  saveConfig({ apps: { ...appsCfg(), known, servers } });
  rewarmChat();
  return appsCfg();
}
function chatOptions() {
  const cfg = loadConfig();
  const apps = appsCfg();
  const useApps = apps.on.length > 0 && gate.port > 0;
  return {
    cwd: workDir(),
    tools: useApps ? TOOLS + ",ToolSearch" : TOOLS, // the apps' tools are deferred: ToolSearch loads them
    ...(useApps ? { mcpSettings: gate.settings(apps.known, apps.on) } : {}),
    allowedTools: [...AUTO_ALLOWED, ...cfg.autoAllow.filter((r) => r !== codex.WRITE_RULE)],
    addDirs: [os.homedir()],
    systemPromptFile: path.join(workDir(), "system-prompt.txt"),
    ...(CHAT_SPEEDS[cfg.chatSpeed] || CHAT_SPEEDS.balanced),
    ...(cfg.chatModel ? { model: cfg.chatModel } : {}),       // a model picked in Settings wins over the speed preset's
    mode: activeMode().id + ":" + activeMode().instructions, // a mode change restarts the chat with the new instructions
    auth: authSignature(),                                    // so does switching between subscription and API key
    length: loadConfig().replyLength || "short",              // and changing the answer length
    style: stylePrompt(),                                     // or how Claude should talk
  };
}

// What Claude is doing, shown under the reply while it works.
const TOOL_LABELS = {
  Read: "Reading a file", Glob: "Looking through files", Grep: "Searching files", WebSearch: "Searching the web",
  WebFetch: "Opening a web page", Bash: "Running a command", Edit: "Editing a file", Write: "Writing a file",
};

// The conversation shown in the chat bar, kept across restarts.
const chatHistoryPath = () => path.join(userData(), "chat.json");
function loadHistory() {
  try { return JSON.parse(fs.readFileSync(chatHistoryPath(), "utf8")); } catch { return { sessionId: null, messages: [] }; }
}
function saveHistory(messages) {
  fs.writeFileSync(chatHistoryPath(), JSON.stringify({ sessionId: chat.sessionId, provider: provider(), messages: messages.slice(-200) }));
}

// display: what to show as your message in the chat (null for follow-ups like approvals).
async function chatTurn(prompt, { display = null, image = false, extraAllowed = [] } = {}) {
  const remembered = hasPremium("memory") ? memories.context() : "";
  let recalled = "";
  if (hasPremium("memory") && display !== null) {
    try { recalled = (await recall(display || prompt, memories, runAI, { mode: activeMode().id, cwd: workDir() }))?.context || ""; }
    catch { recalled = "Memory lookup is unavailable. Check the saved memories below; if they don't answer, search normally for public information, or say a missing personal detail isn't saved."; }
  }
  const heard = listenContext(5);
  const notesWanted = /\bnotes?\b|notepad/i.test(display || prompt);
  const visibleWidgets = panelList().filter((p) => p.visible).map((p) => p.label);
  const context = `[Widget context. Mode: ${activeMode().name}. Now: ${todayLine()}, ${new Date().toLocaleTimeString()}. Visible widgets: ${visibleWidgets.length ? visibleWidgets.join(", ") : "none"}. Tasks:\n${tasks.forChat()}` +
    (notesWanted ? `\nThe user's notes (Notes widget):\n${readNotes().slice(0, 6000) || "(empty)"}` : "") +
    (remembered ? `\nThings the user asked you to remember:\n${remembered}` : "") +
    (recalled ? `\n${recalled}` : "") +
    (heard ? `\nListen is on. What's been playing on the user's computer (last few minutes, transcribed):\n${heard}` : "") + "]" +
    (declinedNote ? `\n[Widget: ${declinedNote}]` : "");
  declinedNote = "";
  const full = `${context}\n\n${prompt}`;
  const history = loadHistory().messages;
  if (display !== null) history.push({ role: "user", text: display, image, time: Date.now() });
  saveHistory(history);

  const onEvent = (ev) => {
    if (ev.type === "tool") ev.label = TOOL_LABELS[ev.name] || (ev.name.startsWith("mcp__") ? `Using ${mcpApp(ev.name)}` : `Using ${ev.name}`);
    widget?.webContents.send("chat-event", ev);
  };
  let res = await chat.send(full, { onEvent, extraAllowed });
  // If the saved conversation can't be resumed (e.g. it was deleted), start a fresh one instead of failing.
  const failText = res.error || (res.json?.is_error ? res.json.result : "");
  if (/no conversation found|(thread|session|conversation)\b.*\bnot found/i.test(failText || "")) {
    chat.sessionId = null;
    chat.kill();
    res = await chat.send(full, { onEvent, extraAllowed });
  }
  if (res.stopped) return { ok: true, stopped: true };
  if (res.error) return { ok: false, error: aiError(res.error) };

  const { json } = res;
  if (json.is_error) return { ok: false, error: aiError(json.result || `${aiName()} returned an error (${json.subtype}).`) };

  reportUsage(json);
  let text = json.result || "";
  if (json.subtype === "error_max_turns") text += "\n\n_(Stopped after too many steps. Say \"continue\" to keep going.)_";
  const { text: noMemory, facts } = extractMemoryBlocks(text);
  const learned = facts.length && hasPremium("memory") ? memories.add(facts, "claude") : [];
  const { text: cleaned, items } = extractTaskBlocks(noMemory);
  const added = items.length ? tasks.add(items, "claude") : []; // the reply says so (and the answer notification, if you're away)
  const { text: noEdits, edits } = extractTaskEdits(cleaned);
  const tasksChanged = edits.length ? tasks.applyEdits(edits) : [];
  const { text: final, changed: notesChanged } = applyNotesBlocks(noEdits);

  pendingApprovals = new Map();
  const approvals = (json.permission_denials || []).map((d, i) => (d.codex ? codex.describeCodexRequest(d) : describeDenial(d, i)));
  for (const a of approvals) pendingApprovals.set(a.id, a);
  const shown = approvals.length ? tidyBlockedText(final) : final;
  history.push({ role: "bot", text: shown, time: Date.now() });
  saveHistory(history);
  return { ok: true, text: shown, approvals, tasksAdded: added.map((t) => t.title), tasksChanged, notesChanged, remembered: learned.map((m) => m.text) };
}

// ```notes-add (append) and ```notes (replace everything) blocks from a chat reply. The Notes widget updates.
function applyNotesBlocks(text) {
  let notes = null;
  const cleaned = text.replace(/```notes(-add)?[ \t]*\n([\s\S]*?)```/g, (_, add, body) => {
    const current = notes ?? readNotes();
    const lines = body.replace(/\s+$/, "");
    notes = add ? current.replace(/\s+$/, "") + (current.trim() ? "\n" : "") + lines + "\n" : lines + "\n";
    return "";
  });
  if (notes === null) return { text, changed: false };
  fs.writeFileSync(notesPath(), notes);
  panels.notes?.webContents.send("notes-changed", notes);
  if (loadConfig().notesSync !== false) scheduleNotesSync();
  return { text: cleaned.replace(/\n{3,}/g, "\n\n").trim(), changed: true };
}

// The CLI tells Claude "no prompt could be shown", and Claude tends to repeat that. The widget's Allow
// card *is* the prompt, so drop those sentences when a card is shown.
// Tells the chat bar how full the conversation is: what the latest request carried, out of the model's window, and the
// tokens this conversation has used in all.
let usageTotal = 0;
function reportUsage(json) {
  const u = json.usage || {};
  usageTotal += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
  const [model, info] = Object.entries(json.modelUsage || {})[0] || [];
  widget?.webContents.send("chat-event", { type: "usage", context: (chat.lastContext || 0) + (u.output_tokens || 0), window: info?.contextWindow || 200000, total: usageTotal, model: model || "" });
}
function tidyBlockedText(text) {
  const noise = /approval prompt|can'?t show|cannot show|no way to show|unable to show|denied automatically|automatically denied|permission (settings|mode)|new session|run (it|them|this) yourself|didn'?t try another way/i;
  const kept = text.split("\n").map((line) =>
    line.split(/(?<=[.!?])\s+/).filter((s) => !noise.test(s)).join(" ")).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return kept || "Waiting for your OK on the action below.";
}

function recapPrompt(minutes = 30) {
  const timeline = memory.timeline(minutes);
  const shots = memory.recentShots(minutes, 4, workDir());
  if (!timeline && !shots.length) return null;
  return `What did I just do? Using my recent activity below, give me a quick recap of what I was working on and exactly where I left off, then suggest the next step. Keep it short.

Window activity (last ${minutes} minutes):
${timeline || "(none recorded)"}

Screenshots, oldest to newest (open each with Read):
${shots.map((s) => `${s.time}: ${s.path}`).join("\n") || "(none)"}`;
}

// e.g. "Thursday, 2026-10-15"
function todayLine() {
  const d = new Date();
  const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return `${d.toLocaleDateString("en-US", { weekday: "long" })}, ${iso}`;
}

// ---------- finding tasks (activity and/or notes) ----------
// sources: { activity: bool, notes: bool }
async function scanTasks({ activity = true, notes = true } = {}) {
  if (scanning) return { added: [], error: "Already looking for tasks." };
  const memOn = loadConfig().memoryEnabled;
  const timeline = activity && memOn ? memory.timeline(60) : "";
  const shots = activity && memOn ? memory.recentShots(60, 3, workDir()) : [];
  const notesText = notes ? readNotes().trim() : "";
  if (!timeline && !shots.length && !notesText) {
    return { added: [], error: activity && !memOn
      ? "Screen memory is off and your notes are empty, so there's nothing to look through."
      : notes && !activity ? "Your notes are empty." : "Not enough recent activity yet. Try again in a few minutes." };
  }
  scanning = true;
  broadcast("scan-state", true);
  try {
    const parts = [
      `Today is ${todayLine()}. Turn relative days ("this Friday", "tomorrow", "next week") into a due date (YYYY-MM-DD).`,
      `My current open tasks (don't add these again, even reworded):\n${tasks.summary()}`,
    ];
    if (notesText) {
      // Notes are the user's own to-do scratchpad: be inclusive.
      parts.push(`Find every task in my notes below. Treat each line or bullet as a task if it's something I need to do, an assignment, test or deadline to prepare for, someone to contact or reply to, something to buy, or a reminder. When in doubt, include it. Skip lines that are only information or loose ideas (e.g. "bio: mitochondria = powerhouse", "idea: start a study group?"). Write each title as a short action, keeping my wording where possible.

My notes (my own writing; just read them, don't change them):
"""
${notesText.slice(0, 12000)}
"""`);
    }
    if (timeline || shots.length) {
      parts.push(`${notesText ? "Also find" : "Find"} things I still need to do from my recent activity: homework or assignments, emails or messages that need a reply, and work I started but didn't finish. For activity, only include clear, specific items you have real evidence for.

Window activity (last 60 minutes):
${timeline || "(none)"}

Screenshots, oldest to newest (open each with Read):
${shots.map((s) => `${s.time}: ${s.path}`).join("\n") || "(none)"}`);
    }
    parts.push("It's fine to return an empty list.");
    const run = runAI({
      cwd: workDir(), prompt: parts.join("\n\n"), tools: shots.length ? "Read" : "", allowedTools: shots.length ? ["Read"] : [],
      jsonSchema: scanSchema(notesText ? 25 : 8), effort: notesText ? "medium" : "low", persist: false,
    });
    const res = await run.done;
    if (res.error) return { added: [], error: aiError(res.error) };
    if (res.json.is_error) return { added: [], error: aiError(res.json.result) };
    let found = res.json.structured_output?.tasks;
    if (!found) { try { found = JSON.parse(res.json.result).tasks; } catch { found = []; } }
    const added = tasks.add(found || [], "claude");
    if (added.length) pushNotification({ kind: "found", title: `Added ${added.length} task${added.length > 1 ? "s" : ""}`,
      body: added.slice(0, 2).map((t) => t.title).join(", ") + (added.length > 2 ? ` +${added.length - 2} more` : ""), target: { type: "tasks", taskId: added[0].id } });
    if (notesText) notesScannedText = notesText;
    return { added: added.map((t) => t.title) };
  } finally {
    scanning = false;
    broadcast("scan-state", false);
  }
}

function autoScan() {
  const cfg = loadConfig();
  if (!cfg.autoScan || scanning) return;
  const busy = cfg.memoryEnabled && memory.readActivity().filter((e) => e.t > Date.now() - AUTO_SCAN_EVERY_MS).length >= 3;
  const notesChanged = readNotes().trim() !== notesScannedText;
  if (busy || notesChanged) scanTasks({ activity: busy, notes: notesChanged }).catch(() => {});
}

function broadcast(ch, data) {
  for (const w of [widget, ...Object.values(panels)]) if (w && !w.isDestroyed()) w.webContents.send(ch, data);
}

// ---------- notifications ----------
// They pop out of the top widget (renderer.js). Clicking one opens where it came from (its target).
const NOTIFY_SETTING = { deadline: "deadlines", checkin: "checkins", digest: "digest", answer: "answers", approval: "answers", found: "found", widget: "widgets", listen: "listen" };
const notifyCfg = () => ({ ...DEFAULT_NOTIFY, ...loadConfig().notify });
const shownNotes = new Map(); // id -> notification on screen or waiting
let notifySeq = 0, notifyState = null, shownForNotify = false;
// Returns true if it will be shown (false when that kind is off or notifications are paused).
function pushNotification(n) {
  const cfg = notifyCfg();
  const setting = NOTIFY_SETTING[n.kind];
  if (!n.test && (!cfg.enabled || cfg.pausedUntil > Date.now() || (setting && !cfg[setting]))) return false;
  if (!widget || widget.isDestroyed()) return false;
  const id = `n${++notifySeq}`;
  shownNotes.set(id, { ...n, id });
  if (shownNotes.size > 50) shownNotes.delete(shownNotes.keys().next().value);
  // The top widget is hidden: show it just for the notification (it hides again afterwards).
  if (widget.isMinimized()) widget.restore();
  if (!widget.isVisible()) { shownForNotify = true; widget.showInactive(); }
  const { target, ...shown } = n;
  widget.webContents.send("notify", { ...shown, id, sound: cfg.sound, time: Date.now() });
  return true;
}
function checkTaskNotifications() {
  const cfg = notifyCfg();
  if (!cfg.enabled || cfg.pausedUntil > Date.now()) return;
  const due = taskNotifications(tasks.list(), new Date(), notifyState, cfg);
  if (!due.length) return;
  notifyState.save();
  for (const n of due) pushNotification(n);
}
// Opens what a notification is about.
function openTarget(t) {
  if (!t) return;
  if (t.type === "chat") { focusWidget(); widget.webContents.send("open-chat"); }
  else if (t.type === "settings") openSettings(t.section);
  else if (t.type === "panel" && panelSpec(t.name)) showPanel(t.name, true);
  else if (t.type === "tasks") {
    showPanel("tasks", true);
    if (!t.taskId) return;
    const wc = panels.tasks.webContents;
    if (wc.isLoading()) wc.once("did-finish-load", () => wc.send("focus-task", t.taskId));
    else wc.send("focus-task", t.taskId);
  }
}
ipcMain.on("notify-open", (_e, id) => { const n = shownNotes.get(id); shownNotes.delete(id); if (n) openTarget(n.target); });
ipcMain.on("notify-dismiss", (_e, id) => shownNotes.delete(id));
ipcMain.on("notify-action", (_e, id, action) => {
  const n = shownNotes.get(id);
  shownNotes.delete(id);
  const taskId = n?.target?.taskId;
  if (action === "done" && taskId) tasks.update(taskId, { done: true });
  else if (action === "snooze" && taskId) notifyState.snooze(taskId);
  else if (action === "open" && n) openTarget(n.target);
  else if (action === "copy" && n) clipboard.writeText(n.body || "");
});
// Nothing left to show: if the top widget was only shown for notifications, hide it again.
ipcMain.on("notify-idle", () => {
  if (shownForNotify && loadConfig().mainHidden && widget.isVisible()) widget.hide();
  shownForNotify = false;
});
// A chat reply finished. If you weren't looking at the chat, say so.
ipcMain.on("chat-finished", (_e, { watching, text, approvals }) => {
  if (watching) return;
  const preview = String(text || "").replace(/```[\s\S]*?```/g, "[code]").replace(/[*_`#>]/g, "").replace(/\s+/g, " ").trim();
  if (approvals) pushNotification({ kind: "approval", sticky: true, title: `${aiName()} needs your OK`, body: preview.slice(0, 120) || "Review the action in the chat.", target: { type: "chat" } });
  else pushNotification({ kind: "answer", title: `${aiName()} answered`, body: preview.slice(0, 120) || "Your answer is ready.", target: { type: "chat" } });
});
ipcMain.handle("set-notify", (_e, patch) => {
  const next = { ...notifyCfg(), ...patch };
  saveConfig({ notify: next });
  widget?.webContents.send("sound-changed", next.sound !== false); // the bar's mute button follows
  buildTray();
  return next;
});
ipcMain.handle("notify-test", () => pushNotification({ kind: "deadline", test: true, urgent: true, title: "Biology quiz", body: "Due in 15 min · this is a test notification",
  target: { type: "tasks" }, actions: [{ id: "open", label: "Open Tasks" }] }));
function pauseNotifications(minutes) {
  saveConfig({ notify: { ...notifyCfg(), pausedUntil: minutes ? Date.now() + minutes * 60_000 : 0 } });
  buildTray();
}

// ---------- IPC ----------
ipcMain.on("set-mode", (_e, mode, size, busy) => { placeWidget(mode, size, busy); if (mode !== "pill" && mode !== "notify") warmChat(); });
ipcMain.on("focus", () => focusWidget());
ipcMain.on("hide-widget", () => { saveConfig({ mainHidden: true }); widget.hide(); });
ipcMain.on("toggle-panel", (_e, name) => togglePanel(name));
ipcMain.on("hide-panel", (e) => {
  const name = Object.keys(panels).find((n) => panels[n].webContents === e.sender);
  if (name) hidePanel(name);
});
ipcMain.on("focus-panel", (e) => BrowserWindow.fromWebContents(e.sender)?.focus());
ipcMain.on("panel-resize", (e, width, height) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const name = Object.keys(panels).find((n) => panels[n] === win);
  if (!name || panelSpec(name).fixed) return;
  const [mw, mh] = panelSpec(name).min;
  const b = win.getBounds();
  win.setBounds({ ...b, width: Math.max(mw, Math.round(width)), height: Math.max(mh, Math.round(height)) });
});
// Resizing from any edge: when dragging the left/top edge, keep the opposite edge in place at the minimum size.
ipcMain.on("panel-set-bounds", (e, b) => {
  const win = BrowserWindow.fromWebContents(e.sender);
  const name = Object.keys(panels).find((n) => panels[n] === win);
  if (!name || panelSpec(name).fixed || !b) return;
  const [mw, mh] = panelSpec(name).min;
  const cur = win.getBounds();
  const width = Math.max(mw, Math.round(b.width)), height = Math.max(mh, Math.round(b.height));
  const x = b.anchorRight ? cur.x + cur.width - width : Math.round(b.x);
  const y = b.anchorBottom ? cur.y + cur.height - height : Math.round(b.y);
  win.setBounds({ x, y, width, height });
});
ipcMain.handle("capture", () => captureScreen());
ipcMain.handle("read-clipboard", () => clipboard.readText());
ipcMain.on("write-clipboard", (_e, text) => clipboard.writeText(text));
ipcMain.handle("get-config", () => {
  const cfg = loadConfig();
  const mode = activeMode();
  return { soundOn: notifyCfg().sound !== false, shortcuts: mode.shortcuts, mode: { id: mode.id, name: mode.name }, memoryEnabled: cfg.memoryEnabled, pill: cfg.pill, widgetStatus, panels: panelList(), aiName: aiName(), spotify: spotify?.state };
});

// Folder button: every widget in a menu, plus open/hide all.
ipcMain.on("widgets-menu", () => {
  const list = panelList();
  Menu.buildFromTemplate([
    ...list.map((p) => ({ label: p.label, type: "checkbox", checked: p.visible, click: () => togglePanel(p.name) })),
    { type: "separator" },
    { label: "Pin to bar", submenu: list.map((p) => ({ label: p.label, type: "checkbox", checked: p.pinned, click: () => setPinned(p.name, !p.pinned) })) },
    { type: "separator" },
    { label: "Open all", click: () => showOverview(list.map((p) => p.name)) },
    { label: "Hide all", click: () => list.forEach((p) => hidePanel(p.name)) },
    { type: "separator" },
    { label: "Manage widgets…", click: () => openSettings("widgets") },
  ]).popup({ window: widget });
});
// Open-all button: fills in any closed widgets, or hides them when all are open. The chat bar stays as it is.
ipcMain.on("pin-widget", (_e, name, on) => setPinned(name, !!on));
ipcMain.on("toggle-all-panels", () => {
  const list = panelList();
  if (list.length && list.every((p) => p.visible)) list.forEach((p) => hidePanel(p.name));
  else showOverview(list.map((p) => p.name));
});
ipcMain.handle("set-pill", (_e, pill) => {
  saveConfig({ pill: { ...DEFAULT_PILL, ...pill } });
  broadcast("pill-changed", loadConfig().pill);
  syncSpotify();
  buildTray();
  return true;
});
// ---------- Spotify (lib/spotify.js): on the pill and in the bar only while switched on ----------
function syncSpotify() {
  if (!loadConfig().pill.spotify) return spotify.stop();
  spotify.start();
  if (!spotify.connected) spotify.login(); // switched on but never connected: open the Spotify login
}
function setSpotifyOn(on) {
  saveConfig({ pill: { ...loadConfig().pill, spotify: on } });
  broadcast("pill-changed", loadConfig().pill);
  syncSpotify();
  buildTray();
}
ipcMain.handle("spotify-cmd", (_e, c) => spotify.command(c || {}));
ipcMain.handle("spotify-login", () => spotify.login());
ipcMain.handle("spotify-logout", () => { spotify.logout(); });
ipcMain.handle("spotify-status", () => spotify.state);
ipcMain.on("spotify-open", (_e, which, i) => spotify.open(which, Number(i) || 0));
// Shortcut buttons belong to a mode (the active one unless another is named).
ipcMain.handle("set-shortcuts", (_e, shortcuts, modeId) => {
  const id = modeId || activeMode().id;
  saveModes(getModes().map((m) => (m.id === id ? { ...m, shortcuts } : m)));
  return true;
});
ipcMain.handle("reset-shortcuts", (_e, modeId) => {
  const id = modeId || activeMode().id;
  const defaults = (defaultModeFor(id) || defaultModeFor("general")).shortcuts;
  saveModes(getModes().map((m) => (m.id === id ? { ...m, shortcuts: defaults } : m)));
  return defaults;
});

// ---------- modes ----------
ipcMain.handle("get-modes", () => ({ modes: getModes(), active: activeMode().id }));
ipcMain.handle("set-active-mode", (_e, id) => setActiveMode(id));
ipcMain.on("modes-menu", () => {
  Menu.buildFromTemplate([
    { label: "Mode", enabled: false },
    ...modeMenuItems(),
    { type: "separator" },
    { label: "Edit modes…", click: () => openSettings("modes") },
    { label: "Settings…", click: () => openSettings() },
  ]).popup({ window: widget });
});
// Create or update a mode (name, description, instructions, shortcuts).
ipcMain.handle("save-mode", (_e, mode) => {
  const modes = getModes();
  const clean = {
    id: mode.id || `m${Date.now().toString(36)}`,
    name: String(mode.name || "New mode").trim().slice(0, 24) || "New mode",
    description: String(mode.description || "").slice(0, 200),
    instructions: String(mode.instructions || "").slice(0, 4000),
    shortcuts: Array.isArray(mode.shortcuts) ? mode.shortcuts : (modes.find((m) => m.id === mode.id)?.shortcuts || GENERAL_SHORTCUTS),
  };
  const existing = modes.find((m) => m.id === clean.id);
  saveModes(existing ? modes.map((m) => (m.id === clean.id ? { ...m, ...clean } : m)) : [...modes, clean]);
  return { modes: getModes(), active: activeMode().id, saved: clean.id };
});
ipcMain.handle("delete-mode", (_e, id) => {
  if (id === "general") return { modes: getModes(), active: activeMode().id };
  if (activeMode().id === id) saveConfig({ activeMode: "general" });
  saveModes(getModes().filter((m) => m.id !== id));
  return { modes: getModes(), active: activeMode().id };
});
// Built-in modes can be put back the way they shipped.
ipcMain.handle("restore-mode", (_e, id) => {
  const d = defaultModeFor(id);
  if (d) saveModes(getModes().map((m) => (m.id === id ? { ...d } : m)));
  return { modes: getModes(), active: activeMode().id };
});
// Claude designs a mode from a description: name, instructions and shortcut buttons.
ipcMain.handle("build-mode", async (_e, request) => {
  if (!String(request || "").trim()) return { ok: false, error: "Describe the mode first." };
  const res = await runAI({ cwd: workDir(), prompt: modeBuildPrompt(String(request).trim()), tools: "", jsonSchema: MODE_SCHEMA, effort: "medium", persist: false }).done;
  if (res.error) return { ok: false, error: aiError(res.error) };
  if (res.json.is_error) return { ok: false, error: aiError(res.json.result) };
  let m = res.json.structured_output;
  if (!m) { try { m = JSON.parse(res.json.result); } catch {} }
  if (!m?.name) return { ok: false, error: "Claude didn't return a mode. Try describing it again." };
  const shortcuts = [
    GENERAL_SHORTCUTS[0], // "What did I just do?"
    ...(m.shortcuts || []).slice(0, 6).map((s, i) => ({ id: `c${Date.now().toString(36)}${i}`, label: String(s.label).slice(0, 28), prompt: String(s.prompt), screenshot: !!s.screenshot, autoSend: true })),
    GENERAL_SHORTCUTS[GENERAL_SHORTCUTS.length - 1], // "Find tasks"
  ];
  const id = `m${Date.now().toString(36)}`;
  saveModes([...getModes(), { id, name: String(m.name).slice(0, 24), description: m.description || "", instructions: m.instructions || "", shortcuts }]);
  return { ok: true, id, modes: getModes(), active: activeMode().id };
});

// ---------- settings ----------
ipcMain.on("open-settings", (_e, section) => openSettings(section));
ipcMain.handle("get-theme", () => loadConfig().theme);
ipcMain.handle("launcher-status", () => launcher.status());
ipcMain.handle("launcher-desktop", () => launcher.addDesktopShortcut());
// Settings > Appearance > Icon > Choose picture: shrunk to 128 px and kept in the theme, so every window can show it.
ipcMain.handle("pick-icon", async () => {
  const r = await dialog.showOpenDialog(panels.settings, { title: "Choose a picture for Cloak's icon", properties: ["openFile"],
    filters: [{ name: "Pictures", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp", "ico"] }] });
  if (r.canceled || !r.filePaths[0]) return null;
  const img = nativeImage.createFromPath(r.filePaths[0]);
  if (img.isEmpty()) return { error: "Cloak couldn't read that picture. Try a PNG or JPG." };
  const { width, height } = img.getSize();
  const side = Math.min(width, height); // a centered square, so it fits the round icon
  const square = img.crop({ x: Math.floor((width - side) / 2), y: Math.floor((height - side) / 2), width: side, height: side }).resize({ width: 128, height: 128, quality: "best" });
  const t = { ...DEFAULT_THEME, ...loadConfig().theme, icon: "custom", iconData: square.toDataURL() };
  saveConfig({ theme: t });
  broadcast("theme", t);
  return t;
});
ipcMain.handle("set-theme", (_e, theme) => {
  const patch = { ...theme };
  if (!hasPremium("colors")) { delete patch.accent; delete patch.background; } // the opacity slider is always free
  if (!hasPremium("liquidGlass")) { delete patch.material; delete patch.tint; }
  if (patch.material && !["classic", "glass", "starry"].includes(patch.material)) delete patch.material;
  if (patch.tint && !["dark", "light"].includes(patch.tint)) delete patch.tint;
  if (patch.corners !== undefined) patch.corners = [0, 1, 2, 3, 4].includes(Number(patch.corners)) ? Number(patch.corners) : DEFAULT_THEME.corners;
  const t = { ...DEFAULT_THEME, ...loadConfig().theme, ...patch };
  saveConfig({ theme: t });
  broadcast("theme", t);
  return t;
});
ipcMain.handle("get-settings", () => {
  const cfg = loadConfig();
  return {
    theme: cfg.theme, pill: cfg.pill, shortcuts: getShortcuts(), hotkeys: cfg.hotkeys, modes: getModes(), activeMode: activeMode().id,
    memoryEnabled: cfg.memoryEnabled, autoScan: cfg.autoScan, notesSync: cfg.notesSync !== false, autoAllow: cfg.autoAllow, chatSpeed: cfg.chatSpeed || "balanced", replyLength: cfg.replyLength || "short", replyTone: cfg.replyTone || "", replyStyle: cfg.replyStyle || "", chatModel: cfg.chatModel || "", focusChecks: { ...FOCUS_DEFAULTS, ...cfg.focusChecks }, auth: authStatus(),
    openAtLogin: getOpenAtLogin(), notify: notifyCfg(),
    premium: { launched: premium.LAUNCHED, locked: Object.keys(premium.FEATURES).filter((f) => !hasPremium(f)) },
    panels: panelList(), building, version: app.getVersion(), apps: appsCfg(),
  };
});
// Simple on/off and list settings.
ipcMain.handle("set-setting", (_e, key, value) => {
  if (key === "memoryEnabled" || key === "autoScan" || key === "notesSync") saveConfig({ [key]: !!value });
  else if (key === "autoAllow" && Array.isArray(value)) { saveConfig({ autoAllow: value.map(String) }); rewarmChat(); }
  else if (key === "chatSpeed" && CHAT_SPEEDS[value]) { saveConfig({ chatSpeed: value }); rewarmChat(); }
  else if (key === "focusChecks" && value && typeof value === "object") saveConfig({ focusChecks: { ...FOCUS_DEFAULTS, ...loadConfig().focusChecks,
    ...(typeof value.enabled === "boolean" ? { enabled: value.enabled } : {}), ...([2, 3, 5, 10].includes(value.everyMin) ? { everyMin: value.everyMin } : {}) } });
  else if (key === "replyTone" && (value === "" || value in REPLY_TONE)) { saveConfig({ replyTone: value }); writeInstructions(); rewarmChat(); }
  else if (key === "replyStyle" && typeof value === "string") { saveConfig({ replyStyle: value.slice(0, 600) }); writeInstructions(); rewarmChat(); }
  else if (key === "chatModel" && typeof value === "string" && /^[\w.\-\[\]]{0,60}$/.test(value.trim())) { saveConfig({ chatModel: value.trim() }); rewarmChat(); }
  else if (key === "replyLength" && value in REPLY_LENGTH) { saveConfig({ replyLength: value }); writeInstructions(); rewarmChat(); }
  else if (key === "openAtLogin") setOpenAtLogin(!!value);
  else if (key === "appsOn" && Array.isArray(value)) { saveConfig({ apps: { ...appsCfg(), on: value.map(String).filter((n) => appsCfg().known.includes(n)) } }); writeInstructions(); rewarmChat(); }
  else return false;
  buildTray();
  return true;
});
ipcMain.handle("refresh-apps", () => refreshApps());
ipcMain.handle("set-hotkey", (_e, which, accel) => {
  if (!DEFAULT_HOTKEYS[which]) return { ok: false, error: "Unknown shortcut." };
  const next = { ...loadConfig().hotkeys, [which]: accel || DEFAULT_HOTKEYS[which] };
  const failed = registerHotkeys(next);
  if (failed.includes(which)) {
    registerHotkeys(loadConfig().hotkeys); // put the old ones back
    return { ok: false, error: "That shortcut is taken by another app or Windows. Try a different one." };
  }
  saveConfig({ hotkeys: next });
  buildTray();
  return { ok: true, hotkeys: next };
});
ipcMain.handle("clear-memory", () => { memory.clear(); return true; });
ipcMain.handle("reset-positions", () => {
  saveConfig({ panelBounds: {} });
  for (const n of Object.keys(panels)) panels[n].setBounds(defaultBounds(n));
  return true;
});

// Start at sign-in: a "Cloak" value under HKCU\...\Run. Electron's setLoginItemSettings leaves paths with spaces
// unquoted (so Windows can't start it) and can't read its own entry back, so Cloak writes and reads the value itself.
const RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const APPROVED_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const RUN_NAME = "Cloak";
const LEGACY_RUN_NAME = "electron.app.Electron"; // what earlier versions wrote when run unpackaged

function loginCommand() {
  // Unpackaged (electron.exe <folder>), Windows needs the folder as an argument to start the right app.
  return app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${app.getAppPath()}"`;
}
function reg(...args) {
  return execFileSync("reg.exe", args, { encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
}
function readReg(key, name) {
  try { return reg("query", key, "/v", name).match(/REG_\w+\s+(.*)/)?.[1].trim() ?? null; } catch { return null; }
}
function deleteReg(key, name) {
  try { reg("delete", key, "/v", name, "/f"); } catch {}
}
function getOpenAtLogin() {
  if (IS_MAC) return fs.existsSync(LAUNCH_AGENT);
  if (readReg(RUN_KEY, RUN_NAME) === null) return false;
  // Turned off in Task Manager's Startup apps: the first byte is odd (03) when disabled.
  const approved = readReg(APPROVED_KEY, RUN_NAME);
  return !approved || !(parseInt(approved.slice(0, 2), 16) & 1);
}
function setOpenAtLogin(on) {
  if (IS_MAC) return on ? writeLaunchAgent() : fs.rmSync(LAUNCH_AGENT, { force: true });
  deleteReg(APPROVED_KEY, RUN_NAME); // clears a Task Manager "disabled" so turning it on here really turns it on
  if (on) {
    try { writeRunValue(); } catch (e) { console.error("start at sign-in:", e.message); }
  } else deleteReg(RUN_KEY, RUN_NAME);
}
function writeRunValue() {
  reg("add", RUN_KEY, "/v", RUN_NAME, "/t", "REG_SZ", "/d", loginCommand(), "/f");
}
// On launch: replace the old unquoted entry, and point an existing entry at this copy if the folder moved or was renamed.
function syncLoginItem() {
  if (process.env.CLOAK_DATA_DIR || process.env.OVERCLAUDE_DATA_DIR) return; // test or portable profile: leave it alone
  if (IS_MAC) { if (fs.existsSync(LAUNCH_AGENT) && fs.readFileSync(LAUNCH_AGENT, "utf8") !== launchAgentPlist()) writeLaunchAgent(); return; }
  const legacy = readReg(RUN_KEY, LEGACY_RUN_NAME);
  const hadLegacy = !!legacy && /cloak|overclaude|claude-overlay/i.test(legacy);
  if (hadLegacy) deleteReg(RUN_KEY, LEGACY_RUN_NAME);
  const current = readReg(RUN_KEY, RUN_NAME);
  if ((current !== null || hadLegacy) && current !== loginCommand()) writeRunValue();
}

// macOS: a LaunchAgent that starts Cloak when you log in. setLoginItemSettings would register Electron.app itself,
// which, run from this folder rather than as a packaged app, opens Electron's default window instead of Cloak.
const LAUNCH_AGENT = path.join(os.homedir(), "Library", "LaunchAgents", "com.cloak.app.plist");
function launchAgentPlist() {
  const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const args = [process.execPath, ...(app.isPackaged ? [] : [app.getAppPath()])].map((a) => `    <string>${xml(a)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.cloak.app</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
}
function writeLaunchAgent() {
  try {
    fs.mkdirSync(path.dirname(LAUNCH_AGENT), { recursive: true });
    fs.writeFileSync(LAUNCH_AGENT, launchAgentPlist());
  } catch (e) { console.error("start at login:", e.message); }
}

function panelList() {
  const cfg = loadConfig();
  const list = ["tasks", "notes", "listen", "talk"].map((name) => ({ name, label: PANELS[name].label, builtin: true, editable: EDITABLE_BUILTINS.has(name),
    customized: isCustomized(name), canUndo: isCustomized(name) && widgets.canUndo(name),
    active: (name === "listen" && !!listener?.listening) || (name === "talk" && !!talker?.active) }));
  for (const m of widgets.list().filter((w) => !PANELS[w.id])) list.push({ name: m.id, label: m.name, description: m.description, builtin: false, canUndo: widgets.canUndo(m.id), updated: m.updated });
  const pins = effectivePins(list.map((p) => p.name), cfg);
  return list.map((p) => ({ ...p, enabled: cfg.panelEnabled[p.name] !== false, visible: isShowing(p.name), pinned: pins.includes(p.name) }));
}
// Which widgets sit on the hotbar. Until you pin or unpin something, it's the first few (the rest are in the folder).
const DEFAULT_PINNED = 3;
function effectivePins(names, cfg = loadConfig()) {
  if (Array.isArray(cfg.pinnedWidgets)) return names.filter((n) => cfg.pinnedWidgets.includes(n));
  return names.length > DEFAULT_PINNED + 1 ? names.slice(0, DEFAULT_PINNED) : names;
}
function setPinned(name, on) {
  const names = panelList().map((p) => p.name);
  const cur = effectivePins(names);
  const next = on ? [...cur.filter((n) => n !== name), name] : cur.filter((n) => n !== name);
  saveConfig({ pinnedWidgets: names.filter((n) => next.includes(n)) });
  notifyPanels();
}
ipcMain.handle("panel-enabled", (_e, name, on) => {
  saveConfig({ panelEnabled: { ...loadConfig().panelEnabled, [name]: !!on } });
  notifyPanels();
  return panelList();
});
ipcMain.handle("panel-show", (_e, name) => { showPanel(name); return panelList(); });

// ---------- sign-in: Claude subscription or Anthropic API key ----------
// The API key is stored encrypted with Electron safeStorage and only ever handed to the CLI.
function loadAuth() {
  const cfg = loadConfig();
  let apiKey = null;
  if (cfg.authMode === "apiKey" && cfg.apiKeyEnc && safeStorage.isEncryptionAvailable()) {
    try { apiKey = safeStorage.decryptString(Buffer.from(cfg.apiKeyEnc, "base64")); } catch {}
  }
  setAuth({ mode: cfg.authMode, apiKey, configDir: path.join(userData(), "claude-apikey") });
}
const authSignature = () => { const c = loadConfig(); return `${c.authMode || "subscription"}:${(c.apiKeyEnc || "").slice(-16)}`; };
function authStatus() {
  const cfg = loadConfig();
  return {
    mode: cfg.authMode === "apiKey" ? "apiKey" : "subscription",
    keyHint: cfg.apiKeyHint || null,
    claudeInstalled: !!findClaude(),
    onboarded: !!cfg.onboarded,
    provider: provider(),
    aiName: aiName(),
    // Checking ChatGPT's sign-in runs the Codex CLI, so only when ChatGPT is the one in use.
    codex: provider() === "chatgpt" ? codex.loginStatus() : null,
  };
}
ipcMain.handle("set-provider", (_e, p) => {
  if (!["claude", "chatgpt"].includes(p)) return authStatus();
  if (p !== provider()) {
    saveConfig({ provider: p });
    chat.kill();
    chat = makeChat(); // a new conversation: one AI can't continue the other's
    fs.rmSync(chatHistoryPath(), { force: true });
    pendingApprovals = new Map();
    writeInstructions();
    broadcast("ai-changed", aiName());
  }
  return authStatus();
});
ipcMain.handle("codex-status", () => codex.loginStatus(true));
ipcMain.on("install-codex", () => openTerminal(IS_MAC
  // Into ~/.local, not npm's global folder: with Node from nodejs.org that folder belongs to the system and needs sudo.
  ? macSay("Installing the Codex CLI (OpenAI, from npm), which Cloak uses for ChatGPT...", 36) +
    "npm install -g --prefix \"$HOME/.local\" @openai/codex; echo; " +
    macSay("Done. Go back to Cloak and click Sign in next to ChatGPT. You can close this window.", 32)
  : "Write-Host 'Installing the Codex CLI (OpenAI, from npm), which Cloak uses for ChatGPT...' -ForegroundColor Cyan; " +
    "npm install -g @openai/codex; Write-Host ''; " +
    "Write-Host 'Done. Go back to Cloak and click Sign in next to ChatGPT. You can close this window.' -ForegroundColor Green"));
ipcMain.on("open-codex-login", () => {
  const exe = codex.findCodex();
  if (!exe) return;
  openTerminal(IS_MAC
    ? macSay("Sign in to ChatGPT:", 36) +
      macSay("  Choose Sign in with ChatGPT and finish in your browser, then go back to Cloak and click Check.") + "echo; " +
      `${shQuote(exe)} login`
    : "Write-Host 'Sign in to ChatGPT:' -ForegroundColor Cyan; " +
      "Write-Host '  Choose Sign in with ChatGPT and finish in your browser, then go back to Cloak and click Check.'; Write-Host ''; " +
      `& '${exe.replace(/'/g, "''")}' login`);
});
ipcMain.handle("auth-status", () => authStatus());
ipcMain.handle("auth-set", (_e, { mode, apiKey }) => {
  const patch = { authMode: mode === "apiKey" ? "apiKey" : "subscription" };
  if (mode === "apiKey" && apiKey) {
    const key = String(apiKey).trim();
    if (!/^sk-ant-[\w-]{20,}$/.test(key)) return { ok: false, error: "That doesn't look like an Anthropic API key. It should start with sk-ant-." };
    if (!safeStorage.isEncryptionAvailable()) return { ok: false, error: "This computer can't store the key securely right now." };
    patch.apiKeyEnc = safeStorage.encryptString(key).toString("base64");
    patch.apiKeyHint = `sk-ant-…${key.slice(-4)}`;
  }
  if (patch.authMode === "apiKey" && !patch.apiKeyEnc && !loadConfig().apiKeyEnc) return { ok: false, error: "Paste your API key first." };
  saveConfig(patch);
  loadAuth();
  chat.kill();
  return { ok: true, status: authStatus() };
});
// A tiny real request, to confirm Claude answers with the chosen sign-in.
ipcMain.handle("auth-test", async () => {
  if (provider() === "chatgpt") {
    const st = codex.loginStatus(true);
    if (!st.installed) return { ok: false, error: codex.NOT_FOUND_MSG };
    if (!st.loggedIn) return { ok: false, error: aiError("not logged in") };
    const r = await codex.runCodex({ cwd: workDir(), prompt: "Reply with just the word: ready", effort: "low" }).done;
    return r.error ? { ok: false, error: aiError(r.error) } : { ok: true };
  }
  if (!findClaude()) return { ok: false, error: "Claude Code isn't installed yet." };
  const res = await runAI({ cwd: workDir(), prompt: "Reply with just the word: ready", tools: "", model: "haiku", effort: "low", persist: false }).done;
  if (res.error) return { ok: false, error: aiError(res.error) };
  if (res.json.is_error) return { ok: false, error: aiError(res.json.result) };
  return { ok: true };
});
// Opens a visible terminal window: PowerShell on Windows, Terminal.app on a Mac (where the scripts are bash).
// Used for the official Claude Code installer and for signing in.
function openTerminal(script) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY; // signing in should use your Claude account, not a key from the environment
  openTerminalWindow(script, { env });
}
// One line of a bash script that prints text, optionally in a color (36 cyan, 32 green).
const macSay = (text, color) => `printf '${color ? `\\033[${color}m` : ""}%s\\033[0m\\n' ${shQuote(text)}; `;
ipcMain.on("install-claude", () => openTerminal(IS_MAC
  ? macSay("Installing Claude Code, Anthropic's official app that Cloak uses. This takes about a minute...", 36) +
    "curl -fsSL https://claude.ai/install.sh | bash; echo; " +
    macSay("Done! Go back to Cloak: it notices by itself. You can close this window.", 32)
  : "Write-Host 'Installing Claude Code, Anthropic''s official app that Cloak uses. This takes about a minute...' -ForegroundColor Cyan; " +
    "irm https://claude.ai/install.ps1 | iex; Write-Host ''; " +
    "Write-Host 'Done! Go back to Cloak: it notices by itself. You can close this window.' -ForegroundColor Green"));
// Signing in goes straight to the browser (`claude auth login`): no chat window, nothing to type.
ipcMain.on("open-claude-login", () => {
  const exe = findClaude();
  if (!exe) return;
  const lines = ["Signing in to Claude.", "Your browser opens: sign in to your Claude account and click Authorize.",
    "If the browser shows a code instead, copy it, paste it here and press Enter.", "When it says you're signed in, go back to Cloak: it notices by itself."];
  openTerminal(IS_MAC
    ? macSay(lines[0], 36) + lines.slice(1).map((s) => macSay(s)).join("") + "echo; " + `${shQuote(exe)} auth login --claudeai; echo; ` + macSay("You can close this window.", 32)
    : `Write-Host '${lines[0]}' -ForegroundColor Cyan; ` + lines.slice(1).map((s) => `Write-Host '${s.replace(/'/g, "''")}'; `).join("") + "Write-Host ''; " +
      `& '${exe.replace(/'/g, "''")}' auth login --claudeai; Write-Host ''; Write-Host 'You can close this window.' -ForegroundColor Green`, { env: cliEnv() });
});
// Signed in with a Claude subscription? `claude auth status` answers without using any of your Claude usage.
ipcMain.handle("claude-signin-status", () => new Promise((resolve) => {
  const exe = findClaude();
  if (!exe) return resolve({ installed: false, loggedIn: false });
  const cmd = /\.(cmd|bat)$/i.test(exe);
  require("child_process").execFile(exe, ["auth", "status", "--json"], { timeout: 15_000, windowsHide: true, shell: cmd, env: cliEnv() }, (err, out) => {
    let s = {};
    try { s = JSON.parse(String(out).slice(String(out).indexOf("{"))); } catch {}
    resolve({ installed: true, loggedIn: !!s.loggedIn, method: s.authMethod || null, email: s.email || null });
  });
}));
// Only a few known pages can be opened from the setup screens.
ipcMain.on("open-external", (_e, url) => {
  if (/^https:\/\/(console\.anthropic\.com|claude\.ai|claude\.com|code\.claude\.com|nodejs\.org|github\.com\/Hxmz-Coder|chatgpt\.com|learn\.chatgpt\.com)\//.test(String(url))) shell.openExternal(url);
});

// ---------- welcome / setup ----------
function openWelcome(step) {
  showPanel("welcome", true);
  if (!step) return;
  const wc = panels.welcome.webContents;
  if (wc.isLoading()) wc.once("did-finish-load", () => wc.send("welcome-step", step));
  else wc.send("welcome-step", step);
}
ipcMain.on("open-welcome", (_e, step) => openWelcome(step));
// Settings > General > Restart: start a fresh copy, then quit this one normally (windows close, so anything
// half-typed in Notes is saved first).
ipcMain.on("restart-app", () => { app.relaunch(); app.quit(); });
// Settings > General > Shut down: closes Cloak completely (every window, Claude, the helpers) until you open it again.
ipcMain.on("quit-app", () => app.quit());
ipcMain.handle("welcome-done", (_e, { profile, mode }) => {
  saveConfig({ onboarded: true, profile: profile || {} });
  if (mode) setActiveMode(mode);
  hidePanel("welcome");
  focusWidget();
  widget.webContents.send("open-bar");
  return true;
});
// Buttons in the welcome tour that show the real thing.
ipcMain.on("tour", (_e, what) => {
  if (what === "bar") { focusWidget(); widget.webContents.send("open-bar"); }
  if (what === "panels") { showPanel("tasks"); showPanel("notes"); }
  if (what === "settings") openSettings();
  if (what === "modes") { focusWidget(); widget.webContents.send("open-bar"); }
});

// ---------- custom widgets ----------
ipcMain.handle("widget-delete", (_e, id) => {
  if (PANELS[id] || !widgets.meta(id)) return panelList();
  destroyPanel(id);
  widgets.remove(id);
  const cfg = loadConfig();
  const { [id]: _b, ...bounds } = cfg.panelBounds;
  const { [id]: _en, ...enabled } = cfg.panelEnabled;
  saveConfig({ panelBounds: bounds, panelEnabled: enabled, pill: { ...cfg.pill, widgets: (cfg.pill.widgets || []).filter((w) => w !== id) } });
  delete widgetStatus[id];
  broadcast("pill-changed", loadConfig().pill);
  return panelList();
});
// Calendar and Pomodoro come with Cloak (defaults/widgets/<id>: Claude-built widgets, like your own). Each is
// installed once: if you already have it (maybe changed since) it's left alone, and if you delete it, it stays deleted.
function seedDefaultWidgets() {
  const dir = path.join(__dirname, "defaults", "widgets");
  if (!fs.existsSync(dir)) return;
  const seeded = new Set(loadConfig().seededWidgets || []);
  for (const id of fs.readdirSync(dir)) {
    if (seeded.has(id)) continue;
    seeded.add(id);
    if (widgets.meta(id)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, id, "widget.json"), "utf8"));
      const src = JSON.parse(fs.readFileSync(path.join(dir, id, "source.json"), "utf8"));
      widgets.save({ ...src, name: meta.name, description: meta.description, width: meta.size?.[0], height: meta.size?.[1], request: meta.request }, id);
    } catch {}
  }
  saveConfig({ seededWidgets: [...seeded] });
}

// Back to the built-in Tasks or Notes (your tasks and notes themselves aren't touched).
ipcMain.handle("widget-restore", (_e, id) => {
  if (!isCustomized(id)) return panelList();
  const wasVisible = !!panels[id]?.isVisible();
  destroyPanel(id);
  widgets.remove(id);
  if (wasVisible) showPanel(id);
  return panelList();
});
function builtinSource(name) {
  const read = (f) => { try { return fs.readFileSync(path.join(__dirname, f), "utf8"); } catch { return ""; } };
  return { name: PANELS[name].label, html: read(PANELS[name].file), js: read(PANELS[name].file.replace(/\.html$/, ".js")) };
}
ipcMain.handle("widget-undo", (_e, id) => {
  if (widgets.undo(id)) panels[id]?.reload();
  return panelList();
});

// Claude writes (or changes) a widget from your description, then it's installed and shown.
ipcMain.handle("widget-build", async (_e, { request, id }) => {
  if (building) return { ok: false, error: "Claude is already building a widget. Wait for it to finish." };
  if (!String(request || "").trim()) return { ok: false, error: "Describe the widget first." };
  if (id && !widgets.meta(id) && !EDITABLE_BUILTINS.has(id)) return { ok: false, error: "That widget no longer exists." };
  building = true;
  const progress = (msg) => panels.settings?.webContents.send("build-progress", msg);
  try {
    // First change to Tasks or Notes: Claude starts from the built-in panel's code.
    const fromBuiltin = EDITABLE_BUILTINS.has(id) && !widgets.meta(id);
    const existing = !id ? null : fromBuiltin
      ? { meta: { name: PANELS[id].label, request: `The built-in ${PANELS[id].label} widget` }, builtin: builtinSource(id) }
      : { meta: widgets.meta(id), source: widgets.source(id) };
    let prompt = buildPrompt(String(request).trim(), existing);
    for (let attempt = 1; attempt <= 2; attempt++) {
      progress(attempt === 1 ? (id ? "Claude is changing the widget…" : "Claude is designing and coding your widget…") : "Fixing a problem in the code…");
      const res = await runAI({ cwd: workDir(), prompt, tools: "", jsonSchema: BUILD_SCHEMA, effort: "high", persist: false, timeoutMs: 10 * 60_000 }).done;
      if (res.error) return { ok: false, error: aiError(res.error) };
      if (res.json.is_error) return { ok: false, error: aiError(res.json.result) };
      let build = res.json.structured_output;
      if (!build) { try { build = JSON.parse(res.json.result); } catch {} }
      if (!build?.html && !build?.js) return { ok: false, error: "Claude didn't return a widget. Try describing it again." };
      const syntaxError = checkJs(build.js || "");
      if (syntaxError && attempt === 1) {
        prompt += `\n\n## Your previous attempt had a JavaScript syntax error\n${syntaxError}\nReturn the complete widget again with this fixed.`;
        continue;
      }
      if (syntaxError) return { ok: false, error: `The widget's code has an error Claude couldn't fix: ${syntaxError}` };
      const fullRequest = existing ? `${existing.meta.request}\nChange: ${request}` : request;
      const meta = widgets.save({ ...build, ...(fromBuiltin ? { name: PANELS[id].label } : {}), request: fullRequest }, id);
      if (fromBuiltin) { destroyPanel(id); showPanel(id); } // swap the built-in window for Claude's version
      else if (id) panels[id]?.reload();
      else showPanel(meta.id);
      // Builds take a minute or two; if you went off to do something else, tell you it's ready.
      if (!panels.settings?.isFocused()) pushNotification({ kind: "built", title: `${meta.name} is ready`, body: id ? "Claude finished changing it." : "Claude built your new widget.", target: { type: "panel", name: meta.id } });
      return { ok: true, widget: meta, panels: panelList() };
    }
  } finally {
    building = false;
    progress(null); // build over: lets a Settings page that didn't start it (or reloaded mid-build) stop its spinner
  }
});

// The API custom widgets call (see widget-preload.js). The widget is identified by which window is calling.
const askLog = new Map(); // widget id -> recent ask timestamps
const widgetNotifyAt = new Map(); // widget id -> when it last popped a notification
ipcMain.handle("widget-api", async (e, name, ...args) => {
  const id = widgetIdBySender.get(e.sender.id);
  if (!id) throw new Error("Not a widget.");
  switch (name) {
    case "storage.get": return widgets.readData(id)[String(args[0])] ?? null;
    case "storage.set": widgets.writeData(id, String(args[0]), args[1]); return true;
    case "storage.all": return widgets.readData(id);
    case "tasks.list": return tasks.list();
    case "tasks.add": return tasks.add([args[0] || {}], "me");
    case "tasks.update": tasks.update(String(args[0]), args[1] || {}); return true;
    case "tasks.remove": tasks.remove(String(args[0])); return true;
    case "tasks.clearDone": tasks.clearDone(); return true;
    case "tasks.scan": {
      const recent = (askLog.get(id) || []).filter((t) => t > Date.now() - 3600_000);
      if (recent.length >= 30) throw new Error("This widget has asked Claude too many times this hour.");
      askLog.set(id, [...recent, Date.now()]);
      return scanTasks({ activity: true, notes: true });
    }
    case "notes.get": return readNotes();
    // Only your Notes widget (Claude's version of it) may change your notes.
    case "notes.set":
      if (id !== "notes") throw new Error("Only the Notes widget can change your notes.");
      fs.writeFileSync(notesPath(), String(args[0] ?? ""));
      if (loadConfig().notesSync !== false) scheduleNotesSync();
      return true;
    case "notes.syncNow":
      if (id !== "notes") throw new Error("Only the Notes widget can sync your notes.");
      return syncNotes(true);
    case "pill.setStatus": {
      // A short line the widget offers for the top pill (shown if you pick it in Settings > Top widget).
      const text = args[0] == null ? "" : String(args[0]).replace(/\s+/g, " ").trim().slice(0, 60);
      widgetStatus[id] = text;
      widget?.webContents.send("widget-status", { id, text });
      return true;
    }
    case "focus": focus?.session(id, !!args[0]); return true; // a focus session (the Pomodoro) started or stopped
    case "pill.notify": {
      // Something happening right now (e.g. "Now: Dentist"): a notification, at most once a minute per widget.
      // (The pill itself only ever shows what you chose in Settings.)
      const text = args[0] == null ? "" : String(args[0]).replace(/\s+/g, " ").trim().slice(0, 50);
      const last = widgetNotifyAt.get(id) || 0;
      if (text && Date.now() - last > 60_000) {
        widgetNotifyAt.set(id, Date.now());
        pushNotification({ kind: "widget", urgent: true, title: panelSpec(id)?.label || "Widget", body: text, target: { type: "panel", name: id } });
      }
      return true;
    }
    case "ask": {
      // Keep a misbehaving widget from burning through your usage.
      const recent = (askLog.get(id) || []).filter((t) => t > Date.now() - 3600_000);
      if (recent.length >= 30) throw new Error("This widget has asked Claude too many times this hour.");
      askLog.set(id, [...recent, Date.now()]);
      const res = await runAI({ cwd: workDir(), prompt: String(args[0] || "").slice(0, 20000), tools: "", effort: "low", persist: false }).done;
      if (res.error) throw new Error(aiError(res.error));
      if (res.json.is_error) throw new Error(aiError(res.json.result));
      return res.json.result || "";
    }
    default: throw new Error(`Unknown widget API: ${name}`);
  }
});
ipcMain.on("widget-open-chat", (e, prompt) => {
  if (!widgetIdBySender.has(e.sender.id) || !prompt) return;
  focusWidget();
  widget.webContents.send("run-prompt", prompt.slice(0, 4000));
});

ipcMain.handle("reset", () => {
  chat.reset();
  usageTotal = 0;
  fs.rmSync(chatHistoryPath(), { force: true });
  pendingApprovals = new Map();
  declinedNote = "";
  clearChatScreenshots();
  return true;
});
ipcMain.handle("stop", () => { chat.stop(); return true; });
ipcMain.handle("chat-history", () => loadHistory().messages);

ipcMain.handle("ask", async (_e, { text, image }) => {
  chatUsedAt = Date.now();
  let prompt = text || "What's on my screen?";
  if (image) {
    const name = `shot-${Date.now()}.png`;
    fs.writeFileSync(path.join(chatShotsDir(), name), Buffer.from(image, "base64"));
    prompt = `[I attached a screenshot of my screen: ./screenshots/${name}]\n\n${prompt}`;
  }
  return chatTurn(prompt, { display: text || "What's on my screen?", image: !!image });
});

ipcMain.handle("recap", async () => {
  if (!loadConfig().memoryEnabled) return { ok: false, error: "Screen memory is off. Turn it on from the tray icon so I can keep track of what you're doing." };
  const prompt = recapPrompt(30);
  if (!prompt) return { ok: false, error: "I don't have any recent activity yet. Screen memory needs a few minutes of use first." };
  return chatTurn(prompt, { display: "What did I just do?" });
});

// ids: approval ids to allow; always: subset to remember as standing rules.
ipcMain.handle("approve", async (_e, { ids, always = [] }) => {
  const chosen = ids.map((id) => pendingApprovals.get(id)).filter(Boolean);
  if (!chosen.length) return { ok: false, error: "Those actions are no longer pending. Ask again." };
  const remember = chosen.filter((a) => always.includes(a.id) && a.alwaysRule).map((a) => a.alwaysRule);
  if (remember.length) saveConfig({ autoAllow: [...new Set([...loadConfig().autoAllow, ...remember])] });
  for (const a of chosen) if (a.mcp) gate.allowOnce(a.mcp.name, a.mcp.input); // exactly that app action, once
  const list = chosen.map((a) => `- ${a.title}: ${a.detail}`).join("\n");
  return chatTurn(
    `[Widget: the user approved these blocked actions, and permissions now allow them:\n${list}\nRetry them now and carry on with the task.]`,
    { extraAllowed: chosen.map((a) => a.rule).filter(Boolean) },
  );
});
ipcMain.handle("decline", (_e, { ids }) => {
  const chosen = ids.map((id) => pendingApprovals.get(id)).filter(Boolean);
  for (const a of chosen) pendingApprovals.delete(a.id);
  if (chosen.length) declinedNote = `the user declined: ${chosen.map((a) => `${a.title} (${a.detail})`).join("; ")}. Don't retry those.`;
  return true;
});

ipcMain.handle("scan-tasks", (_e, sources) => scanTasks(sources));

// ---------- Listen (lib/listen.js) ----------
// Listen is a mode: while it's the active mode, Cloak listens the whole time (the Listen panel captures the sound,
// even while hidden). Switching to any other mode stops it.
// Listening happens while the Listen widget was started (Start in the panel) and/or while Listen mode is on.
// Only Listen mode pops the answers up as notifications; the widget keeps them in its Responses list.
function syncListenToMode() {
  if (!listener) return;
  listener.mode = activeMode().id === "listen";
  if ((listener.mode || listener.manual) && !usable(panels.listen)) panelWindow("listen"); // loaded only while it's needed
  const toPanel = (ch, data) => {
    const wc = panels.listen?.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.isLoading()) wc.once("did-finish-load", () => wc.send(ch, data)); else wc.send(ch, data);
  };
  const talking = !!talker?.active;
  if ((listener.mode || listener.manual) && !listener.installed()) { listener.manual = false; showPanel("listen", true); }
  else if ((listener.mode || listener.manual) && hasPremium("listen")) {
    if (!listener.listening) listener.start();
    else listener.setState(listener.state.status, listener.state.detail); // tells the panel the mode changed
    toPanel("listen-capture", true);
  } else if (listener.listening) listener.stop(talking); // Talk still needs the speech engine
  syncTalk();
}
// Talk runs while the Talk widget was started and/or Talk mode is on. It shares Listen's speech engine (your voice
// to text) and adds the voice (text to speech).
function syncTalk() {
  if (!talker) return;
  talker.mode = activeMode().id === "talk";
  const want = talker.active && hasPremium("talk");
  if (want && !usable(panels.talk)) panelWindow("talk"); // loaded only while it's needed
  const toPanel = (ch, data) => {
    const wc = panels.talk?.webContents;
    if (!wc || wc.isDestroyed()) return;
    if (wc.isLoading()) wc.once("did-finish-load", () => wc.send(ch, data)); else wc.send(ch, data);
  };
  if (want && !talker.installed()) { talker.manual = false; showPanel("talk", true); toPanel("talk-state", talker.state()); return; } // "Set up Talk"
  if (want) {
    if (!listener.engine) listener.startEngine();
    if (talker.status === "off" || talker.status === "error") talker.start();
    else talker.setStatus(talker.status, talker.detail); // tells the panel the mode changed
    toPanel("talk-capture", true);
  } else if (talker.status !== "off") {
    talker.stop();
    toPanel("talk-capture", false);
    if (!listener.listening && listener.engine) listener.stop();
  }
  notifyPanels();
}
// Talk's own conversation: the fastest model, no tools, short spoken replies. Separate from the chat bar, so it's
// warm and quick, and the chat keeps its own history.
const TALK_SYSTEM = `You are Claude, talking with the user out loud through Cloak, a small assistant on their computer. What they say comes from speech recognition (read past small mistakes), and everything you write is read aloud to them by a voice.
- Talk like a person in a conversation: warm, natural and brief. One to three short sentences, unless they ask for more.
- No markdown, lists, headings, tables, code, links or emoji. Say numbers, symbols and abbreviations the way you'd say them out loud.
- For steps, say them in a sentence ("First..., then...").
- If you're not sure what they meant, ask a short question back.
- For a question about saved memory, use the memory-first lookup in context. If it lacks the answer, search for public facts if needed, or say a missing personal detail isn't saved.`;
const talkDir = () => path.join(workDir(), "talk");
function makeTalkChat() {
  fs.mkdirSync(talkDir(), { recursive: true });
  const promptFile = path.join(talkDir(), "system-prompt.txt");
  fs.writeFileSync(promptFile, TALK_SYSTEM);
  fs.writeFileSync(path.join(talkDir(), "AGENTS.md"), TALK_SYSTEM.replace("You are Claude", "You are ChatGPT"));
  if (provider() === "chatgpt") return new codex.CodexChat(() => ({ cwd: talkDir(), effort: "low", addDirs: [], alwaysWrite: false }));
  return new ChatSession(() => ({ cwd: talkDir(), tools: "Read,WebSearch", allowedTools: ["Read", "WebSearch"],
    addDirs: hasPremium("memory") ? [memories.filesDir] : [], systemPromptFile: promptFile, model: "haiku", effort: "low", mode: "talk", auth: authSignature() }));
}
function makeTalker() {
  return new Talker({
    emit: (ch, data) => { panels.talk?.webContents.send(ch, data); if (ch === "talk-state") notifyPanels(); },
    voiceDir: path.join(userData(), "voice"),
    listenInstalled: () => listener.installed(),
    transcribe: (pcm) => listener.transcribe(pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []), { keep: false }),
    makeChat: makeTalkChat,
    context: () => {
      const remembered = hasPremium("memory") ? memories.context().slice(0, 1500) : "";
      return `Now: ${todayLine()}, ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}.${remembered ? ` What the user asked you to remember:\n${remembered}` : ""}`;
    },
    recall: async (question) => hasPremium("memory") ? (await recall(question, memories, runAI, { cwd: workDir() }))?.context || "" : "",
    aiError: (t) => aiError(t),
    config: () => loadConfig(),
  });
}
// Listen's answers: one warm Haiku session (no start-up wait per question) whose system prompt holds the rules
// and the user's memory, including saved files' notes. It restarts by itself when memory changes.
let listenChat = null;
function makeListenChat() {
  const dir = path.join(userData(), "listen-chat");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "system-prompt.txt");
  let last = "";
  const chat = new ChatSession(() => {
    const remembered = hasPremium("memory") ? memories.context({ notes: true }) : "";
    const text = ANSWER_RULES + (remembered ? `

What the user saved to memory (facts, and their saved files' contents):
${remembered}` : "");
    // Memory changed: a fresh conversation, since a resumed one keeps the old system prompt.
    if (text !== last) { fs.writeFileSync(file, text); last = text; chat.sessionId = null; }
    return { cwd: dir, tools: "WebSearch", allowedTools: ["WebSearch"], addDirs: [], systemPromptFile: file, model: "haiku", effort: "low",
      memory: text.length + ":" + text.slice(-200), auth: authSignature() };
  });
  return chat;
}
// What's been playing on the computer lately, for the chat's context while Listen is on.
const listenContext = (minutes) => (listener?.listening ? listener.recent(minutes, 3000) : "");
function makeListener() {
  return new Listener(path.join(userData(), "voice"), {
    emit: (ch, data) => { panels.listen?.webContents.send(ch, data); if (ch === "listen-state") notifyPanels(); },
    // readFiles: Claude may open the user's saved memory files for an answer.
    runAI: ({ readFiles, ...opts }) => runAI({ cwd: workDir(), tools: "", persist: false,
      ...(provider() === "claude" ? { model: (CHAT_SPEEDS[loadConfig().chatSpeed] || CHAT_SPEEDS.balanced).model,
        tools: "Read,WebSearch", allowedTools: ["Read", "WebSearch"], addDirs: hasPremium("memory") ? [memories.filesDir] : [] } : {}),
      ...opts }),
    aiError: (t) => aiError(t),
    memories: () => (hasPremium("memory") ? memories.context({ notes: true }) : ""),
    answerChat: () => (provider() === "claude" ? (listenChat ||= makeListenChat()) : null),
    recall: async (question) => hasPremium("memory") ? (await recall(question, memories, runAI, { cwd: workDir() }))?.context || "" : "",
    today: () => todayLine(),
    addTasks: (items) => {
      const added = tasks.add(items, "claude");
      if (added.length) pushNotification({ kind: "found", title: `Added ${added.length} task${added.length > 1 ? "s" : ""} from Listen`,
        body: added.map((t) => t.title).slice(0, 2).join(", "), target: { type: "tasks", taskId: added[0].id } });
      return added;
    },
    // Listen mode: answers (and important notes) pop up right away, to read out.
    onImportant: (item) => { if (listener.mode) pushNotification({ kind: "listen", urgent: true, title: item.q ? `Q: ${item.q}` : "Listen", body: item.text, target: { type: "panel", name: "listen" }, actions: [{ id: "copy", label: "Copy" }] }); },
  });
}
// Listen mode on or off (keyboard shortcut, tray), with a short notice so you know which.
function toggleListenMode() {
  const on = activeMode().id !== "listen";
  setActiveMode(on ? "listen" : loadConfig().modeBeforeListen || "general");
  if (on && !listener.installed()) return; // the Listen panel opened to set it up
  pushNotification({ kind: "mode", title: on ? "Listen mode is on" : "Listen mode is off",
    body: on ? "Answers to questions it hears will pop up here." : `Back to ${activeMode().name}.`, target: { type: "panel", name: "listen" } });
}
ipcMain.handle("listen-status", () => listener.status());
// ---------- Talk (lib/talk.js) ----------
ipcMain.handle("talk-status", () => talker.state());
ipcMain.handle("talk-install", async () => {
  const r = await talker.install();
  if (r.ok) syncTalk(); // set up from Talk mode or Start: start talking now
  return r;
});
// The widget's Start / Stop. (While Talk mode is on, Stop also turns the mode off.)
ipcMain.handle("talk-start", () => {
  if (!hasPremium("talk")) return { error: "Talk is part of Cloak Premium." };
  talker.manual = true;
  syncTalk();
  return { ok: true };
});
ipcMain.handle("talk-stop", () => {
  talker.manual = false;
  if (activeMode().id === "talk") setActiveMode(loadConfig().modeBeforeTalk || "general");
  else syncTalk();
  return true;
});
// Something you said: 16 kHz mono from the microphone, at a pause.
ipcMain.handle("talk-heard", (_e, pcm) => talker.heard(pcm));
ipcMain.on("talk-interrupt", () => talker.interrupt());
ipcMain.on("talk-reset", () => talker.reset());
ipcMain.on("talk-set-voice", (_e, v) => { saveConfig({ talkVoice: String(v) }); talker.setStatus(talker.status, talker.detail); });
ipcMain.handle("listen-install", async () => {
  const r = await listener.install();
  if (r.ok) syncListenToMode(); // set up from the Listen mode: start listening now
  return r;
});
// The panel's Start / Stop buttons switch the mode.
// The widget's Start / Stop. (While Listen mode is on, Stop also turns the mode off.)
ipcMain.handle("listen-start", () => {
  if (!listener.installed()) return { error: "Set up Listen first." };
  listener.manual = true;
  syncListenToMode();
  return { ok: true };
});
ipcMain.handle("listen-stop", () => {
  listener.manual = false;
  if (activeMode().id === "listen") setActiveMode(loadConfig().modeBeforeListen || "general");
  else syncListenToMode();
  return true;
});
ipcMain.handle("listen-clear", () => { listener.clear(); return true; });
ipcMain.handle("listen-set-auto", (_e, on) => { listener.auto = !!on; saveConfig({ listenAuto: !!on }); return listener.status(); });
ipcMain.handle("listen-respond-now", () => listener.respond());
ipcMain.handle("listen-ask", (_e, q) => listener.ask(q));
// A clip of the computer's sound from the Listen panel (16 kHz mono Float32Array).
ipcMain.handle("voice-transcribe", (e, pcm) => {
  if (e.sender && panels.listen?.webContents !== e.sender) return { error: "Not the Listen panel." }; // (no sender: a test script)
  return listener.transcribe(pcm instanceof Float32Array ? pcm : new Float32Array(pcm || []));
});
// Settings > Memory
ipcMain.handle("memories-list", () => memories.list());
ipcMain.handle("memories-add", (_e, text) => { memories.add(String(text || "").split(/\r?\n/), "me"); return memories.list(); });
ipcMain.handle("memories-update", (_e, id, text) => { memories.update(id, text); return memories.list(); });
ipcMain.handle("memories-remove", (_e, id) => { memories.remove(id); return memories.list(); });
ipcMain.handle("memories-clear", () => { memories.clear(); return memories.list(); });
// Files to remember (Settings > Memory): chosen in a dialog or dropped on the page.
ipcMain.handle("memory-files-list", () => memories.files);
ipcMain.handle("memory-files-pick", async () => {
  const r = await dialog.showOpenDialog(panels.settings, { title: "Choose files to remember", properties: ["openFile", "multiSelections"],
    filters: [{ name: "Documents and images", extensions: ["pdf", "txt", "md", "markdown", "csv", "json", "html", "htm", "png", "jpg", "jpeg", "webp", "gif"] }] });
  return r.canceled ? { files: memories.files } : addMemoryFiles(r.filePaths);
});
ipcMain.handle("memory-files-add", (_e, paths) => addMemoryFiles([].concat(paths || []).map(String)));
ipcMain.handle("memory-files-remove", (_e, id) => { memories.removeFile(id); return memories.files; });
ipcMain.handle("memory-files-retry", (_e, id) => { const f = memories.files.find((x) => x.id === id); if (f) summarizeMemoryFile(f); return memories.files; });
function addMemoryFiles(paths) {
  const errors = [];
  for (const p of paths) {
    try { summarizeMemoryFile(memories.addFile(p)); } catch (e) { errors.push(e.message); }
  }
  return { files: memories.files, errors };
}
// The AI reads the file once and writes what it's about plus the key facts; that summary goes with every message.
// It also keeps condensed notes of the whole file, which Listen answers from (a summary loses a study guide's details).
const FILE_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", description: "What the file is, then its key facts, dates, names and numbers. Up to about 900 characters." },
    notes: { type: "string", description: "The file's actual content in plain text, condensed but complete enough to answer questions from: every definition, argument, author, reading, date, number, formula and example. Keep the file's own wording for key terms and answers. Up to about 20,000 characters." },
  },
  required: ["summary", "notes"], additionalProperties: false,
};
async function summarizeMemoryFile(f) {
  memories.setFile(f.id, { status: "reading", error: undefined });
  const ask = `The user saved this file so you'll remember it: "${f.name}". Write a compact summary that will be given to you in future conversations instead of the whole file: what it is (one line), then its key facts, dates, deadlines, names, numbers and anything the user would likely ask about. Up to about 900 characters. Also write notes: the file's content condensed into plain text, keeping every fact you could be asked about.`;
  let res;
  if (provider() === "claude") {
    res = await runAI({ cwd: workDir(), prompt: `${ask}

Open it with the Read tool: ${f.path}`, tools: "Read", allowedTools: ["Read"], addDirs: [path.dirname(f.path)], jsonSchema: FILE_SUMMARY_SCHEMA, effort: "low", persist: false, timeoutMs: 5 * 60_000 }).done;
  } else if (/\.(png|jpe?g|webp|gif)$/i.test(f.name)) {
    res = await runAI({ cwd: path.dirname(f.path), prompt: `${ask}

The image: ./${path.basename(f.path)}`, jsonSchema: FILE_SUMMARY_SCHEMA, effort: "low", timeoutMs: 5 * 60_000 }).done;
  } else if (/\.pdf$/i.test(f.name)) {
    res = { error: "ChatGPT can't read PDFs here yet. Switch to Claude in Settings > General and click Try again, or save the text as a .txt file." };
  } else {
    const text = fs.readFileSync(f.path, "utf8").slice(0, 60000);
    res = await runAI({ cwd: workDir(), prompt: `${ask}

The file:
"""
${text}
"""`, jsonSchema: FILE_SUMMARY_SCHEMA, effort: "low", timeoutMs: 5 * 60_000 }).done;
  }
  if (!memories.files.some((x) => x.id === f.id)) return; // removed meanwhile
  const err = res.error || (res.json?.is_error ? res.json.result : "");
  let out = res.json?.structured_output;
  if (!err && !out?.summary) { try { out = JSON.parse(res.json.result); } catch { out = { summary: res.json?.result }; } }
  const summary = out?.summary;
  if (err || !summary) memories.setFile(f.id, { status: "error", error: aiError(err || "No summary came back.") });
  else memories.setFile(f.id, { status: "ready", summary: String(summary).trim().slice(0, 1500), notes: String(out.notes || "").trim().slice(0, 60000) });
}
ipcMain.handle("tasks-list", () => tasks.list());
ipcMain.handle("tasks-add", (_e, item) => tasks.add([item], "me"));
ipcMain.handle("tasks-update", (_e, id, patch) => tasks.update(id, patch));
ipcMain.handle("tasks-remove", (_e, id) => tasks.remove(id));
ipcMain.handle("tasks-clear-done", () => tasks.clearDone());
ipcMain.on("task-help", (_e, task) => {
  focusWidget();
  widget.webContents.send("run-prompt",
    `Help me with this task from my list: "${task.title}"${task.note ? ` (${task.note})` : ""}. Do as much of it as you can, then tell me what's left.`);
});

ipcMain.handle("notes-get", () => readNotes());
ipcMain.handle("notes-set", (_e, text) => {
  fs.writeFileSync(notesPath(), String(text));
  if (loadConfig().notesSync !== false) scheduleNotesSync();
  return true;
});
ipcMain.handle("notes-sync-now", () => syncNotes(true));

// Notes turn into tasks on their own: a little while after you stop typing, Claude reads the changed notes.
// At most once a minute, and only when the notes actually changed.
const NOTES_SYNC_DELAY_MS = 20_000;
let notesSyncTimer = null, lastNotesSync = 0;
function scheduleNotesSync(delay = NOTES_SYNC_DELAY_MS) {
  clearTimeout(notesSyncTimer);
  notesSyncTimer = setTimeout(() => syncNotes(false), delay);
}
async function syncNotes(force) {
  const text = readNotes().trim();
  const send = (state) => panels.notes?.webContents.send("notes-sync", state);
  if (!text) return send({ state: "idle" });
  if (!force && text === notesScannedText) return send({ state: "done", added: [] });
  if (scanning) return scheduleNotesSync(15_000);
  const wait = 60_000 - (Date.now() - lastNotesSync);
  if (!force && wait > 0) return scheduleNotesSync(wait);
  lastNotesSync = Date.now();
  send({ state: "syncing" });
  const r = await scanTasks({ activity: false, notes: true });
  send(r.error ? { state: "error", error: r.error } : { state: "done", added: r.added });
  return r;
}

// ---------- tray ----------
const prettyKey = (a) => a.replace(/CommandOrControl/g, IS_MAC ? "Cmd" : "Ctrl").replace(/\+/g, "+");
function registerHotkeys(keys) {
  globalShortcut.unregisterAll();
  const failed = [];
  const reg = (which, fn) => {
    try { if (!globalShortcut.register(keys[which], fn)) failed.push(which); } catch { failed.push(which); }
  };
  reg("toggle", toggleAll);
  reg("capture", () => widget.webContents.send("trigger-capture"));
  reg("listen", toggleListenMode);
  return failed;
}

function buildTray() {
  if (!tray) return;
  const cfg = loadConfig();
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Show / hide everything    ${prettyKey(cfg.hotkeys.toggle)}`, click: toggleAll },
    { label: "Tasks", click: () => togglePanel("tasks") },
    { label: "Notes", click: () => togglePanel("notes") },
    { label: "Listen", click: () => togglePanel("listen") },
    { label: "Talk", click: () => togglePanel("talk") },
    { label: "Mode", submenu: modeMenuItems() },
    { label: `Listen mode    ${prettyKey(cfg.hotkeys.listen)}`, type: "checkbox", checked: activeMode().id === "listen", click: toggleListenMode },
    { label: "Spotify on the top widget", type: "checkbox", checked: !!cfg.pill.spotify, click: (i) => setSpotifyOn(i.checked) },
    { label: "Settings", click: () => openSettings() },
    { label: "Setup guide", click: () => openWelcome() },
    { type: "separator" },
    { label: "Screen memory", type: "checkbox", checked: cfg.memoryEnabled, click: (i) => { saveConfig({ memoryEnabled: i.checked }); buildTray(); } },
    { label: "Find tasks automatically", type: "checkbox", checked: cfg.autoScan, click: (i) => { saveConfig({ autoScan: i.checked }); buildTray(); } },
    notifyCfg().pausedUntil > Date.now()
      ? { label: `Resume notifications (paused until ${new Date(notifyCfg().pausedUntil).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })})`, click: () => pauseNotifications(0) }
      : { label: "Pause notifications for 1 hour", click: () => pauseNotifications(60) },
    { label: "Clear screen memory", click: () => memory.clear() },
    { label: "Reset \"always allow\" choices", enabled: cfg.autoAllow.length > 0, click: () => { saveConfig({ autoAllow: [] }); buildTray(); } },
    { label: "Reset widget positions", click: () => { saveConfig({ panelBounds: {} }); for (const n of Object.keys(panels)) panels[n].setBounds(defaultBounds(n)); } },
    { type: "separator" },
    { label: "Restart Cloak", click: () => { app.relaunch(); app.quit(); } },
    { label: "Quit", click: () => app.quit() },
  ]));
}

// The menu bar on a Mac wants a "template" icon: black shapes on transparent, which macOS recolors for light and
// dark menu bars. It's made from the app icon's outline, so there's no second file to keep in step.
function trayIcon() {
  const img = nativeImage.createFromPath(path.join(__dirname, "icon.png")).resize({ width: 16, height: 16 });
  if (!IS_MAC) return img;
  const px = img.toBitmap(); // BGRA
  for (let i = 0; i < px.length; i += 4) px[i] = px[i + 1] = px[i + 2] = 0;
  const tpl = nativeImage.createFromBitmap(px, { ...img.getSize(), scaleFactor: 1 });
  tpl.setTemplateImage(true);
  return tpl;
}

// ---------- startup ----------
app.whenReady().then(() => {
  if (IS_MAC) app.dock?.hide(); // like the Windows version: no taskbar/Dock icon, just the pill and the menu bar icon
  try { syncLoginItem(); } catch {}
  // Start menu shortcut (Windows) / ~/Applications/Cloak.app (Mac), so Cloak opens like any app. Not for test profiles.
  if (!process.env.CLOAK_DATA_DIR) { try { launcher.installLauncher(); } catch {} }
  fs.mkdirSync(workDir(), { recursive: true });
  writeInstructions();
  clearChatScreenshots();

  tasks = new TaskStore(path.join(userData(), "tasks.json"), (list) => broadcast("tasks-changed", list));
  focus = makeFocusChecker();
  memories = new MemoryStore(path.join(userData(), "memories.json"), (list, files) => { broadcast("memories-changed", list); broadcast("memory-files-changed", files); });
  for (const f of memories.files) if (f.status === "pending" || (f.status === "ready" && (f.notes === undefined || f.notes.length === 30000))) summarizeMemoryFile(f); // 30000: cut off by the first version's limit
  listener = makeListener();
  talker = makeTalker();
  listener.auto = loadConfig().listenAuto !== false;
  // The computer's sound for Listen: Windows "loopback" capture. Only the Listen panel may ask for it.
  // (Electron 33 has no system-sound capture on macOS, so the Mac Listen panel records from a virtual audio
  // device such as BlackHole instead and never asks for this.)
  session.defaultSession.setDisplayMediaRequestHandler((req, cb) => {
    if (!panels.listen || req.frame?.url !== panels.listen.webContents.getURL()) return cb({});
    desktopCapturer.getSources({ types: ["screen"] }).then((s) => cb({ video: s[0], audio: "loopback" })).catch(() => cb({}));
  });
  memory = new ScreenMemory({
    dir: path.join(workDir(), "memory"),
    isEnabled: () => loadConfig().memoryEnabled,
    onWelcomeBack: (minutes) => widget.webContents.send("welcome-back", minutes),
  });
  memory.start();
  loadAuth();
  chat = makeChat();
  const saved = loadHistory();
  if ((saved.provider || "claude") === provider()) chat.sessionId = saved.sessionId; // continue the last conversation
  // (Claude itself starts when the chat bar opens, not here: see warmChat.)
  notesScannedText = readNotes().trim(); // only rescan notes after they change
  setInterval(autoScan, AUTO_SCAN_EVERY_MS);
  notifyState = new NotifyState(path.join(userData(), "notify-state.json"));
  setTimeout(checkTaskNotifications, 8000); // after the top widget has loaded
  setInterval(checkTaskNotifications, 30_000);
  // A paused tray label goes stale when the pause ends; refresh it now and then.
  setInterval(() => { if (notifyCfg().pausedUntil && notifyCfg().pausedUntil < Date.now()) pauseNotifications(0); }, 60_000);

  spotify = new Spotify({
    dir: userData(),
    onState: (s) => broadcast("spotify", s),
    onMessage: (text) => pushNotification({ kind: "widget", title: "Spotify", body: text, test: true }), // test: shows even if widget alerts are off
  });
  if (loadConfig().pill.spotify) spotify.start();
  gate.start().then(() => { rewarmChat(); if (appsOn().length) refreshApps(); });

  widget = makeWindow("index.html", WIDGET.pill);
  placeWidget("pill");
  widget.once("ready-to-show", () => {
    if (!loadConfig().mainHidden) widget.showInactive();
    if (!loadConfig().onboarded) openWelcome(); // first launch: the setup guide
  });
  widgets = new WidgetStore(path.join(userData(), "widgets"));
  seedDefaultWidgets();
  setupWidgetSession();
  // Panels load the first time they're opened (see "memory" above). Only the ones with work to do while hidden
  // start now: Listen/Talk if their mode is on, and widgets that notify, show on the pill or run focus sessions.
  syncListenToMode(); // Listen mode was on when Cloak closed: keep listening
  for (const m of widgets.list()) if (!PANELS[m.id] && keepLoaded(m.id)) createPanel(m.id);
  setInterval(unloadIdlePanels, 30_000);
  setInterval(restIdleChat, 60_000);
  powerMonitor.on("resume", () => setTimeout(recoverWindows, 1500));
  powerMonitor.on("unlock-screen", () => setTimeout(recoverWindows, 500));
  app.on("child-process-gone", (_e, d) => { if (d.type === "GPU") setTimeout(recoverWindows, 1500); });
  // The top widget's own page died: load it again.
  widget.webContents.on("render-process-gone", (_e, d) => { if (d.reason !== "clean-exit") setTimeout(() => !widget.isDestroyed() && widget.reload(), 500); });

  const failed = registerHotkeys(loadConfig().hotkeys);
  if (failed.length) registerHotkeys(DEFAULT_HOTKEYS); // a saved shortcut is taken now: fall back to the defaults

  tray = new Tray(trayIcon());
  tray.setToolTip(`Cloak ${app.getVersion()}`);
  if (!IS_MAC) tray.on("click", toggleAll); // a Mac menu bar icon opens its menu on click instead
  buildTray();
});

app.on("will-quit", () => { globalShortcut.unregisterAll(); spotify?.stop(); gate.stop(); memory?.stop(); chat?.kill(); listener?.stop(); talker?.stop(); });
// Also clean up when Cloak exits without a normal quit (app.exit, a crash handler, etc.); the screen-memory
// helper would otherwise keep the process from closing.
process.on("exit", () => { try { memory?.stop(); chat?.kill(); } catch {} });
module.exports = { toggleAll, checkTaskNotifications, listen: () => listener, focus: () => focus, talk: () => talker, chatOptions }; // for test scripts
app.on("window-all-closed", (e) => e.preventDefault());
