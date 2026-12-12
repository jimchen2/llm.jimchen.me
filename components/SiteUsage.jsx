"use client";

import { useEffect, useState } from "react";

function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours} hr ${remainder} min` : `${hours} hr`;
}

export default function SiteUsage({ token }) {
  const [days, setDays] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    fetch('/api/site-usage', { headers: { 'x-db-token': token }, signal: controller.signal })
      .then((response) => { if (!response.ok) throw new Error('Could not load'); return response.json(); })
      .then((data) => setDays(Array.isArray(data.days) ? data.days : []))
      .catch((error) => { if (error.name !== 'AbortError') setFailed(true); });
    return () => controller.abort();
  }, [token]);

  return <section className="usage-chart" aria-labelledby="site-usage-title">
    <div className="usage-chart-heading"><div><h2 id="site-usage-title">Annoying site time</h2>
      <p>Time while the tab is visible and focused · US Central calendar day</p></div></div>
    {!days && !failed ? <p className="usage-status">Loading site time…</p> : failed ? <p className="usage-status">Could not load site time.</p> : days.length === 0 ? <p className="usage-status">No tracked time yet. The userscript syncs active time here.</p> :
      <div className="table-responsive"><table className="table table-sm table-dark align-middle mb-2">
        <thead><tr><th>Date</th><th>Huaren</th><th>ZombsRoyale</th><th>Total</th></tr></thead>
        <tbody>{[...days].reverse().map((day) => <tr key={day.date}><td>{day.date}</td><td>{formatDuration(day.huaren)}</td><td>{formatDuration(day.zombsroyale)}</td><td>{formatDuration(day.huaren + day.zombsroyale)}</td></tr>)}</tbody>
      </table></div>}
    <p className="usage-footnote">Stored locally by the userscript and periodically sent to this site for the archive report. Only focused, visible time is counted.</p>
  </section>;
}
