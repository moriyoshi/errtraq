import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import type { DemoAlert, DemoBackend } from "../backend";
import { banner } from "./files";
import { LineEditor, type Prompt } from "./line-editor";
import { ShellSession } from "./session";

export interface TerminalHandle {
  focus(): void;
  fit(): void;
  dispose(): void;
}

const GREEN = "\x1b[1;32m";
const BLUE = "\x1b[1;34m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

/** The prompt as `user@errtraq-demo:~$ `, coloured; the width is that of the plain text. */
export function renderPrompt(plain: string): Prompt {
  const at = plain.indexOf(":");
  const end = plain.lastIndexOf("$");
  const text = `${GREEN}${plain.slice(0, at)}${RESET}:${BLUE}${plain.slice(at + 1, end)}${RESET}$ `;
  return { text, width: plain.length };
}

/** xterm's colours from the page's design tokens, so the terminal follows light and dark. */
function themeFromPage() {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) =>
    css.getPropertyValue(name).trim() || fallback;
  return {
    background: token("--term-bg", "#1f1f17"),
    foreground: token("--term-fg", "#ece8dc"),
    cursor: token("--term-fg", "#ece8dc"),
    cursorAccent: token("--term-bg", "#1f1f17"),
    selectionBackground: token("--term-selection", "#55543f"),
    green: token("--term-green", "#9bd47a"),
    brightGreen: token("--term-green", "#9bd47a"),
    blue: token("--term-blue", "#8fb8ff"),
    brightBlue: token("--term-blue", "#8fb8ff"),
    red: token("--term-red", "#ff8fa6"),
    yellow: token("--term-yellow", "#f2b25c"),
  };
}

const toCrLf = (text: string) => text.replace(/\r?\n/g, "\r\n");

/** Mount the demo shell into `container`. */
export function mountTerminal(
  container: HTMLElement,
  backend: DemoBackend,
  options: { now?: () => number } = {},
): TerminalHandle {
  const term = new Terminal({
    cursorBlink: true,
    convertEol: false,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    fontSize: 13,
    scrollback: 5000,
    theme: themeFromPage(),
    // Screen readers get the same text through xterm's accessibility tree.
    screenReaderMode: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  const session = new ShellSession(backend, options);
  const editor = new LineEditor(renderPrompt(session.prompt()), term.cols);
  let running = false;
  let queued: string[] = [];
  const alerts: DemoAlert[] = [];

  const showPrompt = () => {
    editor.setPrompt(renderPrompt(session.prompt()));
    term.write(editor.start());
  };
  const printAlerts = () => {
    if (!alerts.length) return;
    for (const alert of alerts.splice(0))
      term.write(`${DIM}[alert ${alert.channel}] ${alert.title}${RESET}\r\n`);
  };

  const execute = async (line: string) => {
    running = true;
    const result = await session.run(line);
    if (result.clear) term.write("\x1b[2J\x1b[3J\x1b[H");
    const output = result.stdout;
    if (output) {
      term.write(toCrLf(output));
      if (!output.endsWith("\n")) term.write("\r\n");
    }
    if (result.stderr) {
      term.write(`\x1b[31m${toCrLf(result.stderr)}${RESET}`);
      if (!result.stderr.endsWith("\n")) term.write("\r\n");
    }
    running = false;
    printAlerts();
    showPrompt();
    // Lines typed (or pasted) while the last one ran.
    const next = queued.shift();
    if (next !== undefined) void handle(next);
  };

  const handle = async (data: string) => {
    const { output, events } = editor.input(data);
    term.write(output);
    for (const event of events) {
      if (event.type === "clear") {
        term.write("\x1b[2J\x1b[3J\x1b[H");
        term.write(editor.start());
      } else if (event.type === "interrupt") {
        showPrompt();
      } else {
        await execute(event.line);
      }
    }
  };

  const dataSubscription = term.onData((data) => {
    if (running) {
      // Ctrl+C cancels the running line; anything else waits for the prompt.
      if (data === "\x03") {
        session.cancel();
        term.write("^C\r\n");
      } else queued.push(data);
      return;
    }
    void handle(data);
  });

  const unsubscribeAlerts = backend.onAlert((alert) => {
    alerts.push(alert);
    if (!running) {
      // Print above the prompt, then draw the line again.
      term.write(`\r\x1b[2K`);
      printAlerts();
      term.write(editor.redraw());
    }
  });

  const refit = () => {
    try {
      fit.fit();
      editor.setColumns(term.cols);
    } catch {
      // The container may be hidden (an inactive tab): there is nothing to size.
    }
  };
  const observer = new ResizeObserver(() => {
    if (container.offsetWidth > 0 && container.offsetHeight > 0) refit();
  });
  observer.observe(container);
  const scheme = matchMedia("(prefers-color-scheme: dark)");
  const onScheme = () => {
    term.options.theme = themeFromPage();
  };
  scheme.addEventListener("change", onScheme);

  refit();
  term.write(`${toCrLf(banner())}\r\n\r\n`);
  showPrompt();

  return {
    focus: () => term.focus(),
    fit: refit,
    dispose() {
      observer.disconnect();
      scheme.removeEventListener("change", onScheme);
      dataSubscription.dispose();
      unsubscribeAlerts();
      session.cancel();
      queued = [];
      term.dispose();
    },
  };
}
