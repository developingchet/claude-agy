export type AgyRole = 'general' | 'worker' | 'reviewer' | 'researcher';

export interface AgyRunRecord {
  agentId: string;
  role: AgyRole;
  subagentType: string;
  toolUseId: string;
  turnId?: string;
  prompt: string;
  cwd: string;
  status: 'starting' | 'running' | 'done' | 'error' | 'aborted' | 'orphaned';
  phase: 'init' | 'tool' | 'subagent' | 'done' | 'aborted' | 'orphaned' | 'budget_capped';
  model: string | null;
  requestedModel?: string | null;
  /** Provider CLI of the run: agy (default), codex, gemini, copilot or opencode. */
  provider?: string | null;
  transport: string | null;
  mode: string | null;
  conversationId: string | null;
  agyPid: number | null;
  agyStartedAt?: number | null;
  cancelFile: string | null;
  steps: number;
  activeTool: string | null;
  lastTool: string | null;
  lastPreview: string;
  transcript?: string[];
  /** A client-enforced run waiting for the person to answer a permission question. */
  pendingApproval?: {
    id: string;
    tool: string;
    command: string;
    path: string;
    url: string;
  } | null;
  subagentCount: number;
  subagentActive: number;
  elapsedMs: number;
  durationMs: number;
  exitCode: number | null;
  budget?: {
    limit: number;
    used: number;
    provider: 'not_launched';
  };
  startedAt?: number;
  updatedAt: number;
}

export interface AgyRunsState {
  [agentId: string]: AgyRunRecord;
}

declare module 'claude-code' {
  interface PluginState {
    agy: {
      runs: AgyRunsState;
      pane_hidden?: boolean;
      native_dispatch_budget?: {
        limit: number;
        keys: string[];
      };
    };
  }
}
