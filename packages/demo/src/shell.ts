import "./shell.css";
import { WORDMARK } from "../../ui/src/assets/wordmark-path";
import { createBackend, type DemoBackend } from "./backend";
import { mountTerminal, type TerminalHandle } from "./terminal/terminal";

/**
 * The shell page: it owns the in-memory backend, hands it to the framed documents through
 * `window.__errtraqDemo`, and lays out the Errtraq UI, the sample app and the terminal.
 */

// A static host that answers a deep link of a framed app with this page must not nest the demo.
if (window.top !== window.self) {
  document.body.textContent =
    "This is the Errtraq demo shell; open it in its own tab.";
  throw new Error("The demo shell cannot be framed");
}

const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;

/** The demo's base URL on this origin, from Vite's `base` (`/demo/` by default). */
const baseUrl = `${location.origin}${import.meta.env.BASE_URL.replace(/\/+$/, "")}`;

let backend: DemoBackend;
let terminal: TerminalHandle | null = null;

const NULL_BODY_METHODS = new Set(["GET", "HEAD"]);

/**
 * A request from a framed document is built in that document's realm; rebuild it here so the
 * backend only ever sees objects of this realm.
 */
async function localRequest(request: Request): Promise<Request> {
  const hasBody = !NULL_BODY_METHODS.has(request.method.toUpperCase());
  return new Request(request.url, {
    method: request.method,
    headers: [...request.headers],
    ...(hasBody ? { body: await request.arrayBuffer() } : {}),
  });
}

/** What the frames see. It always reads the current backend, so a reset needs no re-wiring. */
const host: ErrtraqDemoHost = {
  fetch: async (request) => backend.fetch(await localRequest(request)),
  get dsn() {
    return backend.dsn;
  },
  get token() {
    return backend.token;
  },
  get baseUrl() {
    return backend.baseUrl;
  },
  onAlert: (listener) => backend.onAlert(listener),
};
window.__errtraqDemo = host;

const appFrame = $<HTMLIFrameElement>("app-frame");
const shopFrame = $<HTMLIFrameElement>("shop-frame");

function loadFrames() {
  for (const frame of [appFrame, shopFrame]) {
    const src = new URL(frame.dataset.src as string, document.baseURI).href;
    // A new document each time, whatever the framed app navigated to meanwhile.
    if (frame.contentWindow && frame.src)
      frame.contentWindow.location.replace(src);
    else frame.src = src;
  }
}

function showTerminal() {
  terminal?.dispose();
  terminal = mountTerminal($("terminal"), backend);
}

async function start() {
  backend = await createBackend({ baseUrl });
  loadFrames();
  if (!$("panel-terminal").hidden) showTerminal();
}

async function reset() {
  const button = $<HTMLButtonElement>("reset");
  button.disabled = true;
  try {
    terminal?.dispose();
    terminal = null;
    backend.stop();
    backend = await createBackend({ baseUrl });
    loadFrames();
    if (!$("panel-terminal").hidden) showTerminal();
  } finally {
    button.disabled = false;
  }
}

// Tabs
const tabs = [
  { tab: $("tab-shop"), panel: $("panel-shop") },
  { tab: $("tab-terminal"), panel: $("panel-terminal") },
];
function select(index: number, focus = false) {
  tabs.forEach(({ tab, panel }, i) => {
    const on = i === index;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    panel.hidden = !on;
  });
  if (focus) tabs[index]?.tab.focus();
  if (index === 1) {
    if (!terminal) showTerminal();
    else terminal.fit();
    terminal?.focus();
  }
}
tabs.forEach(({ tab }, index) => {
  tab.addEventListener("click", () => select(index));
  tab.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight") select((index + 1) % tabs.length, true);
    else if (event.key === "ArrowLeft")
      select((index + tabs.length - 1) % tabs.length, true);
  });
});

// The divider: horizontal split on wide screens, vertical when stacked.
const split = $("split");
const divider = $("divider");
const stacked = matchMedia("(max-width: 899px)");
let share = 55;
const apply = () => {
  split.style.setProperty("--split", `${share}%`);
  divider.setAttribute("aria-valuenow", String(Math.round(share)));
  divider.setAttribute(
    "aria-orientation",
    stacked.matches ? "horizontal" : "vertical",
  );
};
stacked.addEventListener("change", apply);
divider.addEventListener("pointerdown", (event) => {
  divider.setPointerCapture(event.pointerId);
  divider.classList.add("dragging");
  split.classList.add("dragging");
});
divider.addEventListener("pointermove", (event) => {
  if (!divider.hasPointerCapture(event.pointerId)) return;
  const box = split.getBoundingClientRect();
  const fraction = stacked.matches
    ? (event.clientY - box.top) / box.height
    : (event.clientX - box.left) / box.width;
  share = Math.min(80, Math.max(20, fraction * 100));
  apply();
});
const endDrag = (event: PointerEvent) => {
  divider.releasePointerCapture(event.pointerId);
  divider.classList.remove("dragging");
  split.classList.remove("dragging");
  terminal?.fit();
};
divider.addEventListener("pointerup", endDrag);
divider.addEventListener("pointercancel", endDrag);
divider.addEventListener("keydown", (event) => {
  const back = stacked.matches ? "ArrowUp" : "ArrowLeft";
  const forward = stacked.matches ? "ArrowDown" : "ArrowRight";
  if (event.key === back) share = Math.max(20, share - 2);
  else if (event.key === forward) share = Math.min(80, share + 2);
  else return;
  event.preventDefault();
  apply();
});

$("wordmark-path").setAttribute("d", WORDMARK);
$("reset").addEventListener("click", () => void reset());
apply();
void start();
