import { describe, expect, it } from "vitest";
import { LineEditor } from "./line-editor";

const prompt = { text: "$ ", width: 2 };
const make = (columns = 80) => new LineEditor(prompt, columns);
const type = (editor: LineEditor, text: string) => editor.input(text);

describe("LineEditor", () => {
  it("echoes typed characters and submits on Enter", () => {
    const editor = make();
    expect(type(editor, "ls").output).toBe("ls");
    const result = type(editor, "\r");
    expect(result.events).toEqual([{ type: "submit", line: "ls" }]);
    expect(result.output).toBe("\r\n");
    expect(editor.line).toBe("");
  });

  it("handles a paste of several lines and \\r\\n", () => {
    const editor = make();
    const result = type(editor, "echo a\r\necho b\npwd\r");
    expect(result.events).toEqual([
      { type: "submit", line: "echo a" },
      { type: "submit", line: "echo b" },
      { type: "submit", line: "pwd" },
    ]);
  });

  it("backspace deletes before the cursor, in the middle too", () => {
    const editor = make();
    type(editor, "abc");
    type(editor, "\x7f");
    expect(editor.line).toBe("ab");
    type(editor, "\x1b[D"); // left
    type(editor, "\x7f");
    expect(editor.line).toBe("b");
    expect(type(editor, "\x7f\x7f").output).toBeDefined();
    expect(editor.line).toBe("b");
  });

  it("inserts at the cursor and supports Home, End, Delete and kill keys", () => {
    const editor = make();
    type(editor, "world");
    type(editor, "\x01"); // ctrl+a
    type(editor, "hello ");
    expect(editor.line).toBe("hello world");
    type(editor, "\x05"); // end
    type(editor, "!");
    expect(editor.line).toBe("hello world!");
    type(editor, "\x1b[H\x1b[3~");
    expect(editor.line).toBe("ello world!");
    type(editor, "\x1b[F\x17"); // ctrl+w kills the last word
    expect(editor.line).toBe("ello ");
    type(editor, "\x15"); // ctrl+u
    expect(editor.line).toBe("");
    type(editor, "abc def\x1b[1;5D\x0b"); // ctrl+left, ctrl+k
    expect(editor.line).toBe("abc ");
  });

  it("browses the history with Up and Down and keeps the draft", () => {
    const editor = make();
    for (const line of ["one", "two", "three"]) {
      type(editor, `${line}\r`);
    }
    expect(editor.entries).toEqual(["one", "two", "three"]);
    type(editor, "dra");
    type(editor, "\x1b[A");
    expect(editor.line).toBe("three");
    type(editor, "\x1b[A\x1b[A\x1b[A");
    expect(editor.line).toBe("one");
    type(editor, "\x1b[B");
    expect(editor.line).toBe("two");
    type(editor, "\x1b[B\x1b[B");
    expect(editor.line).toBe("dra");
    type(editor, "\x1b[B");
    expect(editor.line).toBe("dra");
  });

  it("does not record blank lines or immediate duplicates", () => {
    const editor = make();
    type(editor, "\r  \rls\rls\r");
    expect(editor.entries).toEqual(["ls"]);
  });

  it("Ctrl+C drops the line and reports an interrupt", () => {
    const editor = make();
    type(editor, "sleep 5");
    const result = type(editor, "\x03");
    expect(result.events).toEqual([{ type: "interrupt" }]);
    expect(result.output).toBe("^C\r\n");
    expect(editor.line).toBe("");
    expect(editor.entries).toEqual([]);
  });

  it("Ctrl+L asks for a clear and keeps the line", () => {
    const editor = make();
    type(editor, "abc");
    expect(type(editor, "\x0c").events).toEqual([{ type: "clear" }]);
    expect(editor.line).toBe("abc");
    expect(editor.start()).toContain("$ abc");
  });

  it("joins an escape sequence split across chunks", () => {
    const editor = make();
    type(editor, "x\r");
    type(editor, "\x1b");
    type(editor, "[A");
    expect(editor.line).toBe("x");
  });

  it("ignores Tab and unknown sequences", () => {
    const editor = make();
    type(editor, "a\t\x1b[5~b");
    expect(editor.line).toBe("ab");
  });

  it("wraps at the column width and redraws across rows", () => {
    const editor = make(10);
    // 2 prompt columns + 8 characters fill the first row exactly.
    const result = type(editor, "12345678");
    expect(result.output.endsWith("8\r\n")).toBe(true);
    type(editor, "9");
    expect(editor.line).toBe("123456789");
    const up = type(editor, "\x1b[A").output; // no history: nothing
    expect(up).toBe("");
    const back = type(editor, "\x7f").output;
    expect(back).toContain("\x1b[1A");
    expect(editor.line).toBe("12345678");
  });
});
