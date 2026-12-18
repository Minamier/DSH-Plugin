import { DevWorkflowManager } from './lib/workflow.js'
import { registerTools } from './lib/tools.js'
import { registerGuards } from './lib/guards.js'
import { registerTokenGuard } from './lib/token-guard.js'
import { registerSubagentHideRpc } from './lib/subagent-hide-rpc.js'
import { handleWorkflowRpc } from './lib/workflow-rpc.js'

export const name = 'dsh-dev-workflow'
// 不要声明 compaction：compaction-basic 只挂载在各 agent preset 平面（presets/*.patch.yml 的
// `cordis:group id:compaction`），host 平面没有该 provider。声明 inject: compaction 会让插件在真实宿主中
// 永久 pending（waiting for service: compaction），整个插件失效。token-guard 改为按需从
// 目标 agent 的 scoped context（agent.ctx）解析 compaction 服务。
export const inject = ['tools', 'systemPrompt', 'subagents', 'agentTeams']

const RULES = [
  '## 开发任务固定流程（dsh-dev-workflow 插件）',
  '红线：任何开发、修改代码、创建文件或修改 DSH 配置/状态都不得在 C 盘进行（尤其禁止手改 C 盘下 .dsh 配置目录）。开发必须使用非 C 盘项目目录（本插件开发目录为 `F:\\DeepseekHarness\\dsh-dev-workflow`）。只读查看 C 盘文件可以；DSH 的插件/配置变更只能走 plugin_manager 等管理接口，绝不能直接编辑 C 盘配置文件。',
  '纯问答、只读查询不触发本流程。任何修改代码或项目配置的开发任务，在首次改动代码或运行测试前必须调用 `dev_plan`：把任务拆成模块，写明每项 writeScopes 和 dependsOn。dev_plan 会自动开启 Team、建立团队任务并同步任务栏。',
  '`dev_plan` 会自动让独立评估子agent按项目复杂度评估并拆分大模块/合并无冲突小模块，最终工作包作为团队任务；主agent按最终工作包分发，不做运行期自动派单。空转指标预估在规划时计算、实测在全部模块完成时冻结，由 `dev_status` 展示，两者都用于后续迭代；评估与审核子agent不计入实测。',
  '流程活动且 Team 开启时：lead 不得直接修改代码，也不得直接运行测试/构建/安装命令；必须用 subagent/subagent_fork 委派队友，队友认领并完成 team_task 后，lead 立即用 `dev_update` 更新任务栏（completed + 该模块测试记录；UI 模块附真实截图路径）。',
  '全部模块完成后结束本轮，插件会自动创建独立子agent测试与审核，最多 3 轮。不通过时按阻断意见修复并再次 dev_update；3 轮仍不通过就如实汇报。完成标准：测试通过 + UI 有真实截图 + 审核无阻断意见。不要用 todo_write 绕过任务栏，不要请用户充当 QA。',
  '**quick 轻量通道（必须显式传 `dev_plan` 的 `channel: "quick"`）**：准入可量化——恰好 1 个工作包、writeScopes 估算文件数不超过 `quickMaxFiles`（默认 3）、estimatedMinutes 不超过 `quickMaxMinutes`（默认 20，未提供视为不满足）、无 UI/前端、不涉及公共入口或依赖清单（package.json、index.js、cordis.patch.yml、lock 文件等）、无 dependsOn；不满足时 `dev_plan` 会拒绝并逐条列出原因（未写入状态、未开启 Team、未创建团队任务）。',
  'quick 准入通过时跳过独立评估子agent与 Team 创建：lead 可直接在登记工作包的 writeScopes 范围内修改代码并运行测试（超出范围仍被守卫拦截），完成后用 `dev_update` 记录 tests（至少一条 result=pass，可附 evidence）即完成、不触发独立审核；quick 不允许 newItems 追加工作包。完整通道（默认/`channel: "full"`）行为不变：`dev_plan` 自动独立评估与 Team 创建；只读查询、纯问答、仅同步/拉取上游（如 git fetch/pull）不属于开发流程。',
  '`dev_update` 的 tests 可附 `evidence`（工作区内相对路径，指向真实存在且非空的证据文件，缺失/为空/越界会被拒绝）；独立审核优先认可证据文件，不再反复复跑测试；未解决阻断项记入 `knownIssues` 与 `reviewMemory`，后续轮次按 id/标题复用去重而不是重复报新问题。',
  '`dev_status` 会展示通道/quick 准入、已知问题与审核轮次记忆、最近审核用量与子agent累计 token 用量；插件源码（index.js、lib/*.js）mtime 晚于当前进程启动时间时会给出代码新鲜度提示——改完插件代码必须通过 plugin_manager 重载后才在运行会话生效，不要把旧代码行为当成新行为。',
  '评估/审核子agent失败时给出可操作修复建议：评估失败（如模型无可用渠道/401、spawn provider 不可用或不支持 outputSchema）不会写入流程状态（fail-closed），错误信息会包含 provider 配置与 `evaluateAgentPreset` 检查建议，可改用 `dev_plan` 的 `channel: "quick"` 或更换可用模型后重试；审核执行失败（failureTag=review-execution-error）会在 `dev_status` 的最近审核区块显示失败原因与修复提示，仍按环境/执行失败如实记录，不伪造审核通过。',
].join('\n')

export function apply(ctx, config) {
  const manager = new DevWorkflowManager(ctx, config || {})
  registerTools(ctx, manager)
  registerGuards(ctx, manager)
  ctx.systemPrompt.section({
    name: 'dsh-dev-workflow',
    order: 50,
    text: RULES,
  })
  ctx.on('agent/turn-stopping', (payload) => manager.onTurnStopping(payload))
  ctx.on('subagent/start', (info) => manager.onSubagentStart(info))
  ctx.on('subagent/end', (info) => manager.onSubagentEnd(info))
  // 子agent token 守护：2M(2000000) 触发上下文压缩，3M(3000000) 立即 interrupt 终止
  // manager.onSubagentEnd 在 guard 监听之前执行，因此其内部 resolveRunStatus 直接按 info.stopReason 分类；
  // guard 随后写入 lastEnded()，供 dev_status 读取最近结束状态。
  const tokenGuard = registerTokenGuard(ctx, config || {})
  manager.setTokenGuard(tokenGuard)
  // 子智能体隐藏集合：只在有 connection 服务的宿主上注册 RPC（无监听器、不破坏 listeners 断言）。
  // 0.3.0-rc.2：HostConnectionService.rpc.handle 注册 channel 时要求 owner 已注入 webServer，
  // 否则抛 'connection: RPC channels require a WebServer'；插件 apply 通常早于 webServer 激活，
  // 因此用 ctx.inject 等 connection 与 webServer 都就绪后再注册。
  const mountSubagentHideRpc = (targetCtx) => {
    try {
      const store = manager.getSubagentHideStore()
      if (store) {
        // 同一个 /dsh-dev-workflow channel 承载 subagent-hide/* 与 workflow/summary：
        // workflowHandler 未命中（返回 null）时继续走原有的 subagent-hide 路由。
        const registered = registerSubagentHideRpc(targetCtx, store, {
          ...manager.subagentHideConfig,
          workflowHandler: (endpoint, payload) => handleWorkflowRpc(manager, endpoint, payload),
        })
        if (registered) manager.subagentHideRpc = registered
      }
    } catch (error) {
      manager.log('warn', `subagent-hide RPC 挂载失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['connection', 'webServer'], (readyCtx) => {
      mountSubagentHideRpc(readyCtx || ctx)
    })
  } else {
    // 测试/非 cordis 宿主没有 inject：保持同步注册路径。
    mountSubagentHideRpc(ctx)
  }
}
