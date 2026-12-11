/**
 * Browser-side delivery of the requester release packet.
 *
 * The Custom UI sandbox allows downloads and modals but not popups, so the packet
 * is saved with a Blob + <a download> (after a user gesture) and printed from a
 * hidden srcdoc iframe that is removed afterwards. window.open is never used.
 */

export function downloadPacket(fileName: string, html: string): void {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    // Give the browser a moment to start the download before the URL is revoked.
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}

const PRINT_FRAME_TIMEOUT_MS = 10_000;

/**
 * Prints the packet through a hidden same-origin srcdoc iframe. Resolves once the
 * print dialog has been requested; rejects when the frame cannot load or print.
 */
export function printPacket(html: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.title = 'Release packet print frame';
    frame.style.position = 'fixed';
    frame.style.right = '0';
    frame.style.bottom = '0';
    frame.style.width = '0';
    frame.style.height = '0';
    frame.style.border = '0';
    frame.style.visibility = 'hidden';

    let settled = false;
    const cleanup = (): void => {
      window.setTimeout(() => frame.remove(), 1_000);
    };
    const fail = (message: string): void => {
      if (settled) return;
      settled = true;
      frame.remove();
      reject(new Error(message));
    };
    const timer = window.setTimeout(() => fail('The packet did not finish loading for printing.'), PRINT_FRAME_TIMEOUT_MS);

    frame.onload = () => {
      if (settled) return;
      window.clearTimeout(timer);
      const win = frame.contentWindow;
      if (!win) {
        fail('The print frame is not available in this browser.');
        return;
      }
      try {
        win.focus();
        win.print();
        settled = true;
        cleanup();
        resolve();
      } catch (err) {
        fail(err instanceof Error && err.message ? err.message : 'Printing is blocked in this browser.');
      }
    };
    // The packet's own print button is hidden in print and its inline handler
    // would only trip the host page's CSP, so the print copy drops it.
    frame.srcdoc = html.replace(' onclick="window.print()"', '');
    document.body.appendChild(frame);
  });
}
