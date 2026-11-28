import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDefaultShell, isAllowedShell, resolveDefaultShell } from '../../src/index.js';

let originalShell: string | undefined;

beforeEach(() => {
  originalShell = process.env.SHELL;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalShell === undefined) {
    delete process.env.SHELL;
  } else {
    process.env.SHELL = originalShell;
  }
});

function mockPlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
}

describe('host shell policy helpers', () => {
  it('T1 allows Homebrew zsh', () => {
    expect(isAllowedShell('/opt/homebrew/bin/zsh')).toBe(true);
  });

  it('T2 allows /usr/bin/zsh', () => {
    expect(isAllowedShell('/usr/bin/zsh')).toBe(true);
  });

  it('T3 rejects shell-like names outside the allowlist prefixes', () => {
    expect(isAllowedShell('/tmp/evil-zsh')).toBe(false);
  });

  it('T4 allows PowerShell on Windows', () => {
    mockPlatform('win32');

    expect(isAllowedShell('powershell.exe')).toBe(true);
  });

  it('T5 rejects unknown executables on Windows', () => {
    mockPlatform('win32');

    expect(isAllowedShell('evil.exe')).toBe(false);
  });

  it('T6 returns allowed SHELL on Unix', () => {
    process.env.SHELL = '/bin/zsh';

    expect(getDefaultShell()).toBe('/bin/zsh');
  });

  it('T7 falls back to /bin/sh when SHELL is not allowed on Unix', () => {
    // /bin/sh 是 POSIX 必备,zsh 在多数 Linux 不存在(跨平台审计 P1)。
    process.env.SHELL = '/tmp/evil';

    expect(getDefaultShell()).toBe('/bin/sh');
  });

  it('T7b falls back to /bin/sh when SHELL is unset on Unix', () => {
    delete process.env.SHELL;

    expect(getDefaultShell()).toBe('/bin/sh');
  });

  it('T8 returns powershell.exe on Windows', () => {
    mockPlatform('win32');
    process.env.SHELL = '/bin/zsh';

    expect(getDefaultShell()).toBe('powershell.exe');
  });
});

// ---------------------------------------------------------------------------
// Linux:$SHELL 位于非标准目录(NixOS /run/current-system/sw/bin、Linuxbrew、
// ~/.cargo/bin 等)。来自 $SHELL 环境变量本身的默认 shell 放宽为:绝对路径 +
// realpath 后存在且是可执行普通文件 + 文件名(原路径与 realpath 两者)在已知 shell
// 白名单内。renderer / 外部传入的任意路径规则不变;回退 /bin/sh 时给出原因。
// ---------------------------------------------------------------------------
describe('Linux $SHELL outside standard prefixes', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-shell-policy-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeFile(rel: string, mode = 0o755): string {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '#!/bin/sh\n');
    fs.chmodSync(p, mode);
    return p;
  }

  function makeLink(rel: string, target: string): string {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.symlinkSync(target, p);
    return p;
  }

  it('L1 accepts an executable zsh in a non-standard directory (NixOS-like)', () => {
    mockPlatform('linux');
    const zsh = makeFile('run/current-system/sw/bin/zsh');
    process.env.SHELL = zsh;

    expect(resolveDefaultShell()).toEqual({ shell: zsh });
    expect(getDefaultShell()).toBe(zsh);
    // host(Continuo)会对 getDefaultShell() 的结果再跑一次 isAllowedShell。
    expect(isAllowedShell(zsh)).toBe(true);
  });

  it('L1b accepts a symlinked shell whose target is also a whitelisted shell (Nix store / Linuxbrew)', () => {
    mockPlatform('linux');
    const real = makeFile('nix/store/abc-zsh-5.9/bin/zsh');
    const link = makeLink('home/linuxbrew/.linuxbrew/bin/zsh', real);
    process.env.SHELL = link;

    expect(getDefaultShell()).toBe(link);
    expect(isAllowedShell(link)).toBe(true);
  });

  it.each(['nu', 'xonsh', 'pwsh', 'ksh', 'csh', 'fish', 'bash'])(
    'L1c accepts VSCode-recognised shell %s from $SHELL',
    (name) => {
      mockPlatform('linux');
      const p = makeFile(`home/u/.cargo/bin/${name}`);
      process.env.SHELL = p;

      expect(resolveDefaultShell()).toEqual({ shell: p });
    },
  );

  it('L2 rejects a non-executable file with reason not-executable', () => {
    mockPlatform('linux');
    const p = makeFile('opt/bin/zsh', 0o644);
    process.env.SHELL = p;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'not-executable',
      rejectedShell: p,
    });
    expect(isAllowedShell(p)).toBe(false);
  });

  // 与标准前缀下已卸载的 $SHELL 一致:不静默回退 /bin/sh,原样返回,由 SessionManager.create
  // 报 SHELL_NOT_FOUND(见 runtime-api/shell-executable.spec.ts)。
  it('L3 keeps a missing shell-named path so create can report SHELL_NOT_FOUND', () => {
    mockPlatform('linux');
    const p = path.join(root, 'nope/bin/zsh');
    process.env.SHELL = p;

    expect(resolveDefaultShell()).toEqual({ shell: p });
    expect(isAllowedShell(p)).toBe(true);
  });

  it('L3b a missing path with a non-shell name is still rejected by name', () => {
    mockPlatform('linux');
    const p = path.join(root, 'nope/bin/evil');
    process.env.SHELL = p;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'name-not-allowed',
      rejectedShell: p,
    });
    expect(isAllowedShell(p)).toBe(false);
  });

  it.each(['zsh', 'bin/zsh', './zsh'])('L4 rejects relative $SHELL %s with reason not-absolute', (rel) => {
    mockPlatform('linux');
    process.env.SHELL = rel;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'not-absolute',
      rejectedShell: rel,
    });
    expect(isAllowedShell(rel)).toBe(false);
  });

  it('L5 rejects an executable whose name is not a known shell', () => {
    mockPlatform('linux');
    const p = makeFile('opt/bin/evil');
    process.env.SHELL = p;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'name-not-allowed',
      rejectedShell: p,
    });
    expect(isAllowedShell(p)).toBe(false);
  });

  it('L5b rejects /bin/false style non-shell $SHELL (VSCode special-cases it)', () => {
    mockPlatform('linux');
    const p = makeFile('opt/bin/false');
    process.env.SHELL = p;

    expect(resolveDefaultShell().fallbackReason).toBe('name-not-allowed');
  });

  it('L6 rejects a shell-named symlink that points to a non-shell executable', () => {
    mockPlatform('linux');
    const evil = makeFile('tmp/payload');
    const link = makeLink('opt/bin/zsh', evil);
    process.env.SHELL = link;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'name-not-allowed',
      rejectedShell: link,
    });
    expect(isAllowedShell(link)).toBe(false);
  });

  it('L6b keeps a directory named like a shell so create can report SHELL_NOT_A_FILE', () => {
    mockPlatform('linux');
    const dir = path.join(root, 'opt/bin/zsh');
    fs.mkdirSync(dir, { recursive: true });
    process.env.SHELL = dir;

    expect(resolveDefaultShell()).toEqual({ shell: dir });
  });

  it('L6c rejects a shell-named symlink to a non-shell-named directory', () => {
    mockPlatform('linux');
    const target = path.join(root, 'tmp/payload-dir');
    fs.mkdirSync(target, { recursive: true });
    const link = makeLink('opt/bin/zsh', target);
    process.env.SHELL = link;

    expect(resolveDefaultShell().fallbackReason).toBe('name-not-allowed');
  });

  it('L7 renderer/external paths keep the prefix rule: a valid non-standard shell is rejected unless it IS $SHELL', () => {
    mockPlatform('linux');
    const zsh = makeFile('run/current-system/sw/bin/zsh');
    const other = makeFile('home/u/.cargo/bin/nu');

    delete process.env.SHELL;
    expect(isAllowedShell(zsh)).toBe(false);

    process.env.SHELL = zsh;
    expect(isAllowedShell(other)).toBe(false);
    expect(isAllowedShell('/tmp/evil-zsh')).toBe(false);
    // 标准前缀规则照旧(不触碰文件系统)。
    expect(isAllowedShell('/usr/bin/zsh')).toBe(true);
    expect(isAllowedShell('/usr/bin/nu')).toBe(false);
  });

  it('L7b standard-prefix $SHELL keeps old behaviour (accepted without fs checks)', () => {
    mockPlatform('linux');
    process.env.SHELL = '/usr/bin/zsh';

    expect(resolveDefaultShell()).toEqual({ shell: '/usr/bin/zsh' });
  });

  it('L8 unset $SHELL reports reason unset', () => {
    mockPlatform('linux');
    delete process.env.SHELL;

    expect(resolveDefaultShell()).toEqual({ shell: '/bin/sh', fallbackReason: 'unset' });
  });

  it('L9 macOS behaviour unchanged: non-standard $SHELL still falls back, with reason not-in-allowlist', () => {
    mockPlatform('darwin');
    const zsh = makeFile('run/current-system/sw/bin/zsh');
    process.env.SHELL = zsh;

    expect(resolveDefaultShell()).toEqual({
      shell: '/bin/sh',
      fallbackReason: 'not-in-allowlist',
      rejectedShell: zsh,
    });
    expect(getDefaultShell()).toBe('/bin/sh');
    expect(isAllowedShell(zsh)).toBe(false);
  });

  it('L10 Windows behaviour unchanged: powershell.exe, no fallback reason, $SHELL path not allowed', () => {
    mockPlatform('win32');
    // Windows 仍是纯 basename 白名单(不含 nu),$SHELL 不带来例外。
    const nu = makeFile('home/u/.cargo/bin/nu');
    process.env.SHELL = nu;

    expect(resolveDefaultShell()).toEqual({ shell: 'powershell.exe' });
    expect(isAllowedShell(nu)).toBe(false);
  });
});
