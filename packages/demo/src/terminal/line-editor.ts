/**
 * The line editor behind the terminal: cursor movement, history and the usual control keys, as a
 * state machine from input bytes (what xterm.js reports) to output bytes (what it should draw).
 * It knows nothing of xterm or of the shell, so it is tested on its own.
 */

export interface Prompt {
  /** What to write (it may carry colour escapes). */
  text: string;
  /** How many columns it occupies. */
  width: number;
}

export type EditorEvent =
  | { type: "submit"; line: string }
  | { type: "interrupt" }
  | { type: "clear" };

export interface EditorResult {
  /** Bytes to write to the terminal, `\r\n` for line breaks. */
  output: string;
  events: EditorEvent[];
}

const ESC = "\x1b";
const SEQUENCE = new RegExp(
  `^${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z]|[a-zA-Z])`,
);
const PARTIAL = new RegExp(`^${ESC}(\\[[0-9;?]*)?$`);

export class LineEditor {
  private buffer = "";
  private cursor = 0;
  private readonly history: string[] = [];
  /** Position in the history while browsing; `history.length` is the line being typed. */
  private position = 0;
  private draft = "";
  private pending = "";

  constructor(
    private prompt: Prompt,
    private columns = 80,
    private readonly historyLimit = 500,
  ) {}

  get line(): string {
    return this.buffer;
  }

  get entries(): readonly string[] {
    return this.history;
  }

  setPrompt(prompt: Prompt): void {
    this.prompt = prompt;
  }

  setColumns(columns: number): void {
    this.columns = Math.max(columns, 2);
  }

  /** Draw the prompt and whatever is in the buffer, on a fresh line. */
  start(): string {
    return this.draw(0);
  }

  /** Redraw after the terminal output above the line changed (an alert printed, a resize). */
  redraw(): string {
    return this.draw(this.rowOf(this.cursor));
  }

  private rowOf(offset: number): number {
    return Math.floor((this.prompt.width + offset) / this.columns);
  }

  private draw(rowsUp: number): string {
    const columns = this.columns;
    let out = rowsUp > 0 ? `${ESC}[${rowsUp}A` : "";
    out += `\r${ESC}[J${this.prompt.text}${this.buffer}`;
    const total = this.prompt.width + this.buffer.length;
    // Writing up to the last column leaves the cursor pending; move to the next row explicitly.
    if (total > 0 && total % columns === 0) out += "\r\n";
    const endRow = Math.floor(total / columns);
    const row = this.rowOf(this.cursor);
    const col = (this.prompt.width + this.cursor) % columns;
    if (row < endRow) out += `${ESC}[${endRow - row}A`;
    out += `\r${col > 0 ? `${ESC}[${col}C` : ""}`;
    return out;
  }

  private replace(text: string, cursor = text.length): string {
    const up = this.rowOf(this.cursor);
    this.buffer = text;
    this.cursor = cursor;
    return this.draw(up);
  }

  /** Feed what the terminal reported (may be a paste of several lines or one escape sequence). */
  input(data: string): EditorResult {
    const events: EditorEvent[] = [];
    let output = "";
    const text = this.pending + data;
    this.pending = "";
    for (let i = 0; i < text.length; ) {
      const ch = text[i] as string;
      if (ch === ESC) {
        const rest = text.slice(i);
        const match = SEQUENCE.exec(rest);
        if (!match) {
          // An incomplete sequence at the end of the chunk waits for the next one.
          if (rest.length < 8 && PARTIAL.test(rest)) this.pending = rest;
          i = text.length;
          break;
        }
        output += this.sequence(match[0]);
        i += match[0].length;
        continue;
      }
      i++;
      switch (ch) {
        case "\r":
        case "\n": {
          // `\r\n` from a paste counts once.
          if (ch === "\r" && text[i] === "\n") i++;
          const line = this.buffer;
          output += this.finish();
          events.push({ type: "submit", line });
          break;
        }
        case "\x03":
          output += `^C\r\n`;
          this.buffer = "";
          this.cursor = 0;
          this.position = this.history.length;
          events.push({ type: "interrupt" });
          break;
        case "\x0c":
          events.push({ type: "clear" });
          break;
        case "\x7f":
        case "\b":
          if (this.cursor > 0) {
            output += this.replace(
              this.buffer.slice(0, this.cursor - 1) +
                this.buffer.slice(this.cursor),
              this.cursor - 1,
            );
          }
          break;
        case "\x04":
          // Ctrl+D deletes forward, like readline with text; on an empty line it does nothing here.
          if (this.cursor < this.buffer.length)
            output += this.replace(
              this.buffer.slice(0, this.cursor) +
                this.buffer.slice(this.cursor + 1),
              this.cursor,
            );
          break;
        case "\x01":
          output += this.moveTo(0);
          break;
        case "\x05":
          output += this.moveTo(this.buffer.length);
          break;
        case "\x02":
          output += this.moveTo(this.cursor - 1);
          break;
        case "\x06":
          output += this.moveTo(this.cursor + 1);
          break;
        case "\x15":
          output += this.replace(this.buffer.slice(this.cursor), 0);
          break;
        case "\x0b":
          output += this.replace(
            this.buffer.slice(0, this.cursor),
            this.cursor,
          );
          break;
        case "\x17": {
          const before = this.buffer
            .slice(0, this.cursor)
            .replace(/\S*\s*$/, "");
          output += this.replace(
            before + this.buffer.slice(this.cursor),
            before.length,
          );
          break;
        }
        case "\x10":
          output += this.browse(-1);
          break;
        case "\x0e":
          output += this.browse(1);
          break;
        case "\t":
          // No completion: a tab is not inserted either.
          break;
        default:
          if (ch >= " ") output += this.insert(ch);
      }
    }
    return { output, events };
  }

  private insert(ch: string): string {
    const atEnd = this.cursor === this.buffer.length;
    this.buffer =
      this.buffer.slice(0, this.cursor) + ch + this.buffer.slice(this.cursor);
    this.cursor++;
    if (atEnd) {
      const total = this.prompt.width + this.buffer.length;
      return total % this.columns === 0 ? `${ch}\r\n` : ch;
    }
    return this.draw(this.rowOf(this.cursor - 1));
  }

  private moveTo(target: number): string {
    const next = Math.min(Math.max(target, 0), this.buffer.length);
    if (next === this.cursor) return "";
    const up = this.rowOf(this.cursor);
    this.cursor = next;
    return this.draw(up);
  }

  private sequence(seq: string): string {
    switch (seq) {
      case `${ESC}[A`:
      case `${ESC}OA`:
        return this.browse(-1);
      case `${ESC}[B`:
      case `${ESC}OB`:
        return this.browse(1);
      case `${ESC}[C`:
      case `${ESC}OC`:
        return this.moveTo(this.cursor + 1);
      case `${ESC}[D`:
      case `${ESC}OD`:
        return this.moveTo(this.cursor - 1);
      case `${ESC}[H`:
      case `${ESC}OH`:
      case `${ESC}[1~`:
        return this.moveTo(0);
      case `${ESC}[F`:
      case `${ESC}OF`:
      case `${ESC}[4~`:
        return this.moveTo(this.buffer.length);
      case `${ESC}[3~`:
        if (this.cursor >= this.buffer.length) return "";
        return this.replace(
          this.buffer.slice(0, this.cursor) +
            this.buffer.slice(this.cursor + 1),
          this.cursor,
        );
      case `${ESC}[1;5D`:
      case `${ESC}b`:
        return this.moveTo(this.wordStart());
      case `${ESC}[1;5C`:
      case `${ESC}f`:
        return this.moveTo(this.wordEnd());
      default:
        return "";
    }
  }

  private wordStart(): number {
    let i = this.cursor;
    while (i > 0 && /\s/.test(this.buffer[i - 1] as string)) i--;
    while (i > 0 && !/\s/.test(this.buffer[i - 1] as string)) i--;
    return i;
  }

  private wordEnd(): number {
    let i = this.cursor;
    while (i < this.buffer.length && /\s/.test(this.buffer[i] as string)) i++;
    while (i < this.buffer.length && !/\s/.test(this.buffer[i] as string)) i++;
    return i;
  }

  /** Up (`-1`) and down (`1`) through the history; the line being typed is kept as the last entry. */
  private browse(direction: -1 | 1): string {
    const target = this.position + direction;
    if (target < 0 || target > this.history.length) return "";
    if (this.position === this.history.length) this.draft = this.buffer;
    this.position = target;
    const text =
      target === this.history.length
        ? this.draft
        : (this.history[target] as string);
    return this.replace(text);
  }

  /** Accept the line: remember it and move to a new row. */
  private finish(): string {
    const end = this.rowOf(this.buffer.length);
    const here = this.rowOf(this.cursor);
    const down = end - here;
    const line = this.buffer;
    if (line.trim() && this.history[this.history.length - 1] !== line) {
      this.history.push(line);
      if (this.history.length > this.historyLimit) this.history.shift();
    }
    this.buffer = "";
    this.cursor = 0;
    this.position = this.history.length;
    this.draft = "";
    return `${down > 0 ? `${ESC}[${down}B` : ""}\r\n`;
  }
}
