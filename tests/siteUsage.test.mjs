import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const script = readFileSync(new URL('../public/annoying-website.user.js', import.meta.url), 'utf8');

function openPage(t, start = '2026-12-12T12:00:00Z') {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse(start) });
  const window = Object.assign(new EventTarget(), { confirm: () => true });
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible', hasFocus: () => true });
  const saves = [], posts = [], beacons = [];
  const navigator = { sendBeacon(_, body) { beacons.push(JSON.parse(body)); return true; } };
  runInNewContext(script, {
    window, document, navigator, Date, setInterval,
    location: { hostname: 'www.huaren.us' },
    crypto: { randomUUID: () => 'device' },
    localStorage: { getItem: () => null, setItem(_, data) { saves.push(JSON.parse(data).days); } },
    async fetch(_, { body }) { posts.push(JSON.parse(body)); return { ok: true }; },
  });
  function advance(seconds) {
    for (let i = 0; i < seconds; i++) t.mock.timers.tick(1000);
  }
  return { window, document, navigator, saves, posts, beacons, advance };
}

test('six ten-second activity checks and local saves report one full minute', t => {
  const { document, saves, posts, advance } = openPage(t);
  document.hasFocus = t.mock.fn(() => true);
  advance(59);
  assert.deepEqual(saves.map(days => days['2026-12-12']['huaren.us']), [10, 20, 30, 40, 50]);
  assert.equal(posts.length, 0);
  advance(1);
  assert.equal(document.hasFocus.mock.callCount(), 6);
  assert.deepEqual(posts, [{ installId: 'device', site: 'huaren.us', date: '2026-12-12', seconds: 60 }]);

  document.visibilityState = 'hidden';
  document.dispatchEvent(new Event('visibilitychange'));
  advance(60);
  assert.equal(saves.length, 6);
  assert.equal(posts.length, 1);
});

test('leaving before the first activity check still saves and reports a short visit', t => {
  const { window, saves, beacons, advance } = openPage(t);
  advance(3);
  assert.equal(saves.length, 0);
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(saves[0]['2026-12-12']['huaren.us'], 3);
  assert.equal(beacons[0].seconds, 3);
});

test('a long suspension credits at most 15 seconds', t => {
  const { window, beacons } = openPage(t);
  t.mock.timers.setTime(Date.now() + 120000);
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(beacons[0].seconds, 15);
});

test('leaving before a minute saves the final fraction and reports whole active seconds', t => {
  const { document, window, saves, posts, beacons, advance } = openPage(t);
  advance(30);
  t.mock.timers.tick(250);
  document.hasFocus = () => false;
  window.dispatchEvent(new Event('blur'));
  advance(4);
  window.dispatchEvent(new Event('pagehide'));
  assert.equal(saves.at(-1)['2026-12-12']['huaren.us'], 30.25);
  assert.deepEqual(beacons.map(report => report.seconds), [30]);
  assert.equal(posts.length, 0);
});

test('a check spanning Central midnight keeps both days and falls back if the beacon is refused', t => {
  const { window, navigator, posts, advance } = openPage(t, '2026-12-13T05:59:57Z');
  navigator.sendBeacon = () => false;
  advance(40);
  window.dispatchEvent(new Event('pagehide'));
  assert.deepEqual(posts.map(({ date, seconds }) => [date, seconds]), [['2026-12-12', 3], ['2026-12-13', 37]]);
});
