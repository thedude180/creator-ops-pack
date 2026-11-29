"use strict";

/* World of TG companion — renders its own UI from data.json
   (produced by aggregator/aggregate.py). No site content is framed
   or mirrored: rows link out to the original blogs. */

const DATA_URL = "./data.json";
const state = { data: null, tab: "fresh", query: "" };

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

/* ---------------- rendering ---------------- */
function renderFresh() {
  const view = document.getElementById("viewFresh");
  const posts = (state.data.fresh || []).filter((p) =>
    matches(state.query, [p.blogName, p.title, p.category]));
  if (!posts.length) {
    view.innerHTML = '<div class="empty">No posts match.</div>';
    return;
  }
  view.innerHTML = posts.map((p) =>
    '<div class="row" data-url="' + esc(p.url) + '">' +
      thumbHtml(p.thumbnailUrl, p.blogName) +
      '<div class="row-main">' +
        '<div class="row-blog">' + esc(p.blogName) + "</div>" +
        '<div class="row-title">' + esc(p.title) + "</div>" +
        '<div class="row-meta">' + esc(relTime(p.publishedISO)) +
          (p.category ? " &middot; " + esc(p.category) : "") + "</div>" +
      "</div></div>"
  ).join("");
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
    html += list.map((b) =>
      '<div class="row" data-url="' + esc(b.url) + '">' +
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
  renderFresh();
  renderBlogs();
  const gen = state.data.generatedAt ? new Date(state.data.generatedAt) : null;
  document.getElementById("statusLine").textContent =
    state.data.blogCount + " blogs tracked \u00b7 " + state.data.feedsOk + " feeds live" +
    (gen ? " \u00b7 updated " + relTime(gen.toISOString()) : "");
  bindRows();
}

function bindRows() {
  document.querySelectorAll(".row[data-url]").forEach((row) => {
    row.addEventListener("click", () => {
      window.open(row.getAttribute("data-url"), "_blank", "noopener");
    });
  });
}

/* ---------------- data loading ---------------- */
async function loadData(spin) {
  const btn = document.getElementById("refreshBtn");
  if (spin) btn.classList.add("spinning");
  try {
    const res = await fetch(DATA_URL + "?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    state.data = await res.json();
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
  document.getElementById("viewFresh").hidden = tab !== "fresh";
  document.getElementById("viewBlogs").hidden = tab !== "blogs";
  window.scrollTo(0, 0);
}

document.getElementById("searchInput").addEventListener("input", (e) => {
  state.query = e.target.value.trim();
  render();
});

document.getElementById("refreshBtn").addEventListener("click", () => loadData(true));

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

loadData(false);
