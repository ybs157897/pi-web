import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT,
  selectDeferredTools,
  type DeferredToolCandidate,
} from '../src/server/conversation/tool-search-policy.ts'

const CANDIDATES: DeferredToolCandidate[] = [
  { name: 'spawn_teammate', description: '创建一个后台团队成员子会话协同工作。' },
  { name: 'send_message', description: '向另一名团队成员发送一条消息。' },
  { name: 'list_agents', description: '列出当前团队的成员名册与状态。' },
  { name: 'wait_agent', description: '等待任意团队成员状态变化。' },
  { name: 'team_task_create', description: '在团队共享任务板新建任务。' },
  { name: 'team_task_update', description: '认领或更新共享任务板上的任务。' },
  { name: 'manage_hooks', description: '管理用户级与项目级事件钩子脚本，在工具调用前后自动运行。' },
  { name: 'browser', description: '通过无头 Chromium 导航页面、截图与验证界面。' },
  { name: 'schedule_create', description: '创建定时任务，按 RRULE 定时投递指令。' },
  { name: 'schedule_list', description: '列出已有定时任务。' },
  { name: 'create_goal', description: '创建需要跨多轮推进的持久目标。' },
  { name: 'get_goal', description: '读取当前会话的目标状态。' },
  { name: 'skill_save', description: '保存工作区技能文件。' },
  { name: 'skill_validate', description: '校验技能清单与格式。' },
]

describe('selectDeferredTools (precision tool_search)', () => {
  it('returns ONLY exact matches without dragging unrelated noise tools like manage_hooks', () => {
    const loaded = selectDeferredTools('spawn_teammate team_task_create list_agents', CANDIDATES, 8)
    expect(loaded).toEqual(['spawn_teammate', 'team_task_create', 'list_agents'])
    expect(loaded).not.toContain('manage_hooks')
    expect(loaded).not.toContain('browser')
  })

  it('supports Chinese intent aliases accurately and respects the tight default limit of 4', () => {
    expect(DEFAULT_RUNTIME_TOOL_SEARCH_LIMIT).toBe(4)
    expect(selectDeferredTools('定时任务', CANDIDATES)).toEqual(['schedule_create', 'schedule_list'])
    expect(selectDeferredTools('浏览器截图', CANDIDATES)).toEqual(['browser'])
    expect(selectDeferredTools('配置钩子拦截', CANDIDATES)).toEqual(['manage_hooks'])
    expect(selectDeferredTools('创建持久目标', CANDIDATES)).toEqual(['create_goal', 'get_goal'])
    expect(selectDeferredTools('保存并校验技能', CANDIDATES)).toEqual(['skill_save', 'skill_validate'])
    expect(selectDeferredTools('团队协作', CANDIDATES).length).toBeLessThanOrEqual(4)
  })

  it('returns empty array for unrelated nonsense queries instead of random fallback tools', () => {
    expect(selectDeferredTools('完全不存在的火星功能 xyzzy', CANDIDATES)).toEqual([])
  })
})
