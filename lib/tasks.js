// Task list shared by you and Claude. Claude adds tasks two ways:
//  - in chat, by including a ```tasks block in its reply (the widget strips it out and adds the lines);
//    it changes existing ones (done, rename, new due date, delete) with a ```task-edit block
//  - on its own, by scanning your notes and recent activity for homework, emails to answer, unfinished work
const fs = require("fs");

const CATEGORIES = ["homework", "email", "unfinished", "other"];

class TaskStore {
  constructor(file, onChange) {
    this.file = file;
    this.onChange = onChange;
    try { this.data = JSON.parse(fs.readFileSync(file, "utf8")); } catch { this.data = {}; }
    this.data.tasks ||= [];
    this.data.dismissed ||= []; // titles of Claude's tasks you deleted, so it doesn't re-add them
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.data, null, 2));
    this.onChange(this.list());
  }

  list() { return this.data.tasks; }
  open() { return this.data.tasks.filter((t) => !t.done); }

  // items: [{ title, category, note?, due? }]. due is "YYYY-MM-DD". Returns the tasks actually added.
  add(items, source) {
    const known = new Set([...this.data.tasks.map((t) => norm(t.title)), ...(source === "claude" ? this.data.dismissed : [])]);
    const added = [];
    for (const it of items) {
      const title = String(it.title || "").trim().slice(0, 200);
      if (!title || known.has(norm(title))) continue;
      known.add(norm(title));
      const task = {
        id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        title,
        category: CATEGORIES.includes(it.category) ? it.category : "other",
        note: it.note ? String(it.note).slice(0, 300) : undefined,
        due: validDate(it.due),
        time: validDate(it.due) ? validTime(it.time) : undefined,
        source,
        done: false,
        created: Date.now(),
      };
      this.data.tasks.unshift(task);
      added.push(task);
    }
    if (added.length) this.save();
    return added;
  }

  update(id, patch) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) return;
    const clean = {};
    if ("title" in patch && String(patch.title).trim()) clean.title = String(patch.title).trim().slice(0, 200);
    if ("category" in patch && CATEGORIES.includes(patch.category)) clean.category = patch.category;
    if ("due" in patch) clean.due = validDate(patch.due);
    if ("time" in patch) clean.time = validTime(patch.time);
    if (!(clean.due ?? ("due" in patch ? undefined : t.due))) clean.time = undefined; // a time needs a day
    if ("done" in patch) Object.assign(clean, { done: !!patch.done }, patch.done ? { doneAt: Date.now() } : {});
    Object.assign(t, clean);
    this.save();
  }

  remove(id) {
    const t = this.data.tasks.find((x) => x.id === id);
    if (!t) return;
    if (t.source === "claude" && !t.done) this.data.dismissed = [...this.data.dismissed, norm(t.title)].slice(-300);
    this.data.tasks = this.data.tasks.filter((x) => x.id !== id);
    this.save();
  }

  clearDone() {
    this.data.tasks = this.data.tasks.filter((t) => !t.done);
    this.save();
  }

  // For the chat: every open task with its id (so Claude can change it), plus the latest finished ones (to undo).
  forChat() {
    const line = (t) => `- id ${t.id}: [${t.category}] ${t.title}${t.due ? ` (due ${t.due}${t.time ? ` ${t.time}` : ""})` : ""}`;
    const open = this.open().slice(0, 40).map(line);
    const done = this.data.tasks.filter((t) => t.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0)).slice(0, 8).map(line);
    return `${open.length ? open.join("\n") : "(none)"}${done.length ? `\nRecently done:\n${done.join("\n")}` : ""}`;
  }

  // Finds a task by id, or by its title when Claude names it instead.
  find(ref) {
    const r = String(ref || "").trim().replace(/^id\s+/i, "");
    if (!r) return null;
    const all = this.data.tasks;
    return all.find((t) => t.id === r) || all.find((t) => norm(t.title) === norm(r)) ||
      (r.length >= 4 ? all.filter((t) => norm(t.title).includes(norm(r))).sort((a, b) => a.done - b.done)[0] : null) || null;
  }

  // edits: [{ action: done|undo|delete|edit, ref, patch }]. Returns what changed, as short lines for the chat.
  applyEdits(edits) {
    const changed = [];
    for (const e of edits) {
      const t = this.find(e.ref);
      if (!t) continue;
      const title = t.title;
      if (e.action === "done") { this.update(t.id, { done: true }); changed.push(`Done: ${title}`); }
      else if (e.action === "undo") { this.update(t.id, { done: false }); changed.push(`Back on your list: ${title}`); }
      else if (e.action === "delete") { this.remove(t.id); changed.push(`Deleted: ${title}`); }
      else if (e.action === "edit" && Object.keys(e.patch || {}).length) { this.update(t.id, e.patch); changed.push(`Updated: ${t.title}`); }
    }
    return changed;
  }

  // Short summary of open tasks for Claude's context.
  summary() {
    const open = this.open().slice(0, 30);
    return open.length ? open.map((t) => `- [${t.category}] ${t.title}${t.due ? ` (due ${t.due}${t.time ? ` ${t.time}` : ""})` : ""}`).join("\n") : "(none)";
  }
}

const norm = (s) => String(s).toLowerCase().replace(/\s+/g, " ").trim();
const validDate = (d) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d.trim()) ? d.trim() : undefined);
const validTime = (t) => {
  const m = typeof t === "string" && /^(\d{1,2}):(\d{2})$/.exec(t.trim());
  return m && +m[1] < 24 && +m[2] < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : undefined;
};

// Pulls ```tasks blocks out of a chat reply. Lines look like "homework | Finish chem lab report | 2026-10-16"
// (the due date is optional).
function extractTaskBlocks(text) {
  const items = [];
  const cleaned = text.replace(/```tasks[ \t]*\n([\s\S]*?)```/g, (_, body) => {
    for (const raw of body.split("\n")) {
      const line = raw.replace(/^\s*[-*]\s*/, "").trim();
      if (!line) continue;
      const parts = line.split("|").map((p) => p.trim());
      // due may be "2026-10-16" or "2026-10-16 15:30"; a time can also be its own column
      const [due, timeInDue] = (parts[2] || "").split(/\s+/);
      if (parts.length >= 2 && /^\w+$/.test(parts[0])) items.push({ category: parts[0].toLowerCase(), title: parts[1], due, time: timeInDue || parts[3] });
      else items.push({ category: "other", title: line });
    }
    return "";
  });
  return { text: cleaned.trim(), items };
}

// Pulls ```task-edit blocks out of a chat reply. Lines:
//   done | <id>     undo | <id>     delete | <id>
//   edit | <id> | title: New title | due: 2026-10-17 | time: 16:00 | category: homework   ("due: none" clears it)
function extractTaskEdits(text) {
  const edits = [];
  const cleaned = text.replace(/```task-?edits?[ \t]*\n([\s\S]*?)```/g, (_, body) => {
    for (const raw of body.split("\n")) {
      const parts = raw.replace(/^\s*[-*]\s*/, "").split("|").map((p) => p.trim());
      const action = (parts[0] || "").toLowerCase().replace(/^(complete|finish(ed)?|check)$/, "done").replace(/^(remove|del)$/, "delete").replace(/^(undone|reopen)$/, "undo");
      if (!["done", "undo", "delete", "edit"].includes(action) || !parts[1]) continue;
      const patch = {};
      for (const f of parts.slice(2)) {
        const m = /^(title|due|time|category)\s*[:=]\s*(.*)$/i.exec(f);
        if (!m) continue;
        const key = m[1].toLowerCase(), v = m[2].trim();
        patch[key] = key !== "title" && /^(none|null|clear|-)?$/i.test(v) ? "" : key === "category" ? v.toLowerCase() : v;
      }
      edits.push({ action, ref: parts[1], patch });
    }
    return "";
  });
  return { text: cleaned.trim(), edits };
}

// Structured output for task scans. Notes can hold many to-dos, so they get a higher cap than activity scans.
function scanSchema(maxItems) {
  return {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        maxItems,
        items: {
          type: "object",
          properties: {
            title: { type: "string", description: "Short, actionable, e.g. 'Reply to Prof. Lee about the extension'" },
            category: { type: "string", enum: CATEGORIES },
            due: { type: "string", description: "Due date as YYYY-MM-DD, only if a date or day is mentioned or clearly implied" },
            time: { type: "string", description: "Time as 24h HH:MM, only if a specific time is mentioned (e.g. 'at 3:30pm' -> 15:30)" },
            note: { type: "string", description: "Where this came from (what you saw, or the note line)" },
          },
          required: ["title", "category"],
          additionalProperties: false,
        },
      },
    },
    required: ["tasks"],
    additionalProperties: false,
  };
}

module.exports = { TaskStore, extractTaskBlocks, extractTaskEdits, scanSchema, CATEGORIES };
