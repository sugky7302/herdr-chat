import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const COMMAND_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

export interface ResolveOptions {
  /** 要搜尋的 PATH。預設為 VS Code 擴充功能主機的 PATH。 */
  pathEnv?: string;
  /** 用來查詢登入 PATH 的 shell。預設為 $SHELL。 */
  shell?: string;
  platform?: NodeJS.Platform;
}

const cache = new Map<string, string>();

async function isExecutable(file: string): Promise<boolean> {
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile()) return false;
    await fs.access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Herdr Core 以自己的 PATH 執行 argv，這個 PATH 可能沒有 pnpm、bun 等使用者目錄。
 * 啟動前先把指令名稱解析成絕對路徑：先查 VS Code 的 PATH，再查登入 shell 的 PATH。
 * 找不到時回傳原名稱，由 Core 回報錯誤。
 */
export async function resolveCommandPath(command: string, options: ResolveOptions = {}): Promise<string> {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32' || !COMMAND_NAME.test(command)) return command;
  const cached = cache.get(command);
  if (cached && await isExecutable(cached)) return cached;

  for (const dir of (options.pathEnv ?? process.env.PATH ?? '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, command);
    if (await isExecutable(candidate)) {
      cache.set(command, candidate);
      return candidate;
    }
  }

  const shell = options.shell ?? process.env.SHELL;
  if (shell && path.isAbsolute(shell)) {
    try {
      // command 已通過 COMMAND_NAME 檢查，只含安全字元。
      const { stdout } = await run(shell, ['-ilc', `command -v ${command}`], { timeout: 5000 });
      const found = stdout.trim().split('\n').pop()?.trim();
      if (found && path.isAbsolute(found) && await isExecutable(found)) {
        cache.set(command, found);
        return found;
      }
    } catch {
      // 登入 shell 無法執行或找不到指令時，交給 Core 回報。
    }
  }
  return command;
}

const POSIX_SHELLS = new Set(['zsh', 'bash', 'sh', 'ksh', 'dash']);

/**
 * 透過使用者的登入 shell 啟動 agent，讓 agent 取得與終端機相同的 PATH 與環境變數
 * （例如寫在 ~/.zshrc 的 API 金鑰）。shell 以 exec 讓出位置，agent 仍是前景程序。
 * 參數以 "$0" "$@" 傳遞，不經過字串拼接，所以不需要 shell 引號。
 * 不支援的平台或 shell 只把指令解析成絕對路徑。
 */
export async function loginShellArgv(argv: string[], options: ResolveOptions = {}): Promise<string[]> {
  const [command, ...args] = argv;
  const platform = options.platform ?? process.platform;
  const shell = options.shell ?? process.env.SHELL;
  if (command && platform !== 'win32' && shell && path.isAbsolute(shell) && POSIX_SHELLS.has(path.basename(shell))) {
    return [shell, '-ilc', 'exec "$0" "$@"', command, ...args];
  }
  return command ? [await resolveCommandPath(command, options), ...args] : argv;
}

/** 測試用：清除快取。 */
export function clearCommandPathCache(): void {
  cache.clear();
}
