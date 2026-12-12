"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { buildUsageBuckets } from "../lib/randomUsage";

const ranges = {
  day: [14, 30, 90],
  week: [12, 26, 52],
  month: [6, 12, 24],
};

function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `${hours} hr ${remainder} min` : `${hours} hr`;
}

// bucket.date is already a calendar date in the usage time zone (see
// lib/randomUsage.js), so it is formatted at UTC midnight purely to keep the
// label on that same date rather than shifting it into another zone.
function formatDate(date, period) {
  const value = new Date(`${date}T00:00:00Z`);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC", month: "short", ...(period === "month" ? { year: "2-digit" } : { day: "numeric" }),
  }).format(value);
}

export default function SiteUsage({ token }) {
  const [days, setDays] = useState(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [period, setPeriod] = useState("day");
  const [length, setLength] = useState(14);
  const plotRef = useRef(null);

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setDays(null);
    setError(false);
    fetch('/api/site-usage', { headers: { 'x-db-token': token }, signal: controller.signal })
      .then((response) => { if (!response.ok) throw new Error('Could not load'); return response.json(); })
      .then((data) => setDays(Array.isArray(data.days) ? data.days : []))
      .catch((err) => { if (err.name !== 'AbortError') setError(true); });
    return () => controller.abort();
  }, [token, retry]);

  // The same buckets as the random-mode chart, built once per series so the
  // boundaries match; the total is the two sites added together.
  const buckets = useMemo(() => {
    const rows = days || [];
    const huaren = buildUsageBuckets(rows.map((d) => ({ date: d.date, count: d.huaren })), period, length);
    const zombsroyale = buildUsageBuckets(rows.map((d) => ({ date: d.date, count: d.zombsroyale })), period, length);
    return huaren.map((bucket, i) => ({
      date: bucket.date,
      huaren: bucket.count,
      zombsroyale: zombsroyale[i].count,
      total: bucket.count + zombsroyale[i].count,
    }));
  }, [days, period, length]);

  const max = Math.max(1, ...buckets.map((bucket) => bucket.total));
  const total = buckets.reduce((sum, bucket) => sum + bucket.total, 0);

  // Start at the most recent dates when the chart is wider than the pane.
  useEffect(() => {
    if (plotRef.current) plotRef.current.scrollLeft = plotRef.current.scrollWidth;
  }, [days, period, length]);

  if (!token) return null;
  return (
    <section className="usage-chart usage-chart-grouped" aria-labelledby="site-usage-title">
      <div className="usage-chart-heading">
        <div>
          <h2 id="site-usage-title">Annoying site time</h2>
          <p>Time while the tab is visible and focused · US Central calendar day</p>
        </div>
        <div className="usage-total"><strong>{formatDuration(total)}</strong><span>total time</span></div>
      </div>
      <div className="usage-controls">
        <label>Group by
          <select value={period} onChange={(event) => {
            const next = event.target.value;
            setPeriod(next);
            setLength(ranges[next][0]);
          }}>
            <option value="day">Day</option><option value="week">Week</option><option value="month">Month</option>
          </select>
        </label>
        <label>Show last
          <select value={length} onChange={(event) => setLength(Number(event.target.value))}>
            {ranges[period].map((value) => <option key={value} value={value}>{value} {period === 'day' ? 'days' : period === 'week' ? 'weeks' : 'months'}</option>)}
          </select>
        </label>
      </div>
      {error ? <p className="usage-status" role="alert">Could not load site time. <button type="button" onClick={() => setRetry((n) => n + 1)}>Try again</button></p>
        : !days ? <p className="usage-status">Loading site time…</p>
        : days.length === 0 ? <p className="usage-status">No tracked time yet. The userscript syncs active time here.</p>
        : <>
          <div className="usage-legend" aria-hidden="true">
            <span><i className="swatch usage-bar-huaren" />Huaren</span>
            <span><i className="swatch usage-bar-zombsroyale" />ZombsRoyale</span>
            <span><i className="swatch usage-bar-total" />Total</span>
          </div>
          <div className="usage-plot-scroll" ref={plotRef} tabIndex={0} aria-label="Scrollable site time chart">
            <div className="usage-plot" role="img" aria-label={`${formatDuration(total)} total across the last ${length} ${period}s. Exact counts are listed below.`}>
              {buckets.map((bucket) => <div className="usage-column" key={bucket.date} title={`${period === 'week' ? 'Week of ' : ''}${bucket.date}: ${formatDuration(bucket.total)} total (${formatDuration(bucket.huaren)} Huaren, ${formatDuration(bucket.zombsroyale)} ZombsRoyale)`}>
                <span className="usage-value">{formatDuration(bucket.total)}</span>
                <div className="usage-bar-track"><div className="usage-bar-group">
                  <div className="usage-bar usage-bar-huaren" style={{ height: `${bucket.huaren / max * 100}%` }} />
                  <div className="usage-bar usage-bar-zombsroyale" style={{ height: `${bucket.zombsroyale / max * 100}%` }} />
                  <div className="usage-bar usage-bar-total" style={{ height: `${bucket.total / max * 100}%` }} />
                </div></div>
                <span className="usage-label">{formatDate(bucket.date, period)}</span>
              </div>)}
            </div>
          </div>
          {total === 0 && <p className="usage-status">No tracked time in this period.</p>}
          <details className="usage-details"><summary>View exact counts</summary>
            <table><caption>Site time by {period} (US Central Time{period === 'week' ? ', weeks start Monday' : ''})</caption>
              <thead><tr><th scope="col">{period === 'week' ? 'Week starting' : 'Date'}</th><th scope="col">Huaren</th><th scope="col">ZombsRoyale</th><th scope="col">Total</th></tr></thead>
              <tbody>{buckets.map((bucket) => <tr key={bucket.date}><td>{bucket.date}</td><td>{formatDuration(bucket.huaren)}</td><td>{formatDuration(bucket.zombsroyale)}</td><td>{formatDuration(bucket.total)}</td></tr>)}</tbody>
            </table>
          </details>
          <p className="usage-footnote">Scroll the chart horizontally for earlier dates. Stored locally by the userscript and periodically sent to this site for the archive report. Only focused, visible time is counted.{period === 'week' ? ' Weeks start Monday.' : ''}</p>
        </>}
    </section>
  );
}
