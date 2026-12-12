const demo = structuredClone({
  books,
  groups,
  root: "Example collection",
  library,
  existing: [...existing],
});
let activeId = "",
  recent = [],
  sourceQuery = "",
  sourceLimit = 40;
root = demo.root;
view = "home";
icons.home = "M2 11L12 3l10 8M5 9v12h5v-7h4v7h5V9";
const dbReady = new Promise((resolve, reject) => {
  const request = indexedDB.open("audioforge-room", 1);
  request.onupgradeneeded = () => {
    for (const name of ["cards", "projects"])
      request.result.createObjectStore(name);
  };
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function readStore(store, id) {
  const db = await dbReady;
  return new Promise((resolve, reject) => {
    const data = db.transaction(store).objectStore(store);
    const request = id ? data.get(id) : data.getAll();
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function commit(id, card, json) {
  const db = await dbReady;
  await new Promise((resolve, reject) => {
    const tx = db.transaction(["cards", "projects"], "readwrite");
    const cards = tx.objectStore("cards"),
      projects = tx.objectStore("projects");
    if (card) {
      cards.put(card, id);
      projects.put(json, id);
    } else {
      cards.delete(id);
      projects.delete(id);
    }
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
  recent = (await readStore("cards")).sort((a, b) => b.time - a.time);
  if (view === "home") render();
}
function remember(id) {
  try {
    localStorage.setItem("reading-last", id);
  } catch {}
}
function startLibrary(name) {
  originalFolder = name;
  activeId = crypto.randomUUID();
  groups = [];
  sourceQuery = "";
  sourceLimit = 40;
}
async function saveLibrary(show = false) {
  if (!activeId) activeId = crypto.randomUUID();
  const id = activeId;
  const card = {
    id,
    name: root,
    count: books.length,
    time: Date.now(),
    folder: books[0]?.folder ? sourceRoot() : "Sample data",
  };
  const data = JSON.stringify({
    version: 1,
    root,
    books,
    groups,
    library,
    existing: [...existing],
    source: card.folder,
  });
  try {
    await commit(id, card, data);
    if (activeId === id) remember(id);
    if (show) notify("Library saved on this device");
  } catch {
    notify("Could not save this library. Check browser storage.");
  }
}
let originalFolder = "";
function sourceRoot() {
  return originalFolder || root;
}
async function openSaved(id) {
  try {
    const snapshot = id
      ? JSON.parse(await readStore("projects", id))
      : structuredClone(demo);
    if (!snapshot?.books) throw Error();
    activeId = id;
    originalFolder = snapshot.source || "";
    ({ root, books, groups, library } = snapshot);
    existing = new Set(snapshot.existing);
    for (const b of books) if (b.state === "Queued") b.state = "Ready";
    for (const job of jobs)
      if (job.libraryId === id && job.b.id >= 0 && books[job.b.id]) {
        job.b = books[job.b.id];
        job.b.state = "Queued";
      }
    group = "All books";
    filter = "All statuses";
    page = 0;
    query = "";
    selected.clear();
    editing = null;
    sourceQuery = "";
    sourceLimit = 40;
    if (id) remember(id);
    view = "library";
    render();
    window.scrollTo(0, 0);
  } catch {
    view = "home";
    render();
    notify("Unable to open the saved library");
  }
}
function roomNavigation() {
  const nav = [
    ["home", "Home"],
    ["library", "Library"],
    ["book", "Single book"],
    ["queue", "Queue" + (jobs.length ? " · " + jobs.length : "")],
  ];
  return `<aside><div class="brand"><img src="librarian.png" alt="">Audioforge</div><nav>${nav.map(([key, label]) => button(key, label, key, view === key ? "active" : "")).join("")}</nav>
 <section class="sidenav">${
   view === "home"
     ? "<small>QUICK ACCESS</small>" +
       recent
         .slice(0, 5)
         .map((x) => button("resume:" + x.id, x.name, "folder"))
         .join("") +
       button("demo", "Example collection", "library")
     : `<div class="line"><small>BOOKSHELVES</small>${button("new", "+")}</div>${["All books", ...groupNames()].map((g) => button("group:" + g, g, "folder", view === "library" && g === group ? "active" : "")).join("")}${button("sources", "Source files", "list", view === "sources" ? "active" : "")}`
 }</section>
 <div class="end">${button("settings", "Settings", "settings")}</div></aside>`;
}
function homeView() {
  return `<div class="welcome"><div><small>LAABS AUDIOFORGE</small><h1>Reading Room</h1><p>Turn a folder of recordings into a book, or convert a whole library.</p><div class="line">${button("open", "Open library folder", "folder", "primary")}${button("single", "Create one book", "book")}</div></div><img src="librarian.png" alt="The Audioforge ape reading with headphones"></div>
 <div class="line savedHeading"><h2>Saved libraries</h2>${recent.length ? button("last", "Resume last library", "next") : ""}</div>
 ${recent.length ? recent.map((x) => `<div class="saved"><button class="openSaved" data-do="resume:${x.id}">${icon("folder")}<span><b>${escapeText(x.name)}</b><em>${escapeText(x.folder)} · ${x.count} books</em></span></button><time>${new Date(x.time).toLocaleDateString()}</time>${button("manage:" + x.id, "Manage")}</div>`).join("") : "<p>Open a library folder to save it here automatically. Your audio stays in its original folder.</p>"}
 <div class="saved sample"><button class="openSaved" data-do="demo"><span class="minis">${[0, 1, 2].map((i) => cover(demo.books[i])).join("")}</span><span><b>Example collection</b><em>Explore 528 sample audiobooks</em></span>${icon("next")}</button></div>`;
}
function sourceRows() {
  const rows = books.filter((b) =>
    [b.folder, b.title, ...b.files].some((v) =>
      v?.toLowerCase().includes(sourceQuery.toLowerCase()),
    ),
  );
  return (
    rows
      .slice(0, sourceLimit)
      .map(
        (b) =>
          `<details class="src"><summary>${icon(b.folder ? "folder" : "book")}<span>${escapeText(b.folder && b.folder !== sourceRoot() ? b.folder : b.title)}</span><em>${b.files.length} files · ${escapeText(b.chapter)}</em></summary><div>${button("edit:" + b.id, "Edit " + b.title, "edit")}<ol>${b.files.map((f) => "<li>" + escapeText(f) + "</li>").join("")}</ol></div></details>`,
      )
      .join("") +
    (rows.length > sourceLimit ? button("more", "Show more") : "") +
    (rows.length ? "" : "<p>No matching files.</p>")
  );
}
function sourcesView() {
  return `<header><div><small>${escapeText(sourceRoot())}</small><h1>Source files</h1></div>${button("library", "Back to library", "library")}</header><div class="search">${icon("search")}<input id="sourceSearch" aria-label="Search source files" placeholder="Search folders, titles or file names" value="${escapeText(sourceQuery)}"></div><section id="sources">${sourceRows()}</section>`;
}
document.addEventListener("input", (e) => {
  if (e.target.id === "sourceSearch") {
    sourceQuery = e.target.value;
    sourceLimit = 40;
    $("#sources").innerHTML = sourceRows();
  }
});
function manage(id) {
  const card = recent.find((c) => c.id === id);
  modal(
    "Manage library",
    field("name", "Library name", card.name) +
      button("forget:" + id, "Remove from saved libraries"),
    async (d) => {
      const name = d.name.trim() || card.name;
      try {
        const data = JSON.parse(await readStore("projects", id));
        data.root = name;
        await commit(id, { ...card, name }, JSON.stringify(data));
        if (activeId === id) root = name;
      } catch {
        notify("Rename failed");
      }
    },
  );
}
function roomAction(action, arg) {
  switch (action) {
    case "home":
      view = "home";
      break;
    case "library":
      if (view === "home" && !activeId && recent.length) {
        openSaved(lastId());
        return true;
      }
      return false;
    case "demo":
    case "resume":
      openSaved(arg);
      return true;
    case "last":
      openSaved(lastId());
      return true;
    case "manage":
      manage(arg);
      return true;
    case "forget":
      modal(
        "Remove saved library?",
        "<p>This removes the saved settings and edits from this device. Source files stay in place.</p>",
        async () => {
          try {
            await commit(arg);
            if (activeId === arg) {
              activeId = "";
              originalFolder = "";
              const fresh = structuredClone(demo);
              books = fresh.books;
              groups = fresh.groups;
              library = {};
              root = fresh.root;
              existing = new Set(fresh.existing);
              selected.clear();
              group = "All books";
              editing = null;
              query = "";
              filter = "All statuses";
              page = 0;
              render();
            }
          } catch {
            notify("Could not remove this library");
          }
        },
        "Remove",
      );
      return true;
    case "single":
      modal(
        "Create one book",
        '<p>Combine the selected audio in one audiobook.</p><div class="line">' +
          button("folder", "Choose folder", "folder", "primary") +
          button("files", "Choose files", "plus") +
          "</div>",
      );
      return true;
    case "files":
    case "folder":
      panel.close();
      return false;
    case "sources":
      view = "sources";
      break;
    case "more":
      sourceLimit += 40;
      $("#sources").innerHTML = sourceRows();
      return true;
    default:
      return false;
  }
  render();
  window.scrollTo(0, 0);
  return true;
}
function lastId() {
  let id;
  try {
    id = localStorage.getItem("reading-last");
  } catch {}
  return recent.find((x) => x.id === id)?.id || recent[0]?.id;
}
async function boot() {
  try {
    recent = (await readStore("cards")).sort((a, b) => b.time - a.time);
    const previous = localStorage.getItem("project-fieldguide");
    if (previous && !recent.length && !localStorage.getItem("room-migrated")) {
      const data = JSON.parse(previous),
        id = crypto.randomUUID();
      await commit(
        id,
        {
          id,
          name: data.root,
          count: data.books.length,
          time: Date.now(),
          folder: data.root,
        },
        previous,
      );
      localStorage.setItem("room-migrated", "1");
    }
    if (prefs.resume && recent.length) return openSaved(lastId());
  } catch {
    notify("Saved libraries unavailable in this browser");
  }
  render();
}
boot();
