/** Browser-facing values. Provider credentials never enter this protocol. */
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AccessMode = 'readOnly' | 'workspaceWrite' | 'fullAccess'
export type MessageStatus = 'running' | 'completed' | 'error' | 'cancelled'

/** Commands with user-configurable keyboard bindings. Shared by the browser and persisted settings validators. */
export const SHORTCUT_COMMANDS = [
  'newConversation', 'search', 'settings', 'toggleSidebar', 'rename', 'fork', 'archive', 'send', 'newline', 'alternateSend',
  'toggleInspector', 'toggleInspectorFullView',
] as const
export type ShortcutCommand = typeof SHORTCUT_COMMANDS[number]

export interface ModelRef { provider: string; modelId: string }
export interface ModelOption extends ModelRef {
  name: string; reasoning: boolean; available: boolean; contextWindow?: number; thinkingLevels?: ThinkingLevel[]
}
export interface ProviderSummary {
  id: string
  name: string
  configured: boolean
  custom: boolean
  source: 'builtin' | 'pi' | 'project'
  baseUrl?: string
  /** Environment variables this provider consults for authentication, in its own resolution order. Names only, never values. */
  envVars?: string[]
  /** The subset of `envVars` present in the server environment. */
  envConfigured?: string[]
  /** A credential for this provider is stored in auth.json. */
  storedCredential?: boolean
}
export interface ProviderModelInput {
  id: string
  name: string
  reasoning?: boolean
  contextWindow?: number
  api?: string
  baseUrl?: string
  input?: Array<'text' | 'image'>
  maxTokens?: number
  type?: string
  headers?: Record<string, string>
  compat?: Record<string, unknown>
  cost?: Record<string, unknown>
  inputLimits?: Record<string, unknown>
  thinkingLevelMap?: Record<string, unknown>
  promptCache?: Record<string, unknown>
  samplingParams?: Record<string, unknown>
  samplingParamsByThinkingLevel?: Record<string, unknown>
  [key: string]: unknown
}
export interface ProviderInput {
  id: string
  name: string
  /** Empty means "provider default": models keep their own resolved endpoint. */
  baseUrl?: string
  apiKey?: string
  models: ProviderModelInput[]
  api?: string
  headers?: Record<string, string>
  compat?: Record<string, unknown>
}
export interface ProviderConfigSummary extends ProviderSummary {
  api: string
  models: ProviderModelInput[]
  headers?: Record<string, string>
  compat?: Record<string, unknown>
  credentialConfigured: boolean
  /** Catalog this provider ships with, offered as "restore default models". */
  defaults?: ProviderModelInput[]
}
export interface ProviderTestResult {
  providerId: string
  modelId: string
  status: 'connected' | 'failed'
  checkedAt: number
  message?: string
}
export interface ModelCatalog { models: ModelOption[]; providers: ProviderSummary[]; defaultModel?: ModelRef; thinkingLevels: ThinkingLevel[] }

/** Work-details presentation modes, mirroring DSH's four-step choice. */
export const TRANSCRIPT_VIEW_MODES = ['compact', 'standard', 'detailed', 'verbose'] as const
export type TranscriptViewMode = typeof TRANSCRIPT_VIEW_MODES[number]
/** When a completed turn returns to its historical presentation. */
export const COLLAPSE_TIMINGS = ['completion', 'next-input'] as const
export type CollapseTiming = typeof COLLAPSE_TIMINGS[number]
/** Detail level for composer statistics and completed-turn usage. */
export const PERFORMANCE_USAGE_MODES = ['compact', 'detailed'] as const
export type PerformanceUsageMode = typeof PERFORMANCE_USAGE_MODES[number]
/**
 * Pi's code-mode presentation: `off` installs nothing, `on` offers `codemode` beside the
 * native tools, `only` offers the model just `codemode` and reaches every other tool from a
 * script. Mirrors the coding agent's `codemode.mode` / MCP exposure.
 */
export const CODEMODE_MODES = ['off', 'on', 'only'] as const
export type CodemodeMode = typeof CODEMODE_MODES[number]
/**
 * 内置工具加载策略：`compact` 默认仅直连程序员高频核心工具，低频/专项工具标为 deferred
 * 经 `tool_search` 或 `codemode` 按需调用，大幅降低首轮固定 Token 开销；`full` 全量直连。
 */
export const TOOL_LOADING_MODES = ['compact', 'full'] as const
export type ToolLoadingMode = typeof TOOL_LOADING_MODES[number]

export interface AppSettings {
  theme: 'system' | 'light' | 'dark'
  locale: 'zh' | 'en'
  fontSize: number
  codeFontSize: number
  terminalFontSize: number
  /** User font lists placed ahead of the built-in stack; `''` keeps the built-in stack. */
  textFontFamily: string
  codeFontFamily: string
  terminalFontFamily: string
  transcriptView: TranscriptViewMode
  collapseTiming: CollapseTiming
  performanceUsage: PerformanceUsageMode
  codingViews: boolean
  busySendMode: 'followUp' | 'steer'
  defaultModel?: ModelRef
  /** 轻量辅助模型：用于自动标题、压缩摘要、记忆提取、Commit Message 与 Explore 只读调研；缺省回退会话/默认模型。 */
  fastModel?: ModelRef
  /**
   * Models this project may use: `provider/modelId` entries, or `provider/prefix*`
   * prefix patterns. Empty means no filtering. Only affects this project's model
   * directory and selection; the Pi configuration is never rewritten.
   */
  modelAllowlist: string[]
  defaultThinkingLevel: ThinkingLevel
  defaultAccessMode: AccessMode
  /** Pi code mode for agents built from these settings; `only` hides the native tools from the model. */
  codemodeMode: CodemodeMode
  /** 内置工具加载模式：`compact` 按需加载低频工具省 Token；`full` 全量直连。 */
  toolLoading: ToolLoadingMode
  /** 跨会话项目记忆：索引注入、记忆写入与后台提取。 */
  memoryEnabled: boolean
  /** 把模型的思考（reasoning）语言固定为中文：随 personal-instructions section 每请求注入指令。 */
  chineseReasoning: boolean
  /** Show defect-analysis sessions in the ordinary sidebar; they are list-only by default. */
  showAnalysisConversations: boolean
  defaultWorkspaceId?: string
  shortcuts?: Partial<Record<ShortcutCommand, string>>
}
export type UpdateAppSettingsInput = Omit<Partial<AppSettings>, 'defaultModel' | 'fastModel' | 'defaultWorkspaceId' | 'shortcuts'> & {
  defaultModel?: ModelRef | null
  fastModel?: ModelRef | null
  defaultWorkspaceId?: string | null
  shortcuts?: AppSettings['shortcuts'] | null
}

/** How one MCP server's tools reach the model, matching Pi's `exposure` vocabulary. */
export const MCP_EXPOSURES = ['codemode', 'deferred', 'direct', 'hidden'] as const
export type McpExposure = typeof MCP_EXPOSURES[number]
export interface McpToolView { name: string; title?: string; description?: string; exposure: McpExposure }
/**
 * One server in the user-level `mcp.json` this runtime imported (read-only). The browser never
 * receives credentials: `headers`/`env` stay on the server and only a boolean connection state
 * plus the tool catalog cross the protocol.
 */
export interface McpServerView {
  name: string
  transport: 'stdio' | 'http'
  enabled: boolean
  description?: string
  exposure: McpExposure
  status: 'connected' | 'error' | 'disabled'
  tools: McpToolView[]
  error?: string
  /** Set when the server comes from an installed plugin instead of the user-level `mcp.json`. */
  pluginId?: string
}
/** The user-level personalization instructions the settings editor reads and writes. */
export interface PersonalizationView {
  content: string
  /** Absolute path of the `AGENTS.md` behind the editor, so the panel can show where it lives. */
  filePath: string
  limitBytes: number
}

/** One configured hook as the settings panel sees it; `index` matches the manage_hooks tool numbering. */
export interface HookEntryView {
  event: string
  matcher?: string
  index: number
  entry: {
    type: 'process' | 'command'
    command: string
    args?: string[]
    timeoutMs?: number
    enabled?: boolean
    includeNested?: boolean
    statusMessage?: string
  }
  digest: string
  /** User hooks need no trust; project hooks are trusted/pending, or blocked when the trust store is corrupt. */
  trust: 'not_required' | 'trusted' | 'pending' | 'blocked'
}
/** One hook configuration source (user-level or project-level). */
export interface HookSourceView {
  path: string
  enabled: boolean
  timeoutMs: number
  maxOutputBytes: number
  error?: string
  entries: HookEntryView[]
}
/** The hooks settings view: user source always present, project source only with a workspace. */
export interface HooksListView {
  user: HookSourceView
  project?: HookSourceView
}

/** The Pi MCP configuration as the browser sees it. */
export interface McpView {
  /** Absolute path of the user-level Pi MCP file the runtime imported. */
  configPath: string
  /** False when the file does not exist; the catalog is then empty. */
  configExists: boolean
  servers: McpServerView[]
  /** File-level problem (invalid JSON or entries): the runtime stays up and the catalog is empty. */
  error?: string
}

export interface WorkspaceSummary { id: string; name: string; path: string; createdAt: number; updatedAt: number }
export interface WorkspaceFileEntry { name: string; path: string; type: 'file' | 'directory'; size?: number; modifiedAt?: number; mimeType?: string }
export interface WorkspaceTextWindow { startLine: number; totalLines: number; clippedLines: boolean }
export interface WorkspaceFile {
  path: string
  kind: 'text' | 'image' | 'binary' | 'directory'
  mimeType: string
  size: number
  modifiedAt: number
  content?: string
  /** Present when content is a bounded excerpt of a large text file. */
  textWindow?: WorkspaceTextWindow
  data?: string
  /** The entries of a directory, when the requested path is one. */
  entries?: WorkspaceFileEntry[]
}
export interface AddWorkspaceInput { path: string; name?: string }
export interface RenameWorkspaceInput { name: string }

/** `branch` when HEAD points at a local branch, `detached` for a bare commit (ZCode `GitHeadRefType`). */
export type GitHeadRefType = 'branch' | 'detached'
export interface GitLocalBranch {
  name: string
  isCurrent: boolean
  upstreamName: string | null
  commitHash: string | null
  commitTimestampMs: number | null
}
/** One repository snapshot: the local branches plus where HEAD currently points. */
export interface GitBranchSnapshot {
  isGitAvailable: boolean
  isRepository: boolean
  repoRoot: string | null
  headRefType: GitHeadRefType
  currentBranchName: string | null
  branches: GitLocalBranch[]
}
/** ZCode's branch-blocking vocabulary (`packages/shared/src/git.ts`), minus the codes pi cannot reach. */
export type GitBranchIssueCode =
  | 'invalid-branch-name'
  | 'branch-already-exists'
  | 'target-branch-not-found'
  | 'tracked-changes-would-be-overwritten'
  | 'untracked-changes-would-be-overwritten'
  | 'conflicts-present'
  | 'operation-in-progress'
  | 'branch-in-other-worktree'
  | 'not-a-repository'
  | 'unknown'
export interface GitBranchIssue {
  code: GitBranchIssueCode
  message: string
  /** Workspace-relative files Git named as blocking the switch. */
  paths?: string[]
  detail?: string | null
}
export interface GitBranchMutation {
  ok: boolean
  action: 'switch' | 'create-and-switch'
  branchName: string | null
  didChange: boolean
  created: boolean
  snapshot: GitBranchSnapshot
  issues: GitBranchIssue[]
}
export interface SwitchGitBranchInput { branchName: string }
export interface CreateGitBranchInput { branchName: string }

/** One worktree change summarized for the status panel. */
export type GitWorktreeFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted'
export interface GitWorktreeFile {
  path: string
  status: GitWorktreeFileStatus
  added: number
  removed: number
  /** The path is part of the index (`git diff --cached`); true also when the worktree adds more edits. */
  staged: boolean
}
/**
 * ZCode's review source list. `last-turn` never reaches the server: the browser renders it
 * from the conversation's own before/after artifacts.
 */
export type GitChangeSourceId = 'unstaged' | 'staged' | 'branch' | 'last-turn'
/** ZCode's `GitRepositorySummary` + worktree line counts, flattened for the status card. */
export interface GitWorktreeStatus {
  isGitAvailable: boolean
  isRepository: boolean
  repoRoot: string | null
  branchName: string | null
  headRefType: GitHeadRefType
  ahead: number
  behind: number
  dirtyFileCount: number
  added: number
  removed: number
  files: GitWorktreeFile[]
  /** `origin/main` when the current branch has an upstream, otherwise null. */
  trackingBranchName: string | null
  /** Local commits versus the upstream, listed for the review pane's branch source. */
  branchFiles?: GitWorktreeFile[]
}
export interface GitCommitInput {
  message: string
  /** Stage every worktree change before committing, matching ZCode's "include unstaged" option. */
  includeUnstaged: boolean
}
export interface GitCommitResult {
  ok: boolean
  commitHash: string | null
  status: GitWorktreeStatus
  error?: string
}
export interface GitPushResult { ok: boolean; error?: string }
export interface GitCommitMessageInput {
  /** Use this conversation's model; falls back to the runtime default model. */
  conversationId?: string
  includeUnstaged: boolean
}
export interface GitCommitMessageResult {
  message: string
  provider: string
  model: string
}
/** A single worktree diff; the inspector accepts `diff` and `newText` directly. */
export interface GitWorktreeDiff {
  path: string
  diff?: string
  oldText?: string
  newText?: string
  /** Set when nothing renderable came back, so the review pane can explain why. */
  availability?: 'binary' | 'truncated' | 'unavailable'
}


export interface AutomationRun {
  id: string
  /** `delivered` is a message dropped into an existing session: arrival is the outcome. */
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'delivered'
  /** The occurrence that fired, which can differ from the delivery moment; absent on pre-RRULE records. */
  plannedAt?: number
  /** The moment the run or delivery actually started. */
  startedAt?: number
  finishedAt?: number
  conversationId?: string
  error?: string
}

/** A task is `ended` once its rule has no future occurrence left. */
export type AutomationStatus = 'active' | 'paused' | 'ended'

/** Where one occurrence goes. `session` messages an existing conversation. */
export type AutomationTarget = 'session' | 'new_once' | 'new'

export interface Automation {
  id: string
  name: string
  prompt: string
  status: AutomationStatus
  /** Two-line RFC 5545 rule (DTSTART + RRULE). Absent means "manual": run on demand only. */
  rrule?: string
  /** IANA zone the rule's wall clock is written in. */
  timeZone?: string
  /** Where occurrences are delivered; migrated legacy tasks are `new`. */
  target: AutomationTarget
  /** `session`: the conversation to message. `new_once`: the reused conversation once created. */
  sessionId?: string
  nextRunAt?: number
  createdAt: number
  updatedAt: number
  lastRun?: AutomationRun
  /** Run history, newest first. */
  runs?: AutomationRun[]
  /** Marks a task the server provisions; the value names the built-in kind. */
  builtin?: string
  /** Permission level the run's conversation gets; unset follows the app default. */
  accessMode?: AccessMode
  model?: ModelRef
  workspaceId?: string
}
export type CreateAutomationInput = Pick<Automation, 'name' | 'prompt'> & Partial<Pick<Automation, 'status' | 'rrule' | 'timeZone' | 'target' | 'sessionId' | 'accessMode' | 'builtin'>> & {
  model?: ModelRef
  workspaceId?: string
}
export type UpdateAutomationInput = Omit<Partial<CreateAutomationInput>, 'rrule' | 'sessionId'> & {
  /** `null` turns the task into a manual one. */
  rrule?: string | null
  sessionId?: string | null
}

/** One WeTrack list row. Unknown scalar fields survive, matching the plugin's list contract. */
export interface WetrackDefectItem {
  defectNumber: string
  defectStep?: string
  defectStatusName?: string
  severityName?: string
  projectNumber?: string
  projectName?: string
  simpleDesc?: string
  creatorName?: string
  submitTime?: string
  updateTime?: string
  [field: string]: string | number | boolean | undefined
}
/** The `pending` list shape the standalone issues page renders as a project-grouped list. */
export interface WetrackDefectList {
  /** False when neither a CLI nor a fixture is configured; `notice` then explains how to set one up. */
  configured: boolean
  source: 'pending' | 'fixture'
  generatedAt: string
  count: number
  items: WetrackDefectItem[]
  notice?: string
}

/** One process-log row from `detail --json` (`processHistories`). */
export interface WetrackProcessStep {
  createTime?: string
  startStatusName?: string | null
  startStepName?: string | null
  endStatusName?: string | null
  endStepName?: string | null
  userFromName?: string
  userToName?: string
  remark?: string
}

/** A defect as `detail --json` returns it; unknown fields survive so the reader never loses data. */
export interface WetrackDefectFields {
  defectNumber: string
  simpleDesc?: string
  defectStatusName?: string
  severityName?: string
  description?: string
  categoryName?: string
  testTypeName?: string
  probabilityName?: string
  fieldName?: string
  moduleName?: string
  projectName?: string
  projectNumber?: string
  projectLineName?: string
  issueVerName?: string
  creatorName?: string
  createTime?: string
  submitTime?: string
  modifyContent?: string
  threeLevelCause?: string
  twoLevelCauseName?: string
  processHistories?: WetrackProcessStep[]
  attachmentFiles?: Array<{ fileName?: string; path?: string; size?: number; error?: string }>
  images?: string[]
  [field: string]: unknown
}

/** One defect opened in the issues page; `configured:false` means no CLI and no fixture. */
export interface WetrackDefectDetail {
  configured: boolean
  generatedAt: string
  defect?: WetrackDefectFields
  notice?: string
}

/** The operator's analysis for one defect, read from `<报告目录>/<DTS编号>.md`. */
export interface WetrackDefectReport {
  available: boolean
  /** Directory the page looks in; shown when the file is missing so the operator knows where to put it. */
  directory: string
  file: string
  markdown?: string
  updatedAt?: string
}

/**
 * Where an analysis stands. `analyzing` is a conclusion still being checked; `analyzed` is a
 * finished analysis nobody has acted on; `fixed` means the user approved the conclusion and the
 * fix landed; `blocked` is a hard stop the model could not resolve on its own.
 */
export type WetrackAnalysisStatus = 'analyzing' | 'analyzed' | 'fixed' | 'blocked'

/** The fields a conversation supplies when it records an analysis. */
export interface WetrackAnalysisInput {
  defectNumber: string
  /** The model's answer body verbatim; the page renders it as Markdown, not as a report tree. */
  markdown: string
  status?: WetrackAnalysisStatus
  title?: string
  summary?: string
  /** Why this attempt could not establish a conclusion. */
  blockedReason?: 'budget-exhausted' | 'access' | 'missing-code' | 'contract' | 'other'
}

/** The latest saved attempt, distinct from any earlier reliable conclusion. */
export interface WetrackAnalysisAttempt {
  status: WetrackAnalysisStatus
  title: string
  summary: string
  markdown: string
  updatedAt: string
  conversationId?: string
  blockedReason?: WetrackAnalysisInput['blockedReason']
  /** Revision read before this attempt; used to detect exact retries. */
  baseRevision?: number
}

/** One stored analysis, as the reading page receives it. */
export interface WetrackAnalysisRecord {
  defectNumber: string
  status: WetrackAnalysisStatus
  title: string
  summary: string
  markdown: string
  /** Local time the record was written, `YYYY-MM-DD HH:mm:ss`. */
  updatedAt: string
  conversationId?: string
  /** Monotonic per-defect version, zero for records written before versioning. */
  revision?: number
  latestAttempt?: WetrackAnalysisAttempt
  /** Saved attempt history in submission order. */
  attempts?: WetrackAnalysisAttempt[]
}

/** List-row projection: everything but the body, so badges cost no large payload. */
export type WetrackAnalysisSummary = Omit<WetrackAnalysisRecord, 'markdown' | 'conversationId' | 'latestAttempt' | 'attempts'>

export type WetrackAnalysisRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'interrupted'

/** A background code-analysis conversation and its stable navigation target. */
export interface WetrackAnalysisRun {
  defectNumber: string
  workspaceId: string
  workspaceName: string
  conversationId?: string
  status: WetrackAnalysisRunStatus
  /** Business result of a finished run, distinct from execution completion. */
  outcome?: WetrackAnalysisStatus
  blockedReason?: WetrackAnalysisInput['blockedReason']
  createdAt: number
  updatedAt: number
  error?: string
}

export interface WetrackAnalysisStartInput {
  defectNumber: string
}

export interface WetrackAnalysisSettings {
  workspaceId?: string
  model?: ModelRef
  /** Thinking level for the background analysis conversation; unset means the app default. */
  thinkingLevel?: ThinkingLevel
  /** The levels the analysis model actually honours; other levels are clamped server-side. */
  supportedThinkingLevels?: ThinkingLevel[]
  skillIds: string[]
}

/** `analyses` answers with summaries only; the body is fetched per defect on demand. */
export interface WetrackAnalysisIndex {
  analyses: WetrackAnalysisSummary[]
}

export interface DirectoryEntry { name: string; path: string; hidden: boolean }
export interface DirectoryListing {
  path: string
  home: string
  crumbs: Array<{ name: string; path: string }>
  entries: DirectoryEntry[]
  truncated: boolean
}
export interface ConversationSummary {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  archived: boolean
  pinned: boolean
  busy: boolean
  /** An assistant reply newer than the last view; the sidebar renders it as a dot. */
  unread?: boolean
  model?: ModelRef
  thinkingLevel: ThinkingLevel
  cwd: string
  workspaceId?: string
  accessMode?: AccessMode
  /** Analysis conversations belong to the issues page unless the settings opt into the sidebar. */
  kind?: 'defectAnalysis'
  /** DSH's session origin: `subagent` marks a conversation another conversation's task created. */
  origin?: 'subagent'
  /** The parent conversation of a subagent session; the owner edge the control routes check. */
  parentId?: string
  runId?: string
  runStartedAt?: number
  durationMs?: number
  status?: MessageStatus
}

/**
 * One block of a message. `slot` is the block's position in the model's own content array:
 * Pi only appends to that array, so the slot stays a stable identity while the answer streams
 * and a block that starts later cannot shift the blocks before it. It is absent on the blocks
 * the browser builds itself.
 */
export type ContentBlock =
  | { type: 'text'; text: string; slot?: number }
  | { type: 'thinking'; text: string; redacted?: boolean; slot?: number }
  | { type: 'image'; url: string; mimeType: string; slot?: number }
  | { type: 'file'; name: string; path: string; mimeType: string; size: number; slot?: number }
  | { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown>; slot?: number }
export interface MessageUsage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}
export interface FileArtifact {
  kind: 'read' | 'write' | 'edit' | 'nativeEdit'
  path: string
  before?: string
  after?: string
  diff?: string
  lineStart?: number
  lineEnd?: number
}
export interface ChatMessage {
  id: string
  entryId?: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  /** Stable identity for host status rows, so the client can coordinate them with live state. */
  systemKind?: 'compaction' | 'reset'
  blocks: ContentBlock[]
  streaming?: boolean
  timestamp: number
  toolCallId?: string
  parentToolCallId?: string
  toolName?: string
  isError?: boolean
  details?: unknown
  requestId?: string
  runId?: string
  durationMs?: number
  /** Wall-clock span of the whole run (first user input to the next run's start or the conversation's last update), carried by the run's final assistant message. Unlike `durationMs` this survives entry-timestamp collapse on text-only turns. */
  runDurationMs?: number
  /** Decode wall time of this model request (TTFT subtracted, tool time excluded) for the composer's tok/s. Absent on legacy entries; in-flight rows approximate with elapsed request time. */
  requestDurationMs?: number
  status?: MessageStatus
  usage?: MessageUsage
  artifacts?: FileArtifact[]
  feedback?: 'up' | 'down' | null
}
export interface QueueItem {
  id: string
  text: string
  mode: 'steer' | 'followUp'
  createdAt: number
  images?: Array<{ data: string; mimeType: string }>
  files?: Array<{ name: string; mimeType: string; size: number; path: string }>
}
export interface CompactionView {
  /** True while at least one compaction task is running. */
  running: boolean
  reason?: 'manual' | 'threshold' | 'overflow'
  /** A blocking compaction is one the next generation waits for. */
  blocking?: boolean
  attempt?: number
  /** Newest failure since the last placed summary, when there is one. */
  failure?: string
}

export interface ConversationDetail {
  conversation: ConversationSummary
  messages: ChatMessage[]
  queue: QueueItem[]
  /** Latest `todo_write` snapshot; null means the list was cleared without a new write. */
  todos?: TodoItem[] | null
  /** Question calls paired with their late answers, oldest first. */
  interactions?: InteractionRequest[]
  /** Current goal snapshot; null when the conversation has none. */
  goal?: GoalView | null
  /** Plan mode state; a conversation without the document projects as `{ active: false }`. */
  plan?: PlanView
  /** Direct subagent conversations, oldest first; absent when this conversation delegated nothing. */
  subagents?: SubagentSummary[]
  /** The agent team this conversation leads (or belongs to); absent until it has a teammate or task. */
  team?: TeamView
  compaction?: CompactionView
  error?: string
  usage?: { input: number; output: number; totalCost: number }
}
/** One direct child conversation: DSH's `subagentCatalog` row plus the child's latest answer. */
export type SubagentSummary = {
  id: string
  /** Delegation label recorded when the child was created; falls back to its title. */
  label: string
  title: string
  /** `running` while the child has a live run, `inactive` otherwise — DSH's `list_agents` vocabulary. */
  status: 'running' | 'inactive'
  /** The child's model as `provider/modelId`; present when it resolved one (inherited or selected). */
  model?: string
  /** Collapsed latest assistant text; empty when the child has not answered yet. */
  answer: string
  /**
   * The child's cumulative spend, summed over its `pi.usage` buckets. DSH sums the same four
   * disjoint provider buckets (`SubagentHeaderLineage.tsx:67-75`); Pi's `totalTokens` already
   * equals input + output + cacheRead + cacheWrite, so summing it is the same caliber.
   */
  tokens?: number
  /**
   * Total active time: the sum of the child's finished run durations plus the elapsed part of a
   * live run. Idle gaps between runs are not counted (DSH's `settledMs` + `active` interval).
   */
  durationMs?: number
  /**
   * Server time at which `tokens` / `durationMs` were sampled. While the child runs, the panel
   * advances `durationMs` by `now - metricsAt` on each one-second tick, mirroring DSH's
   * `settledMs + (now - active.since)` (`SubagentHeaderLineage.tsx:77-90`).
   */
  metricsAt?: number
  createdAt: number
  updatedAt: number
}
export type ChildMessageInput = { text: string; requestId: string }
/** DSH's durable teammate lifecycle; `active` rows carry the live turn status. */
export type TeamMemberPhase = 'provisioning' | 'active' | 'failed'
export type TeamMemberStatus = 'running' | 'inactive' | 'provisioning' | 'failed'
/** One roster row: the synthetic `lead` row plus every durable teammate. */
export type TeamMemberView = {
  name: string
  role: 'lead' | 'teammate'
  phase: TeamMemberPhase
  status: TeamMemberStatus
  /** The member's conversation, which the panel opens. */
  conversationId?: string
  label?: string
  /** `provider/modelId` of the model the member's child conversation runs. */
  model?: string
  error?: string
}
export type TeamTaskStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'
/** DSH's `TeamTaskView`, plus the durable timestamps the panel orders by. */
export type TeamTaskView = {
  id: string
  revision: number
  subject: string
  description: string
  status: TeamTaskStatus
  ownerName?: string
  blockedBy: string[]
  writeScopes: string[]
  /** Pending and every blocker completed: the task the model may claim. */
  ready: boolean
  /** Pending but at least one blocker is unfinished. */
  blocked: boolean
  /** Advisory overlaps with other in-progress tasks, never a lock (DSH: `writeScopeWarnings`). */
  writeScopeWarnings: string[]
  createdAt: number
  updatedAt: number
}
export type TeamView = { members: TeamMemberView[]; tasks: TeamTaskView[] }
/** Plan mode as the browser sees it; the switch is a write, so the projected value is read-only. */
export type PlanView = { active: boolean }
export type GoalPhase = 'active' | 'paused' | 'blocked' | 'complete'
export type GoalView = {
  id: string
  revision: number
  objective: string
  phase: GoalPhase
  maxGoalRounds: number
  roundsStarted: number
  blockedReason?: string
  createdAt: number
  updatedAt: number
}
export type GoalUpdateRequest = {
  action: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'clear'
  objective?: string
  maxGoalRounds?: number
  blockedReason?: string
}
export type TodoStatus = 'pending' | 'in_progress' | 'completed'
/** Type aliases, not interfaces: they must satisfy Pi's `JsonValue` index-signature constraint. */
export type TodoItem = { content: string; status: TodoStatus }
export type InteractionKind = 'question' | 'plan-review' | 'approval'
export type InteractionStatus = 'pending' | 'continued' | 'answered' | 'expired' | 'cancelled'
export type AskUserQuestionOption = { label: string; description?: string }
export type AskUserQuestionItem = { id: string; header?: string; question: string; options?: AskUserQuestionOption[]; multiSelect?: boolean }
export type AskUserQuestionAnswerItem = { id: string; selected: string[]; custom?: string }
export type InteractionRequest = {
  /** The tool call id that asked; also the answer route's idempotency key. */
  id: string
  kind: InteractionKind
  status: InteractionStatus
  questions?: AskUserQuestionItem[]
  /** Plan markdown or approval body for the non-question kinds. */
  detail?: string
  approveLabel?: string
  /** Plan reviews only: true approved the plan, false asked for changes. */
  approved?: boolean
  /** Plan reviews only: what the user wants changed, echoed to the model. */
  feedback?: string
  answer?: { answers: AskUserQuestionAnswerItem[] }
  createdAt: number
  answeredAt?: number
}
export interface SubmitInput {
  text: string
  requestId: string
  whenBusy?: 'steer' | 'followUp' | 'reject'
  images?: Array<{ data: string; mimeType: string }>
  files?: Array<{ name: string; mimeType: string; data: string }>
}
export interface CreateConversationInput {
  title?: string
  model?: ModelRef
  thinkingLevel?: ThinkingLevel
  workspaceId?: string
  accessMode?: AccessMode
  kind?: 'defectAnalysis'
}
export interface UpdateConversationInput {
  title?: string
  archived?: boolean
  pinned?: boolean
  model?: ModelRef
  thinkingLevel?: ThinkingLevel
  workspaceId?: string
  accessMode?: AccessMode
}
export interface EditQueueInput extends SubmitInput { whenBusy: 'steer' | 'followUp' }
export type QueueActionInput = EditQueueInput
export interface RetryInput { entryId: string; requestId: string }
export interface RetryResult { conversationId: string; submissionId: string }
export interface FeedbackInput { entryId: string; rating: 'up' | 'down' | null }
export interface ApiError { error: string; code?: string }

/** 0-Token 轨迹体检信号码：纯确定性规则从单次 Run 轨迹推导。 */
export type AuditSignalCode =
  | 'cache_break'
  | 'repeat_file_read'
  | 'tool_retry_loop'
  | 'oversized_tool_output'
  | 'blind_search_spread'
  | 'excessive_rounds'
  | 'unverified_edit'
  | 'aborted_run'
  | 'high_sidecall_ratio'
  | 'overthinking_output'

export interface AuditSignal {
  code: AuditSignalCode
  severity: 'info' | 'warn'
  summary: string
  detail?: string
}

/** 0-Token 自动推导的自我迭代优化建议（基于历史遥测模式，零模型开销）。 */
export interface OptimizationHint {
  id: string
  category: 'reasoning' | 'tools' | 'cache' | 'workflow'
  priority: 'high' | 'medium'
  title: string
  detail: string
  evidence: string
}

/** 单次 Run 的 0-Token 评分卡与行为指纹。 */
export interface RunScorecard {
  id: string
  conversationId: string
  submissionId: string
  workspaceId: string | null
  recordedAt: number
  durationMs: number
  status: 'done' | 'unanswered'
  reason?: string
  llmRounds: number
  toolCalls: number
  toolErrors: number
  /** 本次 Run 期间经历的上下文压缩次数（长任务核心指标）。 */
  compactions?: number
  ttftP50Ms?: number
  ttftMaxMs?: number
  usage: {
    input: number
    output: number
    cacheRead: number
    cacheWrite: number
    totalTokens: number
    costTotal: number
    cacheHitRatio: number
    /** 本次 Run 内单轮达到的最大上下文窗口输入深度（input + cacheRead + cacheWrite）。 */
    peakContextTokens?: number
  }
  sideCalls: {
    count: number
    totalTokens: number
    costTotal: number
    purposes: Record<string, number>
  }
  toolsUsed: Record<string, number>
  toolErrorCounts: Record<string, number>
  toolSequences: string[]
  shellCommands: string[]
  touchedPaths: string[]
  signals: AuditSignal[]
  /** 0–100 综合效率与质量分。 */
  score: number
}

/** 跨会话遥测汇总与高频使用模式（供前端看板与自我迭代引擎消费）。 */
export interface TelemetryOverview {
  totalRuns: number
  totalTokens: number
  totalCost: number
  avgCacheHitRatio: number
  avgLlmRounds: number
  avgScore: number
  signalCounts: Partial<Record<AuditSignalCode, number>>
  topTools: Array<{ name: string; count: number; errorCount: number }>
  topShellCommands: Array<{ command: string; count: number }>
  topToolSequences: Array<{ sequence: string; count: number }>
  /** 基于累计遥测自动推导的 0-Token 优化建议清单。 */
  hints: OptimizationHint[]
  recentRuns: RunScorecard[]
  updatedAt: number
}
