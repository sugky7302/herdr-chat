import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { WorktreeInfo, WorktreeList } from './types.ts';

const git = promisify(execFile);

export async function listWorktrees(cwd: string): Promise<WorktreeList> {
  const { stdout } = await git('git', ['-C', cwd, 'worktree', 'list', '--porcelain', '-z'], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
  const worktrees: WorktreeInfo[] = [];
  let current: WorktreeInfo | undefined;
  for (const field of stdout.split('\0')) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice(9), is_linked_worktree: worktrees.length > 0, is_detached: false, is_bare: false };
      worktrees.push(current);
    } else if (current) {
      if (field.startsWith('branch refs/heads/')) current.branch = field.slice(18);
      if (field === 'bare') current.is_bare = true;
      if (field === 'detached') current.is_detached = true;
      if (field === 'prunable' || field.startsWith('prunable ')) current.is_prunable = true;
    }
  }
  const root = worktrees[0]?.path ?? cwd;
  return { source: { repo_root: root, repo_name: path.basename(root), source_checkout_path: cwd }, worktrees };
}

export async function addWorktree(cwd: string, branch: string): Promise<string> {
  const checkout = await listWorktrees(cwd);
  const { stdout } = await git('git', ['-C', cwd, 'check-ref-format', '--branch', branch], { timeout: 5000 });
  const branchName = stdout.trim();
  const open = checkout.worktrees.find((tree) => tree.branch === branchName && !tree.is_bare && !tree.is_prunable);
  if (open) return open.path;
  const parent = path.join(homedir(), '.herdr', 'worktrees', checkout.source.repo_name);
  const directoryName = branchName.replaceAll('/', '-');
  const standardPath = path.join(parent, directoryName);
  const taken = await lstat(standardPath).then(() => true, (error) => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const suffix = taken
    ? '-' + createHash('sha256').update(checkout.source.repo_root).update('\0').update(branchName).digest('hex').slice(0, 12)
    : '';
  const destination = path.join(parent, directoryName + suffix);
  const exists = await git('git', ['-C', cwd, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], { timeout: 5000 })
    .then(() => true, (error) => { if (error.code === 1) return false; throw error; });
  await mkdir(parent, { recursive: true });
  const args = exists ? ['--', destination, branchName] : ['-b', branchName, '--', destination];
  await git('git', ['-C', cwd, 'worktree', 'add', ...args], { timeout: 120_000 });
  return destination;
}
