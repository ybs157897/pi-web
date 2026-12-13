import { useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  Button, IconApiOutlineRegular, IconChevronDownOutlineRegular, IconCloseOutlineRegular,
  IconSkillOutlineRegular, IconPluginPinwheelOutlineRegular,
  IconSettingsOutlineRegular, IconDatabaseOutlineRegular, IconPersonalizationOutlineRegular,
  IconDarkOutlineRegular, IconFollowsystemOutlineRegular, IconLightOutlineRegular,
  IconChevronLeftOutlineRegular, Menu, Modal, StateDot, Toast,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { AccessMode, AppSettings, CodemodeMode, CollapseTiming, McpServerView, McpView, ModelCatalog, ProviderInput, PerformanceUsageMode, TranscriptViewMode, UpdateAppSettingsInput } from '../shared/types.ts'
import { api } from './api.ts'
import { normalizeFontFamily } from '../shared/fonts.ts'
import { DEFAULT_UI_SETTINGS, useUiPreferences } from './ui-preferences.tsx'
import { DEFAULT_SHORTCUTS, displayShortcut, shortcutFromEvent, resolveShortcuts, type ShortcutCommand } from './keyboard.ts'
import { ModelsPanel } from './ModelSettings.tsx'
import PersonalizationPanel from './PersonalizationPanel.tsx'
import SkillsPanel from './SkillsPanel.tsx'
import PluginsPanel from './PluginsPanel.tsx'
import HooksPanel from './HooksPanel.tsx'
import css from './SettingsDialog.module.css'

/** 设置对话框的页签：常规 / 个性化 / 模型 / MCP / 技能 / 插件 / 钩子。 */
export type SettingsTab = 'general' | 'personalization' | 'models' | 'mcp' | 'skills' | 'plugins' | 'hooks'
/** SettingsDialog 的属性定义：对话框状态、模型目录、设置读写回调与各页签上下文。 */
export interface SettingsDialogProps {
  open: boolean; catalog: ModelCatalog | null; saving: boolean; onClose: () => void
  onSave: (input: ProviderInput) => Promise<void>
  settings?: AppSettings; onSettingsChange?: (patch: UpdateAppSettingsInput) => Promise<unknown>
  initialTab?: SettingsTab
  onRefreshCatalog?: () => Promise<void>; accessModes?: AccessMode[]
  /** 当前正在使用的模型提供商，按 DSH 的「正在使用」徽标展示。 */
  activeProvider?: string
  /** 当前项目工作区，用于预选技能目录。 */
  workspaceId?: string
  /** 以插件创建技能预载开启一个新任务。 */
  onCreatePlugin?: () => void
}
/** 提供商 API 协议候选（模型设置页使用）。 */
const API_OPTIONS = [
  { id: 'openai-completions', label: 'OpenAI Chat Completions' }, { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' }, { id: 'google-generative-ai', label: 'Google Generative AI' },
]

/**
 * 功能：DSH 双栏设置外壳（Modal 大窗）：左侧分组导航（基础设置/模型与能力/扩展），
 * 右侧为当前页签内容；「常规」页内全部控件直接更新项目配置。子页签复用
 * PersonalizationPanel/ModelsPanel/PluginsPanel/SkillsPanel 与内置 MCP 只读视图。
 * @param props 见 SettingsDialogProps。
 * 内部逻辑：打开时重置到 initialTab；update() 以 pending 防重入并回写设置；
 * MCP 快照仅在进入 mcp 页签时拉取（只读视图，从不改写 mcp.json）；
 * 「打开配置文件」经系统默认程序打开，失败以长驻 Toast 提示；快捷键子弹窗支持
 * 录制新组合键（重复占用会报错），恢复默认一键重置。
 */
export default function SettingsDialog(props: SettingsDialogProps) {
  const { open, catalog, saving, onClose, onSave, initialTab = 'general', onRefreshCatalog } = props
  const { t, settings: contextSettings } = useUiPreferences()
  const settings = props.settings ?? contextSettings ?? DEFAULT_UI_SETTINGS
  const [tab, setTab] = useState<SettingsTab>(initialTab)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [moreFonts, setMoreFonts] = useState(false)
  const [openingConfig, setOpeningConfig] = useState(false)
  const [configToast, setConfigToast] = useState<{ id: number; text: string } | null>(null)
  const configToastSequence = useRef(0)
  const [shortcutsOpen, setShortcutsOpen] = useState(false)
  const [recording, setRecording] = useState<string | null>(null)
  // MCP 页签持有自己的只读快照：进入页签时才拉取，不随设置一起读取。
  const [mcp, setMcp] = useState<McpView | null>(null)
  const [mcpLoading, setMcpLoading] = useState(false)
  const [mcpError, setMcpError] = useState('')
  useEffect(() => { if (open) { setTab(initialTab); setError('') } }, [open, initialTab])
  const available = (catalog?.models ?? []).filter(model => model.available)
  const tabs: Array<{ id: SettingsTab; label: string; icon: ReactNode; group: string; description: string }> = [
    {
      id: 'general', label: t('常规', 'General'), group: t('基础设置', 'Basics'),
      description: t('外观、字号、快捷键与工作步骤的展示方式。', 'Appearance, type size, shortcuts, and how work steps are shown.'),
      icon: <IconSettingsOutlineRegular size={16} />,
    },
    {
      id: 'personalization', label: t('个性化', 'Personalization'), group: t('基础设置', 'Basics'),
      description: t('添加自定义指令，应用于本机所有工作区的后续请求。', 'Add custom instructions that apply to later requests in every local workspace.'),
      icon: <IconPersonalizationOutlineRegular size={16} aria-hidden="true" />,
    },
    {
      id: 'models', label: t('模型设置', 'Models'), group: t('模型与能力', 'Models'),
      description: t('管理模型提供商、API 密钥与每个模型的参数。', 'Manage model providers, API keys, and each model’s parameters.'),
      icon: <IconDatabaseOutlineRegular size={16} />,
    },
    {
      id: 'plugins', label: t('插件市场', 'Plugins'), group: t('扩展', 'Extensions'),
      description: t('从本地目录或 HTTPS 市场安装插件，查看已安装插件与其提供的能力。', 'Install plugins from a local directory or an HTTPS marketplace and inspect their capabilities.'),
      icon: <IconPluginPinwheelOutlineRegular size={16} aria-hidden="true" />,
    },
    {
      id: 'mcp', label: 'MCP', group: t('扩展', 'Extensions'),
      description: t('Pi 用户级 mcp.json 与已启用插件的 MCP 服务器；插件来源热重载，mcp.json 修改后重启。', 'Pi’s user-level mcp.json plus enabled plugin MCP servers; plugin changes reload live, mcp.json edits need a restart.'),
      icon: <IconApiOutlineRegular size={16} />,
    },
    {
      id: 'skills', label: t('技能', 'Skills'), group: t('扩展', 'Extensions'),
      description: t('查看、创建与校验可复用的技能。', 'Browse, create, and validate reusable skills.'),
      icon: <IconSkillOutlineRegular size={16} aria-hidden="true" />,
    },
    {
      id: 'hooks', label: t('钩子', 'Hooks'), group: t('扩展', 'Extensions'),
      description: t('用户级与项目级钩子：在工具调用、轮末等时机自动执行脚本；项目级声明需批准。', 'User and project hooks run scripts at tool calls, turn end, and more; project declarations need approval.'),
      icon: <IconApiOutlineRegular size={16} aria-hidden="true" />,
    },
  ]
  const currentTab = tabs.find(item => item.id === tab) ?? tabs[0]!
  const navGroups = [...new Set(tabs.map(item => item.group))]
  const update = async (patch: UpdateAppSettingsInput) => {
    if (!props.onSettingsChange || pending) return
    setPending(true); setError('')
    try { await props.onSettingsChange(patch) } catch (cause) { setError(cause instanceof Error ? cause.message : t('保存设置失败', 'Could not save settings')) }
    finally { setPending(false) }
  }
  /** DSH 自带的右上角操作：把配置文件交给系统默认程序打开。 */
  const openConfig = async () => {
    if (openingConfig) return
    setOpeningConfig(true)
    try { await api.openConfigFile() }
    catch (cause) {
      configToastSequence.current += 1
      setConfigToast({ id: configToastSequence.current, text: cause instanceof Error ? cause.message : t('无法打开配置文件', 'Could not open the configuration file') })
    }
    finally { setOpeningConfig(false) }
  }
  /** 读取 Pi 导入的 MCP 目录；MCP 页签为只读视图，从不改写。 */
  const loadMcp = async () => {
    if (mcpLoading) return
    setMcpLoading(true); setMcpError('')
    try { setMcp(await api.getMcp()) }
    catch (cause) { setMcpError(cause instanceof Error ? cause.message : t('无法读取 MCP 配置', 'Could not read the MCP configuration')) }
    finally { setMcpLoading(false) }
  }
  // 进入页签是唯一触发点：对话框在被展示前不会读取该文件。
  useEffect(() => { if (open && tab === 'mcp') void loadMcp() }, [open, tab])
  const accessName = (value: AccessMode) => value === 'readOnly' ? t('仅可查看', 'Read only') : value === 'workspaceWrite' ? t('工作区内修改', 'Workspace write') : t('完全权限', 'Full access')
  const themes = [
    { value: 'light' as const, label: t('浅色', 'Light'), icon: <IconLightOutlineRegular size={16} /> },
    { value: 'dark' as const, label: t('深色', 'Dark'), icon: <IconDarkOutlineRegular size={16} /> },
    { value: 'system' as const, label: t('跟随系统', 'System'), icon: <IconFollowsystemOutlineRegular size={16} /> },
  ]
  const bindingNames: Record<string, string> = {
    newConversation: t('新建会话', 'New conversation'), search: t('搜索会话', 'Search conversations'), settings: t('打开设置', 'Open settings'),
    toggleSidebar: t('切换侧栏', 'Toggle sidebar'), rename: t('重命名会话', 'Rename conversation'),
    fork: t('分叉会话', 'Fork conversation'), archive: t('归档会话', 'Archive conversation'),
    send: t('发送消息', 'Send message'), newline: t('换行', 'New line'), alternateSend: t('使用另一发送方式', 'Alternate send mode'),
  }
  return <>
    <Modal open={open} onClose={onClose} title={t('设置', 'Settings')} headless className={css.modal} backdropBlur={false}>
      <aside className={css.navigation}>
        <button className={css.back} type="button" onClick={onClose}>
          <IconChevronLeftOutlineRegular size={14} aria-hidden="true" />
          <span>{t('返回工作区', 'Back to workspace')}</span>
        </button>
        <nav aria-label={t('设置分类', 'Settings categories')}>
          {navGroups.map(group => <div className={css.navGroup} key={group}>
            <p className={css.navGroupTitle}>{group}</p>
            {tabs.filter(item => item.group === group).map(item => <button key={item.id} type="button"
              aria-current={tab === item.id ? 'page' : undefined}
              onClick={() => { setTab(item.id); setError('') }}>{item.icon}<span>{item.label}</span></button>)}
          </div>)}
        </nav>
      </aside>
      <section className={css.main}>
        <header className={css.pageHeader}>
          <div className={css.pageHeading}>
            <h2>{currentTab.label}</h2>
            <p>{currentTab.description}</p>
          </div>
          <div className={css.pageActions}>
            <Button variant="outline" size="sm" disabled={openingConfig} onClick={() => void openConfig()}>{t('打开配置文件', 'Open configuration file')}</Button>
            <button className={css.close} type="button" aria-label={t('关闭设置', 'Close settings')} onClick={onClose}><IconCloseOutlineRegular size={18} /></button>
          </div>
        </header>
        <div className={css.scroll}>
          {error && <p className={css.error} role="alert">{error}</p>}
          {tab === 'general' && <div className={css.general}>
            <SettingRow title={t('权限', 'Permissions')} description={t('选择新会话的默认权限模式', 'Choose the default access mode for new conversations')}>
              <Choice label={t('默认权限', 'Default access')} value={settings.defaultAccessMode} disabled={pending} options={(props.accessModes ?? ['readOnly', 'workspaceWrite', 'fullAccess'] as AccessMode[]).map(value => ({ value, label: accessName(value) }))} onChange={value => void update({ defaultAccessMode: value as AccessMode })} />
            </SettingRow>
            <SettingRow title={t('代码模式', 'Code mode')} description={t('关闭时不提供代码工具；开启时与原生工具并存；仅脚本时模型只能通过脚本调用工具', 'Off offers no code tool; On offers it beside the native tools; Script only reaches every other tool from a script')}>
              <Choice label={t('代码模式', 'Code mode')} value={settings.codemodeMode} disabled={pending} options={[
                { value: 'off', label: t('关闭', 'Off') },
                { value: 'on', label: t('开启', 'On') },
                { value: 'only', label: t('仅脚本', 'Script only') },
              ]} onChange={value => void update({ codemodeMode: value as CodemodeMode })} />
            </SettingRow>
            <SettingRow title={t('工具加载模式', 'Tool loading')} description={t('精简按需仅直连核心编码/检索工具，低频工具通过 tool_search 或脚本按需加载以降低 Token 消耗；全量直连一次性暴露全部内置工具', 'Compact offers core coding/search tools upfront and loads infrequent tools on demand via tool_search or codemode to save tokens; Full offers every built-in tool upfront')}>
              <Choice label={t('工具加载模式', 'Tool loading')} value={settings.toolLoading} disabled={pending} options={[
                { value: 'compact', label: t('精简按需（省 Token）', 'Compact (token-saving)') },
                { value: 'full', label: t('全量直连', 'Full upfront') },
              ]} onChange={value => void update({ toolLoading: value as AppSettings['toolLoading'] })} />
            </SettingRow>
            <SettingRow title={t('工作区记忆', 'Workspace memory')} description={t('开启后，系统会自动提取和注入长期记忆，可能产生额外的模型请求与 Token 用量。', 'Extract and inject long-term memory automatically; this adds model requests and token usage.')}>
              <Toggle label={t('工作区记忆', 'Workspace memory')} checked={settings.memoryEnabled} disabled={pending} onChange={memoryEnabled => void update({ memoryEnabled })} />
            </SettingRow>
            <SettingRow title={t('中文思考', 'Chinese reasoning')} description={t('在提示词里注入指令，让模型的思考（reasoning）全程使用中文；切换后下一次请求即生效。', 'Injects an instruction so the model reasons in Chinese; the switch applies from the next request.')}>
              <Toggle label={t('中文思考', 'Chinese reasoning')} checked={settings.chineseReasoning} disabled={pending} onChange={chineseReasoning => void update({ chineseReasoning })} />
            </SettingRow>
            <SettingRow title={t('语言', 'Language')}><Choice label={t('语言', 'Language')} value={settings.locale} disabled={pending} options={[{ value: 'zh', label: '中文' }, { value: 'en', label: 'English' }]} onChange={value => void update({ locale: value as AppSettings['locale'] })} /></SettingRow>
            <SettingRow stacked title={t('外观', 'Appearance')}><div className={css.themeCards}>{themes.map(option => <button key={option.value} className={css.themeCard} type="button" aria-pressed={settings.theme === option.value} disabled={pending} onClick={() => void update({ theme: option.value })}>{option.icon}<span>{option.label}</span></button>)}</div></SettingRow>
            <SettingRow title={t('字号大小', 'Font size')} description={t('调整会话内容和侧边面板的字号', 'Applies to conversation content and the side pane')}><div className={css.fontControls}><SizeSelect value={settings.fontSize} min={12} max={20} label={t('正文字号', 'Text size')} disabled={pending} onChange={fontSize => void update({ fontSize })} /><button className={css.moreButton} type="button" aria-label={t('更多字体设置', 'More font settings')} aria-expanded={moreFonts} onClick={() => setMoreFonts(value => !value)}><IconSettingsOutlineRegular size={14} /></button></div></SettingRow>
            {moreFonts && <div className={css.subSettings}>
              <SettingRow title={t('正文字体', 'Text font')} description={t('用于界面与会话正文。多个字体用逗号分隔，留空使用默认字体', 'Used for the interface and conversation text. Separate fonts with commas; leave empty for the default')}><FontFamilyInput value={settings.textFontFamily} disabled={pending} label={t('正文字体', 'Text font')} onCommit={textFontFamily => void update({ textFontFamily })} /></SettingRow>
              <SettingRow title={t('代码字体', 'Code font')} description={t('用于代码块、行内代码与工具输出。多个字体用逗号分隔，留空使用默认字体', 'Used for code blocks, inline code, and tool output. Separate fonts with commas; leave empty for the default')}><FontFamilyInput value={settings.codeFontFamily} disabled={pending} label={t('代码字体', 'Code font')} onCommit={codeFontFamily => void update({ codeFontFamily })} /></SettingRow>
              <SettingRow title={t('代码字号', 'Code font size')}><SizeSelect value={settings.codeFontSize} min={10} max={16} label={t('代码字号', 'Code size')} disabled={pending} onChange={codeFontSize => void update({ codeFontSize })} /></SettingRow>
              <SettingRow title={t('终端字体', 'Terminal font')} description={t('用于终端与命令输出。多个字体用逗号分隔，留空使用默认字体', 'Used for terminal and command output. Separate fonts with commas; leave empty for the default')}><FontFamilyInput value={settings.terminalFontFamily} disabled={pending} label={t('终端字体', 'Terminal font')} onCommit={terminalFontFamily => void update({ terminalFontFamily })} /></SettingRow>
              <SettingRow title={t('终端字号', 'Terminal font size')}><SizeSelect value={settings.terminalFontSize} min={10} max={20} label={t('终端字号', 'Terminal size')} disabled={pending} onChange={terminalFontSize => void update({ terminalFontSize })} /></SettingRow>
            </div>}
            <SettingRow title={t('工作步骤展示', 'Work step display')} description={t('选择希望看到多少工具调用细节', 'Choose how much tool detail to show')}><Choice label={t('工作步骤展示', 'Work step display')} value={settings.transcriptView} disabled={pending} options={[
              { value: 'compact', label: t('简洁', 'Compact') }, { value: 'standard', label: t('标准', 'Standard') },
              { value: 'detailed', label: t('详细', 'Detailed') }, { value: 'verbose', label: t('完全展开', 'Expanded') },
            ]} onChange={value => void update({ transcriptView: value as TranscriptViewMode })} /></SettingRow>
            <SettingRow title={t('工作步骤收起时机', 'Collapse work steps')} description={t('选择何时自动收起工作步骤', 'Choose when work steps collapse')}><Choice label={t('工作步骤收起时机', 'Collapse work steps')} value={settings.collapseTiming} disabled={pending} options={[
              { value: 'completion', label: t('回答结束后', 'After the response') }, { value: 'next-input', label: t('下次有新消息时', 'On the next message') },
            ]} onChange={value => void update({ collapseTiming: value as CollapseTiming })} /></SettingRow>
            <SettingRow title={t('性能与用量', 'Performance and usage')} description={t('选择性能与用量信息展示的详细程度', 'Choose how much performance and usage detail to show')}><Choice label={t('性能与用量', 'Performance and usage')} value={settings.performanceUsage} disabled={pending} options={[
              { value: 'compact', label: t('简洁', 'Compact') }, { value: 'detailed', label: t('详细', 'Detailed') },
            ]} onChange={value => void update({ performanceUsage: value as PerformanceUsageMode })} /></SettingRow>
            <SettingRow title={t('显示代码工作视图', 'Show coding views')} description={t('显示文件预览与代码差异', 'Show files and code changes')}><Toggle label={t('显示代码工作视图', 'Show coding views')} checked={settings.codingViews} disabled={pending} onChange={codingViews => void update({ codingViews })} /></SettingRow>
            <SettingRow title={t('显示问题分析会话', 'Show analysis conversations')} description={t('默认仅在问题清单中展示分析会话；开启后也显示在左侧会话列表', 'Analysis conversations appear only in the issues page by default. Enable to also show them in the sidebar')}><Toggle label={t('显示问题分析会话', 'Show analysis conversations')} checked={settings.showAnalysisConversations} disabled={pending} onChange={showAnalysisConversations => void update({ showAnalysisConversations })} /></SettingRow>
            <SettingRow title={t('快捷键', 'Keyboard shortcuts')} description={t('查看和编辑可用的快捷键与输入操作', 'View and edit shortcuts and input actions')}><Button size="sm" variant="outline" onClick={() => { setRecording(null); setShortcutsOpen(true) }}>{t('编辑快捷键', 'Edit shortcuts')}</Button></SettingRow>
            <SettingRow title={t('繁忙时的发送行为', 'Send while running')} description={t('Enter 和发送按钮的行为；另一快捷键使用相反方式', 'Behavior of Enter and Send; the alternate shortcut uses the other mode')}><Choice label={t('繁忙时的发送行为', 'Send while running')} value={settings.busySendMode} disabled={pending} options={[{ value: 'followUp', label: t('排队发送', 'Queue message') }, { value: 'steer', label: t('立即插入', 'Steer now') }]} onChange={value => void update({ busySendMode: value as AppSettings['busySendMode'] })} /></SettingRow>
            <SettingRow title={t('默认模型', 'Default model')} description={t('用于新建会话，不改变正在运行的请求', 'Used for new conversations; active requests stay unchanged')}><select className={css.nativeSelect} aria-label={t('默认模型', 'Default model')} disabled={pending} value={settings.defaultModel ? JSON.stringify(settings.defaultModel) : '__inherit'} onChange={event => void update({ defaultModel: event.currentTarget.value === '__inherit' ? null : JSON.parse(event.currentTarget.value) })}><option value="__inherit">{t('使用 Pi 默认配置', 'Use Pi defaults')}</option>{available.map(model => <option key={`${model.provider}/${model.modelId}`} value={JSON.stringify({ provider: model.provider, modelId: model.modelId })}>{model.name} · {model.provider}</option>)}</select></SettingRow>
            <SettingRow title={t('轻量辅助模型', 'Fast auxiliary model')} description={t('用于会话标题、压缩摘要、记忆提取、提交信息与 Explore 检索；未设置时沿用会话或默认模型', 'Used for titles, compaction summaries, memory extraction, commit messages, and Explore research; falls back to the conversation model when unset')}><select className={css.nativeSelect} aria-label={t('轻量辅助模型', 'Fast auxiliary model')} disabled={pending} value={settings.fastModel ? JSON.stringify(settings.fastModel) : '__inherit'} onChange={event => void update({ fastModel: event.currentTarget.value === '__inherit' ? null : JSON.parse(event.currentTarget.value) })}><option value="__inherit">{t('跟随会话 / 默认模型', 'Follow conversation / default model')}</option>{available.map(model => <option key={`${model.provider}/${model.modelId}`} value={JSON.stringify({ provider: model.provider, modelId: model.modelId })}>{model.name} · {model.provider}</option>)}</select></SettingRow>
          </div>}
          {tab === 'personalization' && <PersonalizationPanel />}
          {tab === 'models' && <ModelsPanel catalog={catalog} saving={saving} onSave={onSave} onRefresh={onRefreshCatalog} />}
          {tab === 'plugins' && <PluginsPanel onCreatePlugin={props.onCreatePlugin} />}
          {tab === 'mcp' && <div className={css.mcp}>
            <div className={css.mcpHead}>
              <h3>{t('MCP 服务器', 'MCP servers')}</h3>
              <Button size="sm" variant="outline" disabled={mcpLoading} onClick={() => void loadMcp()}>{mcpLoading ? t('刷新中…', 'Refreshing…') : t('刷新', 'Refresh')}</Button>
            </div>
            <p className={css.description}>{t('来自 Pi 用户级 mcp.json 与已启用插件的 MCP 服务器；插件来源随安装/启停/更新/卸载热重载，mcp.json 修改后需重启。', 'Pi’s user-level mcp.json plus MCP servers from enabled plugins. Plugin changes reload live; mcp.json edits need a restart.')}</p>
            {mcpError !== '' && <p className={css.error} role="alert">{mcpError}</p>}
            {mcpLoading && mcp === null && <p className={css.description} role="status">{t('正在读取 MCP 配置…', 'Loading the MCP configuration…')}</p>}
            {mcp !== null && <>
              <div className={css.mcpConfig}>
                <span className={css.fieldLabel}>{t('配置文件', 'Configuration file')}</span>
                <code className={css.mcpPath}>{mcp.configPath}</code>
              </div>
              {!mcp.configExists && <p className={css.mcpNotice} role="status">{t('未找到 mcp.json，按 Pi 格式创建后重启服务', 'No mcp.json found. Create one in Pi’s format, then restart the service.')}</p>}
              {mcp.error !== undefined && <p className={css.error} role="alert">{mcp.error}</p>}
              {mcp.servers.length === 0
                ? <p className={css.mcpEmpty} role="status">{t('还没有可用的 MCP 服务器。', 'No MCP servers are available yet.')}</p>
                : <div className={css.mcpServers}>{mcp.servers.map(server => <McpServerCard key={server.name} server={server} t={t} />)}</div>}
            </>}
          </div>}
          {open && tab === 'skills' && <SkillsPanel initialWorkspaceId={props.workspaceId} />}
          {open && tab === 'hooks' && <HooksPanel workspaceId={props.workspaceId} />}
        </div>
      </section>
    </Modal>
    <Modal open={shortcutsOpen} onClose={() => { if (recording) setRecording(null); else setShortcutsOpen(false) }} title={t('快捷键', 'Keyboard shortcuts')} closeLabel={t('关闭', 'Close')} className={css.childModal}>
      <p className={css.description}>{t('点击右侧按键，然后按下新的组合键。Escape 取消录制。', 'Click a binding, then press a new key combination. Escape cancels recording.')}</p>
      {(Object.keys(DEFAULT_SHORTCUTS) as ShortcutCommand[]).map(id => <div className={css.shortcutRow} key={id}><span>{bindingNames[id]}</span><button type="button" className={css.binding} data-recording={recording === id || undefined} onClick={() => setRecording(id)} onKeyDown={event => {
        if (recording !== id) return
        event.preventDefault(); event.stopPropagation()
        if (event.key === 'Escape') { setRecording(null); return }
        const chord = shortcutFromEvent(event.nativeEvent)
        if (!chord) return
        const bindings = { ...resolveShortcuts(settings.shortcuts), [id]: chord }
        if (Object.values(bindings).filter(value => value === chord).length > 1) { setError(t('快捷键已被其他操作使用', 'This shortcut is already assigned')); return }
        setRecording(null); void update({ shortcuts: bindings })
      }}>{recording === id ? t('按下组合键…', 'Press a shortcut…') : displayShortcut(resolveShortcuts(settings.shortcuts)[id])}</button></div>)}
      <Button variant="ghost" size="sm" disabled={pending} onClick={() => void update({ shortcuts: { ...DEFAULT_SHORTCUTS } })}>{t('恢复默认快捷键', 'Restore default shortcuts')}</Button>
    </Modal>
    {/* 打开配置文件失败时必须说明原因，因此比默认横幅驻留更久。 */}
    {configToast !== null && <Toast key={configToast.id} text={configToast.text} holdMs={6000}
      onDone={() => { setConfigToast(current => current?.id === configToast.id ? null : current) }} />}
  </>
}

/** 单行设置项；`stacked` 让控件独占整行（如 DSH 的外观卡片）。 */
function SettingRow({ title, description, stacked = false, children }: { title: string; description?: string; stacked?: boolean; children: ReactNode }) {
  return <div className={css.settingRow} data-stacked={stacked || undefined}><div className={css.settingLabel}><span>{title}</span>{description && <p>{description}</p>}</div><div className={css.settingControl}>{children}</div></div>
}

/** 下拉选择控件：Menu portal 实现的选项按钮，选中项高亮。 */
function Choice({ label, value, options, disabled, onChange }: { label: string; value: string; options: Array<{ value: string; label: string }>; disabled?: boolean; onChange: (value: string) => void }) {
  const [open, setOpen] = useState(false)
  return <Menu open={open} onClose={() => setOpen(false)} portal align="end" selectedId={value} items={options.map(option => ({ id: option.value, label: option.label }))} onSelect={id => { onChange(id); setOpen(false) }} anchor={<button className={css.choice} type="button" aria-label={label} disabled={disabled} onClick={() => setOpen(value => !value)}>{options.find(option => option.value === value)?.label ?? value}<IconChevronDownOutlineRegular size={11} /></button>} />
}
/** 开关控件：role=switch 的按钮，aria-checked 表达状态。 */
function Toggle({ label, checked, disabled, onChange }: { label: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return <button type="button" role="switch" aria-label={label} aria-checked={checked} disabled={disabled} onClick={() => onChange(!checked)} className={css.toggle}><span /></button>
}

/**
 * 单个 MCP 服务器卡片：DSH 的连接状态点及其文字说明、transport/exposure/启用
 * 标签，并以 details 折叠展示该服务器的原生工具目录。
 * @param props server MCP 服务器视图数据；t 双语翻译函数。
 */
function McpServerCard({ server, t }: { server: McpServerView; t: (chinese: string, english: string) => string }) {
  const dot = server.status === 'connected' ? 'done' : server.status === 'error' ? 'error' : 'idle'
  const toolCount = server.tools.length
  return <section className={css.mcpServer} data-status={server.status}>
    <div className={css.mcpServerHead}>
      <StateDot state={dot} size={10} />
      <span className={css.mcpServerName}>{server.name}</span>
      <span className={css.mcpServerStatus}>{mcpStatusName(server.status, t)}</span>
      <span className={css.mcpTag}>{server.transport}</span>
      <span className={css.mcpTag} title={t('工具暴露方式', 'Tool exposure')}>{server.exposure}</span>
      <span className={css.mcpTag} data-disabled={!server.enabled || undefined}>{server.enabled ? t('已启用', 'Enabled') : t('已禁用', 'Disabled')}</span>
    </div>
    {server.description !== undefined && server.description !== '' && <p className={css.mcpServerDescription}>{server.description}</p>}
    {server.error !== undefined && <p className={css.mcpServerError} role="alert">{server.error}</p>}
    <details className={css.mcpTools}>
      <summary>{t(`工具 ${toolCount} 个`, `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'}`)}</summary>
      {toolCount === 0
        ? <p className={css.mcpNoTools}>{t('这个服务器没有提供工具', 'This server exposes no tools')}</p>
        : <ul className={css.mcpToolList}>{server.tools.map(tool => <li key={tool.name} className={css.mcpTool}>
          <span className={css.mcpToolName} title={tool.description}>{tool.name}</span>
          {tool.title !== undefined && tool.title !== tool.name && <span className={css.mcpToolTitle}>{tool.title}</span>}
          <span className={css.mcpTag}>{tool.exposure}</span>
        </li>)}</ul>}
    </details>
  </section>
}

/** 用文字表达 DSH 的 MCP 连接状态：仅凭状态点对读屏器不够。 */
function mcpStatusName(status: McpServerView['status'], t: (chinese: string, english: string) => string): string {
  switch (status) {
    case 'connected': return t('已连接', 'Connected')
    case 'error': return t('连接失败', 'Failed')
    case 'disabled': return t('已禁用', 'Disabled')
  }
}
/**
 * DSH 的字体族输入框：逗号分隔的已安装字体名，失焦或回车提交并按共享规则
 * 归一化；空值恢复内置字体栈。
 * @param props value 当前值；label 无障碍标签；disabled 禁用态；onCommit 提交回调。
 */
function FontFamilyInput({ value, label, disabled, onCommit }: { value: string; label: string; disabled?: boolean; onCommit: (value: string) => void }) {
  const { t } = useUiPreferences()
  const [draft, setDraft] = useState(value)
  useEffect(() => { setDraft(value) }, [value])
  const commit = () => {
    const next = normalizeFontFamily(draft)
    setDraft(next)
    if (next !== value) onCommit(next)
  }
  return <input
    className={css.fontFamilyInput}
    type="text"
    value={draft}
    disabled={disabled}
    aria-label={label}
    placeholder={t('默认', 'Default')}
    spellCheck={false}
    autoComplete="off"
    onChange={event => setDraft(event.currentTarget.value)}
    onBlur={commit}
    onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur() } }}
  />
}

/** DSH 的字号选择控件：实底数值框 + 单位 + 菜单箭头，从 min 到 max 逐 px 选择。 */
function SizeSelect({ value, min, max, label, disabled, onChange }: { value: number; min: number; max: number; label: string; disabled?: boolean; onChange: (value: number) => void }) {
  const [open, setOpen] = useState(false)
  const sizes = useMemo(() => Array.from({ length: max - min + 1 }, (_item, index) => min + index), [min, max])
  return <Menu open={open} onClose={() => setOpen(false)} portal align="end" selectedId={String(value)}
    items={sizes.map(size => ({ id: String(size), label: `${size} px` }))}
    onSelect={id => { onChange(Number(id)); setOpen(false) }}
    anchor={<button className={css.sizeSelect} type="button" aria-label={label} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(current => !current)}><span className={css.sizeValue}>{value}</span><span className={css.sizeUnit}>px</span><IconChevronDownOutlineRegular size={11} /></button>} />
}

