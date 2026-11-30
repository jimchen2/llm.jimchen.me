// lib/desktopGate.js
//
// Random mode is available on every device: phones and tablets can read AND
// write it exactly like a computer. The old computer-only write gate is
// disabled for now — the cursor/pointer detection and the server-side check
// are commented out below (kept so the gate can be restored later), and the
// gate functions allow every device.
//
// The gate was an honest UI gate, not a security boundary: a hand-written HTTP
// request can always fake a header. It existed so random mode was never
// written to accidentally from a phone.
//
// The module is imported by client components and by API routes, so it must
// never touch `window`/`sessionStorage` at module scope.

// Sent by the client on requests that write to random mode. The server check
// that used to require it is commented out below; the header is still sent so
// re-enabling the gate needs no client change.
export const RANDOM_MODE_HEADER = 'x-random-mode-unlocked';

// Mobile/tablet User-Agents. Used by the (currently commented out) server
// check, which cannot inspect pointers.
const MOBILE_UA =
  /android|iphone|ipod|ipad|iemobile|windows phone|windows ce|blackberry|opera mini|mobile|tablet|kindle|silk|playbook/i;

export function isMobileUserAgent(userAgent = '') {
  return MOBILE_UA.test(String(userAgent));
}

// Was: true only when the device behaves like a computer — a hover-capable,
// fine-grained primary pointer and no mobile User-Agent. Random mode is now
// available on phones too, so every device counts as a computer. The original
// cursor detection is commented out below, ready to be restored later.
export function isComputerDevice() {
  // Gate disabled: random mode is available on every device, phones included.
  return true;

  // --- Original cursor/pointer detection, kept for later use ---
  // if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  // if (isMobileUserAgent(navigator.userAgent || '')) return false;
  // if (navigator.userAgentData && navigator.userAgentData.mobile) return false;
  // if (typeof window.matchMedia !== 'function') return false;
  // if (!window.matchMedia('(hover: hover) and (pointer: fine)').matches) return false;
  // return true;
}

// Server-half of the write gate, for Next.js route handlers. Currently
// disabled: random-mode writes are accepted from every device. The original
// check (non-mobile User-Agent plus the desktop-mode header the client sets
// once isComputerDevice() has passed) is commented out below, kept for later.
export function allowsRandomMode(request) {
  // Gate disabled: accept random-mode writes from any device, phones included.
  return true;

  // --- Original server-side check, kept for later use ---
  // if (!request || !request.headers) return false;
  // const userAgent = request.headers.get('user-agent') || '';
  // if (isMobileUserAgent(userAgent)) return false;
  // return request.headers.get(RANDOM_MODE_HEADER) === '1';
}

// Headers to add to requests that write to a random-mode conversation.
// Unchanged: callers pass isComputerDevice(), which now returns true on every
// device, so the header is sent from phones as well.
export function randomModeHeaders(mode, allowed) {
  return mode === 'random' && allowed ? { [RANDOM_MODE_HEADER]: '1' } : {};
}
