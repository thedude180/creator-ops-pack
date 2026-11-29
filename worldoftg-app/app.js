"use strict";

/* World of TG companion — renders its own UI from data.json
   (produced by aggregator/aggregate.py). v2: posts open in an
   in-app reader fed by content.json (sanitized post bodies), and
   blog rows open an in-app blog screen — browsing never leaves
   the app. "Open original" links remain for the real sites. */

const DATA_URL = "./data.json";
const CONTENT_URL = "./content.json";
const state = { data: null, tab: "fresh", query: "", content: null, contentPromise: null };

const postById = new Map();   // id -> {id, blogName, blogUrl, category, title, url, publishedISO, thumbnailUrl}
const blogByUrl = new Map();  // url -> blog object from data.json

/* navigation: screen stack with scroll restore */
const nav = { screen: "main", stack: [] };

/* ---------------- age gate ---------------- */
(function gate() {
  const el = document.getElementById("ageGate");
  let ok = false;
  try { ok = localStorage.getItem("wtg_age_ok") === "1"; } catch (e) { ok = false; }
  if (ok) { el.hidden = true; return; }
  el.hidden = false;
  document.getElementById("gateYes").addEventListener("click", () => {
    try { localStorage.setItem("wtg_age_ok", "1"); } catch (e) {}
    el.hidden = true;
  });
  document.getElementById("gateNo").addEventListener("click", () => {
    document.body.innerHTML =
      '<p style="padding:40px 24px;text-align:center;color:#9a9a9a;font-family:sans-serif">' +
      "You must be 18 or older to use this app.</p>";
  });
})();

/* ---------------- helpers ---------------- */
function relTime(iso) {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 3600) return Math.max(1, Math.floor(s / 60)) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  if (s < 86400 * 30) return Math.floor(s / 86400) + "d ago";
  if (s < 86400 * 365) return Math.floor(s / (86400 * 30)) + "mo ago";
  return Math.floor(s / (86400 * 365)) + "y ago";
}

function fullDate(iso) {
  if (!iso) return "";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  return new Date(t).toLocaleDateString(undefined,
    { year: "numeric", month: "long", day: "numeric" });
}

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function initials(name) {
  const words = String(name || "?").replace(/[^A-Za-z0-9 ]/g, " ").trim().split(/\s+/);
  return ((words[0] || "?")[0] + ((words[1] || "")[0] || "")).toUpperCase();
}

function thumbHtml(url, name) {
  if (url) {
    return '<img class="thumb" loading="lazy" alt="" src="' + esc(url) + '"' +
      ' onerror="this.outerHTML=\'<div class=&quot;thumb-placeholder&quot;>' +
      esc(initials(name)) + '</div>\'">';
  }
  return '<div class="thumb-placeholder">' + esc(initials(name)) + "</div>";
}

function matches(q, fields) {
  if (!q) return true;
  const hay = fields.join(" ").toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

/* ---------------- data indexing ---------------- */
function indexData() {
  postById.clear();
  blogByUrl.clear();
  if (!state.data) return;
  for (const b of state.data.blogs || []) {
    blogByUrl.set(b.url, b);
    for (const p of b.posts || []) {
      if (!postById.has(p.id)) {
        postById.set(p.id, {
          id: p.id, blogName: b.name, blogUrl: b.url, category: b.category,
          title: p.title, url: p.url, publishedISO: p.publishedISO,
          thumbnailUrl: p.thumbnailUrl
        });
      }
    }
  }
  for (const p of state.data.fresh || []) {
    postById.set(p.id, {
      id: p.id, blogName: p.blogName, blogUrl: null, category: p.category,
      title: p.title, url: p.url, publishedISO: p.publishedISO,
      thumbnailUrl: p.thumbnailUrl
    });
  }
}

/* ---------------- screens ---------------- */
function showScreen(name) {
  const main = name === "main";
  document.querySelector(".searchbar").style.display = main ? "" : "none";
  document.querySelector(".tabs").style.display = main ? "" : "none";
  document.getElementById("viewFresh").hidden = !main || state.tab !== "fresh";
  document.getElementById("viewBlogs").hidden = !main || state.tab !== "blogs";
  document.getElementById("viewBlog").hidden = name !== "blog";
  document.getElementById("viewReader").hidden = name !== "reader";
  document.querySelector(".foot").style.display = main ? "" : "none";
}

function pushScreen(name) {
  nav.stack.push({ screen: nav.screen, y: window.scrollY });
  nav.screen = name;
  showScreen(name);
  window.scrollTo(0, 0);
}

function goBack() {
  const prev = nav.stack.pop();
  if (!prev) { nav.screen = "main"; showScreen("main"); return; }
  nav.screen = prev.screen;
  showScreen(prev.screen);
  requestAnimationFrame(() => window.scrollTo(0, prev.y));
}

function backBar(label) {
  return '<div class="backbar"><button class="back-btn" data-action="back">' +
    "&#8249; " + esc(label || "Back") + "</button></div>";
}

/* ---------------- list rendering ---------------- */
function postRow(p) {
  return '<div class="row" data-post-id="' + esc(p.id) + '">' +
    thumbHtml(p.thumbnailUrl, p.blogName) +
    '<div class="row-main">' +
      '<div class="row-blog">' + esc(p.blogName) + "</div>" +
      '<div class="row-title">' + esc(p.title) + "</div>" +
      '<div class="row-meta">' + esc(relTime(p.publishedISO)) +
        (p.category ? " &middot; " + esc(p.category) : "") + "</div>" +
    "</div></div>";
}

function renderFresh() {
  const view = document.getElementById("viewFresh");
  const posts = (state.data.fresh || []).filter((p) =>
    matches(state.query, [p.blogName, p.title, p.category]));
  if (!posts.length) {
    view.innerHTML = '<div class="empty">No posts match.</div>';
    return;
  }
  view.innerHTML = posts.map(postRow).join("");
}

function renderBlogs() {
  const view = document.getElementById("viewBlogs");
  const blogs = (state.data.blogs || []).filter((b) =>
    matches(state.query, [b.name, b.category, b.latestPostTitle || ""]));
  if (!blogs.length) {
    view.innerHTML = '<div class="empty">No blogs match.</div>';
    return;
  }
  const byCat = new Map();
  for (const b of blogs) {
    const cat = b.category || "Uncategorized";
    if (!byCat.has(cat)) byCat.set(cat, []);
    byCat.get(cat).push(b);
  }
  let html = "";
  for (const [cat, list] of byCat) {
    html += '<div class="cat-head">' + esc(cat) +
      ' <span class="count">' + list.length + "</span></div>";
    // Comics-directory entries render cover-forward: big cover art,
    // title under it. Everything else renders as thumbnail rows.
    const comicsItems = list.filter((b) => b.comics || cat === "Comics");
    const rowItems = list.filter((b) => !(b.comics || cat === "Comics"));
    if (comicsItems.length) {
      html += '<div class="cover-grid">' + comicsItems.map((b) => {
        const cover = b.cover || b.thumb || b.thumbnailUrl;
        const img = cover
          ? '<img class="cover-img" loading="lazy" alt="" src="' + esc(cover) + '"' +
            ' onerror="this.outerHTML=\'<div class=&quot;cover-placeholder&quot;>' +
            esc(initials(b.name)) + '</div>\'">'
          : '<div class="cover-placeholder">' + esc(initials(b.name)) + "</div>";
        return '<div class="cover-card" data-blog-url="' + esc(b.url) + '">' +
          img + '<div class="cover-title">' + esc(b.name) + "</div></div>";
      }).join("") + "</div>";
    }
    html += rowItems.map((b) =>
      '<div class="row" data-blog-url="' + esc(b.url) + '">' +
        thumbHtml(b.thumbnailUrl, b.name) +
        '<div class="row-main">' +
          '<div class="row-blog">' + esc(b.name) +
            (b.stale ? '<span class="stale-tag">feed offline</span>' : "") + "</div>" +
          '<div class="row-title">' + esc(b.latestPostTitle || "No recent post listed") + "</div>" +
          '<div class="row-meta">' + esc(relTime(b.latestPostPublishedISO)) + "</div>" +
        "</div></div>"
    ).join("");
  }
  view.innerHTML = html;
}

function render() {
  if (!state.data) return;
  indexData();
  renderFresh();
  renderBlogs();
  const gen = state.data.generatedAt ? new Date(state.data.generatedAt) : null;
  document.getElementById("statusLine").textContent =
    state.data.blogCount + " blogs tracked \u00b7 " + state.data.feedsOk + " feeds live" +
    (gen ? " \u00b7 updated " + relTime(gen.toISOString()) : "");
}

/* ---------------- blog screen ---------------- */
function openBlog(url) {
  const blog = blogByUrl.get(url);
  if (!blog) return;
  const view = document.getElementById("viewBlog");
  let posts = (blog.posts || []).map((p) => postById.get(p.id)).filter(Boolean);
  const banner = blog.cover || blog.thumb || blog.thumbnailUrl;
  let html = backBar("Blogs");
  if (banner) {
    html += '<img class="blog-banner" alt="" src="' + esc(banner) + '"' +
      ' onerror="this.remove()">';
  }
  html +=
    '<div class="blog-head">' +
      '<div class="blog-name">' + esc(blog.name) +
        (blog.stale ? '<span class="stale-tag">feed offline</span>' : "") + "</div>" +
      (blog.category ? '<div class="row-meta">' + esc(blog.category) + "</div>" : "") +
      '<a class="visit-link" href="' + esc(blog.url) + '" target="_blank" rel="noopener">Source: ' +
        esc(blog.name) + " — visit the original site &#8599;</a>" +
    "</div>";
  if (blog.description) {
    html += '<div class="note">' + esc(blog.description) + "</div>";
  }
  if (posts.length) {
    html += '<div class="cat-head">Recent posts</div>' + posts.map(postRow).join("");
  } else {
    html += '<div class="empty">This source has no in-app feed — ' +
      "visit the original site to read it.</div>";
  }
  view.innerHTML = html;
  pushScreen("blog");
}

/* ---------------- reader ---------------- */
function getContent() {
  if (state.content) return Promise.resolve(state.content);
  if (!state.contentPromise) {
    state.contentPromise = fetch(CONTENT_URL + "?t=" + Date.now(), { cache: "no-store" })
      .then((res) => { if (!res.ok) throw new Error("HTTP " + res.status); return res.json(); })
      .then((json) => { state.content = (json && json.posts) || {}; return state.content; })
      .catch(() => null);
  }
  return state.contentPromise;
}

function readerShell(post, bodyHtml) {
  return backBar("Back") +
    '<article class="reader">' +
      '<div class="reader-blog">' + esc(post.blogName) + "</div>" +
      '<h1 class="reader-title">' + esc(post.title) + "</h1>" +
      '<div class="reader-date">' + esc(fullDate(post.publishedISO)) +
        (post.publishedISO ? " &middot; " + esc(relTime(post.publishedISO)) : "") + "</div>" +
      bodyHtml +
    "</article>";
}

async function openReader(id) {
  const post = postById.get(id);
  if (!post) return;
  const view = document.getElementById("viewReader");
  view.innerHTML = readerShell(post, '<div class="empty">Loading&hellip;</div>');
  pushScreen("reader");

  const posts = await getContent();
  if (nav.screen !== "reader") return; // user already backed out
  const body = posts ? posts[id] : null;

  let bodyHtml;
  if (body && body.html) {
    bodyHtml = '<div class="reader-body">' + body.html + "</div>";
    if (body.summary) {
      bodyHtml += '<div class="note">This blog\'s feed only shares a preview — ' +
        "open the original to read the rest.</div>";
    }
  } else {
    bodyHtml = '<div class="note">The full text of this post isn\'t available ' +
      "inside the app — open the original to read it.</div>";
  }
  bodyHtml += '<a class="open-original" href="' + esc(post.url) +
    '" target="_blank" rel="noopener">Source: ' + esc(post.blogName) +
    " — visit the original site &#8599;</a>";
  view.innerHTML = readerShell(post, bodyHtml);
}

/* ---------------- clicks (delegated) ---------------- */
document.addEventListener("click", (e) => {
  if (e.target.closest('[data-action="back"]')) { goBack(); return; }
  const postRowEl = e.target.closest("[data-post-id]");
  if (postRowEl) { openReader(postRowEl.getAttribute("data-post-id")); return; }
  const blogRowEl = e.target.closest("[data-blog-url]");
  if (blogRowEl) { openBlog(blogRowEl.getAttribute("data-blog-url")); }
});

/* ---------------- data loading ---------------- */
async function loadData(spin) {
  const btn = document.getElementById("refreshBtn");
  if (spin) btn.classList.add("spinning");
  try {
    const res = await fetch(DATA_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    state.data = await res.json();
    state.content = null;         // reader bodies refresh alongside the data
    state.contentPromise = null;
    render();
  } catch (e) {
    document.getElementById("statusLine").textContent =
      "Could not load data. Check your connection and tap refresh.";
  } finally {
    btn.classList.remove("spinning");
  }
}

/* ---------------- wiring ---------------- */
document.getElementById("tabFresh").addEventListener("click", () => setTab("fresh"));
document.getElementById("tabBlogs").addEventListener("click", () => setTab("blogs"));
function setTab(tab) {
  state.tab = tab;
  document.getElementById("tabFresh").classList.toggle("active", tab === "fresh");
  document.getElementById("tabBlogs").classList.toggle("active", tab === "blogs");
  if (nav.screen === "main") showScreen("main");
  window.scrollTo(0, 0);
}

document.getElementById("searchInput").addEventListener("input", (e) => {
  state.query = e.target.value.trim();
  if (nav.screen !== "main") { nav.stack = []; nav.screen = "main"; showScreen("main"); }
  render();
});

document.getElementById("refreshBtn").addEventListener("click", () => loadData(true));

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

loadData(false);
