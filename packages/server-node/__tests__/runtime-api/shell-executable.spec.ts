import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  it('不带路径的命令名不校验,交给 node-pty 按 PATH 查找(行为不变)', async () => {
    const sm = new SessionManager();
    await sm.create({ shell: 'bash', cwd: dir });
    expect(ptyMocks.spawn).toHaveBeenCalledWith('bash', expect.any(Array), expect.any(Object));
  });
});
