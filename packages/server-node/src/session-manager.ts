import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { Buffer } from 'node:buffer';

import { spawn, type IDisposable, type IPty } from 'node-pty';
import { getDefaultShell } from './shell-env/index.js';
import {
  KEY_BYTES,
  type CreateSessionInput,
  type CreateSessionOutput,
  type KillInput,
  type KillOutput,
  type ListSessionItem,
  type ListSessionsOutput,
  type PressKeyInput,
  type PressKeyOutput,
  type ReadOutputInput,
  type ReadOutputOutput,
  type SendInputInput,
  type SendInputOutput,
  type SendTextInput,
  type SendTextOutput,
} from '@continuo-terminal/protocol';

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * Delay before typing `autorun` into a freshly spawned PTY. Windows ConPTY needs
 * noticeably longer than a Unix PTY to be ready to accept input; typing too early
 * drops or mangles the command. Matches the protocol schema's documented
 * "200ms (Windows 600)" contract (previously hardcoded 200 on every platform).
 */
export function autorunDelayMs(): number {
  return process.platform === 'win32' ? 600 : 200;
}

type BufferChunk = {
  data: string;
  seq: number;
  bytes: number;
};

/** @internal Exported for unit tests; not part of the package's public API. */
export class SessionBuffer {
  private chunks: BufferChunk[] = [];
  private totalBytes = 0;
  private nextSeq = 1;
  // Highest seq known to have been dropped from this buffer (0 = nothing
  // dropped). Tracked separately from retained chunks so a single oversized
  // push that drops every chunk still reports truncated to consumers whose
  // cursor falls inside the dropped range. The round-3 fix removed the
  // sticky `dropped` boolean but used `chunks[0]?.seq ?? nextSeq` to compute
  // truncated, which silently lost the gap whenever the chunk array was
  // emptied entirely — round-4 P2 finding.
  private droppedThroughSeq = 0;

  constructor(private maxBytes: number = MAX_BUFFER_BYTES) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
      throw new RangeError(`maxBytes must be a positive safe integer, got: ${maxBytes}`);
    }
  }

  push(data: string): void {
    const bytes = Buffer.byteLength(data, 'utf8');
    this.chunks.push({ data, seq: this.nextSeq, bytes });
    this.nextSeq += 1;
    this.totalBytes += bytes;

    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const removed = this.chunks.shift();
      if (!removed) {
        break;
      }
      this.totalBytes -= removed.bytes;
      this.droppedThroughSeq = removed.seq;
    }
  }

  // Cursor contract (round-6 P1 fix):
  //   next_seq returned by readSince is "the seq the consumer should send on
  //   the NEXT call" — i.e. one past every seq currently in the buffer. The
  //   filter is `>=` so a consumer that stores next_seq and feeds it back in
  //   does not skip a boundary chunk.
  //
  //   Pre-fix used `>` filter, which combined with push() incrementing
  //   nextSeq AFTER assigning seq caused an off-by-one: an idle consumer that
  //   read once and stored next_seq=N would then filter `seq > N` and drop
  //   the very next chunk (whose seq == N) every polling cycle.
  //
  //   Truncation: a consumer asking for since_seq=K is truncated iff there
  //   exists a dropped seq >= K, i.e. K <= droppedThroughSeq AND at least
  //   one chunk has been dropped (droppedThroughSeq starts at 0 as the
  //   "nothing dropped" sentinel; real seqs start at 1).
  readSince(sinceSeq = 0): { chunks: BufferChunk[]; nextSeq: number; truncated: boolean } {
    const chunks = this.chunks.filter((chunk) => chunk.seq >= sinceSeq);
    return {
      chunks,
      nextSeq: this.nextSeq,
      truncated: this.droppedThroughSeq > 0 && sinceSeq <= this.droppedThroughSeq,
    };
  }
}

type SessionState = {
  id: string;
  pty: IPty;
  buffer: SessionBuffer;
  createdAt: number;
  cwd: string;
  title: string;
  exitCode: number | null;
  disposables: IDisposable[];
  // origin/agentLabel are part of the v0.1.0 protocol's ListSessionItem
  // shape (schemas.ts ListSessionItem.origin / .agent_label). Round-5
  // audit P2: server-node used to discard input.agentLabel and always
  // report origin: 'user', making agent-spawned sessions indistinguishable
  // from human-opened ones. Now they round-trip through list().
  origin: 'user' | 'agent';
  agentLabel: string | undefined;
};

export type SessionManagerOptions = {
  onData?: (sessionId: string, chunk: string) => void;
  maxBytes?: number;
  onExit?: (sessionId: string, info: { exitCode: number; signal?: number }) => void;
};

export type SessionManagerKillInput = KillInput & { gracePeriodMs?: number };

export type SessionManagerCreateInput = CreateSessionInput & {
  session_id?: string;
  args?: string[];
  env?: Record<string, string>;
};

function stripAnsi(input: string): string {
  return input.replace(
    // Covers CSI, OSC, and common single-character ANSI escape sequences.
    // eslint-disable-next-line no-control-regex
    /[\u001b\u009b][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[a-zA-Z\d]*)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g,
    '',
  );
}

function codedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

/**
 * spawn 前校验 shell 可执行文件。node-pty 在 Unix 上对不存在的文件不抛错(spawn-helper execvp 失败后以 1 退出、
 * 没有输出),宿主只能显示「退出码 1」;这里先报出可理解的原因,带稳定 code 供宿主本地化。
 * Ported from VSCode src/vs/platform/terminal/node/terminalProcess.ts `_validateExecutable`(MIT,英文文案相同;
 * 许可见本包 LICENSE 的 Third-party notices)。
 * 只校验绝对路径:命令名(如 `bash`)仍交给 node-pty 按 PATH 查找(VSCode 用 findExecutable 查 PATH,这里不移植)。
 * 刻意差异:目录报 SHELL_NOT_A_FILE(is not a file or a symlink);VSCode 的 findExecutable 把目录当不存在,报 does not exist。
 */
async function validateShellExecutable(shell: string): Promise<void> {
  if (!path.isAbsolute(shell)) return;
  let isFile: boolean;
  try {
    isFile = (await stat(shell)).isFile();
  } catch {
    throw codedError('SHELL_NOT_FOUND', `Path to shell executable "${shell}" does not exist`);
  }
  if (!isFile) {
    throw codedError('SHELL_NOT_A_FILE', `Path to shell executable "${shell}" is not a file or a symlink`);
  }
}

export class SessionManager {
  private sessions = new Map<string, SessionState>();
  /** create 在 spawn 前 await 期间的占位(id → 是否已被 kill / dispose 取消)。 */
  private pendingCreates = new Map<string, { cancelled: boolean }>();
  private _onData: ((sessionId: string, chunk: string) => void) | undefined;
  private _maxBytes: number;
  private readonly _onExit: ((sessionId: string, info: { exitCode: number; signal?: number }) => void) | undefined;

  constructor(opts: SessionManagerOptions = {}) {
    this._onData = opts.onData;
    this._maxBytes = opts.maxBytes ?? MAX_BUFFER_BYTES;
    this._onExit = opts.onExit;
  }

  async create(input: SessionManagerCreateInput): Promise<CreateSessionOutput> {
    // getDefaultShell() 已处理平台默认(Windows→powershell.exe;Mac/Linux 校验 $SHELL
    // 后回退)。旧实现 `process.env.SHELL ?? '/bin/zsh'` 在 Windows 无 $SHELL 时会 spawn
    // 字面量 /bin/zsh 崩溃,且不校验 $SHELL。见 cross-platform-audit P0。
    const shell = input.shell ?? getDefaultShell();
    if (input.session_id !== undefined) {
      if (input.session_id.length === 0) {
        throw new RangeError(`Session id must be non-empty`);
      }
      if (this.sessions.has(input.session_id) || this.pendingCreates.has(input.session_id)) {
        throw new RangeError(`Session id "${input.session_id}" already in use`);
      }
    }
    const id = input.session_id ?? randomUUID();
    if (input.args !== undefined && !Array.isArray(input.args)) {
      throw new TypeError(`args must be a string[] when provided`);
    }
    // 唯一的 await(shell 校验)期间登记「创建中」占位:查重算上它(并发同 id 创建不会都通过);kill / dispose
    // 该 id 时标记取消 —— 否则 kill 对未登记 id 是空操作,校验返回后照常 spawn 并登记 → 无人认领的孤儿 PTY。
    const pending = { cancelled: false };
    this.pendingCreates.set(id, pending);
    try {
      await validateShellExecutable(shell);
    } finally {
      this.pendingCreates.delete(id);
    }
    if (pending.cancelled) {
      throw codedError('SESSION_CREATE_CANCELLED', `Session "${id}" was killed while being created`);
    }
    const args = input.args ?? [];
    const cwd = input.cwd ? path.resolve(input.cwd) : process.cwd();
    const cols = input.cols ?? DEFAULT_COLS;
    const rows = input.rows ?? DEFAULT_ROWS;
    const title = input.name || path.basename(cwd) || 'terminal';
    const pty = spawn(shell, args, {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env: { ...process.env, TERM: process.env.TERM || 'xterm-256color', ...input.env },
    });
    const buffer = new SessionBuffer(this._maxBytes);
    const state: SessionState = {
      id,
      pty,
      buffer,
      createdAt: Date.now(),
      cwd,
      title,
      exitCode: null,
      disposables: [],
      origin: input.agentLabel ? 'agent' : 'user',
      agentLabel: input.agentLabel,
    };

    state.disposables.push(
      pty.onData((chunk) => {
        buffer.push(chunk);
        if (this._onData) {
          try {
            this._onData(id, chunk);
          } catch {
            /* swallow — library layer, no stderr noise (P1-4) */
          }
        }
      }),
    );
    state.disposables.push(
      pty.onExit(({ exitCode, signal }) => {
        state.exitCode = exitCode;
        if (this._onExit) {
          try {
            this._onExit(id, { exitCode, signal });
          } catch {
            /* swallow — library layer */
          }
        }
        this.removeSession(id);
      }),
    );

    this.sessions.set(id, state);

    if (input.autorun) {
      setTimeout(() => {
        if (this.sessions.has(id)) {
          pty.write(`${input.autorun}\r`);
        }
      }, autorunDelayMs());
    }

    return { session_id: id, pid: pty.pid };
  }

  async list(): Promise<ListSessionsOutput> {
    const sessions: ListSessionItem[] = [...this.sessions.values()].map((session) => ({
      session_id: session.id,
      title: session.title,
      cwd: session.cwd,
      origin: session.origin,
      ...(session.agentLabel ? { agent_label: session.agentLabel } : {}),
      created_at: session.createdAt,
      exit_code: session.exitCode,
    }));
    return { sessions };
  }

  async sendInput(input: SendInputInput): Promise<SendInputOutput> {
    this.getSession(input.session_id).pty.write(input.data);
    return {};
  }

  async sendText(input: SendTextInput): Promise<SendTextOutput> {
    this.getSession(input.session_id).pty.write(input.text);
    return {};
  }

  async pressKey(input: PressKeyInput): Promise<PressKeyOutput> {
    this.getSession(input.session_id).pty.write(KEY_BYTES[input.key]);
    return {};
  }

  async readOutput(input: ReadOutputInput): Promise<ReadOutputOutput> {
    const { chunks, nextSeq, truncated } = this.getSession(input.session_id).buffer.readSince(input.since_seq);
    const text = chunks.map((chunk) => chunk.data).join('');
    const normalized = input.strip_ansi ? stripAnsi(text) : text;
    let lines = normalized.split(/\r?\n/);
    if (lines.at(-1) === '') {
      lines = lines.slice(0, -1);
    }

    const maxLines = input.max_lines ?? lines.length;
    const limited = lines.slice(Math.max(0, lines.length - maxLines));

    return {
      lines: limited,
      // Raw byte stream preserved — NO splitting/line normalization AND NOT
      // subject to strip_ansi. `strip_ansi` only cleans `lines`; `data` is
      // always the original bytes. TUI consumers MUST use this — Claude/Codex/
      // htop ink-based CLIs render spinner frames via `\r` cursor returns
      // (without `\n`), so splitting on `/\r?\n/` + rejoining OR stripping ANSI
      // corrupts cursor positioning. (Polish round-5: previously `data:
      // normalized` leaked strip_ansi into `data`, contradicting the schema's
      // "original byte stream preserved" contract — no consumer read `data`
      // with strip_ansi:true, so this restores the documented behavior.)
      data: text,
      next_seq: nextSeq,
      // `truncated` signals REAL data loss — chunks the byte-capped SessionBuffer
      // evicted before this since_seq — matching its meaning everywhere else
      // (SessionBuffer.readSince / getBufferSnapshot / session-buffer tests). It
      // must NOT be set merely because `max_lines` clipped the returned `lines`:
      // that drops nothing (data stays complete, next_seq advances), and OR-ing
      // it in made clients false-alarm "data lost" on normal max_lines use.
      truncated,
    };
  }

  /**
   * Pull-based raw buffer snapshot for non-MCP consumers (e.g. Electron
   * renderer attach via IPC). Returns the concatenated raw byte stream
   * (ANSI escapes preserved — not stripped) since `options.sinceSeq`
   * (default 0 = full history).
   *
   * Throws SESSION_NOT_FOUND if the session is unknown — same contract as
   * sendInput / sendText / pressKey / resize / readOutput. Continuo
   * `terminal.service.getBufferSnapshot` wraps and maps to empty for IPC
   * backward compatibility (议题 NEED-INFO-1=b).
   *
   * Note: `nextSeq` is a library cursor (use for incremental pulls); IPC
   * payloads in Continuo do not forward this field.
   */
  getBufferSnapshot(
    sessionId: string,
    options?: { sinceSeq?: number },
  ): { data: string; nextSeq: number; truncated: boolean } {
    const { chunks, nextSeq, truncated } = this.getSession(sessionId).buffer.readSince(options?.sinceSeq ?? 0);
    const data = chunks.map((chunk) => chunk.data).join('');
    return { data, nextSeq, truncated };
  }

  async kill(input: SessionManagerKillInput): Promise<KillOutput> {
    const initialSignal = input.signal ?? 'SIGTERM';
    const grace = input.gracePeriodMs ?? 0;
    const session = this.sessions.get(input.session_id);
    if (!session) {
      // 仍在 create 的 await 中:标记取消,create 不再 spawn(见 create)。
      const pending = this.pendingCreates.get(input.session_id);
      if (pending) pending.cancelled = true;
      return {};
    }

    try {
      session.pty.kill(initialSignal);
    } catch {
      /* node-pty swallows internally; mirror that */
    }
    if (grace > 0 && initialSignal !== 'SIGKILL') {
      await new Promise<void>((resolve) => setTimeout(resolve, grace));
      if (this.sessions.has(input.session_id) && session.exitCode === null) {
        try {
          session.pty.kill('SIGKILL');
        } catch {
          /* swallow */
        }
      }
    }
    this.removeSession(input.session_id);

    return {};
  }

  /**
   * Resize the PTY for a session.
   *
   * Errors from node-pty's pty.resize() (EBADF / ENOTTY / EINVAL etc.) are
   * propagated to the caller — no internal catch. Unknown session_id throws
   * a typed error via getSession() with code === 'SESSION_NOT_FOUND'.
   */
  async resize(input: { session_id: string; cols: number; rows: number }): Promise<void> {
    const session = this.getSession(input.session_id);
    session.pty.resize(input.cols, input.rows);
  }

  async dispose(): Promise<void> {
    // Awaiting all kills ensures every PTY has had SIGTERM sent (and the
    // removeSession bookkeeping completed) before this returns. The main()
    // shutdown handler uses this to give live shells a chance to exit
    // cleanly before the Node process itself exits. Idempotent: a second
    // call sees an empty sessions Map and returns immediately. In-flight creates are cancelled too.
    for (const pending of this.pendingCreates.values()) pending.cancelled = true;
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.kill({ session_id: id, signal: 'SIGTERM', gracePeriodMs: 0 })));
  }

  private getSession(sessionId: string): SessionState {
    const session = this.sessions.get(sessionId);
    if (!session) {
      // Tag the error with a stable machine code so MCP clients can detect
      // "session is gone" without parsing the human-readable message. The
      // message prefix is also stable as a fallback for older clients.
      // Round-5 audit P2: hardens round-4's regex-only detection in attach.
      const err = new Error(`Session not found: ${sessionId}`) as Error & { code: string };
      err.code = 'SESSION_NOT_FOUND';
      throw err;
    }
    return session;
  }

  private removeSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    for (const disposable of session.disposables) {
      disposable.dispose();
    }
    this.sessions.delete(sessionId);
  }
}
