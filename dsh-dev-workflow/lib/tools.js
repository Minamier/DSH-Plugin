import { WorkflowError } from './util.js'

function planItemProperties() {
  return {
    id: { type: 'string', description: '短英文任务 id，例如 api、ui、tests；全局唯一' },
    title: { type: 'string', description: '这个任务模块做什么' },
    module: { type: 'string', description: '所属模块/区域名称，可选' },
    description: { type: 'string', description: '模块具体要求、验收点，可选' },
    writeScopes: {
      type: 'array',
      items: { type: 'string' },
      description: '该模块负责修改的工作区相对路径或 glob（至少一条），不能是绝对路径或包含 ..',
    },
    dependsOn: {
      type: 'array',
      items: { type: 'string' },
      description: '依赖的其他任务 id，可选',
    },
    estimatedMinutes: {
      type: 'number',
      description: '预计工时（分钟），可选；动态增项时提供有助于重算预估空转',
    },
  }
}

function toolOutput() {
  return {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  }
}

function makeTool(name, description, parameters, execute) {
  return {
    name,
    description,
    parameters,
    output: toolOutput(),
    isConcurrencySafe: () => false,
    execute,
  }
}

export function registerTools(ctx, manager) {
  const disposers = []
  disposers.push(ctx.tools.register(makeTool(
    'dev_plan',
    '开始一次开发任务的固定流程。仅在需要修改代码/项目配置的开发任务使用；纯问答、只读查询不要调用。先给出原始模块清单（每项写清相对工作区 writeScopes 与依赖），随后自动启动独立评估子agent按项目复杂度评估并拆分大模块/合并无冲突小模块，输出最终工作包与预估空转比例（评估与审核子agent不计入实测）。评估成功后自动开启 Team 模式、为每个最终工作包创建团队任务并同步任务栏；评估失败时不创建团队任务也不写入流程。流程开始后，Team 开启时 lead 不得直接改代码或运行测试，必须用 subagent/subagent_fork 按最终工作包委派子agent。',
    {
      type: 'object',
      properties: {
        goal: { type: 'string', description: '这次开发任务要达到的用户目标' },
        background: { type: 'string', description: '补充背景与验收约束，可选' },
        ui: { type: 'boolean', description: '是否涉及 UI（涉及 UI 时必须有真实运行截图；前端路径也会自动识别）' },
        items: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: planItemProperties(),
            required: ['id', 'title', 'writeScopes'],
          },
          description: '模块化的任务清单（至少一个模块）',
        },
      },
      required: ['goal', 'items'],
      additionalProperties: false,
    },
    async (args, exec) => {
      if (!args || typeof args !== 'object') throw new WorkflowError('dev_plan 参数必须是对象')
      return manager.createPlan(exec.agent, args, exec.signal)
    },
  )))
  disposers.push(ctx.tools.register(makeTool(
    'dev_update',
    '更新开发流程：每完成一个模块立即调用，把该模块 status 设为 completed 并附上该模块的 tests（至少一条 result=pass）、必要截图路径与 notes；也可以 newItems 追加模块、screenshots 补充真实截图、summary 写完成说明。每调用一次 revision+1，任务栏同步更新。最后一项完成时会冻结实测空转指标（仅统计观察到的执行子agent，评估与审核子agent不计入）。Team 开启时，completed 还要求对应的 team_task 已由子agent认领并标记 completed。',
    {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          description: '要更新的已存在模块（按 id 匹配）',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id'],
            properties: {
              id: { type: 'string', description: '任务模块 id' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: '新状态' },
              tests: {
                type: 'array',
                description: '该模块当前全部测试记录（替换旧记录）',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['command', 'result'],
                  properties: {
                    command: { type: 'string', description: '实际运行的测试命令' },
                    result: { type: 'string', enum: ['pass', 'fail'], description: '结果' },
                    summary: { type: 'string', description: '结果摘要，可选' },
                  },
                },
              },
              notes: { type: 'string', description: '备注/修复说明，可选' },
            },
          },
        },
        newItems: {
          type: 'array',
          description: '追加的新任务模块',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: planItemProperties(),
            required: ['id', 'title', 'writeScopes'],
          },
        },
        screenshots: {
          type: 'array',
          items: { type: 'string' },
          description: '真实运行截图的文件路径（工作区相对路径或绝对路径）',
        },
        summary: { type: 'string', description: '整体完成说明，可选' },
      },
      additionalProperties: false,
    },
    async (args, exec) => {
      if (!args || typeof args !== 'object') throw new WorkflowError('dev_update 参数必须是对象')
      return manager.updatePlan(exec.agent, args, exec.signal)
    },
  )))
  disposers.push(ctx.tools.register(makeTool(
    'dev_status',
    '查看当前开发流程的完整状态：任务模块与进度、测试/截图证据、任务评估（原模块数→工作包数、拆分/合并理由、阈值）、空转指标（预估空转比例与实测空转/待完成/暂无）、Team 任务板、审核轮次与最近审核结论。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, exec) => manager.status(exec.agent),
  )))
  return () => {
    for (const dispose of disposers.reverse()) {
      try {
        dispose?.()
      } catch {
        // ignore disposal errors
      }
    }
  }
}
