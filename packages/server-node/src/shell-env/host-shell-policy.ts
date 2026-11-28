/**
 * Host helper for shell allowlist policy. Not invoked by SessionManager —
 * host wrapper (e.g. Continuo IPC) calls explicitly to vet user-supplied shells.
 * Moved from Continuo electron/shared/terminal-shells.ts in 2026-05-25 migration.
 */

import fs from 'node:fs';
import path from 'node:path';

const SHELL_NAMES = [
  'zsh',
  'bash',
  'sh',
  'fish',
  // Windows
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'wsl.exe',
];

const UNIX_PREFIXES = [
  '/bin/',
  '/usr/bin/',
  '/usr/local/bin/',
  '/opt/homebrew/bin/',
];

/**
 * Linux 上来自 `$SHELL` 本身、但不在 UNIX_PREFIXES 下的默认 shell(NixOS
 * `/run/current-system/sw/bin`、Linuxbrew、`~/.cargo/bin` 等)允许的文件名。
 * 取 VSCode 识别的 POSIX / 通用 shell 类型(PosixShellType + nu / xonsh / pwsh),保持保守。
 */
const ENV_SHELL_NAMES = ['zsh', 'bash', 'sh', 'fish', 'ksh', 'csh', 'nu', 'xonsh', 'pwsh'];

/** 默认 shell 回退到 `/bin/sh` 的原因(`$SHELL` 被拒或缺失)。 */
export type DefaultShellFallbackReason =
  /** `$SHELL` 未设置或为空。 */
  | 'unset'
  /** `$SHELL` 不是绝对路径。 */
  | 'not-absolute'
  /** `$SHELL`(realpath 后)是普通文件但不可执行。 */
  | 'not-executable'
  /** `$SHELL` 的文件名或其 realpath 的文件名不是已知 shell。 */
  | 'name-not-allowed'
  /** 非 Linux 的 Unix(macOS 等):`$SHELL` 不在标准前缀 + 名字白名单内。 */
  | 'not-in-allowlist';

export interface DefaultShellResolution {
  /** 要使用的 shell。 */
  shell: string;
  /** 仅在 `$SHELL` 未被采用、回退到 `/bin/sh` 时存在。 */
  fallbackReason?: DefaultShellFallbackReason;
  /** 被拒的 `$SHELL` 原值(`unset` 时无)。 */
  rejectedShell?: string;
}

function isAllowedByPrefix(shellPath: string): boolean {
  const norm = path.normalize(shellPath);
  return UNIX_PREFIXES.some((pre) => {
    if (!norm.startsWith(pre)) return false;
    const name = norm.slice(pre.length);
    return SHELL_NAMES.includes(name);
  });
}

/**
 * Linux 下校验来自 `$SHELL` 的非标准目录 shell;通过返回 undefined,否则返回拒绝原因。
 * 不存在 / 不是普通文件的路径视为通过:与标准前缀下的 `$SHELL` 一致,交给
 * `SessionManager.create` 的可执行文件校验报 SHELL_NOT_FOUND / SHELL_NOT_A_FILE
 * (VSCode 同样不预检默认 shell 是否存在,由 terminalProcess._validateExecutable 报错),
 * 不再静默回退 /bin/sh 掩盖已卸载的 shell。
 */
function vetLinuxEnvShell(shellPath: string): DefaultShellFallbackReason | undefined {
  if (!path.isAbsolute(shellPath)) return 'not-absolute';
  if (!ENV_SHELL_NAMES.includes(path.basename(shellPath))) return 'name-not-allowed';
  let real: string;
  let isFile: boolean;
  try {
    real = fs.realpathSync(shellPath);
    isFile = fs.statSync(real).isFile();
  } catch {
    return undefined;
  }
  // 符号链接(Nix store / Linuxbrew Cellar)的目标文件名也必须是已知 shell,
  // 防止 shell 名字的链接指向任意可执行文件。
  if (!ENV_SHELL_NAMES.includes(path.basename(real))) return 'name-not-allowed';
  if (!isFile) return undefined;
  try {
    fs.accessSync(real, fs.constants.X_OK);
  } catch {
    return 'not-executable';
  }
  return undefined;
}

/**
 * 外部(renderer / MCP 调用方)传入的 shell 路径校验。Unix 仍是「标准前缀 + 名字」白名单;
 * 唯一例外:Linux 上与当前 `$SHELL` 完全相同且通过 `$SHELL` 校验的路径,使 host 对
 * `getDefaultShell()` 结果的二次校验能通过(它本就是不传 shell 时的默认值,不扩大可选范围)。
 */
export function isAllowedShell(shellPath: string): boolean {
  if (process.platform === 'win32') {
    const base = path.basename(path.normalize(shellPath)).toLowerCase();
    return SHELL_NAMES.includes(base);
  }
  // Unix:必须是允许的前缀 + 允许的名字
  if (isAllowedByPrefix(shellPath)) return true;
  return (
    process.platform === 'linux' &&
    shellPath === process.env['SHELL'] &&
    vetLinuxEnvShell(shellPath) === undefined
  );
}

/**
 * 解析默认 shell 并给出回退原因:优先用户 `$SHELL`(VSCode 行为);
 * 否则平台默认(Windows 用 powershell.exe;Mac/Linux 回退 /bin/sh)。
 * 回退用 /bin/sh 而非 /bin/zsh:zsh 在多数 Linux 发行版默认不存在,会导致终端
 * 创建失败;/bin/sh 是 POSIX 必备(跨平台审计 P1)。
 * Linux 上 `$SHELL` 不在标准前缀时,放宽为:绝对路径 + 文件名(原路径与 realpath)在
 * ENV_SHELL_NAMES 内 + 若是普通文件则须可执行;不存在 / 不是文件的路径原样返回,由
 * create 报错(见 vetLinuxEnvShell)。
 */
export function resolveDefaultShell(): DefaultShellResolution {
  if (process.platform === 'win32') return { shell: 'powershell.exe' };
  const envShell = process.env['SHELL'];
  if (!envShell) return { shell: '/bin/sh', fallbackReason: 'unset' };
  if (isAllowedByPrefix(envShell)) return { shell: envShell };
  const reason =
    process.platform === 'linux' ? vetLinuxEnvShell(envShell) : 'not-in-allowlist';
  if (reason === undefined) return { shell: envShell };
  return { shell: '/bin/sh', fallbackReason: reason, rejectedShell: envShell };
}

/** 默认 shell 路径(不关心回退原因时用);见 {@link resolveDefaultShell}。 */
export function getDefaultShell(): string {
  return resolveDefaultShell().shell;
}
