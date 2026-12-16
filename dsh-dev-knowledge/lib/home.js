/**
 * 全局知识库根目录。
 *
 * 知识库数据属于「中枢苏达」插件自身并随插件打包：默认就在插件根目录下的
 * `.dsh-dev-knowledge/`，所有 DSH 会话共用同一份数据，不随会话所在工作区变化。
 * store/state/outline 等模块会在传入的 root 下再拼 `.dsh-dev-knowledge`，
 * 所以调用方传入 `knowledgeRoot()` 即可。
 *
 * 测试隔离时可用环境变量 `DSH_DEV_KNOWLEDGE_ROOT` 指向临时目录；未设置或为空时
 * 回落到插件根目录。
 */

import { fileURLToPath } from 'node:url'

/** 插件根目录（打包后的 dsh-dev-knowledge 插件目录）。 */
export const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/**
 * 知识库根目录：默认是插件根目录，可被非空的 `DSH_DEV_KNOWLEDGE_ROOT` 覆盖。
 * @returns {string} root（不是 `.dsh-dev-knowledge` 数据目录本身）
 */
export function knowledgeRoot() {
  const override = process.env.DSH_DEV_KNOWLEDGE_ROOT
  return typeof override === 'string' && override.length > 0 ? override : PLUGIN_ROOT
}

export default { PLUGIN_ROOT, knowledgeRoot }