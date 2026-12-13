/*
 * Brainboard: a live dashboard for the Brainbox vault.
 *
 * Put a ```brainboard``` code block in any note (Brainboard/Brainboard - Tasks.md has `show: top`, Brainboard - Projects.md has `show: cards`, Brainboard - D&D.md has `show: dnd`).
 * It reads Projects/, Ongoing/, D&D/ and Claude/To-do.md through Obsidian's metadata cache,
 * so it re-renders on its own whenever a note changes.
 *
 * Conventions it relies on (see Claude/TED.md and the project notes):
 *   frontmatter: type (project|ongoing), status, summary, tags; lk (a LegendKeeper project alias: canon lives there)
 *   folders: D&D/ notes are always ongoing and get their own row on the cards page
 *   tasks: "- [ ]" lines; "📅 YYYY-MM-DD" = due; "#someday" = low priority
 *   sections: "## Next…" and "## Open loops" feed the cards
 *   questions: tasks starting Check:/Decide:/Answer, or ending in "?"
 *   handoffs: "@claude" anywhere in a line (or a "> [!claude]" callout), outside Archive/ and code spans
 *
 * Writes it makes directly: ticking a task (adds ✅ date), adding a to-do to Claude/To-do.md.
 * Writes it routes through Inbox/ for Claude's sort: notes and answers.
 */
const {
  Plugin,
  Component,
  MarkdownRenderChild,
  MarkdownRenderer,
  Notice,
  Menu,
  Modal,
  TFile,
  moment,
  debounce,
  setIcon,
  normalizePath,
} = require("obsidian");

const BOARD_NOTE = "Brainboard/Brainboard - Tasks.md";
const BOARD_WORKSPACE = "Brainboard";
const TODO_NOTE = "Claude/To-do.md";
const DND = "D&D/";
const INBOX = "Inbox";
const LAST_SORT = "Claude/last-sort.md";
const CALENDAR = "Claude/calendar.md";
const PROGRESS = "Claude/sort-progress.json";
const CLAUDIAN_VIEW = "claudian-view";
const CLAUDIAN_OPEN = "realclaudian:open-view";
const SORT_PROMPT = "/sort-inbox";
const TAGS = ["shop", "parts", "dnd", "home", "claude", "takedanger", "admin", "errand"];
const CARD_SECTIONS = /^(next|open loops)/i;
const ASK_SECTIONS = /yours to answer|questions for ted/i;
const DUE_RE = /📅\s*(\d{4}-\d{2}-\d{2})/;
const REPEAT_RE = /🔁\s*every\s+(day|week|month|year|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*)/i;
const IDEAS_NOTE = "Brainboard/Brainboard - Ideas.md";
const HANDOFF_RE = /@claude\b|\[!claude\]/i;
const HANDOFF_SEARCH = '/@claude|\\[!claude\\]/ -path:Archive';
const MAX_CARD_TASKS = 5;
const WEEK_AHEAD = 7;

const today = () => moment().format("YYYY-MM-DD");

function noteTags(fm) {
  let t = fm && fm.tags;
  if (!t) return [];
  if (typeof t === "string") t = t.split(/[,\s]+/);
  return t.filter(Boolean).map((x) => String(x).replace(/^#/, "").toLowerCase());
}

function isQuestion(text) {
  const plain = text.replace(DUE_RE, "").replace(/(^|\s)#[\w/-]+/g, "").trim();
  return /^(check|decide|answer)\b/i.test(plain) || /\?\s*(\([^)]*\))?\s*$/.test(plain);
}

/** "Get milk #errand @fri" → "Get milk #errand 📅 2026-12-05" */
function expandDue(text) {
  return text.replace(/(^|\s)@(\S+)/g, (whole, lead, word) => {
    const w = word.toLowerCase();
    let d = null;
    if (w === "today") d = moment();
    else if (w === "tomorrow" || w === "tmrw") d = moment().add(1, "day");
    else if (/^(mon|tue|wed|thu|fri|sat|sun)/.test(w)) {
      const target = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(w.slice(0, 3));
      d = moment();
      while (d.day() !== target) d.add(1, "day");
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(w)) d = moment(w, "YYYY-MM-DD");
    else if (/^\d{1,2}-\d{1,2}$/.test(w)) {
      d = moment(w, "M-D");
      if (d.isBefore(moment(), "day")) d.add(1, "year");
    } else if (/^\+\d+$/.test(w)) d = moment().add(parseInt(w.slice(1), 10), "days");
    if (!d || !d.isValid()) return whole;
    return `${lead}📅 ${d.format("YYYY-MM-DD")}`;
  });
}

function slug(text, words = 7) {
  return text
    .replace(/[\\/:*?"<>|#^[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .split(" ")
    .slice(0, words)
    .join(" ");
}

/** Next date for a "🔁 every …" rule, strictly after today (skips missed ones). */
function nextRepeat(rule, from) {
  const r = rule.toLowerCase();
  const d = moment(from || today(), "YYYY-MM-DD");
  const days = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
  const step = () => {
    if (r === "day") d.add(1, "day");
    else if (r === "week") d.add(1, "week");
    else if (r === "month") d.add(1, "month");
    else if (r === "year") d.add(1, "year");
    else {
      const target = days.indexOf(r.slice(0, 3));
      do d.add(1, "day");
      while (d.day() !== target);
    }
  };
  step();
  while (d.format("YYYY-MM-DD") <= today()) step();
  return d.format("YYYY-MM-DD");
}

function withDue(line, date) {
  const stripped = line.replace(/\s*📅\s*\d{4}-\d{2}-\d{2}/, "");
  return date ? `${stripped} 📅 ${date}` : stripped;
}

class DateModal extends Modal {
  constructor(app, current, onPick) {
    super(app);
    this.current = current;
    this.onPick = onPick;
  }
  onOpen() {
    this.titleEl.setText("Due date");
    const input = this.contentEl.createEl("input", { type: "date", cls: "bb-date-input" });
    input.value = this.current || today();
    const row = this.contentEl.createDiv("bb-modal-row");
    const save = row.createEl("button", { text: "Set date", cls: "mod-cta" });
    const go = () => {
      if (input.value) this.onPick(input.value);
      this.close();
    };
    save.onclick = go;
    input.onkeydown = (e) => e.key === "Enter" && go();
    window.setTimeout(() => input.focus(), 50);
  }
  onClose() {
    this.contentEl.empty();
  }
}

module.exports = class BrainboardPlugin extends Plugin {
  async onload() {
    this.boards = new Set();
    this.state = { tag: null, draft: "", drafts: {} };

    this.registerMarkdownCodeBlockProcessor("brainboard", (src, el, ctx) => {
      const m = src.match(/^\s*show:\s*(\w+)/m);
      ctx.addChild(new Board(this, el, ctx.sourcePath, m ? m[1].toLowerCase() : "all"));
    });

    const refresh = debounce(() => this.boards.forEach((b) => b.render()), 300, true);
    this.registerEvent(this.app.metadataCache.on("changed", refresh));
    this.registerEvent(this.app.vault.on("delete", refresh));
    this.registerEvent(this.app.vault.on("rename", refresh));
    this.registerEvent(this.app.vault.on("create", refresh));
    // sort-progress.json isn't markdown, so the metadata cache never reports it.
    this.registerEvent(this.app.vault.on("modify", (f) => f.path === PROGRESS && refresh()));
    // Roll "today" over at midnight if the board is left open.
    this.registerInterval(window.setInterval(() => {
      if (this.lastDay && this.lastDay !== today()) refresh();
    }, 60 * 1000));

    // Claudian's Zen bar appears whenever its sidebar is collapsed. Keep it out of the way
    // until the Sort button summons it.
    this.app.workspace.onLayoutReady(() => window.setTimeout(() => this.hideZen(), 1500));

    this.addRibbonIcon("brain", "Open Brainboard", () => this.openBoard());
    this.addCommand({ id: "open", name: "Open Brainboard", callback: () => this.openBoard() });

    // Loading the Brainboard workspace (the ribbon button, or Homepage at startup) strips
    // Iconize's icons off the explorer rows, and Iconize's own redraw skips folder rows.
    // After any layout change, put back whatever's missing.
    this.registerEvent(this.app.workspace.on("layout-change", () => this.queueIconRepair()));
    this.app.workspace.onLayoutReady(() => this.queueIconRepair());
    this.register(() => window.clearTimeout(this.iconRepairTimer));
  }

  queueIconRepair() {
    window.clearTimeout(this.iconRepairTimer);
    this.iconRepairTimer = window.setTimeout(() => this.repairIcons(), 400);
  }

  repairIcons() {
    const ip = this.app.plugins?.plugins?.["obsidian-icon-folder"];
    if (!ip) return;
    const data = (ip.getData ? ip.getData() : ip.data) || {};
    const paths = Object.keys(data).filter((p) => p !== "settings");
    // Iconize's own redraw skips folder rows after the wipe, so draw the missing icons
    // ourselves, the same way Iconize does: a div.iconize-icon[data-icon] before the title,
    // filled through Iconize's public API.
    const api = ip.getApi ? ip.getApi(ip) : ip.api;
    if (!api?.setIconForNode) return;
    for (const leaf of this.app.workspace.getLeavesOfType("file-explorer")) {
      for (const p of paths) {
        const item = leaf.view?.fileItems?.[p];
        const el = item && (item.titleEl || item.selfEl);
        if (!el || !el.isConnected || el.querySelector(".iconize-icon")) continue;
        const value = data[p];
        const iconName = typeof value === "string" ? value : value?.iconName;
        if (!iconName) continue;
        const color = typeof value === "string" ? undefined : value?.iconColor;
        const inner = item.titleInnerEl || item.innerEl;
        const node = el.createDiv({ cls: "iconize-icon", attr: { "data-icon": iconName } });
        api.setIconForNode(iconName, node, color);
        if (inner && inner.parentElement === el) el.insertBefore(node, inner);
      }
    }
  }

  async openBoard() {
    // Prefer the saved "Brainboard" workspace (Tasks + Projects tabs); fall back to the Tasks note.
    try {
      const ws = this.app.internalPlugins.getEnabledPluginById("workspaces");
      if (ws && ws.workspaces && ws.workspaces[BOARD_WORKSPACE]) {
        ws.loadWorkspace(BOARD_WORKSPACE);
        return;
      }
    } catch (e) {
      console.warn("Brainboard: couldn't load the workspace", e);
    }
    const f = this.app.vault.getAbstractFileByPath(BOARD_NOTE);
    if (!(f instanceof TFile)) return new Notice(`No ${BOARD_NOTE} in the vault.`);
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(f, { state: { mode: "preview" } });
  }

  // ---------- data ----------

  async collect() {
    const { vault, metadataCache } = this.app;
    const files = vault.getMarkdownFiles().filter(
      (f) =>
        f.path === TODO_NOTE || f.path.startsWith("Projects/") || f.path.startsWith("Ongoing/") || f.path.startsWith(DND)
    );
    const notes = [];
    for (const file of files) {
      const cache = metadataCache.getFileCache(file);
      if (!cache) continue;
      const fm = cache.frontmatter || {};
      const tags = noteTags(fm);
      const headings = (cache.headings || []).filter((h) => h.level <= 2);
      const items = (cache.listItems || []).filter((li) => li.task === " ");
      let lines = null;
      if (items.length) lines = (await vault.cachedRead(file)).split(/\r?\n/);
      const tasks = [];
      for (const li of items) {
        const line = li.position.start.line;
        const raw = lines[line];
        if (raw === undefined) continue;
        const text = raw.replace(/^\s*(?:[-*+]|\d+[.)])\s*\[.\]\s*/, "");
        const h = headings.filter((x) => x.position.start.line < line).pop();
        const section = h ? h.heading : "";
        const inline = [...text.matchAll(/(?:^|\s)#([\w/-]+)/g)].map((m) => m[1].toLowerCase());
        const m = text.match(DUE_RE);
        tasks.push({
          file,
          line,
          raw,
          text,
          section,
          top: li.parent < 0,
          due: m ? m[1] : null,
          someday: inline.includes("someday"),
          repeat: (text.match(REPEAT_RE) || [])[1] || null,
          ask: isQuestion(text) || ASK_SECTIONS.test(section),
          tags: [...new Set([...tags, ...inline.filter((t) => t !== "someday")])],
        });
      }
      notes.push({
        file,
        name: file.basename,
        dnd: file.path.startsWith(DND),
        type:
          file.path === TODO_NOTE
            ? "todo"
            : file.path.startsWith(DND)
            ? "ongoing"
            : fm.type || (file.path.startsWith("Ongoing/") ? "ongoing" : "project"),
        status: String(fm.status || (file.path.startsWith("Project") ? "active" : "ongoing")).toLowerCase(),
        lk: fm.lk ? String(fm.lk) : "",
        summary: fm.summary || "",
        updated: fm.updated ? String(fm.updated) : "",
        tags,
        tasks,
      });
    }

    // Inbox: count, and which questions already have an answer waiting for the sort.
    const inbox = vault.getMarkdownFiles().filter((f) => f.parent && f.parent.path === INBOX);
    const answered = new Map();
    for (const f of inbox) {
      const fm = (metadataCache.getFileCache(f) || {}).frontmatter;
      if (fm && fm.type === "answer" && fm.question) answered.set(String(fm.question), f);
    }
    const ls = vault.getAbstractFileByPath(LAST_SORT);
    const lsFm = ls instanceof TFile ? (metadataCache.getFileCache(ls) || {}).frontmatter : null;

    return {
      notes,
      inboxCount: inbox.length,
      answered,
      lastSort: lsFm && lsFm.sorted ? String(lsFm.sorted) : null,
      calendar: await this.readCalendar(),
      ideas: this.countIdeas(),
      handoffs: await this.countHandoffs(),
      progress: await this.readProgress(),
    };
  }

  /** Open @claude handoffs anywhere outside Archive/. Code spans and blocks are documentation, not requests. */
  async countHandoffs() {
    let n = 0;
    for (const f of this.app.vault.getMarkdownFiles()) {
      if (f.path.startsWith("Archive/")) continue;
      const text = (await this.app.vault.cachedRead(f))
        .replace(/```[\s\S]*?```/g, "")
        .replace(/`[^`\n]*`/g, "");
      if (!HANDOFF_RE.test(text)) continue;
      n += text.split(/\r?\n/).filter((l) => HANDOFF_RE.test(l)).length;
    }
    return n;
  }

  /** Items waiting in the Ideas note's Unsorted section. */
  countIdeas() {
    const f = this.app.vault.getAbstractFileByPath(IDEAS_NOTE);
    if (!(f instanceof TFile)) return null;
    const c = this.app.metadataCache.getFileCache(f) || {};
    const hs = c.headings || [];
    const h = hs.find((x) => /^unsorted/i.test(x.heading));
    if (!h) return 0;
    const next = hs.find((x) => x.position.start.line > h.position.start.line && x.level <= h.level);
    const end = next ? next.position.start.line : Infinity;
    return (c.listItems || []).filter(
      (li) => li.parent < 0 && li.position.start.line > h.position.start.line && li.position.start.line < end
    ).length;
  }

  async readCalendar() {
    const f = this.app.vault.getAbstractFileByPath(CALENDAR);
    if (!(f instanceof TFile)) return null;
    const fm = (this.app.metadataCache.getFileCache(f) || {}).frontmatter || {};
    const days = [];
    let day = null;
    for (const line of (await this.app.vault.cachedRead(f)).split(/\r?\n/)) {
      const h = line.match(/^##\s+(\d{4}-\d{2}-\d{2})/);
      if (h) days.push((day = { date: h[1], events: [] }));
      const e = line.match(/^\s*-\s+(all day|\d{1,2}:\d{2}(?:\s*[–-]\s*\d{1,2}:\d{2})?)\s+(.+)$/i);
      if (e && day) {
        const [title, where] = e[2].split(/\s+·\s+/);
        day.events.push({ time: e[1], title, where: where || "" });
      }
    }
    return { fetched: fm.fetched ? String(fm.fetched) : null, days };
  }

  async readProgress() {
    try {
      if (!(await this.app.vault.adapter.exists(PROGRESS))) return null;
      return JSON.parse(await this.app.vault.adapter.read(PROGRESS));
    } catch (e) {
      return null;
    }
  }

  // ---------- sort (through Claudian) ----------

  claudian() {
    return this.app.plugins.plugins.realclaudian || null;
  }

  zen() {
    const c = this.claudian();
    return c && c.settings && c.settings.enableZenMode && c.zenMode ? c.zenMode : null;
  }

  hideZen() {
    const z = this.zen();
    try {
      if (z && z.getActiveLeaf()) z.toggleVisibility();
    } catch (e) {
      console.warn("Brainboard: couldn't hide Claudian's zen bar", e);
    }
  }

  /** Fill Claudian's visible chat box with the sort command. Returns the box, or null. */
  async fillComposer() {
    for (let i = 0; i < 50; i++) {
      // Claudian's chat box is a custom element with a textarea-style API (value, focus).
      const box = [...document.querySelectorAll(".claudian-composer-editor")].find((el) => el.offsetParent !== null);
      if (box) {
        await sleep(300); // let Claudian finish setting up
        box.focus();
        box.value = SORT_PROMPT;
        box.dispatchEvent(new Event("input", { bubbles: true }));
        await sleep(100);
        return box.value === SORT_PROMPT ? box : null;
      }
      await sleep(200);
    }
    return null;
  }

  async startSort() {
    const { workspace } = this.app;
    // Zen route: Claudian's sidebar is collapsed and Zen Mode is on. Pop the floating bar,
    // fill it, and tuck it away again once the command has been sent.
    const z = this.zen();
    const rightCollapsed = workspace.rightSplit && workspace.rightSplit.collapsed;
    if (z && rightCollapsed && !z.getActiveLeaf()) {
      z.toggleVisibility();
      await sleep(300);
    }
    // getActiveLeaf() is set only if the zen bar actually appeared (it needs a Claudian tab).
    if (z && rightCollapsed && z.getActiveLeaf()) {
      const box = await this.fillComposer();
      if (!box) return this.sortFallback("Claudian's zen bar opened, but I couldn't type into it.");
      new Notice("Press ⌘↵ to start the sort.");
      this.closeZenAfterSend(box);
      return;
    }

    let leaf = workspace.getLeavesOfType(CLAUDIAN_VIEW)[0];
    if (leaf) {
      // A Claudian tab restored by a workspace into a collapsed sidebar is "deferred":
      // Obsidian doesn't build it until it's shown. Revealing it shows and loads it.
      await workspace.revealLeaf(leaf);
      if (leaf.loadIfDeferred) await leaf.loadIfDeferred();
    } else {
      const ok = this.app.commands.executeCommandById(CLAUDIAN_OPEN);
      if (ok === false) return this.sortFallback("Claudian isn't enabled.");
    }
    // Wait (up to ~10 s, Claudian can be slow on first open) for its chat box, then fill it.
    const box = await this.fillComposer();
    if (box) {
      new Notice("Press ⌘↵ in Claudian to start the sort.");
      return;
    }
    this.sortFallback("Claudian didn't open its chat box in time.");
  }

  /** Watch the zen bar: once the box empties (sent) or loses focus while empty, hide the bar. */
  closeZenAfterSend(box) {
    const started = Date.now();
    const timer = window.setInterval(() => {
      const gone = !box.isConnected;
      const sent = box.value.trim() === "";
      if (gone || sent || Date.now() - started > 5 * 60 * 1000) {
        window.clearInterval(timer);
        if (sent) window.setTimeout(() => this.hideZen(), 1200);
      }
    }, 400);
    this.register(() => window.clearInterval(timer));
  }

  sortFallback(why) {
    navigator.clipboard.writeText(SORT_PROMPT).catch(() => {});
    new Notice(`${why} Copied "${SORT_PROMPT}": paste it into any Claude with the vault open.`, 8000);
  }

  // ---------- writes ----------

  async editLine(task, fn) {
    let ok = true;
    await this.app.vault.process(task.file, (data) => {
      const eol = data.includes("\r\n") ? "\r\n" : "\n";
      const lines = data.split(/\r?\n/);
      let i = task.line;
      if (lines[i] !== task.raw) i = lines.indexOf(task.raw);
      if (i < 0) {
        ok = false;
        return data;
      }
      lines[i] = fn(lines[i]);
      return lines.join(eol);
    });
    if (!ok) new Notice(`That line in ${task.file.basename} changed. Open the note to tick it there.`);
    return ok;
  }

  async complete(task) {
    const stamp = ` ✅ ${today()}`;
    const doneLine = task.raw.replace("[ ]", "[x]") + stamp;
    // A repeating task gets its next copy, unticked and re-dated, just above the ticked one.
    const nextLine = task.repeat ? withDue(task.raw, nextRepeat(task.repeat, task.due)) : null;
    const ok = await this.editLine(task, () => (nextLine ? `${nextLine}\n${doneLine}` : doneLine));
    if (!ok) return;
    const frag = createFragment((f) => {
      f.appendText(nextLine ? `Done. Next one: ${dueLabel(nextRepeat(task.repeat, task.due))}  ` : `Done: ${slug(task.text, 8)}  `);
      const u = f.createEl("a", { text: "Undo", href: "#" });
      u.onclick = async (e) => {
        e.preventDefault();
        notice.hide();
        await this.app.vault.process(task.file, (data) => {
          const lines = data.split("\n");
          const i = lines.indexOf(doneLine);
          if (i < 0) return data;
          lines[i] = task.raw;
          if (nextLine && lines[i - 1] === nextLine) lines.splice(i - 1, 1);
          return lines.join("\n");
        });
      };
    });
    const notice = new Notice(frag, 6000);
  }

  async setDue(task, date) {
    await this.editLine(task, (l) => withDue(l, date));
  }

  async toggleSomeday(task) {
    await this.editLine(task, (l) =>
      /(^|\s)#someday\b/.test(l) ? l.replace(/\s*#someday\b/, "") : `${l} #someday`
    );
  }

  /** The 📅 menu on a task row. */
  dateMenu(task, evt) {
    const menu = new Menu();
    const nextDay = (name) => {
      const target = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"].indexOf(name);
      const d = moment().add(1, "day");
      while (d.day() !== target) d.add(1, "day");
      return d.format("YYYY-MM-DD");
    };
    const opts = [
      ["Today", today(), "calendar-check"],
      ["Tomorrow", moment().add(1, "day").format("YYYY-MM-DD"), "sunrise"],
      ["Saturday", nextDay("sat"), "sofa"],
      ["Next Monday", nextDay("mon"), "briefcase"],
    ];
    for (const [label, date, icon] of opts)
      menu.addItem((i) =>
        i.setTitle(`${label}  ·  ${moment(date).format("ddd MMM D")}`).setIcon(icon).setChecked(task.due === date).onClick(() => this.setDue(task, date))
      );
    menu.addItem((i) =>
      i.setTitle("Pick a date…").setIcon("calendar-days").onClick(() => new DateModal(this.app, task.due, (d) => this.setDue(task, d)).open())
    );
    menu.addSeparator();
    menu.addItem((i) =>
      i.setTitle(task.someday ? "Not someday" : "Someday").setIcon("archive").onClick(() => this.toggleSomeday(task))
    );
    if (task.due) menu.addItem((i) => i.setTitle("Clear date").setIcon("x").onClick(() => this.setDue(task, null)));
    menu.showAtMouseEvent(evt);
  }

  async addTodo(input) {
    const text = expandDue(input.trim());
    if (!text) return;
    let file = this.app.vault.getAbstractFileByPath(TODO_NOTE);
    if (!(file instanceof TFile)) file = await this.app.vault.create(TODO_NOTE, "# To-do\n\n");
    await this.app.vault.process(file, (data) => {
      const lines = data.split("\n");
      let done = lines.findIndex((l) => /^##\s+Done/i.test(l));
      if (done < 0) done = lines.length;
      let at = -1;
      for (let i = 0; i < done; i++) if (/^\s*[-*+]\s\[.\]/.test(lines[i])) at = i;
      if (at < 0) {
        at = done - 1;
        while (at > 0 && lines[at].trim() === "") at--;
        lines.splice(at + 1, 0, "", `- [ ] ${text}`);
      } else lines.splice(at + 1, 0, `- [ ] ${text}`);
      return lines.join("\n");
    });
    new Notice(`Added to To-do: ${slug(text, 8)}`);
  }

  async inboxFile(kind, title, frontmatter, body) {
    const { vault } = this.app;
    if (!vault.getAbstractFileByPath(INBOX)) await vault.createFolder(INBOX);
    const base = `${INBOX}/${today()} ${kind}, ${slug(title) || "untitled"}`;
    let path = normalizePath(`${base}.md`);
    for (let n = 2; vault.getAbstractFileByPath(path); n++) path = normalizePath(`${base} (${n}).md`);
    const yaml = Object.entries(frontmatter)
      .map(([k, v]) => `${k}: ${typeof v === "string" ? JSON.stringify(v) : v}`)
      .join("\n");
    await vault.create(path, `---\n${yaml}\n---\n${body}\n`);
    return path;
  }

  async addInboxNote(text) {
    text = text.trim();
    if (!text) return;
    await this.inboxFile("Note", text, { type: "note", source: "brainboard", created: new Date().toISOString() }, text);
    new Notice("Sent to the Inbox. Claude files it on the next sort.");
  }

  async answer(task, text) {
    text = text.trim();
    if (!text) return;
    const q = task.text;
    await this.inboxFile(
      "Answer",
      `${task.file.basename} ${text}`,
      { type: "answer", question: q, note: task.file.basename, answered: new Date().toISOString() },
      `**Question:** ${q}\n\n**Answer:** ${text}`
    );
    new Notice("Answer saved to the Inbox. The next sort applies it.");
  }
};

class Board extends MarkdownRenderChild {
  constructor(plugin, el, sourcePath, mode = "all") {
    super(el);
    this.mode = mode; // all | top | cards | dnd
    this.plugin = plugin;
    this.app = plugin.app;
    this.sourcePath = sourcePath;
    this.rendering = false;
    this.queued = false;
  }

  onload() {
    this.plugin.boards.add(this);
    // Keep Live Preview from flipping the block into source when you click inside it.
    this.containerEl.addEventListener("mousedown", (e) => e.stopPropagation());
    this.render();
  }

  onunload() {
    this.plugin.boards.delete(this);
  }

  async render() {
    if (this.rendering) return void (this.queued = true);
    this.rendering = true;
    try {
      const data = await this.plugin.collect();
      this.plugin.lastDay = today();
      const focused = document.activeElement;
      const focusKey = focused && this.containerEl.contains(focused) ? focused.dataset.key : null;
      // Render children into a fresh component so old markdown renders get cleaned up.
      if (this.inner) this.removeChild(this.inner);
      this.inner = this.addChild(new Component());
      this.draw(data);
      if (focusKey) {
        const el = this.containerEl.querySelector(`[data-key="${CSS.escape(focusKey)}"]`);
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }
    } catch (err) {
      console.error("Brainboard", err);
      this.containerEl.empty();
      this.containerEl.createDiv({ cls: "bb-error", text: `Brainboard hit an error: ${err.message}` });
    } finally {
      this.rendering = false;
      if (this.queued) {
        this.queued = false;
        this.render();
      }
    }
  }

  // ---------- layout ----------

  draw(data) {
    const root = this.containerEl;
    root.empty();
    root.addClass("brainboard");
    const st = this.plugin.state;
    const t = today();
    const weekEnd = moment().add(WEEK_AHEAD, "days").format("YYYY-MM-DD");
    const tagOk = (task) => !st.tag || task.tags.includes(st.tag);

    const notes = data.notes;
    const all = notes.flatMap((n) => n.tasks.map((task) => Object.assign(task, { note: n })));
    const paused = (n) => /paused|parked|done|archived/.test(n.status);
    const live = all.filter((x) => !paused(x.note) || x.ask);

    const dndOnly = this.mode === "dnd";
    const showTop = this.mode !== "cards" && !dndOnly;
    const showCards = this.mode !== "top";
    const showDnd = this.mode === "all" || dndOnly;
    const tagOn = dndOnly ? null : st.tag; // the D&D page ignores the tag chips: it's all #dnd

    // ----- header -----
    const head = root.createDiv("bb-head");
    if (!showTop) head.addClass("is-compact");
    const title = head.createDiv("bb-title");
    title.createEl("div", { cls: "bb-date", text: showTop ? moment().format("dddd, MMMM D") : dndOnly ? "D&D" : "Projects & ongoing" });
    if (dndOnly) title.createDiv({ cls: "bb-h-note", text: "Canon lives in LegendKeeper; these notes track where your head is." });
    const meta = head.createDiv("bb-meta");
    const inbox = meta.createEl("a", {
      cls: "bb-pill" + (data.inboxCount ? " is-hot" : ""),
      text: data.inboxCount ? `📥 ${data.inboxCount} in Inbox` : "📥 Inbox empty",
      href: "#",
    });
    inbox.onclick = (e) => {
      e.preventDefault();
      this.openSearch(`path:"${INBOX}/"`);
    };
    if (data.ideas !== null) {
      const ideas = meta.createEl("a", {
        cls: "bb-pill",
        href: "#",
        text: data.ideas ? `💡 ${data.ideas} idea${data.ideas === 1 ? "" : "s"}` : "💡 Ideas",
      });
      ideas.onclick = (e) => {
        e.preventDefault();
        this.app.workspace.openLinkText(IDEAS_NOTE, this.sourcePath, e.metaKey || e.ctrlKey);
      };
    }
    if (data.handoffs) {
      const h = meta.createEl("a", {
        cls: "bb-pill",
        href: "#",
        text: `📌 ${data.handoffs} for Claude`,
        attr: { "aria-label": "@claude handoffs: small ones go at the next sort, the rest wait for a session" },
      });
      h.onclick = (e) => {
        e.preventDefault();
        this.openSearch(HANDOFF_SEARCH);
      };
    }
    const pr = data.progress;
    const running = pr && pr.state === "running" && moment().diff(moment(pr.started), "minutes") < 30;
    if (running) {
      const bar = meta.createDiv("bb-progress");
      bar.createSpan({ cls: "bb-muted", text: `Sorting · ${pr.label || ""}` });
      const track = bar.createDiv("bb-track");
      track.createDiv("bb-fill").style.width = `${Math.round((100 * (pr.step || 0)) / (pr.total || 7))}%`;
    } else if (data.lastSort) {
      const m = moment(data.lastSort);
      const a = meta.createEl("a", { cls: "bb-muted", href: "#", text: `sorted ${m.isValid() ? m.fromNow() : data.lastSort}` });
      a.onclick = (e) => {
        e.preventDefault();
        this.app.workspace.openLinkText(LAST_SORT, this.sourcePath, e.metaKey || e.ctrlKey);
      };
    }
    if (!running) this.button(meta, "sparkles", "Sort", () => this.plugin.startSort());

    // ----- capture -----
    const cap = root.createDiv("bb-capture");
    if (!showTop) cap.hide();
    const input = cap.createEl("input", {
      type: "text",
      cls: "bb-input",
      attr: { placeholder: "Add a to-do…  #tag  @fri  @12-24", "data-key": "capture" },
    });
    input.value = st.draft;
    input.oninput = () => (st.draft = input.value);
    const send = async (toInbox) => {
      const v = input.value;
      if (!v.trim()) return;
      st.draft = "";
      input.value = "";
      if (toInbox) await this.plugin.addInboxNote(v);
      else await this.plugin.addTodo(v);
    };
    input.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        send(false);
      }
    };
    this.button(cap, "plus", "To-do", () => send(false), "mod-cta");
    this.button(cap, "inbox", "Inbox", () => send(true));

    // ----- tag filter -----
    const chips = root.createDiv("bb-chips");
    if (dndOnly) chips.hide();
    const chip = (label, val) => {
      const c = chips.createEl("button", { cls: "bb-chip" + (st.tag === val ? " is-on" : ""), text: label });
      c.onclick = () => {
        st.tag = st.tag === val ? null : val;
        this.plugin.boards.forEach((b) => b.render());
      };
    };
    chip("All", null);
    TAGS.forEach((tg) => chip(`#${tg}`, tg));

    // ----- top: To do | Calendar, then Your call across both -----
    const top = root.createDiv("bb-top");
    if (!showTop) top.hide();

    const todo = this.sheet(top, "To do");
    const open = live.filter((x) => !x.ask && !x.someday && tagOk(x));
    const overdue = open.filter((x) => x.due && x.due < t).sort(byDue);
    const dueToday = open.filter((x) => x.due === t);
    const week = open.filter((x) => x.due && x.due > t && x.due <= weekEnd).sort(byDue);
    const loose = open.filter((x) => x.note.type === "todo" && !x.due);
    // Loose to-dos due further out than this week would otherwise show nowhere.
    const later = open.filter((x) => x.note.type === "todo" && x.due && x.due > weekEnd).sort(byDue);
    this.group(todo, "Overdue", overdue, { cls: "is-overdue", source: true });
    this.group(todo, "Today", dueToday, { source: true });
    this.group(todo, "This week", week, { source: true, showDue: true });
    this.group(todo, "Loose", loose, {});
    this.group(todo, "Later", later, { showDue: true });
    if (!overdue.length && !dueToday.length && !week.length && !loose.length && !later.length)
      todo.createDiv({ cls: "bb-empty", text: st.tag ? `Nothing tagged #${st.tag} due.` : "Nothing due. Nice." });
    const someday = all.filter((x) => x.someday && tagOk(x)); // includes #someday questions
    if (someday.length) {
      const d = todo.createEl("details", { cls: "bb-fold" });
      d.createEl("summary", { text: `Someday (${someday.length})` });
      this.list(d, someday, { source: true });
    }

    this.calendar(top, data.calendar);

    // Your call sits under both columns, full width (DOM order = stacking order on narrow panes).
    const ask = this.sheet(top, "Your call");
    ask.addClass("bb-wide");
    const asks = live.filter((x) => x.ask && !x.someday && tagOk(x));
    if (!asks.length) ask.createDiv({ cls: "bb-empty", text: "No decisions waiting on you." });
    for (const task of asks) this.question(ask, task, data.answered.get(task.text));

    // ----- cards -----
    if (!showCards) return;
    const pick = (pred) =>
      notes
        .filter(pred)
        .filter((n) => !tagOn || n.tags.includes(tagOn) || n.tasks.some(tagOk))
        .sort((a, b) => b.updated.localeCompare(a.updated) || a.name.localeCompare(b.name));
    const cardOk = dndOnly ? () => true : tagOk;
    const cards = root.createDiv("bb-cards");
    const half = (parent, label, list) => {
      const h = parent.createDiv("bb-half");
      h.createEl("h3", { cls: "bb-h", text: label });
      if (!list.length) h.createDiv({ cls: "bb-empty", text: st.tag ? `Nothing tagged #${st.tag}.` : "Nothing here." });
      const grid = h.createDiv("bb-grid is-two");
      list.forEach((n) => this.card(grid, n, tagOk));
    };
    // Projects on the left, Ongoing on the right, a thin rule between.
    const projects = pick((n) => n.type === "project" && !n.dnd && !paused(n));
    const ongoing = pick((n) => n.type === "ongoing" && !n.dnd);
    if (!dndOnly && (projects.length || ongoing.length)) {
      const split = cards.createDiv("bb-split");
      half(split, "Projects", projects);
      split.createDiv("bb-split-rule");
      half(split, "Ongoing", ongoing);
    }
    // D&D: its own row, all ongoing; LegendKeeper holds the canon.
    // On the cards page only in "all" mode; Brainboard - D&D has a page of its own.
    const dnd = showDnd ? pick((n) => n.dnd && !paused(n)) : [];
    if (dnd.length) {
      if (!dndOnly) {
        const h = cards.createEl("h3", { cls: "bb-h", text: "D&D " });
        h.createSpan({ cls: "bb-h-note", text: "· canon lives in LegendKeeper" });
      }
      const grid = cards.createDiv("bb-grid is-four");
      dnd.forEach((n) => this.card(grid, n, cardOk));
    }

    const rest = notes.filter((n) => paused(n) && (dndOnly ? n.dnd : n.dnd ? showDnd : n.type === "project"));
    if (rest.length) {
      const d = root.createEl("details", { cls: "bb-fold bb-paused" });
      d.createEl("summary", { text: `Paused & parked (${rest.length})` });
      for (const n of rest) {
        const row = d.createDiv("bb-row");
        this.link(row, n.file, n.name);
        row.createSpan({ cls: "bb-muted", text: ` · ${n.status} · ${n.summary}` });
      }
    }
  }

  // ---------- pieces ----------

  sheet(parent, label) {
    const s = parent.createDiv("bb-sheet");
    s.createEl("h3", { cls: "bb-h", text: label });
    return s;
  }

  group(parent, label, tasks, opts) {
    if (!tasks.length) return;
    parent.createDiv({ cls: "bb-sub " + (opts.cls || ""), text: label });
    this.list(parent, tasks, opts);
  }

  list(parent, tasks, opts = {}) {
    const ul = parent.createEl("ul", { cls: "bb-tasks contains-task-list" });
    for (const task of tasks) this.task(ul, task, opts);
    return ul;
  }

  task(ul, task, opts) {
    const li = ul.createEl("li", { cls: "bb-task task-list-item" });
    if (!task.top) li.addClass("is-sub");
    const cb = li.createEl("input", { type: "checkbox", cls: "task-list-item-checkbox" });
    cb.onclick = (e) => {
      e.preventDefault();
      li.addClass("is-done");
      this.plugin.complete(task);
    };
    const body = li.createDiv("bb-task-body");
    const txt = body.createDiv("bb-task-text");
    const display = task.text
      .replace(DUE_RE, "")
      .replace(REPEAT_RE, "")
      .replace(/✅\s*\d{4}-\d{2}-\d{2}/, "")
      .replace(/(^|\s)#[\w/-]+/g, "$1")
      .trim();
    MarkdownRenderer.render(this.app, display, txt, task.file.path, this.inner);
    const meta = body.createDiv("bb-task-meta");
    if (task.due && (opts.showDue || task.due < today() || opts.card)) {
      const late = task.due < today();
      meta.createSpan({
        cls: "bb-tag bb-due" + (late ? " is-late" : task.due === today() ? " is-today" : ""),
        text: dueLabel(task.due),
      });
    }
    if (task.repeat) meta.createSpan({ cls: "bb-tag", text: `↻ ${task.repeat.toLowerCase()}` });
    if (opts.source && task.note.type !== "todo") this.link(meta, task.file, task.note.name, "bb-src");
    task.tags
      .filter((tg) => !task.note.tags.includes(tg))
      .forEach((tg) => meta.createSpan({ cls: "bb-tag", text: `#${tg}` }));
    if (!meta.childElementCount) meta.remove();
    const when = li.createEl("button", { cls: "bb-when", attr: { "aria-label": "Due date or someday" } });
    setIcon(when, "calendar");
    when.onclick = (e) => {
      e.preventDefault();
      this.plugin.dateMenu(task, e);
    };
  }

  question(parent, task, answerFile) {
    const q = parent.createDiv("bb-q" + (answerFile ? " is-answered" : ""));
    const txt = q.createDiv("bb-q-text");
    MarkdownRenderer.render(
      this.app,
      task.text.replace(DUE_RE, "").replace(/(^|\s)#[\w/-]+/g, "$1").replace(/^check:\s*/i, "").trim(),
      txt,
      task.file.path,
      this.inner
    );
    const meta = q.createDiv("bb-task-meta");
    if (task.note.type !== "todo") this.link(meta, task.file, task.note.name, "bb-src");
    if (answerFile) {
      const a = meta.createEl("a", { cls: "bb-muted", text: "Answered, waiting for the sort", href: "#" });
      a.onclick = (e) => {
        e.preventDefault();
        this.app.workspace.getLeaf(false).openFile(answerFile);
      };
      return;
    }
    const row = q.createDiv("bb-answer");
    const key = `answer:${task.file.path}:${task.text}`;
    const drafts = this.plugin.state.drafts;
    const inp = row.createEl("input", { type: "text", cls: "bb-input", attr: { placeholder: "Answer…", "data-key": key } });
    inp.value = drafts[key] || "";
    inp.oninput = () => (drafts[key] = inp.value);
    const go = async () => {
      const v = inp.value;
      if (!v.trim()) return;
      delete drafts[key];
      await this.plugin.answer(task, v);
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        go();
      }
    };
    this.button(row, "send", "", go);
    const tick = this.button(row, "check", "", () => this.plugin.complete(task));
    tick.setAttr("aria-label", "Just tick it off (no answer needed)");
  }

  calendar(parent, cal) {
    const sheet = this.sheet(parent, "Calendar");
    if (!cal) {
      sheet.createDiv({ cls: "bb-empty", text: "No calendar yet. The next sort fetches it from Outlook." });
      return;
    }
    const t = today();
    const days = cal.days.filter((d) => d.date >= t && d.events.length);
    if (!days.length) sheet.createDiv({ cls: "bb-empty", text: "Nothing on the calendar for the next two weeks." });
    let week = null;
    for (const d of days) {
      const m = moment(d.date, "YYYY-MM-DD");
      // A rule between weeks (Sunday | Monday). Days with nothing on are skipped, so compare ISO weeks.
      const wk = m.format("GGGG-WW");
      if (week && wk !== week) sheet.createDiv("bb-week-break");
      week = wk;
      const label = d.date === t ? "Today" : m.diff(moment().startOf("day"), "days") === 1 ? "Tomorrow" : m.format("dddd, MMM D");
      sheet.createDiv({ cls: "bb-sub" + (d.date === t ? " is-today" : ""), text: label });
      for (const ev of d.events) {
        const row = sheet.createDiv("bb-event");
        row.createSpan({ cls: "bb-event-time", text: ev.time.replace(/\s*[–-]\s*/, "–") });
        const body = row.createDiv("bb-event-body");
        body.createSpan({ text: ev.title });
        if (ev.where) body.createDiv({ cls: "bb-tag", text: ev.where });
      }
    }
    if (cal.fetched) {
      const m = moment(cal.fetched);
      const stale = m.isValid() && moment().diff(m, "hours") >= 24;
      sheet.createDiv({
        cls: "bb-muted bb-fetched" + (stale ? " is-stale" : ""),
        text: `from Outlook ${m.isValid() ? m.fromNow() : cal.fetched}${stale ? ": run a sort to refresh" : ""}`,
      });
    }
  }

  card(grid, n, tagOk) {
    const card = grid.createDiv("bb-card");
    const h = card.createDiv("bb-card-head");
    this.link(h, n.file, n.name, "bb-card-title");
    const tags = h.createDiv("bb-card-tags");
    n.tags.forEach((tg) => tags.createSpan({ cls: "bb-tag", text: tg }));
    if (n.lk) {
      const lk = tags.createSpan({ cls: "bb-tag bb-lk", text: "LK" });
      lk.setAttr("aria-label", `Canon lives in LegendKeeper (${n.lk}); this note only tracks where your head is`);
    }
    if (n.summary) card.createDiv({ cls: "bb-summary", text: n.summary });

    const mine = n.tasks.filter((x) => !x.someday && tagOk(x));
    const next = mine.filter((x) => !x.ask && CARD_SECTIONS.test(x.section));
    const shown = next.slice(0, MAX_CARD_TASKS);
    if (shown.length) this.list(card, shown, { card: true });
    else if (!mine.length) card.createDiv({ cls: "bb-empty", text: "No open to-dos." });

    const foot = [];
    if (next.length > shown.length) foot.push(`+${next.length - shown.length} more`);
    const asks = mine.filter((x) => x.ask).length;
    if (asks) foot.push(`${asks} for you ↑`);
    const later = mine.length - next.length - asks;
    if (later > 0) foot.push(`${later} later`);
    if (foot.length) {
      const f = card.createDiv("bb-card-foot");
      this.link(f, n.file, foot.join(" · "), "bb-muted");
    }
  }

  link(parent, file, text, cls = "") {
    const a = parent.createEl("a", { cls: `internal-link ${cls}`, text, href: file.path });
    a.dataset.href = file.path;
    a.onclick = (e) => {
      e.preventDefault();
      this.app.workspace.openLinkText(file.path, this.sourcePath, e.metaKey || e.ctrlKey);
    };
    // Hover preview, like a normal wikilink.
    a.onmouseover = (e) =>
      this.app.workspace.trigger("hover-link", {
        event: e,
        source: "preview",
        hoverParent: this.inner,
        targetEl: a,
        linktext: file.path,
        sourcePath: this.sourcePath,
      });
    return a;
  }

  button(parent, icon, label, onClick, cls = "") {
    const b = parent.createEl("button", { cls: `bb-btn ${cls}` });
    if (icon) setIcon(b.createSpan("bb-btn-icon"), icon);
    if (label) b.createSpan({ text: label });
    b.onclick = (e) => {
      e.preventDefault();
      onClick();
    };
    return b;
  }

  openSearch(query) {
    try {
      const s = this.app.internalPlugins.getPluginById("global-search");
      s.instance.openGlobalSearch(query);
    } catch (e) {
      new Notice("Open the Inbox folder to see what's waiting.");
    }
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function byDue(a, b) {
  return a.due.localeCompare(b.due);
}

function dueLabel(d) {
  const m = moment(d, "YYYY-MM-DD");
  const diff = m.diff(moment().startOf("day"), "days");
  if (diff === 0) return "today";
  if (diff === 1) return "tomorrow";
  if (diff === -1) return "yesterday";
  if (diff < 0) return `${-diff} days late`;
  if (diff < 7) return m.format("ddd");
  return m.format("MMM D");
}
