// lib/desktopGate.js
//
// Random mode used to be gated to computers: its conversations were listed and
// opened on every device, but phones and tablets — including ones requesting
// the browser "desktop site" — failed a pointer / hover ("cursor") check, so
// their random-mode chats rendered read-only and the API refused writes that
// did not come from a computer.
//
// That gate is currently DISABLED: random mode is fully available on every
// device, phones included. The original detection code is kept below, commented
// out, because it might be needed again later. The exported helpers keep their
// names, signatures and arguments so nothing else in the app has to change —
// they simply report "allowed everywhere" while the gate is off.
//
// To bring the gate back: uncomment the original block below, delete the
// always-unlocked replacements, then re-enable the matching checks marked
// "device gate (disabled)" in app/page.jsx, lib/modes.js and the API routes.
//
// The module is imported by client components and by API routes, so it must
// never touch `window`/`sessionStorage` at module scope.

// Sent by the client on requests that write to random mode, set only after the
// computer check passed. The server used it to reject random-mode writes from
// elsewhere. The client still sends it (and the server ignores it), so
// restoring the gate needs no change on the sending side.
export const RANDOM_MODE_HEADER = 'x-random-mode-unlocked';

/* ==================================================================== */
/* ORIGINAL CURSOR / POINTER DETECTION — COMMENTED OUT, KEPT FOR LATER  */
/* ==================================================================== */
/*
// Mobile/tablet User-Agents. Used by the server, which cannot inspect pointers.
const MOBILE_UA =
  /android|iphone|ipod|ipad|iemobile|windows phone|windows ce|blackberry|opera mini|mobile|tablet|kindle|silk|playbook/i;

export function isMobileUserAgent(userAgent = '') {
  return MOBILE_UA.test(String(userAgent));
}

// Browser-only: true when the device behaves like a computer — a hover-capable,
// fine-grained primary pointer and no mobile User-Agent. A phone in "desktop
// site" mode changes its UA but still reports `hover: none` / a coarse pointer,
// and a touch-screen laptop with a trackpad or mouse still counts as a computer.
// Random mode was read-only whenever this returned false.
export function isComputerDevice() {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  if (isMobileUserAgent(navigator.userAgent || '')) return false;
  if (navigator.userAgentData && navigator.userAgentData.mobile) return false;
  if (typeof window.matchMedia !== 'function') return false;
  if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
  return true;
}

// Server-half of the write gate, for Next.js route handlers: the request had to
// come from a non-mobile User-Agent and carry the header the client sets once
// isComputerDevice() has passed.
export function allowsRandomMode(request) {
  if (!request || !request.headers) return false;
  const userAgent = request.headers.get('user-agent') || '';
  if (isMobileUserAgent(userAgent)) return false;
  return request.headers.get(RANDOM_MODE_HEADER) === '1';
}
*/
/* ==================================================================== */
/* DISABLED GATE — random mode is available on every device             */
/* ==================================================================== */

// Every device counts as a computer while the gate is disabled, so random mode
// is writable on a phone or tablet too.
export function isComputerDevice() {
  return true;
}

// No User-Agent or header check while the gate is disabled: every random-mode
// request is allowed.
export function allowsRandomMode() {
  return true;
}

// Headers to add to requests that write to a random-mode conversation. Still
// attached as before, so restoring the gate needs no client change.
export function randomModeHeaders(mode, allowed) {
  return mode === 'random' && allowed ? { [RANDOM_MODE_HEADER]: '1' } : {};
}
