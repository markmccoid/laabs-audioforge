const design = document.body.dataset.design;
const room = design === "fieldguide",
  signal = design === "signal",
  desk = design === "dispatch";
const $ = (s) => document.querySelector(s);
const escapeText = (v) =>
  String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const icons = {
  logo: "M2 10v4m4-8v12M10 3v18m4-15v12m4-10v8m4-6v4",
  library: "M3 4h4v16H3z M10 4h3v16h-3z M15 5l3-1 4 15-3 1z",
  book: "M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14",
  queue: "M3 5h17M3 11h12M3 17h8m5-3 6 4-6 4z",
  settings: "M3 7h4m4 0h10M3 17h10m4 0h4M7 4h4v6H7zM13 14h4v6h-4z",
  folder: "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v10H2z",
  search: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0M15 15l6 6",
  plus: "M5 12h14M12 5v14",
  next: "M4 12h16m-6-6 6 6-6 6",
  grid: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
  list: "M3 5h18M3 12h18M3 19h18",
  edit: "M3 21l1-5L17 3l4 4L8 20zM14 6l4 4",
  check: "M4 12l5 5L20 6",
  save: "M4 3h13l4 4v14H3V3zM8 3v6h8V3M8 21v-7h8v7",
};
const icon = (k) =>
  `<svg aria-hidden="true" viewBox="0 0 24 24"><path d="${icons[k]}"/></svg>`;
const button = (action, label, i = "", cls = "") =>
  `<button type="button" data-do="${escapeText(action)}" class="${cls}">${i ? icon(i) : ""}${escapeText(label)}</button>`;
const options = (items, value) =>
  items
    .map(
      (x) =>
        `<option ${x === value ? "selected" : ""}>${escapeText(x)}</option>`,
    )
    .join("");
const select = (name, label, items, value) =>
  `<label>${label}<select name="${name}">${options(items, value)}</select></label>`;
const field = (name, label, value) =>
  `<label>${label}<input name="${name}" value="${escapeText(value)}"></label>`;
const check = (name, label, on) =>
  `<label class="check"><input type="checkbox" name="${name}" ${on ? "checked" : ""}>${label}</label>`;
const titles = [
  ["The Lost World", "Arthur Conan Doyle", 16],
  ["The Secret Garden", "Frances Hodgson Burnett", 27],
  ["The Time Machine", "H. G. Wells", 1],
  ["Moby Dick", "Herman Melville", 135],
  ["Little Women", "Louisa May Alcott", 47],
  ["The Great Gatsby", "F. Scott Fitzgerald", 9],
  ["Treasure Island", "Robert Louis Stevenson", 34],
  ["Jane Eyre", "Charlotte Brontë", 38],
  ["The Odyssey", "Homer", 24],
  ["Dracula", "Bram Stoker", 1],
  ["Persuasion", "Jane Austen", 24],
  ["The Call of the Wild", "Jack London", 7],
];
const defaults = {
  format: "M4B",
  quality: "Adaptive · Balanced",
  destination: "D:/Audiobooks",
  pattern: "Author / Title",
  author: "",
  genre: "",
  copy: true,
  skip: true,
  flat: "One book per folder",
  nested: "Detect discs and collections",
};
let prefs = { ...defaults };
try {
  Object.assign(prefs, JSON.parse(localStorage.getItem("forge-" + design)));
} catch {}
let library = {},
  groups = [{ name: "Classics" }, { name: "Adventure" }, { name: "Book club" }],
  group = "All books",
  view = signal ? "book" : "library",
  grid = room,
  page = 0,
  query = "",
  filter = "All statuses",
  selected = new Set(),
  jobs = [],
  root = "My library",
  editing = null,
  trackPage = 0;
function book(title, files, id, author = "") {
  return {
    title,
    author,
    id,
    files,
    group: "Unassigned",
    on: true,
    state: "Ready",
    over: {},
    chapter: "One per file",
    source: files.length === 1 ? "File" : "Folder",
  };
}
let books = Array.from({ length: 528 }, (_, i) => {
  const [name, author, n] = titles[i % 12];
  const b = book(
    name + (i >= 12 ? " · Vol. " + (1 + Math.floor(i / 12)) : ""),
    Array.from({ length: n }, (_, j) =>
      n === 1
        ? name + ".m4b"
        : "Chapter " + String(j + 1).padStart(2, "0") + ".mp3",
    ),
    i,
    author,
  );
  b.group = ["Adventure", "Classics", "Unassigned", "Book club"][i % 4];
  if (n === 1) b.chapter = "Embedded";
  if (i % 12 === 3) b.chapter = "Disc folders";
  b.detected = b.chapter;
  if (i % 12 === 2) b.state = "Needs review";
  if (i % 12 === 7) b.on = false;
  if (i % 12 === 9) b.state = "Done";
  return b;
});
let solo = structuredClone(books[0]);
solo.id = -1;
solo.group = "Unassigned";
const current = () => editing ?? solo;
const groupOf = (b) =>
  b.id === -1 ? undefined : groups.find((g) => g.name === b.group);
const settings = (b) => ({
  ...prefs,
  ...(b.id === -1 ? {} : library),
  ...groupOf(b),
  ...b.over,
});
function output(b) {
  const s = settings(b),
    author = s.author || b.author || "Unknown author";
  return [
    s.destination === "Source folder"
      ? b.folder || "Source folder"
      : s.destination,
    s.pattern === "Author / Title" ? author : "",
    b.title + "." + s.format.toLowerCase(),
  ]
    .filter(Boolean)
    .join("/");
}
let existing = new Set(books.filter((b) => b.id % 12 === 5).map(output));
const state = (b) =>
  !b.on
    ? "Excluded"
    : b.state === "Ready" && existing.has(output(b))
      ? "Exists"
      : b.state;
const groupNames = () => ["Unassigned", ...groups.map((g) => g.name)];
const scope = () =>
  books.filter((b) => group === "All books" || group === b.group);
const colors = [
  ["#ecb365", "#ac5036", "#512e32", "#222c29"],
  ["#f5ca82", "#98a25a", "#356555", "#153933"],
  ["#ef926d", "#ad4f55", "#573c62", "#212441"],
  ["#d9dfc0", "#71abb4", "#226784", "#102f46"],
  ["#ffd19d", "#d98063", "#973e48", "#4b2839"],
  ["#efc16f", "#6ba8a1", "#15565c", "#172c39"],
];
function cover(b) {
  return `<canvas width="420" height="525" data-cover="${b.id}" aria-hidden="true"></canvas>`;
}
const coverCache = new Map();
function paint() {
  for (const canvas of document.querySelectorAll("canvas")) {
    const id = Number(canvas.dataset.cover),
      b = view === "home" ? demo.books[id] : id === -1 ? solo : books[id];
    const ctx = canvas.getContext("2d"),
      p = colors[Math.abs(id) % colors.length];
    let seed = Math.abs(id) + 2;
    function rand() {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    }
    const key = JSON.stringify([id, b.title, b.author]);
    if (coverCache.has(key)) {
      ctx.drawImage(coverCache.get(key), 0, 0);
      continue;
    }
    const rect = (c, x, y, w, h) => {
      ctx.fillStyle = c;
      ctx.fillRect(x, y, w, h);
    };
    rect(p[3], 0, 0, 420, 525);
    const sky = ctx.createLinearGradient(0, 110, 0, 430);
    sky.addColorStop(0, p[3]);
    sky.addColorStop(0.55, p[1]);
    sky.addColorStop(1, p[0]);
    rect(sky, 0, 90, 420, 360);
    ctx.fillStyle = p[0];
    ctx.beginPath();
    ctx.arc(110 + rand() * 230, 271, 50 + rand() * 48, 0, 7);
    ctx.fill();
    for (let layer = 0; layer < 4; layer++) {
      let y = 290 + layer * 49;
      for (let x = 0; x < 420; x++) {
        y += (rand() - 0.5) * 4;
        const h =
          y + Math.sin(x / 52 + layer * 2 + id) * 30 + Math.sin(x / 16) * 5;
        rect(layer === 0 ? p[1] : layer === 1 ? p[2] : p[3], x, h, 1, 525 - h);
        if (layer === 2 && rand() < 0.09 && id % 3 !== 2) {
          const size = 15 + rand() * 95;
          for (let j = 0; j < size; j++)
            rect(p[3], x - j * 0.14, h - size + j, j * 0.28 + 1, 2);
        }
      }
    }
    if (id % 3 === 2) {
      for (let i = 0; i < 24; i++) {
        const x = rand() * 420,
          y = 270 + rand() * 150;
        rect(p[3], x, y, 28, 250);
        for (let j = 0; j < 6; j++) rect(p[0], x + 6, y + 10 + j * 13, 3, 4);
      }
    }
    for (let i = 0; i < 16000; i++)
      rect(
        rand() > 0.5 ? "#fff1" : "#0001",
        rand() * 420,
        rand() * 525,
        1.5,
        1.5,
      );
    ctx.strokeStyle = "#f4ddb289";
    ctx.lineWidth = 2;
    ctx.strokeRect(15, 15, 390, 495);
    ctx.textAlign = "center";
    ctx.fillStyle = "#ffedca";
    ctx.font = "bold 46px Georgia";
    const words = b.title.split(" · ")[0].split(" "),
      cut = words.length > 1 ? Math.ceil(words.length / 2) : 1;
    ctx.fillText(words.slice(0, cut).join(" "), 210, 84, 350);
    ctx.fillText(words.slice(cut).join(" "), 210, 135, 350);
    ctx.font = "bold 19px Segoe UI";
    ctx.fillText(b.author.toUpperCase(), 210, 480, 350);
    if (coverCache.size >= 48)
      coverCache.delete(coverCache.keys().next().value);
    coverCache.set(key, canvas);
  }
}
function navigation() {
  return `<aside><div class="brand">${icon("logo")}Audioforge</div><nav>${[
    ["library", "Library"],
    ["book", "Single book"],
    ["queue", "Queue" + (jobs.length ? " · " + jobs.length : "")],
  ]
    .map(([key, n]) => button(key, n, key, view === key ? "active" : ""))
    .join("")}</nav>
${room ? `<section class="sidenav"><div class="line"><small>BOOKSHELVES</small>${button("new", "+")}</div>${["All books", ...groupNames()].map((g) => button("group:" + g, g, "folder", g === group ? "active" : "")).join("")}</section>` : ""}
<div class="end">${button("settings", "Settings", "settings")}<a href="index.html">Designs ↗</a></div></aside>`;
}
function render() {
  $("#app").innerHTML =
    (room ? roomNavigation() : navigation()) +
    '<main id="main">' +
    (view === "home"
      ? homeView()
      : view === "sources"
        ? sourcesView()
        : view === "library"
          ? libraryView()
          : view === "book"
            ? editor()
            : queue()) +
    "</main>";
  paint();
}
function libraryView() {
  return `<header><div><small>${room ? "AUDIOBOOK COLLECTION" : signal ? "BATCH CONVERSION" : "LIBRARY CONVERSION"}</small><h1>${escapeText(group === "All books" ? root : group)}</h1></div><div class="line">${button("open", "Open library", "folder")}${button("review", "Review queue", "next", "primary")}</div></header>
<div class="workspace"><section class="content"><div class="tools"><div class="search">${icon("search")}<input id="search" placeholder="Search title or author" aria-label="Search title or author" value="${escapeText(query)}"></div>
${!room || matchMedia("(max-width:950px)").matches ? '<select id="group" aria-label="Group">' + options(["All books", ...groupNames()], group) + "</select>" : ""}
<select id="filter" aria-label="Status">${options(["All statuses", "Ready", "Needs review", "Exists", "Excluded", "Queued", "Done"], filter)}</select>
${button("toggle", grid ? "List" : "Grid", grid ? "list" : "grid")}${desk ? "" : button("defaults", "Defaults", "settings")}</div>
<div id="results">${results()}</div></section>${desk ? '<section class="inspector">' + defaultSummary() + "</section>" : ""}</div>`;
}
function defaultSummary() {
  const g = groups.find((g) => g.name === group),
    s = { ...prefs, ...library, ...g };
  return `<h2>${g ? "Group" : "Library"} defaults</h2><p>Applies to books without overrides.</p>${[
    ["Output", s.format],
    ["Quality", s.quality],
    ["Destination", s.destination],
    ["Naming", s.pattern],
    ["Existing files", prefs.skip ? "Skip" : "Review"],
  ]
    .map(
      ([k, v]) =>
        '<div class="setting"><small>' +
        k +
        "</small>" +
        escapeText(v) +
        "</div>",
    )
    .join(
      "",
    )}${button("defaults", "Edit defaults", "settings")}${button("groups", "Manage groups", "folder")}`;
}
function results() {
  const matched = scope().filter(
    (b) =>
      (filter === "All statuses" || state(b) === filter) &&
      (b.title + " " + b.author).toLowerCase().includes(query.toLowerCase()),
  );
  const size = grid ? 20 : 40;
  page = Math.max(0, Math.min(page, Math.ceil(matched.length / size) - 1));
  const visible = matched.slice(page * size, (page + 1) * size);
  return `<div class="summary"><b>${matched.length} books</b>${button("pickpage", "Select page")}${button("groups", "Groups")}${button("save", "Save project", "save")}${room ? button("sources", "Source files", "folder") : button("restore", "Resume")}</div>
${selected.size ? `<div class="selected">${selected.size} selected ${button("move", "Move")}${button("off", "Exclude")}${button("on", "Include")}${button("checked", "Queue selected")}${button("clear", "Clear")}</div>` : ""}
<div class="${grid ? "shelf" : "table"}">${grid ? "" : '<div class="head row"><span></span><span>Book</span><span>Source</span><span>Chapters</span><span>Status</span><span></span></div>'}
${visible
  .map(
    (
      b,
    ) => `<article class="row"><input type="checkbox" aria-label="Select ${escapeText(b.title)}" data-pick="${b.id}" ${selected.has(b.id) ? "checked" : ""}>
<button class="title" data-do="edit:${b.id}">${cover(b)}<span><b>${escapeText(b.title)}</b><em>${escapeText(settings(b).author || b.author || "Unknown author")}</em></span></button>
<span class="source">${b.files.length === 1 ? b.files[0].split(".").pop().toUpperCase() : b.files.length + " files"}</span>
<button class="chap" data-do="options:${b.id}">${escapeText(b.chapter)}</button>
<button class="badge" data-state="${state(b)}" data-do="options:${b.id}">${state(b)}</button>
<button class="edit" aria-label="Edit book settings" data-do="options:${b.id}">${icon("edit")}</button></article>`,
  )
  .join("")}</div>
${visible.length ? "" : "<p>No books match this view.</p>"}<footer><span>${matched.length ? page * size + 1 : 0}–${page * size + visible.length} of ${matched.length}</span>${page ? button("previous", "Previous") : ""}${(page + 1) * size < matched.length ? button("next", "Next") : ""}</footer>`;
}
function editor() {
  const b = current(),
    s = settings(b);
  const waveform = Array.from(
    { length: 200 },
    (_, i) =>
      '<i style="height:' +
      Math.round(12 + 72 * Math.abs(Math.sin(i * 23) * Math.cos(i * 0.14))) +
      '%"></i>',
  ).join("");
  return `<header><div><small>${editing ? "LIBRARY / BOOK EDITOR" : "SINGLE BOOK"}</small><h1>${escapeText(b.title)}</h1></div><div class="line">${editing ? button("library", "Back to library") : button("files", "Open files", "plus") + button("folder", "Book folder", "folder")}${button("singleReview", b.state === "Done" ? "Reconvert" : "Review conversion", "next", "primary")}</div></header>
<div class="studio"><section class="content"><div class="master">${cover(b)}<div><small>${escapeText(s.author || b.author || "Unknown author")}</small><h2>${b.files.length} source files</h2>${b.sample ? '<div class="wave">' + waveform + "</div>" : ""}<p>${escapeText(b.chapter)} · ${s.format === "MP3" ? "No MP3 chapter markers" : "M4B chapter markers"}</p></div></div>
<div class="summary"><h2>File order</h2>${button("options:" + b.id, "Metadata & chapters", "edit")}</div>
${b.files
  .slice(trackPage * 30, trackPage * 30 + 30)
  .map((file, j) => {
    const i = trackPage * 30 + j;
    return `<div class="track"><small>${String(i + 1).padStart(2, "0")}</small>${icon("logo")}<span>${escapeText(file)}</span>${i ? button("up:" + i, "↑") : ""}${i < b.files.length - 1 ? button("down:" + i, "↓") : ""}</div>`;
  })
  .join("")}
<footer>${trackPage ? button("earlier", "Previous") : ""}${(trackPage + 1) * 30 < b.files.length ? button("later", "Next") : ""}</footer></section>
<section class="inspector"><h2>Output</h2><div class="formats">${["M4B", "MP3"].map((f) => button("format:" + f, f, "", s.format === f ? "primary" : "")).join("")}</div><small>QUALITY</small><p>${escapeText(s.quality)}</p><small>FINAL PATH</small><p>${escapeText(output(b))}</p>${button("options:" + b.id, "Book settings", "settings")}${button("settings", "App defaults")}</section></div>`;
}
solo.sample = true;
function queue() {
  return `<header><h1>Queue · ${jobs.length}</h1>${button("library", "Library", "library")}</header><p>Preview only. No audio is written.</p>${jobs.length ? jobs.map((j, i) => '<div class="track"><span>' + escapeText(j.path) + "</span>" + button("remove:" + i, "Remove") + "</div>").join("") : "<h2>No queued books</h2>"}`;
}

const panel = $("#panel");
function modal(title, html, save, label = "Save") {
  panel.innerHTML = `<form><div class="line"><h2>${escapeText(title)}</h2>${button("close", "×")}</div>${html}<footer>${button("close", "Close")}${save ? '<button class="primary">' + escapeText(label) + "</button>" : ""}</footer></form>`;
  panel.querySelector("form").onsubmit = (e) => {
    e.preventDefault();
    const data = Object.fromEntries(new FormData(e.target));
    if (save && save(data) === false) return;
    if (room && activeId && view !== "home") saveLibrary();
    panel.close();
    render();
  };
  panel.showModal();
}
function settingsForm(type, b, g) {
  const app = type === "app",
    target = app ? prefs : b ? b.over : g || library;
  const inherited = b
    ? settings({ ...b, over: {} })
    : g
      ? { ...prefs, ...library }
      : prefs;

  const title = app
    ? "Settings & defaults"
    : b
      ? "Book settings"
      : g
        ? g.name + " defaults"
        : "Library defaults";
  const follow = "Use default";
  function choice(k, label, items) {
    return select(
      k,
      label,
      app ? items : [follow + " · " + inherited[k], ...items],
      target[k] ?? follow + " · " + inherited[k],
    );
  }
  const meta = b
    ? field("title", "Title", b.title) +
      select(
        "chapter",
        "Chapter source",
        [...new Set([b.detected || "One per file", "One per file"])],
        b.chapter,
      ) +
      (b.id !== -1
        ? select("group", "Bookshelf", groupNames(), b.group) +
          check("on", "Include in conversion", b.on)
        : "") +
      (b.state === "Needs review"
        ? check("verified", "I verified the detected chapter source", false)
        : "") +
      (b.state === "Done"
        ? check("reset", "Clear Done for reconversion", false)
        : "")
    : "";
  const html =
    meta +
    choice("format", "Output format", ["M4B", "MP3"]) +
    choice("quality", "Audio quality", [
      "Adaptive · Balanced",
      "Adaptive · Smaller",
      "Adaptive · High",
      "Mono · 64 kbps",
      "Stereo · 96 kbps",
    ]) +
    field(
      "destination",
      app
        ? "Output folder"
        : "Output folder · blank inherits " + escapeText(inherited.destination),
      target.destination,
    ) +
    check(
      "source",
      "Write beside source files",
      target.destination === "Source folder",
    ) +
    choice("pattern", "File naming", ["Author / Title", "Title"]) +
    (!app
      ? field("author", "Author · blank inherits", target.author) +
        field("genre", "Genre · blank inherits", target.genre) +
        (b
          ? check(
              "tags",
              "Use original author and genre tags",
              target.author === "",
            )
          : "")
      : "") +
    (app
      ? (room
          ? check(
              "resume",
              "Reopen the last saved library on startup",
              prefs.resume,
            )
          : "") +
        check("skip", "Skip existing output files", prefs.skip) +
        check("copy", "Copy companion files", prefs.copy) +
        select(
          "flat",
          "Flat folders",
          ["One book per folder", "One book per file"],
          prefs.flat,
        ) +
        select(
          "nested",
          "Nested folders",
          [
            "Detect discs and collections",
            "Combine as discs",
            "Separate books",
          ],
          prefs.nested,
        )
      : button("resetDefaults", "Reset overrides")) +
    (g ? check("disabled", "Exclude group from bulk queue", g.disabled) : "") +
    (b ? "<p>" + escapeText(output(b)) + "</p>" : "");
  modal(title, html, (d) => {
    if (
      app &&
      !d.source &&
      (!d.destination.trim() || d.destination.trim() === "Source folder")
    ) {
      alert("Choose an output folder");
      return false;
    }
    if (b && !d.title.trim()) {
      alert("Enter a book title");
      return false;
    }
    for (const key of [
      "format",
      "quality",
      "pattern",
      "destination",
      "author",
      "genre",
    ]) {
      if (!(key in d)) continue;
      const value = d[key].trim();

      if (!value || value.startsWith(follow + " · ")) delete target[key];
      else target[key] = value;
    }
    if (d.source) target.destination = "Source folder";
    else if (target.destination === "Source folder") delete target.destination;
    if (d.tags) target.author = target.genre = "";
    if (app) {
      Object.assign(prefs, {
        resume: !!d.resume,
        copy: !!d.copy,
        skip: !!d.skip,
        flat: d.flat,
        nested: d.nested,
      });
      try {
        localStorage.setItem("forge-" + design, JSON.stringify(prefs));
      } catch {
        notify("Defaults saved for this session only");
      }
    }
    if (g) g.disabled = !!d.disabled;
    if (b) {
      b.title = d.title.trim();
      b.chapter = d.chapter;
      if (d.group) {
        b.group = d.group;
        b.on = !!d.on;
      }
      if (d.verified || d.reset) b.state = "Ready";
    }
  });
  const destination = panel.querySelector("[name=destination]");
  const source = panel.querySelector("[name=source]");
  if (source.checked) destination.value = app ? defaults.destination : "";
  destination.readOnly = source.checked;
  source.onchange = () => {
    destination.readOnly = source.checked;
  };
  const reset = panel.querySelector('[data-do="resetDefaults"]');
  if (reset)
    reset.onclick = () => {
      for (const k of [
        "format",
        "quality",
        "pattern",
        "destination",
        "author",
        "genre",
      ])
        delete target[k];
      panel.close();
      if (room && activeId) saveLibrary();
      render();
    };
}
function review(list, mode) {
  const paths = new Set(jobs.map((j) => j.path.toLowerCase())),
    accepted = [],
    skips = new Map();
  for (const b of list) {
    const path = output(b),
      key = path.toLowerCase();
    let reason = "";
    if (!b.on) reason = "Excluded";
    else if (mode === "bulk" && groupOf(b)?.disabled) reason = "Group excluded";
    else if (b.state !== "Ready" && !(mode === "single" && b.state === "Done"))
      reason = b.state;
    else if (!settings(b).destination) reason = "Missing destination";
    else if (paths.has(key)) reason = "Duplicate output";
    else if (
      settings(b).destination === "Source folder" &&
      b.files.some(
        (f) =>
          f.toLowerCase() ===
          (b.title + "." + settings(b).format).toLowerCase(),
      )
    )
      reason = "Would replace source";
    else if (existing.has(path) && prefs.skip) reason = "Output exists";
    if (reason) {
      if (!skips.has(reason)) skips.set(reason, []);
      skips.get(reason).push(b.title);
    } else {
      paths.add(key);
      accepted.push({ b, path });
    }
  }
  modal(
    "Review conversion",
    `<p>${mode === "bulk" ? escapeText(group) + " · includes filtered books" : list.length + " selected"} · Preview only</p><h2>${accepted.length} ready · ${list.length - accepted.length} skipped</h2>` +
      [...skips]
        .map(
          ([reason, items]) =>
            "<details><summary>" +
            escapeText(reason) +
            " · " +
            items.length +
            "</summary>" +
            items.map(escapeText).join("<br>") +
            "</details>",
        )
        .join("") +
      "<details open><summary>Planned outputs</summary>" +
      accepted
        .map(
          (j) =>
            "<p>" +
            escapeText(j.path) +
            (existing.has(j.path) ? " · Overwrite" : "") +
            "</p>",
        )
        .join("") +
      "</details>",
    accepted.length
      ? () => {
          for (const j of accepted) {
            j.b.state = "Queued";
            if (room) j.libraryId = activeId;
            jobs.push(j);
          }
          selected.clear();
          view = "queue";
        }
      : null,
    "Queue " + accepted.length,
  );
}
function notify(message) {
  $("#notice").textContent = message;
  clearTimeout(notify.timer);
  notify.timer = setTimeout(() => ($("#notice").textContent = ""), 3400);
}
const audio = /\.(mp3|m4b|m4a|flac|ogg|wav|aac|ape|mp4)$/i;
const stem = (f) => f.replace(audio, "");
function openFiles(mode) {
  const picker = document.createElement("input");
  picker.type = "file";
  picker.multiple = true;
  if (mode !== "files") picker.webkitdirectory = true;
  else picker.accept = ".m4b,.mp3,.m4a,.flac,.wav,.aac,.ape,.ogg,.mp4";
  picker.onchange = async () => {
    const files = Array.from(picker.files).filter((f) => audio.test(f.name));
    if (!files.length) return notify("No supported audio files found");
    const folder = files[0].webkitRelativePath.split("/")[0];
    const collator = new Intl.Collator(undefined, { numeric: true });
    const sort = (arr) => arr.sort(collator.compare);
    if (mode !== "open") {
      solo = book(
        mode === "files" ? stem(files[0].name) : folder,
        sort(files.map((f) => f.webkitRelativePath || f.name)),
        -1,
      );
      editing = null;
      trackPage = 0;
      view = "book";
      render();
      return;
    }
    const roots = new Map(),
      found = [];
    function add(title, items, folder, disc = false) {
      const b = book(title, sort(items), found.length);
      b.folder = folder;
      if (disc) b.chapter = "Disc folders";
      b.detected = b.chapter;
      found.push(b);
    }
    for (let i = 0; i < files.length; i++) {
      const parts = files[i].webkitRelativePath.split("/").slice(1),
        top = parts.shift();
      if (!parts.length) add(stem(top), [top], folder);
      else {
        if (!roots.has(top)) roots.set(top, []);
        roots.get(top).push(parts.join("/"));
      }
      if (i % 1000 === 0) {
        notify("Checking " + (i + 1) + " of " + files.length + " files");
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    for (const [name, items] of roots) {
      const dirs = new Set(
        items.filter((f) => f.includes("/")).map((f) => f.split("/")[0]),
      );
      const numbered =
        new Set([...dirs].map((d) => d.replace(/[ ._-]+\d+$/, ""))).size ===
          1 && dirs.size > 1;
      const disc =
        dirs.size &&
        (prefs.nested === "Combine as discs" ||
          (prefs.nested.startsWith("Detect") &&
            (numbered ||
              [...dirs].every((d) =>
                /^(disc|cd|disk|part|pt|chapter)?[ ._-]*\d+$/i.test(d),
              ))));
      if (disc || (!dirs.size && prefs.flat === "One book per folder"))
        add(name, items, name, disc);
      else {
        const sub = new Map();
        for (const f of items) {
          if (!f.includes("/")) add(stem(f), [f], name);
          else {
            const k = f.split("/")[0];
            if (!sub.has(k)) sub.set(k, []);
            sub.get(k).push(f);
          }
        }
        for (const [k, tracks] of sub)
          add(
            k,
            tracks,
            name + "/" + k,
            tracks.some((f) => f.split("/").length > 2),
          );
      }
    }
    if (room) startLibrary(folder);
    view = "library";
    books = found;
    existing = new Set();
    root = folder;
    library = {};
    group = "All books";
    selected.clear();
    query = "";
    filter = "All statuses";
    page = 0;
    editing = null;
    render();
    if (room) saveLibrary();
    notify(books.length + " books found");
  };
  picker.click();
}
function refresh() {
  $("#results").innerHTML = results();
  paint();
}
document.oninput = (e) => {
  if (e.target.id === "search") {
    query = e.target.value;
    page = 0;
    refresh();
  }
};
document.onchange = (e) => {
  const t = e.target;
  if (t.id === "group") {
    group = t.value;
    page = 0;
    render();
  }
  if (t.id === "filter") {
    filter = t.value;
    page = 0;
    refresh();
  }
  if (t.hasAttribute("data-pick")) {
    const id = Number(t.dataset.pick);
    if (t.checked) selected.add(id);
    else selected.delete(id);
    refresh();
  }
};
document.onclick = (e) => {
  const t = e.target.closest("[data-do]");
  if (!t) return;
  const [action, ...args] = t.dataset.do.split(":"),
    arg = args.join(":"),
    i = Number(arg),
    b = i === -1 ? solo : books[i];
  if (room && roomAction(action, arg)) return;
  const picked = books.filter((x) => selected.has(x.id));
  switch (action) {
    case "close":
      panel.close();
      return;
    case "resetDefaults":
      return;
    case "library":
    case "book":
    case "queue":
      view = action;
      editing = null;
      trackPage = 0;
      break;
    case "edit":
      editing = b;
      view = "book";
      trackPage = 0;
      break;
    case "format":
      current().over.format = arg;
      break;
    case "earlier":
      trackPage--;
      break;
    case "later":
      trackPage++;
      break;
    case "up":
    case "down": {
      const files = current().files,
        j = i + (action === "up" ? -1 : 1);
      [files[i], files[j]] = [files[j], files[i]];
      trackPage = Math.floor(j / 30);
      break;
    }
    case "options":
      return settingsForm("book", b);
    case "settings":
      return settingsForm("app");
    case "defaults":
      return settingsForm(
        "defaults",
        null,
        groups.find((g) => g.name === group),
      );
    case "groups":
      return modal(
        "Groups",
        groups
          .map(
            (g, j) =>
              '<div class="summary">' +
              escapeText(g.name) +
              button("configure:" + j, "Defaults") +
              button("delete:" + j, "Delete") +
              "</div>",
          )
          .join("") + button("new", "New group", "plus"),
      );
    case "configure":
      return settingsForm("group", null, groups[i]);
    case "delete":
      return modal(
        "Delete group?",
        "<p>Books move to Unassigned and keep individual edits.</p>",
        () => {
          for (const x of books)
            if (x.group === groups[i].name) x.group = "Unassigned";
          groups.splice(i, 1);
          group = "All books";
        },
        "Delete group",
      );
    case "new":
      return modal(
        "New group",
        field("name", "Group name", ""),
        (d) => {
          const name = d.name.trim();
          if (!name || ["All books", ...groupNames()].includes(name)) {
            alert("Choose a unique name");
            return false;
          }
          groups.push({ name });
        },
        "Create",
      );
    case "group":
      group = arg;
      view = "library";
      page = 0;
      break;
    case "toggle":
      grid = !grid;
      page = 0;
      break;
    case "previous":
      page--;
      break;
    case "next":
      page++;
      break;
    case "pickpage":
      document
        .querySelectorAll("[data-pick]")
        .forEach((x) => selected.add(Number(x.dataset.pick)));
      break;
    case "clear":
      selected.clear();
      break;
    case "move":
      return modal(
        "Move " + picked.length + " books",
        select("group", "Group", groupNames(), "Unassigned"),
        (d) => {
          picked.forEach((x) => (x.group = d.group));
          selected.clear();
        },
        "Move",
      );
    case "on":
    case "off":
      picked.forEach((x) => (x.on = action === "on"));
      selected.clear();
      break;
    case "checked":
      return review(picked, "selected");
    case "review":
      return review(scope(), "bulk");
    case "singleReview":
      return review([current()], "single");
    case "remove":
      jobs.splice(i, 1)[0].b.state = "Ready";
      break;
    case "open":
    case "files":
    case "folder":
      return openFiles(action);
    case "save":
      if (room) return saveLibrary(true);
      try {
        localStorage.setItem(
          "project-" + design,
          JSON.stringify({
            books,
            groups,
            root,
            library,
            existing: [...existing],
          }),
        );
        notify("Library saved in this browser");
      } catch {
        notify("Project exceeds browser storage");
      }
      return;
    case "restore": {
      const data = JSON.parse(localStorage.getItem("project-" + design));
      if (!data) return notify("Save a library first");
      books = data.books;
      groups = data.groups;
      library = data.library;
      root = data.root;
      existing = new Set(data.existing);
      for (const x of books) if (x.state === "Queued") x.state = "Ready";
      jobs = [];
      selected.clear();
      group = "All books";
      query = "";
      filter = "All statuses";
      page = 0;
      break;
    }
  }
  if (
    room &&
    activeId &&
    ["on", "off", "up", "down", "format"].includes(action)
  )
    saveLibrary();
  render();
  window.scrollTo(0, 0);
};
if (!room) render();
