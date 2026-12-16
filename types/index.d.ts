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
  phase: 'init' | 'tool' | 'subagent' | 'done' | 'aborted' | 'orphaned' | 'cancellation_requested' | 'budget_capped';
  model: string | null;
  requestedModel?: string | null;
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
  /** When Cancel was pressed in the run pane; the next press force-stops the child. */
  cancelRequestedAt?: number | null;
  /** The wrapper's token and cost budget while the run streams. */
  liveBudget?: AgyBudgetSummary | null;
  /** What the pane keeps of the finished run's envelope, every list bounded. */
  detail?: AgyRunDetail | null;
}

export type AgyScalars = Record<string, string | number | boolean>;

export interface AgyBudgetSummary {
  measurement?: string;
  limits: AgyScalars | null;
  used: AgyScalars | null;
  exceeded: string | null;
}

export interface AgyRunDetail {
  status: string | null;
  error: string | null;
  usage: Record<string, number> | null;
  budget: AgyBudgetSummary | null;
  warnings: string[];
  moreWarnings: number;
  deniedActions: string[];
  moreDeniedActions: number;
  policyDecisions: { tool: string; target: string; decision: string; source: string; rule: string }[];
  moreDecisions: number;
  policyViolations: { tool: string; access: string; target: string; decision: string; reason: string; reverted: boolean }[];
  moreViolations: number;
  changedFiles: {
    added: string[];
    modified: string[];
    deleted: string[];
    total: number;
    skipped: boolean;
    error: string | null;
  } | null;
  /** Whole hunks of files no policy refused, at most 6000 characters. */
  diff: string | null;
  diffFiles: number;
  diffOmitted: number;
  diffTruncated: boolean;
}

export interface AgyRunsState {
  [agentId: string]: AgyRunRecord;
}

declare module 'claude-code' {
  interface PluginState {
    agy: {
      runs: AgyRunsState | {
        schema: 2;
        records: AgyRunsState;
        archived: {
          tracked: number;
          measured: number;
          tokens: number | null;
          priced: number;
          estimated_usd: number | null;
          unresolved: number;
        };
      };
      pane_hidden?: boolean;
      /** The run the pane shows in detail; null or absent shows every run. */
      pane_selected?: string | null;
      native_dispatch_budget?: {
        limit: number;
        keys: string[];
      };
    };
  }
}
