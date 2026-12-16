本插件遵循仓库根目录的 `AGENTS.md`；插件设计与验证方法见 `DESIGNER.md`。
- 产品定位与知识库理念见 [KNOWLEDGE.md](KNOWLEDGE.md)，修改面板、文案、分类或相关文档前先读一遍。
- 知识数据是全局的：默认在插件根 `.dsh-dev-knowledge/`（`lib/home.js: knowledgeRoot()`，测试用 `DSH_DEV_KNOWLEDGE_ROOT` 指向临时目录隔离），随插件包分发；默认数据文件（welcome/rules/solutions/apps/selection.json）随 `package.json` 的 `files` 打包，不要提交 `activity.log`、`events.jsonl` 等运行产物。
