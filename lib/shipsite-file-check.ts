// Platform-owned. Inspect local files before handing them to a server tool.
// No file contents, names, object URLs or form parameters go to measurement.
export type FileLimits = { accept?: string; maxBytes?: number; maxPages?: number; maxSeconds?: number };
type Format = { mime: string; extensions: string[] };
const formats: Format[] = [
  { mime: "image/png", extensions: ["png"] }, { mime: "image/jpeg", extensions: ["jpeg", "jpg", "jpe"] },
  { mime: "image/gif", extensions: ["gif"] }, { mime: "image/webp", extensions: ["webp"] },
  { mime: "audio/wav", extensions: ["wav", "wave"] }, { mime: "audio/mpeg", extensions: ["mp3"] },
  { mime: "application/pdf", extensions: ["pdf"] },
];
type Inspection = { issue?: "empty" | "size" | "format" | "damaged" | "pages" | "duration"; detail: string; preview?: { kind: "image" | "audio" | "video"; blob: Blob }; unknown?: boolean };

function accepts(rule: string, format: Format) {
  return rule === format.mime || rule === format.mime.split("/")[0] + "/*" ||
    format.extensions.some(ext => rule === "." + ext) || (rule === "audio/x-wav" && format.mime === "audio/wav");
}

// Only count an unambiguous classic PDF's direct leaf pages. Never count
// /Page in a content stream, thumbnails, incremental updates or compressed trees.
function pdfPages(text: string): number | undefined {
  const end = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text);
  if (!end || !text.startsWith("xref", Number(end[1])) || /\/(?:Prev|Encrypt|ObjStm)\b/.test(text)) return;
  const trailer = text.slice(Number(end[1]));
  const root = /\/Root\s+(\d+)\s+0\s+R\b/.exec(trailer);
  const entries = /^xref\s+0\s+(\d+)\s+([\s\S]*?)trailer\b/.exec(trailer);
  if (!root || !entries || Number(entries[1]) > 100000) return;
  const lines = entries[2].trim().split(/[\r\n]+/);
  if (lines.length !== Number(entries[1])) return;
  const object = (id: string) => {
    const line = /^(\d{10}) 00000 n/.exec(lines[Number(id)] ?? "");
    if (!line) return "";
    const start = Number(line[1]);
    if (!text.startsWith(id + " 0 obj", start)) return "";
    return text.slice(start, start + 32768).split("endobj", 1)[0] ?? "";
  };
  const pages = /\/Pages\s+(\d+)\s+0\s+R\b/.exec(object(root[1]!));
  if (!pages) return;
  const tree = object(pages[1]!);
  const count = Number(/\/Count\s+(\d+)/.exec(tree)?.[1]);
  const kids = /\/Kids\s*\[([^\]]*)\]/.exec(tree)?.[1]?.trim().split(/\s+0\s+R\b\s*/).filter(Boolean);
  if (!kids || count !== kids.length || !count || count > 1500 || !kids.every(id =>
    /^\d+$/.test(id) && /\/Type\s*\/Page\b/.test(object(id)))) return;
  return count;
}

async function duration(file: Blob): Promise<number | null> {
  const el = document.createElement("video");
  const url = URL.createObjectURL(file);
  try {
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve(null), 3000);
      el.onloadedmetadata = el.onerror = () => {
        clearTimeout(timer);
        resolve(Number.isFinite(el.duration) && el.duration > 0 ? el.duration : null);
      };
      el.preload = "metadata";
      el.src = url;
    });
  } finally { el.removeAttribute("src"); el.load(); URL.revokeObjectURL(url); }
}

export async function inspectTaskFile(file: File, limits: FileLimits = {}): Promise<Inspection> {
  if (!file.size) return { issue: "empty", detail: "Choose a non-empty file." };
  if (limits.maxBytes && limits.maxBytes > 0 && file.size > limits.maxBytes)
    return { issue: "size", detail: "Choose a file up to " + limits.maxBytes + " bytes." };
  const head = new Uint8Array(await file.slice(0, 1024).arrayBuffer());
  const text = String.fromCharCode(...head);
  const kind = text.startsWith("\x89PNG\r\n\x1a\n") ? "image/png"
    : head[0] === 255 && head[1] === 216 && head[2] === 255 ? "image/jpeg"
    : /^GIF8[79]a/.test(text) ? "image/gif"
    : text.startsWith("RIFF") && text.startsWith("WEBP", 8) ? "image/webp"
    : text.startsWith("RIFF") && text.startsWith("WAVE", 8) ? "audio/wav"
    : /^ID3[\x02-\x04]/.test(text) ? "audio/mpeg"
    : /^%PDF-\d\.\d/.test(text) ? "application/pdf" : "";
  const format = formats.find(f => f.mime === kind);
  const rules = (limits.accept ?? "").toLowerCase().split(",").map(s => s.trim()).filter(Boolean);
  const exact = rules.length && rules.every(rule => formats.some(f => accepts(rule, f)) || rule === "video/*" || rule === ".mp4" || rule === "video/mp4");
  if (exact && kind !== "audio/mpeg" && format && !rules.some(rule => accepts(rule, format)))
    return { issue: "format", detail: "Choose a supported file (" + rules.join(", ") + ")." };
  // Extension and browser MIME alone are hints. A PNG-only / PDF-only
  // picker, however, cannot decode arbitrary text as one of those files.
  if (!kind && rules.length && rules.every(rule => [".png", "image/png", ".jpg", ".jpeg", "image/jpeg",
    ".gif", "image/gif", ".webp", "image/webp", ".pdf", "application/pdf"].includes(rule)) && !text.includes("%PDF-"))
    return { issue: "format", detail: "The contents do not match " + rules.join(", ") + "." };
  const damaged: Inspection = { issue: "damaged", detail: "This file is incomplete. Choose a complete copy." };
  const unknown: Inspection = { unknown: true, detail: "Local preview unavailable. Processing limits still apply." };
  if (kind === "application/pdf") {
    const tail = new TextDecoder("latin1").decode(await file.slice(-4096).arrayBuffer());
    if (!tail.includes("%%EOF") && file.size <= 4096) return damaged;
    if (file.size > 4096 && file.size <= 8_000_000 && !tail.includes("%%EOF") &&
        !new TextDecoder("latin1").decode(await file.arrayBuffer()).includes("%%EOF")) return damaged;
    const pages = file.size <= 8_000_000 ? pdfPages(new TextDecoder("latin1").decode(await file.arrayBuffer())) : undefined;
    if (!pages) return unknown;
    if (limits.maxPages && pages > limits.maxPages) return { issue: "pages", detail: pages + " pages. Select at most " + limits.maxPages + " pages." };
    return { detail: pages + " PDF page(s)" };
  }
  if (kind === "image/png" && (file.size < 45 || !text.startsWith("IHDR", 12))) return damaged;
  if (kind === "image/png" && file.size <= 16_000_000) {
    // Walk chunks, ignoring unrelated trailing bytes. A chunk extending
    // past EOF cannot be repaired by a different image decoder.
    const view = new DataView(await file.arrayBuffer());
    let offset = 8;
    while (offset + 12 <= file.size) {
      const size = view.getUint32(offset);
      if (offset + size + 12 > file.size) return damaged;
      if (view.getUint32(offset + 4) === 0x49454e44) break;
      offset += 12 + size;
    }
    if (offset + 12 > file.size) return damaged;
  }
  if (text.startsWith("ftyp", 4) && head.length >= 12) {
    // A top-level MP4 box cannot extend beyond the file. Size zero runs
    // to EOF and one introduces an extended size, neither is an overrun.
    let offset = 0;
    for (let i = 0; i < 48 && offset + 8 <= file.size; i++) {
      const header = await file.slice(offset, offset + 8).arrayBuffer();
      const size = new DataView(header).getUint32(0);
      if (size < 2) break;
      if (size < 8 || size > file.size - offset) return damaged;
      offset += size;
    }
  }
  if (kind === "audio/wav") {
    const riffSize = new DataView(head.buffer).getUint32(4, true);
    if (riffSize !== 0xffffffff && riffSize + 8 > file.size) return damaged;
  }
  if (kind.startsWith("image/")) {
    if (file.size > 16_000_000 || typeof createImageBitmap !== "function") return unknown;
    // Preview the same typed bytes we decoded, without the picker filename or claimed MIME.
    const blob = new Blob([file], { type: kind });
    const bitmap = await createImageBitmap(blob, { resizeWidth: 160 }).catch(() => null);
    if (!bitmap) return unknown;
    bitmap.close();
    return { preview: { kind: "image", blob }, detail: "Local image preview" };
  }
  if (/^(audio|video)\//.test(file.type) || kind.startsWith("audio/") || text.startsWith("ftyp", 4)) {
    const mime = kind || (/^(?:audio|video)\/[a-z0-9.+-]+$/i.test(file.type) ? file.type : "video/mp4");
    const blob = new Blob([file], { type: mime });
    const seconds = await duration(blob);
    if (seconds === null) return unknown;
    if (limits.maxSeconds && seconds > limits.maxSeconds + 0.001)
      return { issue: "duration", detail: "Choose a clip up to " + limits.maxSeconds + " seconds." };
    return { preview: { kind: mime.startsWith("audio/") ? "audio" : "video", blob }, detail: seconds.toFixed(1) + " s" };
  }
  return unknown;
}

/** A form can call this for programmatic tasks too. A network failure is
 * never evidence against the file. Never retry a possibly billable request. */
export async function runFileTask(files: readonly File[], limits: FileLimits, send: () => Promise<Response>) {
  for (const file of files) {
    const result = await inspectTaskFile(file, limits).catch(() => null);
    if (result?.issue) return { kind: "invalid_input" as const, result };
  }
  const response = await Promise.resolve().then(send).catch((error: unknown) => {
    if (error instanceof Error && error.name === "AbortError") throw error;
    return null;
  });
  if (!response || response.status >= 500) return { kind: "service_unavailable" as const, response };
  // In particular, keep the site's authentication, plan and quota responses.
  return { kind: "response" as const, response };
}

type Picker = HTMLInputElement & { shipsiteFileReady?: Promise<void> };
const rootSelector = "[data-capability],[data-costly-task]";
const actionSelector = "[data-jtbd-action],[data-costly-action],.capability-actions button.primary,[data-shipsite-checkout],.ss-plan-action a,.ss-plan-action button,a[href*='/api/pay/checkout'],button[type=submit],input[type=submit]";

export function installFileChecks(serverIds: readonly string[]) {
  const deliveries = new WeakSet<Event>();
  const reports = new WeakMap<Picker, HTMLElement>();
  const urls = new Map<HTMLElement, string>();
  const chinese = document.documentElement.lang.startsWith("zh");
  function release(node: HTMLElement) {
    const url = urls.get(node);
    if (url) URL.revokeObjectURL(url);
    urls.delete(node);
  }
  const cleanup = new MutationObserver(() => {
    for (const node of urls.keys()) if (!node.isConnected) release(node);
    if (!urls.size) cleanup.disconnect();
  });
  const scopeOf = (target: Element) => {
    const scope = target.closest("[data-instrument]") ?? target.closest(rootSelector);
    if (!scope) return null;
    const enabled = (el: Element) => el.hasAttribute("data-costly-task") || serverIds.includes(el.getAttribute("data-capability") ?? "");
    return enabled(scope) || Array.from(scope.querySelectorAll(rootSelector)).some(enabled) ? scope : null;
  };
  function capture(event: Event) {
    if (deliveries.has(event) || !(event.target instanceof Element)) return;
    const target = event.target;
    if (event.type === "click" && !target.closest(actionSelector)) return;
    if ((event.type === "input" || event.type === "change") && !target.matches("input[type=file]")) return;
    const scope = scopeOf(target);
    if (!scope) return;
    const stop = () => { event.preventDefault(); event.stopImmediatePropagation(); };
    if (event.type === "submit" || event.type === "click") {
      const message = scope.querySelector<HTMLElement>('[data-file-check="pending"],[data-file-check="invalid"]');
      if (message) { stop(); message.focus(); }
      return;
    }
    const drop = event.type === "drop" && event instanceof DragEvent;
    const pickers = scope.querySelectorAll<Picker>('input[type="file"]');
    const picker = target instanceof HTMLInputElement && target.type === "file" ? target as Picker
      : drop ? target.closest("label")?.querySelector<Picker>('input[type="file"]') ?? (pickers.length === 1 ? pickers[0] : null) : null;
    if (!picker) return;
    const files = Array.from((drop ? event.dataTransfer?.files : picker.files) ?? []);
    if (drop && !files.length) return;
    if (event.type === "input") { if (files.length) stop(); return; }
    const previous = reports.get(picker);
    if (previous) { release(previous); previous.remove(); reports.delete(picker); }
    if (!files.length) { delete picker.shipsiteFileReady; return; }
    stop();
    const message = document.createElement("div");
    message.tabIndex = -1;
    message.setAttribute("role", "status");
    message.dataset.fileCheck = "pending";
    message.textContent = chinese ? "正在本机检查文件…" : "Checking files on this device…";
    scope.append(message);
    reports.set(picker, message);
    const limits = { accept: picker.accept, maxBytes: Number(picker.dataset.maxBytes),
      maxSeconds: Number(picker.dataset.maxSeconds), maxPages: Number(picker.dataset.maxPages) };
    const current = () => reports.get(picker) === message && picker.isConnected && message.isConnected;
    picker.shipsiteFileReady = (async () => {
      let first: Inspection | undefined;
      let unknown = false;
      for (const [index, file] of files.entries()) {
        const result: Inspection = await inspectTaskFile(file, limits).catch(() => ({ unknown: true, detail: "" }));
        if (!current()) return;
        if (result.issue) {
          message.dataset.fileCheck = "invalid";
          message.dataset.fileIssue = result.issue;
          message.setAttribute("role", "alert");
          const reason = chinese ? ({
            empty: "请选择非空文件。", damaged: "文件不完整，请选择完整副本。", size: "文件不得超过 " + limits.maxBytes + " 字节。",
            format: "请选择支持的格式 " + limits.accept, duration: "时长不能超过 " + limits.maxSeconds + " 秒。", pages: "请选择不超过 " + limits.maxPages + " 页的文档。",
          })[result.issue] : result.detail;
          message.textContent = (files.length > 1 ? "#" + (index + 1) + " " : "") + reason;
          return;
        }
        first ??= result;
        unknown ||= Boolean(result.unknown);
      }
      message.dataset.fileCheck = unknown ? "unknown" : "ready";
      const info = unknown ? (chinese ? "本机无法完整预检，仍需服务端确认。" : "Local check incomplete. Server limits still apply.")
        : (chinese ? "已在本机读取文件。" : first?.detail ?? "");
      message.textContent = info + [limits.maxBytes && limits.maxBytes + (chinese ? " 字节" : " bytes"),
        limits.maxPages && limits.maxPages + (chinese ? " 页" : " pages"), limits.maxSeconds && limits.maxSeconds + " s"]
        .filter(Boolean).map(value => (chinese ? " · 上限 " : " · Max ") + value).join("");
      if (first?.preview && files.length === 1) {
        const preview = first.preview.kind === "image" ? document.createElement("img")
          : first.preview.kind === "audio" ? document.createElement("audio") : document.createElement("video");
        if (preview instanceof HTMLImageElement) preview.alt = chinese ? "本地预览" : "Local preview";
        else { preview.controls = true; preview.preload = "metadata"; }
        preview.style.cssText = "display:block;max-width:100%;max-height:120px";
        const url = URL.createObjectURL(first.preview.blob);
        preview.src = url;
        urls.set(message, url);
        cleanup.observe(document.documentElement, { subtree: true, childList: true });
        message.append(preview);
      }
      // Deliver selection events once. Never synthesize a click, submit or purchase.
      const deliver = (e: Event) => { deliveries.add(e); target.dispatchEvent(e); };
      if (drop) {
        const transfer = new DataTransfer();
        for (const file of files) transfer.items.add(file);
        deliver(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
      } else {
        deliver(new Event("input", { bubbles: true }));
        if (current()) deliver(new Event("change", { bubbles: true }));
      }
    })();
  }
  for (const name of ["input", "change", "drop", "submit", "click"]) window.addEventListener(name, capture, true);
}
