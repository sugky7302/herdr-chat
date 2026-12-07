#!/usr/bin/env node
// 一鍵：建置 → 打包 vsix → 安裝到 VS Code → 嘗試自動重新載入視窗。
//
// 用法：
//   node scripts/install.mjs               # 完整流程（含自動 reload）
//   node scripts/install.mjs --no-reload   # 只建置、打包、安裝
//   node scripts/install.mjs --skip-tests  # 略過測試
//
// 自動 reload 使用 macOS 的 AppleScript 送出「Developer: Reload Window」。
// 第一次執行時，終端機（Terminal / iTerm）需要「輔助使用（Accessibility）」權限：
//   系統設定 → 隱私權與安全性 → 輔助使用 → 加入你的終端機 App。
// 若權限不足，腳本會印出提示，改為手動按 Cmd+Shift+P → Reload Window。

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const reload = !args.has('--no-reload');
const skipTests = args.has('--skip-tests');

const log = (message) => console.log(`\x1b[36m▸\x1b[0m ${message}`);
const done = (message) => console.log(`\x1b[32m✔\x1b[0m ${message}`);
const warn = (message) => console.log(`\x1b[33m!\x1b[0m ${message}`);

function run(command, commandArgs, options = {}) {
  return execFileSync(command, commandArgs, { cwd: root, stdio: 'inherit', ...options });
}

const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const vsix = path.join(root, `${pkg.name}-${pkg.version}.vsix`);

// 1. 型別與測試（測試已包含型別以外的行為驗證）
try {
  log('型別檢查…');
  run('npx', ['tsc', '--noEmit']);
  if (!skipTests) {
    log('執行測試…');
    run('npm', ['test', '--silent'], { stdio: 'pipe' });
    done('測試通過');
  }
} catch (error) {
  console.error('\x1b[31m✘\x1b[0m 型別或測試失敗，中止安裝。');
  if (error?.stdout) process.stderr.write(String(error.stdout));
  process.exit(1);
}

// 2. 建置與打包
log('建置 webview 與擴充功能…');
run('npm', ['run', 'build', '--silent']);
log('打包 vsix…');
run('npx', ['@vscode/vsce', 'package', '--no-dependencies', '--allow-missing-repository', '--out', vsix]);
if (!existsSync(vsix)) {
  console.error('\x1b[31m✘\x1b[0m 找不到打包產物。');
  process.exit(1);
}

// 3. 安裝（優先使用 VS Code 內建的 code CLI，其次 PATH 上的 code / code-insiders）
const candidates = [
  '/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code',
  '/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app/bin/code',
  'code',
  'code-insiders',
];
let installed = false;
for (const candidate of candidates) {
  const isPath = candidate.includes('/');
  if (isPath && !existsSync(candidate)) continue;
  if (!isPath && !which(candidate)) continue;
  try {
    log(`安裝到 VS Code（${candidate}）…`);
    run(candidate, ['--install-extension', vsix, '--force']);
    installed = true;
    break;
  } catch {
    // 換下一個候選。
  }
}
if (!installed) {
  console.error('\x1b[31m✘\x1b[0m 找不到 VS Code CLI，請手動安裝：');
  console.error(`   ${vsix}`);
  process.exit(1);
}
done(`已安裝 ${path.basename(vsix)}`);

// 4. 自動重新載入視窗：優先用擴充功能自己的 URI handler（不需要系統權限），
//    失敗才退回 AppleScript 鍵盤自動化。重新載入成功與否以擴充功能主機是否重啟判定。
if (reload) {
  const publisher = pkg.publisher ?? 'arvin';
  const uri = `vscode://${publisher}.${pkg.name}/reload`;
  if (process.platform !== 'darwin') {
    warn(`請手動重新載入，或執行：open "${uri}"`);
  } else {
    const before = extensionHosts();
    openUri(uri);
    const reloaded = waitForReload(before);
    if (reloaded) {
      done('已重新載入 VS Code 視窗。');
    } else if (reloadWindow()) {
      done('已透過鍵盤自動化送出重新載入指令。');
    } else {
      warn('無法自動重新載入。請在 VS Code 按 Cmd+Shift+P → 輸入 Reload Window → Enter。');
      warn('（這個版本第一次安裝時需要手動 Reload 一次；之後同一指令就能自動重新載入。）');
      warn('（若想改用鍵盤自動化：系統設定 → 隱私權與安全性 → 輔助使用 → 允許你的終端機 App。）');
    }
  }
}

/** 目前所有擴充功能主機（Code Helper (Plugin)）的 PID，用來判斷視窗是否真的重新載入。 */
function extensionHosts() {
  const result = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' });
  if (result.status !== 0) return '';
  return String(result.stdout)
    .split('\n')
    .filter((line) => line.includes('Code Helper (Plugin)'))
    .map((line) => line.trim().split(/\s+/)[0])
    .sort()
    .join(',');
}

/** 送出 URI 後等擴充功能主機換新；逾時回傳 false。 */
function waitForReload(before) {
  if (!before) return false;
  for (let attempt = 0; attempt < 20; attempt++) {
    const now = extensionHosts();
    if (now && now !== before) return true;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  }
  return false;
}

function openUri(uri) {
  // macOS 的 `open` 會把 vscode:// 交給執行中的 VS Code，不會開新視窗。
  const result = spawnSync('open', [uri], { encoding: 'utf8', timeout: 10_000 });
  return result.status === 0;
}

function which(command) {
  const result = spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' });
  return result.status === 0 && String(result.stdout).trim() !== '';
}

function reloadWindow() {
  const script = `
tell application "System Events"
  set appName to "Visual Studio Code"
  if not (exists process appName) then
    if exists process "Code" then set appName to "Code"
  end if
  tell process appName
    set frontmost to true
  end tell
  delay 0.4
  keystroke "p" using {command down, shift down}
  delay 0.7
  set the clipboard to "Reload Window"
  keystroke "v" using {command down}
  delay 0.5
  key code 36
end tell
`;
  const result = spawnSync('osascript', ['-e', script], { encoding: 'utf8', timeout: 15_000 });
  return result.status === 0;
}
