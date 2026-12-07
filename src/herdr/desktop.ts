import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { t } from '../l10n.ts';
import { HerdrError, resolveExecutable } from './client.ts';

const run = promisify(execFile);

export interface DesktopTerminal {
  terminal: string;
  pane: string;
  name?: string | null;
  sub_agents?: DesktopTerminal[];
}

export interface DesktopTab {
  id: string;
  name: string;
  active?: boolean;
  terminals: DesktopTerminal[];
}

export interface DesktopSpace {
  id: string;
  name: string;
  folder: string;
  machine?: string | null;
  active?: boolean;
  tabs: DesktopTab[];
}

export class HerdrDesktop {
  constructor(readonly executable?: string) {}

  async layout(): Promise<DesktopSpace[] | null> {
    try {
      const value = await this.invoke(['ls']);
      if (!Array.isArray(value?.spaces)) return null;
      return value.spaces.filter((space: DesktopSpace) => space && !space.machine
        && typeof space.id === 'string' && typeof space.name === 'string'
        && typeof space.folder === 'string' && Array.isArray(space.tabs));
    } catch {
      return null;
    }
  }

  async command(name: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.invoke(['do', name, JSON.stringify(params)]);
  }

  private async invoke(args: string[]) {
    const executable = resolveExecutable(this.executable, 'herdr-app');
    let stdout: string;
    try {
      ({ stdout } = await run(executable, args, { timeout: args[0] === 'ls' ? 1200 : 7000, maxBuffer: 4 * 1024 * 1024 }));
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
      let detail = failure.stderr?.trim();
      try {
        const response = JSON.parse(failure.stdout || '{}');
        if (typeof response.error === 'string') detail = response.error;
      } catch {
        // The CLI also emits plain-text connection errors.
      }
      throw new HerdrError('desktop_unavailable', detail || failure.message || t('The Herdr desktop window is unavailable.'), args[0] === 'do' && Boolean(failure.killed));
    }
    const result = JSON.parse(stdout || '{}');
    if (typeof result?.error === 'string') throw new HerdrError('desktop_action', result.error);
    return result;
  }
}

interface LayoutNode {
  content?: { terminal?: string };
  id?: string;
  children?: LayoutNode[];
}

export function readDesktopDocument(value: unknown): DesktopSpace[] | null {
  const document = value as { spaces?: unknown[] } | null;
  if (!Array.isArray(document?.spaces)) return null;
  const walk = (node: LayoutNode | undefined): DesktopTerminal[] => {
    if (!node || typeof node !== 'object') return [];
    if (typeof node.id === 'string' && typeof node.content?.terminal === 'string') {
      return [{ pane: node.id, terminal: node.content.terminal }];
    }
    return Array.isArray(node.children) ? node.children.flatMap(walk) : [];
  };
  return document.spaces.flatMap((raw) => {
    const space = raw as { id?: string; name?: string; folder?: string; machine?: string | null; tabs?: Array<{ id?: string; name?: string; root?: LayoutNode }> } | null;
    if (typeof space?.id !== 'string' || space.machine || typeof space.folder !== 'string' || !Array.isArray(space.tabs)) return [];
    return [{
      id: space.id, folder: space.folder, name: space.name || '',
      tabs: space.tabs.flatMap((tab) => typeof tab?.id === 'string'
        ? [{ id: tab.id, name: tab.name || '', terminals: walk(tab.root) }]
        : []),
    }];
  });
}

export function desktopMatches(view: DesktopSpace[], document: DesktopSpace[]): boolean {
  return view.length > 0 && view.length === document.length && view.every((space) => {
    const saved = document.find((candidate) => candidate.id === space.id);
    return saved && saved.tabs.length === space.tabs.length && space.tabs.every((tab) => {
      const persisted = saved.tabs.find((candidate) => candidate.id === tab?.id);
      return persisted && Array.isArray(tab.terminals) && tab.terminals.every((terminal) => {
        if (!terminal?.pane) return false;
        return persisted.terminals.some((candidate) => candidate.pane === terminal.pane && candidate.terminal === terminal.terminal);
      });
    });
  });
}
