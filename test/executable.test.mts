import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { clearCommandPathCache, loginShellArgv, resolveCommandPath } from '../src/herdr/executable.ts';

test('啟動前把指令解析成絕對路徑：先查 PATH，再查登入 shell', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-exec-'));
  try {
    const onPath = join(dir, 'path-bin');
    const shellOnly = join(dir, 'shell-bin');
    await mkdir(onPath); await mkdir(shellOnly);
    await writeFile(join(onPath, 'pi'), '#!/bin/sh\n'); await chmod(join(onPath, 'pi'), 0o755);
    await writeFile(join(shellOnly, 'pi'), '#!/bin/sh\n'); await chmod(join(shellOnly, 'pi'), 0o755);
    // 假的登入 shell：只回報 shell-bin 中的指令位置。
    const shell = join(dir, 'fake-shell');
    await writeFile(shell, `#!/bin/sh\nname=\${2##* }\n[ -x "${shellOnly}/$name" ] && echo "${shellOnly}/$name"\n`);
    await chmod(shell, 0o755);

    clearCommandPathCache();
    assert.equal(await resolveCommandPath('pi', { pathEnv: onPath, shell }), join(onPath, 'pi'));
    clearCommandPathCache();
    assert.equal(await resolveCommandPath('pi', { pathEnv: '/nonexistent', shell }), join(shellOnly, 'pi'));
    clearCommandPathCache();
    assert.equal(await resolveCommandPath('missing', { pathEnv: onPath, shell }), 'missing');
    assert.equal(await resolveCommandPath('pi; rm -rf /', { pathEnv: onPath, shell }), 'pi; rm -rf /');
  } finally {
    clearCommandPathCache();
    await rm(dir, { recursive: true, force: true });
  }
});

test('原生 agent 經由登入 shell 啟動，參數不經字串拼接', async () => {
  assert.deepEqual(
    await loginShellArgv(['pi', '--model', "it's; rm"], { shell: '/bin/zsh', platform: 'darwin' }),
    ['/bin/zsh', '-ilc', 'exec "$0" "$@"', 'pi', '--model', "it's; rm"],
  );
  // 不相容的 shell 或 Windows 改為只解析路徑。
  assert.deepEqual(await loginShellArgv(['missing-cmd', '-x'], { shell: '/usr/bin/fish', pathEnv: '/nonexistent', platform: 'darwin' }), ['missing-cmd', '-x']);
  assert.deepEqual(await loginShellArgv(['claude'], { shell: '/bin/zsh', platform: 'win32' }), ['claude']);
});
