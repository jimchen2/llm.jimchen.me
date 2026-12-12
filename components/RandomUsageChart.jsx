"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { buildUsageBuckets, USAGE_TIME_ZONE_LABEL } from "../lib/randomUsage";

const ranges = {
  day: [14, 30, 90],
  week: [12, 26, 52],
  month: [6, 12, 24],
};

// bucket.date is already a calendar date in the usage time zone (see
// lib/randomUsage.js), so it is formatted at UTC midnight purely to keep the
// label on that same date rather than shifting it into another zone.
function formatDate(date, period) {
  const value = new Date(`${date}T00:00:00Z`);
  return new Intl.DateTimeFormat(undefined, {
    timeZone: "UTC", month: "short", ...(period === "month" ? { year: "2-digit" } : { day: "numeric" }),
  }).format(value);
}

export default function RandomUsageChart({ token, refreshKey }) {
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
    fetch('/api/archive/usage', { headers: { 'x-db-token': token }, signal: controller.signal })
      .then((response) => {
        if (!response.ok) throw new Error('Failed to load usage');
        return response.json();
      })
      .then((data) => setDays(Array.isArray(data.days) ? data.days : []))
      .catch((err) => { if (err.name !== 'AbortError') setError(true); });
    return () => controller.abort();
  }, [token, refreshKey, retry]);

  const buckets = useMemo(() => buildUsageBuckets(days || [], period, length), [days, period, length]);
  const max = Math.max(1, ...buckets.map((bucket) => bucket.count));
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);

  // Start at the most recent dates when the chart is wider than the pane.
  useEffect(() => {
    if (plotRef.current) plotRef.current.scrollLeft = plotRef.current.scrollWidth;
  }, [days, period, length]);

  if (!token) return null;
  return (
    <section className="usage-chart" aria-labelledby="usage-title">
      <div className="usage-chart-heading">
        <div>
          <h2 id="usage-title">Random mode usage</h2>
          <p>Stored user and assistant messages · {USAGE_TIME_ZONE_LABEL}</p>
        </div>
        <div className="usage-total"><strong>{total}</strong><span>messages</span></div>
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
      {error ? <p className="usage-status" role="alert">Could not load usage. <button type="button" onClick={() => setRetry((n) => n + 1)}>Try again</button></p>
        : !days ? <p className="usage-status">Loading usage…</p>
        : <>
          <div className="usage-plot-scroll" ref={plotRef} tabIndex={0} aria-label="Scrollable usage chart">
            <div className="usage-plot" role="img" aria-label={`${total} messages across the last ${length} ${period}s. Exact counts are listed below.`}>
              {buckets.map((bucket) => <div className="usage-column" key={bucket.date} title={`${period === 'week' ? 'Week of ' : ''}${bucket.date}: ${bucket.count} messages`}>
                <span className="usage-value">{bucket.count}</span>
                <div className="usage-bar-track"><div className="usage-bar" style={{ height: `${bucket.count / max * 100}%` }} /></div>
                <span className="usage-label">{formatDate(bucket.date, period)}</span>
              </div>)}
            </div>
          </div>
          {total === 0 && <p className="usage-status">No messages in this period.</p>}
          <details className="usage-details"><summary>View exact counts</summary>
            <table><caption>Random mode messages by {period} ({USAGE_TIME_ZONE_LABEL}{period === 'week' ? ', weeks start Monday' : ''})</caption>
              <thead><tr><th scope="col">{period === 'week' ? 'Week starting' : 'Date'}</th><th scope="col">Messages</th></tr></thead>
              <tbody>{buckets.map((bucket) => <tr key={bucket.date}><td>{bucket.date}</td><td>{bucket.count}</td></tr>)}</tbody>
            </table>
          </details>
          <p className="usage-footnote">Scroll the chart horizontally for earlier dates. Includes active and archived chats. Branched history counts once at its original message time; deleted messages and chats are not counted.{period === 'week' ? ' Weeks start Monday.' : ''}</p>
        </>}
    </section>
  );
}
