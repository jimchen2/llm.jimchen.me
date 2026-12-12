// ==UserScript==
// @name         Annoying Websites
// @namespace    http://tampermonkey.net/
// @version      7.6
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

  const CHECK_MS = 10000;
  const MAX_ELAPSED_MS = CHECK_MS + 5000; // Allow timer delays without counting a long sleep.
  const dayFormatter = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit" });
  const startedAt = Date.now();
  let lastTick = active() ? startedAt : null;
  let lastSyncMinute = 0;
  let localDirty = false;
  // Saving locally must not clear pending reports. A minute can span midnight.
  const pendingDays = new Set();
  function active() {
    return document.visibilityState === "visible" && document.hasFocus();
  }
  function localDate(time) {
    const parts = dayFormatter.formatToParts(time);
    const p = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  function saveLocal() {
    if (!localDirty) return;
    try {
      localStorage.setItem(key, JSON.stringify(state));
      localDirty = false;
    } catch { /* storage may be disabled */ }
  }
  function sync(beacon = false) {
    for (const date of pendingDays) {
      const seconds = Math.floor(state.days[date][site]);
      if (!seconds) continue;
      const body = JSON.stringify({ installId: state.installId, date, site, seconds });
      // The route reads request.json(). Sending the string directly avoids a
      // cross-origin preflight, especially important during page exit.
      if (beacon && navigator.sendBeacon?.(API, body)) continue;
      fetch(API, { method: "POST", body, keepalive: true })
        .then(response => { if (!response.ok) pendingDays.add(date); })
        .catch(() => pendingDays.add(date));
    }
    pendingDays.clear();
  }
  function record(start, end) {
    const date = localDate(start);
    state.days[date] ||= {};
    state.days[date][site] = Number(state.days[date][site] || 0) + (end - start) / 1000;
    localDirty = true;
    pendingDays.add(date);
  }
  function tick() {
    const now = Date.now();
    // Count the interval that just ended, including the last fraction on blur.
    if (lastTick !== null && now > lastTick) {
      const end = Math.min(now, lastTick + MAX_ELAPSED_MS);
      // Central midnight falls on a UTC hour boundary, possibly mid-check.
      const hourStart = end - end % 3600000;
      if (lastTick < hourStart && hourStart < end) {
        record(lastTick, hourStart);
        record(hourStart, end);
      } else {
        record(lastTick, end);
      }
    }
    lastTick = active() ? now : null;
  }
  function checkpoint(leaving = false) {
    tick();
    saveLocal();
    // Sync after the latest sample, not on a competing timer at the minute mark.
    const minute = Math.floor((Date.now() - startedAt) / 60000);
    if (leaving || minute !== lastSyncMinute) {
      lastSyncMinute = minute;
      sync(leaving);
    }
  }
  function makeId() {
    return (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
  }
  window.addEventListener("focus", tick);
  window.addEventListener("blur", tick);
  document.addEventListener("visibilitychange", tick);
  window.addEventListener("pagehide", () => checkpoint(true));
  setInterval(checkpoint, CHECK_MS);
})();
