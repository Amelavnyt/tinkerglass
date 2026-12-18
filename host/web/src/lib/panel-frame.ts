const HEIGHT_MESSAGE = "tinkerglass-panel-height";
const MAX_HEIGHT = 1_000_000;

export function panelHeight(event: MessageEvent<unknown>, source: Window | null): number | null {
  if (!source || event.source !== source || !event.data || typeof event.data !== "object") return null;
  const data = event.data as Record<string, unknown>;
  if (data.type !== HEIGHT_MESSAGE || typeof data.height !== "number" ||
      !Number.isFinite(data.height) || data.height < 0 || data.height > MAX_HEIGHT) return null;
  return Math.max(1, Math.ceil(data.height));
}

/** What a mod's panel may load: its own inline code and styles, pictures, fonts and media it makes
 *  itself (data: and blob: URLs, a captured screen), and nothing from the network. A panel can read
 *  files on the goggles (file.get); without this it could send them anywhere with fetch or an
 *  image URL. (It can still navigate its own frame away: the sandbox allows that.) */
export const PANEL_CSP = [
  "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
  "img-src data: blob:", "font-src data: blob:", "media-src data: blob: mediastream:",
  "connect-src data: blob:", "form-action 'none'", "base-uri 'none'",
].join("; ");

export function panelDocument(html: string, css: string): string {
  const styles = JSON.stringify(`${css}\nhtml { scrollbar-gutter: auto; overflow: hidden; }\nbody { background: transparent; display: flow-root; }`)
    .replace(/</g, "\\u003c");
  const script = `<script>
document.addEventListener("DOMContentLoaded", () => {
  const style = document.createElement("style");
  style.textContent = ${styles};
  document.head.append(style);
  const body = document.body;
  let last = -1;
  const report = () => {
    const height = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().height));
    if (height === last) return;
    last = height;
    parent.postMessage({ type: "${HEIGHT_MESSAGE}", height }, "*");
  };
  new ResizeObserver(report).observe(body);
  window.addEventListener("load", report);
  report();
});
</script>`;
  // first in the document: a policy applies only to what comes after it
  const policy = `<meta http-equiv="Content-Security-Policy" content="${PANEL_CSP}">`;
  return html.replace(/^(\s*<!doctype\s+html[^>]*>)?/i, (doctype) => doctype + policy + script);
}
