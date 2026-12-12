// ==UserScript==
// @name         Annoying Websites
// @namespace    http://tampermonkey.net/
// @version      7.5
// @license      Unlicense
// @description  Ask before opening selected websites and track active time
// @author       Jim Chen
// @downloadURL  https://raw.githubusercontent.com/jimchen2/llm.jimchen.me/master/public/annoying-website.user.js
// @match        *://*.huaren.us/*
// @match        *://*.zombsroyale.io/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
  "use strict";

  const hostname = location.hostname.toLowerCase();
  const site = hostname.endsWith("huaren.us") ? "huaren.us" : "zombsroyale.io";
  const API = "https://llm.jimchen.me/api/site-usage";
  const key = "annoying-site-usage-v1";
  let state;
  try {
    state = JSON.parse(localStorage.getItem(key) || "{}");
  } catch {
    state = {};
  }
  if (!state.installId) state.installId = makeId();
  state.days ||= {};

  // Two explicit choices: first acknowledge the warning, then choose whether
  // to continue. Declining either one blocks the site and redirects away.
  if (!window.confirm(`Pause before opening ${site}. Because it contains extremist contents. Continue?`)) {
    try { document.body.innerHTML = "<h1>Blocked</h1>"; } catch {}
    try { window.close(); } catch {}
    window.location.replace("about:blank");
    return;
  }
  if (!window.confirm(`One more check: are you sure you want to proceed to ${site}?`)) {
    try { document.body.innerHTML = "<h1>Blocked</h1>"; } catch {}
    try { window.close(); } catch {}
    window.location.replace("about:blank");
    return;
  }

  let lastTick = Date.now();
  let dirty = false;
  function active() {
    return document.visibilityState === "visible" && document.hasFocus();
  }
  function localDate() {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
    const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  function persistAndSync(beacon = false) {
    if (dirty) {
      try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* storage may be disabled */ }
      dirty = false;
    }
    const date = localDate();
    const seconds = Math.floor(Number(state.days[date]?.[site] || 0));
    if (!seconds) return;
    const body = JSON.stringify({ installId: state.installId, date, site, seconds });
    if (beacon && navigator.sendBeacon) {
      navigator.sendBeacon(API, new Blob([body], { type: "application/json" }));
    } else {
      fetch(API, { method: "POST", headers: { "Content-Type": "application/json" }, body, keepalive: true }).catch(() => {});
    }
  }
  function tick() {
    const now = Date.now();
    if (active()) {
      const elapsed = Math.max(0, Math.min(5, (now - lastTick) / 1000));
      const date = localDate();
      state.days[date] ||= {};
      state.days[date][site] = Number(state.days[date][site] || 0) + elapsed;
      dirty = true;
    }
    lastTick = now;
    if (dirty) {
      try { localStorage.setItem(key, JSON.stringify(state)); } catch { /* storage may be disabled */ }
    }
  }
  function makeId() {
    return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  }
  window.addEventListener("focus", () => { lastTick = Date.now(); });
  window.addEventListener("blur", tick);
  document.addEventListener("visibilitychange", tick);
  window.addEventListener("pagehide", () => { tick(); persistAndSync(true); });
  setInterval(tick, 1000);
  setInterval(() => { if (dirty) persistAndSync(); }, 15000);
})();
