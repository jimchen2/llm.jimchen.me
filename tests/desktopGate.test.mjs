import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RANDOM_MODE_HEADER,
  allowsRandomMode,
  isComputerDevice,
  randomModeHeaders,
} from '../lib/desktopGate.js';

const DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

function request(headers) {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  return { headers: { get: (name) => map.get(String(name).toLowerCase()) ?? null } };
}

// Device gate disabled: random mode is available on every device, so the
// cursor/pointer detection reports "every device is a computer" and the server
// half accepts every request. The original expectations, kept for a re-enable,
// are in lib/desktopGate.js (commented out):
//   - mobile User-Agents were recognised as phones;
//   - isComputerDevice() was false outside a browser and on coarse pointers;
//   - allowsRandomMode() needed the x-random-mode-unlocked header and a
//     non-mobile User-Agent.
test('every device counts as a computer while the device gate is disabled', () => {
  assert.equal(isComputerDevice(), true);
});

test('random-mode writes are allowed from every client while the gate is off', () => {
  assert.equal(allowsRandomMode(request({ 'user-agent': DESKTOP_UA, [RANDOM_MODE_HEADER]: '1' })), true);
  assert.equal(allowsRandomMode(request({ 'user-agent': DESKTOP_UA })), true);
  assert.equal(allowsRandomMode(request({})), true);
  assert.equal(allowsRandomMode(null), true);
});

test('random-mode headers are still only added for random mode on a computer', () => {
  // The client keeps sending the header exactly as before, so restoring the
  // server check needs no change on the sending side.
  assert.deepEqual(randomModeHeaders('random', true), { [RANDOM_MODE_HEADER]: '1' });
  assert.deepEqual(randomModeHeaders('random', false), {});
  assert.deepEqual(randomModeHeaders('default', true), {});
});
