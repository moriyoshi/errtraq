import { Bash } from "just-bash";
import type { DemoBackend } from "../backend";
import { createCurlCommand } from "./curl";
import { createErrtraqCommand } from "./errtraq";
import { banner, demoFiles, HELP, HOME } from "./files";

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface SessionOptions {
  /** Seconds since the epoch for `errtraq token mint` (tests pin it). */
  now?: () => number;
}

/** Variables the interpreter manages itself; they are not carried from one line to the next. */
const TRANSIENT = new Set(["?", "PWD", "OLDPWD", "SHELLOPTS", "BASHOPTS", "_"]);

/**
 * An interactive-looking session on top of just-bash, whose `exec` calls are isolated: every line
 * runs with the environment and working directory the previous one ended with, so `export` and
 * `cd` persist. Functions and aliases do not (just-bash discards them after each call).
 */
export class ShellSession {
  readonly bash: Bash;
  private env: Record<string, string>;
  private cwd = HOME;
  private status = 0;
  private controller: AbortController | null = null;
  private readonly ready: Promise<void>;

  constructor(
    private readonly backend: DemoBackend,
    options: SessionOptions = {},
  ) {
    this.env = {
      HOME,
      USER: "user",
      LOGNAME: "user",
      SHELL: "/bin/bash",
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      ERRTRAQ_URL: backend.baseUrl,
      ERRTRAQ_DSN: backend.dsn,
      ERRTRAQ_TOKEN: backend.token,
    };
    this.bash = new Bash({
      cwd: HOME,
      env: this.env,
      files: demoFiles(backend),
      customCommands: [
        createCurlCommand(() => this.backend),
        createErrtraqCommand({
          getBackend: () => this.backend,
          ...(options.now ? { now: options.now } : {}),
        }),
      ],
      // No `network`: the demo has no network. `curl` above is the in-memory one.
    });
    this.ready = this.bash.fs.mkdir("/tmp", { recursive: true });
  }

  get currentDirectory(): string {
    return this.cwd;
  }

  get lastExitCode(): number {
    return this.status;
  }

  /** `user@errtraq-demo:~$ ` with the working directory shortened to `~` under the home directory. */
  prompt(): string {
    const dir =
      this.cwd === HOME
        ? "~"
        : this.cwd.startsWith(`${HOME}/`)
          ? `~${this.cwd.slice(HOME.length)}`
          : this.cwd;
    return `user@errtraq-demo:${dir}$ `;
  }

  /** Cancel the line that is running (Ctrl+C); the interpreter stops at the next statement. */
  cancel(): void {
    this.controller?.abort();
  }

  /** The demo's `help` and `clear` are shell-level; everything else goes to just-bash. */
  async run(line: string): Promise<RunResult & { clear?: boolean }> {
    const trimmed = line.trim();
    if (!trimmed) return { stdout: "", stderr: "", exitCode: this.status };
    if (trimmed === "help")
      return this.finish({ stdout: `${HELP}\n`, stderr: "", exitCode: 0 });
    if (trimmed === "clear")
      return this.finish({ stdout: "", stderr: "", exitCode: 0, clear: true });
    await this.ready;
    this.controller = new AbortController();
    try {
      const result = await this.bash.exec(line, {
        env: this.env,
        replaceEnv: true,
        cwd: this.cwd,
        signal: this.controller.signal,
      });
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(result.env))
        if (!TRANSIENT.has(key)) next[key] = value;
      this.env = next;
      this.cwd = result.env.PWD || this.cwd;
      return this.finish({
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
      });
    } catch (error) {
      const aborted = this.controller.signal.aborted;
      return this.finish({
        stdout: "",
        stderr: aborted
          ? ""
          : `bash: ${error instanceof Error ? error.message : String(error)}\n`,
        exitCode: aborted ? 130 : 1,
      });
    } finally {
      this.controller = null;
    }
  }

  private finish<T extends RunResult>(result: T): T {
    this.status = result.exitCode;
    return result;
  }
}

export { banner };
