export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'error' | 'unknown';

export interface AgentSession {
  agent: string;
  kind: 'id' | 'path';
  source: string;
  value: string;
  transcript_path?: string;
}

export interface WorkspaceInfo {
  workspace_id: string;
  label: string;
  number: number;
  focused: boolean;
  cwd?: string;
  desktop?: boolean;
  active_tab_id?: string;
  agent_status?: AgentStatus;
  tab_count?: number;
  pane_count?: number;
}

export interface SpaceInfo {
  space_id: string;
  workspace_id: string;
  label: string;
  focused: boolean;
  desktop_id?: string;
}

export interface TabInfo {
  tab_id: string;
  workspace_id: string;
  space_id?: string;
  label: string;
  number: number;
  focused: boolean;
  agent_status?: AgentStatus;
  pane_count?: number;
}

export interface PaneInfo {
  pane_id: string;
  terminal_id?: string;
  core_id?: string;
  instance_id?: string;
  shell?: boolean;
  tab_id: string;
  workspace_id: string;
  focused: boolean;
  cwd?: string;
  foreground_cwd?: string;
  agent?: string | null;
  display_agent?: string | null;
  /** agent 名稱。只在 snapshot.agents 中出現。 */
  name?: string | null;
  /** pane 標籤。 */
  label?: string | null;
  title?: string | null;
  agent_status?: AgentStatus;
  agent_session?: AgentSession;
  terminal_title?: string;
  terminal_title_stripped?: string;
  /** 終端機建立時間（Unix 毫秒），新 session 沒有 hook 紀錄時用來比對 rollout。 */
  created_ms?: number;
}

export interface Snapshot {
  workspaces: WorkspaceInfo[];
  spaces: SpaceInfo[];
  tabs: TabInfo[];
  panes: PaneInfo[];
  agents: PaneInfo[];
  desktop_authoritative?: boolean;
  focused_workspace_id?: string;
  focused_tab_id?: string;
  focused_pane_id?: string;
}

export interface WorktreeInfo {
  path: string;
  branch?: string;
  label?: string;
  is_linked_worktree: boolean;
  is_detached: boolean;
  is_bare: boolean;
  is_prunable?: boolean;
  open_workspace_id?: string | null;
}

export interface WorktreeList {
  source: {
    repo_root: string;
    repo_name: string;
    source_checkout_path: string;
    source_workspace_id?: string | null;
  };
  worktrees: WorktreeInfo[];
}
