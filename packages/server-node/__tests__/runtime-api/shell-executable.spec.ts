import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// node-pty 对不存在的可执行文件不抛错:fork 出的 spawn-helper execvp 失败后以 1 退出,没有任何输出 →
// 宿主只能显示「退出码 1」。SessionManager.create 在 spawn 前校验(VSCode terminalProcess._validateExecutable)。
const ptyMocks = vi.hoisted(() => ({ spawn: vi.fn() }));

vi.mock('node-pty', () => ({
  spawn: ptyMocks.spawn.mockImplementation(() => ({
    onData: vi.fn(() => ({ dispose: vi.fn() })),
    onExit: vi.fn(() => ({ dispose: vi.fn() })),
    kill: vi.fn(),
    resize: vi.fn(),
    write: vi.fn(),
    pid: 4242,
  })),
}));

import { SessionManager } from '../../src/session-manager.js';

let dir: string;

beforeEach(() => {
  ptyMocks.spawn.mockClear();
  dir = mkdtempSync(path.join(tmpdir(), 'ct-shell-exe-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SessionManager.create — shell 可执行文件校验', () => {
  it('绝对路径不存在 → 拒绝,code SHELL_NOT_FOUND,不 spawn', async () => {
    const shell = path.join(dir, 'missing', 'zsh');
    const sm = new SessionManager();
    await expect(sm.create({ shell, cwd: dir })).rejects.toMatchObject({
      code: 'SHELL_NOT_FOUND',
      message: `Path to shell executable "${shell}" does not exist`,
    });
    expect(ptyMocks.spawn).not.toHaveBeenCalled();
    expect((await sm.list()).sessions).toEqual([]);
  });

  it('绝对路径是目录 → 拒绝,code SHELL_NOT_A_FILE,不 spawn', async () => {
    const sm = new SessionManager();
    await expect(sm.create({ shell: dir, cwd: dir })).rejects.toMatchObject({
      code: 'SHELL_NOT_A_FILE',
      message: `Path to shell executable "${dir}" is not a file or a symlink`,
    });
    expect(ptyMocks.spawn).not.toHaveBeenCalled();
  });

  it('存在的文件照常 spawn', async () => {
    const shell = path.join(dir, 'sh');
    writeFileSync(shell, '');
    const sm = new SessionManager();
    await sm.create({ shell, cwd: dir });
    expect(ptyMocks.spawn).toHaveBeenCalledWith(shell, expect.any(Array), expect.any(Object));
  });

  // 校验是 await:期间 kill / dispose 该 id 不能是空操作,否则 stat 返回后照常 spawn 并登记 → 无人认领的孤儿 PTY。
  it('校验期间 kill 该 id → create 以 SESSION_CREATE_CANCELLED 拒绝,不 spawn、不登记', async () => {
    const shell = path.join(dir, 'sh');
    writeFileSync(shell, '');
    const sm = new SessionManager();
    const creating = sm.create({ session_id: 's1', shell, cwd: dir });
    await sm.kill({ session_id: 's1', signal: 'SIGKILL' });
    await expect(creating).rejects.toMatchObject({ code: 'SESSION_CREATE_CANCELLED' });
    expect(ptyMocks.spawn).not.toHaveBeenCalled();
    expect((await sm.list()).sessions).toEqual([]);
    // 取消后同 id 可再创建
    await sm.create({ session_id: 's1', shell, cwd: dir });
    expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
  });

  it('校验期间 dispose → 在途 create 同样取消', async () => {
    const shell = path.join(dir, 'sh');
    writeFileSync(shell, '');
    const sm = new SessionManager();
    const creating = sm.create({ shell, cwd: dir });
    await sm.dispose();
    await expect(creating).rejects.toMatchObject({ code: 'SESSION_CREATE_CANCELLED' });
    expect(ptyMocks.spawn).not.toHaveBeenCalled();
  });

  it('同 id 的创建在途时再创建同 id → 拒绝(查重算上在途占位)', async () => {
    const shell = path.join(dir, 'sh');
    writeFileSync(shell, '');
    const sm = new SessionManager();
    const first = sm.create({ session_id: 'dup', shell, cwd: dir });
    await expect(sm.create({ session_id: 'dup', shell, cwd: dir })).rejects.toThrow('already in use');
    await first;
    expect(ptyMocks.spawn).toHaveBeenCalledTimes(1);
  });

  // Linux 非标准目录的 $SHELL(NixOS / Linuxbrew 等)不存在 / 是目录时,默认 shell 不静默回退 /bin/sh,
  // 与标准前缀下已卸载的 $SHELL 一样由 create 报错。
  describe('Linux 非标准目录的默认 $SHELL', () => {
    let originalShell: string | undefined;
    beforeEach(() => {
      originalShell = process.env.SHELL;
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    });
    afterEach(() => {
      vi.restoreAllMocks();
      if (originalShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = originalShell;
    });

    it('不存在 → SHELL_NOT_FOUND,不 spawn', async () => {
      const shell = path.join(dir, 'run', 'current-system', 'sw', 'bin', 'zsh');
      process.env.SHELL = shell;
      await expect(new SessionManager().create({ cwd: dir })).rejects.toMatchObject({
        code: 'SHELL_NOT_FOUND',
        message: `Path to shell executable "${shell}" does not exist`,
      });
      expect(ptyMocks.spawn).not.toHaveBeenCalled();
    });

    it('是目录 → SHELL_NOT_A_FILE,不 spawn', async () => {
      const shell = path.join(dir, 'zsh');
      mkdirSync(shell);
      process.env.SHELL = shell;
      await expect(new SessionManager().create({ cwd: dir })).rejects.toMatchObject({
        code: 'SHELL_NOT_A_FILE',
      });
      expect(ptyMocks.spawn).not.toHaveBeenCalled();
    });

    it('可执行的 shell → 用它 spawn', async () => {
      const shell = path.join(dir, 'zsh');
      writeFileSync(shell, '#!/bin/sh\n');
      chmodSync(shell, 0o755);
      process.env.SHELL = shell;
      await new SessionManager().create({ cwd: dir });
      expect(ptyMocks.spawn).toHaveBeenCalledWith(shell, expect.any(Array), expect.any(Object));
    });
  });

  it('不带路径的命令名不校验,交给 node-pty 按 PATH 查找(行为不变)', async () => {
    const sm = new SessionManager();
    await sm.create({ shell: 'bash', cwd: dir });
    expect(ptyMocks.spawn).toHaveBeenCalledWith('bash', expect.any(Array), expect.any(Object));
  });
});
