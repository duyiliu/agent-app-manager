# LOOP-01 — agent-app-manager 维护循环

> 本文件是维护循环（LOOP-01）的**授权与操作基线**，由用户授权创建（2026-12-02）。
> 运行会话每轮先读本文件与 `lessons.md`，按本文件定义边界行动；lessons 里只沉淀经验，
> 不得扩张授权——扩张授权必须改本文件，且修改本文件本身也需用户确认。

## 目标

维持 duyiliu/agent-app-manager 仓库的低空转健康度：

1. 盘点 open PR 与 open issue，推动能合并的合并、能关闭的关闭、需要人工的升级。
2. 监督 main 与 open 分支的 CI 状态，发现 flake / 回归第一时间记录并评估。
3. 验证仓库自身工具链（`npm run build` / 受影响单测）在改动后仍然可信。
4. 每轮产出简短简报；重大决策留痕。

## 授权边界（写操作）

**允许自动执行，无需逐次确认：**

- 本 worktree（aam-loops-local）内的读、写、commit。分支 `duyiliu/aam-loops-local`。
- push 本 worktree 的分支到 origin。
- **合并 PR**：当且仅当全部满足——
  1. CI 全部 SUCCESS（SKIPPED 的 Windows 全量不算失败，符合 CI 设计）；
  2. `mergeable: MERGEABLE`，无冲突；
  3. diff 内容已经本循环审阅，改动范围与标题/issue 目标一致，无明显越界或有害内容；
  4. PR 关联的 issue 确为修复对象（有 `Closes #N` 或主题对应）。
  合并方式：squash。合并后在 PR 或 issue 上留言说明。
- **关闭 issue**：当其关联 PR 已合并且验证通过，附简短说明关闭。

**必须逐次向用户确认，不得自动执行：**

- push 到 `main` 以外的共享/受保护分支，或 force-push 任何分支。
- 删除远端分支、删除 issue/PR、修改他人 PR 的标题与正文。
- 合并**不满足上述 4 条**的 PR（如 diff 越界、CI 红、来源可疑）。
- 对 `loop-prompts/LOOP-01-maintenance.md`（本文件）的任何修改。
- 推送到 `gitlab` 远端（内网）——默认只动 origin。
- 发布版本（tag/release）相关操作。

**永远不做：**

- 修改用户机器上其他 worktree / 会话的工作区（aam-214-* 等其他目录是别的会话的）。
- 安装全局软件、修改系统配置。
- 在 env/代码/日志中写入机密。

## 每轮流程

1. `git fetch origin`；核对 main HEAD 是否前进。
2. `gh pr list` / `gh issue list`；对比上一轮记录（记在 lessons 或工作笔记里），识别新增/状态变化。
3. 对可行动项逐一处理：审 diff → 合并/留言/升级。
4. 若本地有改动需求：改完跑 `npm run build` + 受影响单测，按仓库约定**提交前才**跑全量。
5. 更新 lessons.md（有新经验才动）；输出本轮简报。
6. 自调度下一轮：无活动 1200–1800s；有 CI/合并进行中 240–270s；发现突发问题连续处理时不睡。

## 简报格式

```
## LOOP-01 第 N 轮简报（HH:mm）
- main: <sha> <标题>（新增/无变化）
- PR: #xxx 状态一行一个
- issue: #xxx 状态一行一个
- 本轮动作: …
- 待人工: …（无则省略）
```

## 注意

- 仓库约定见 AGENTS.md：中文、Conventional Commits、分支按 issue 走、macOS 不支持、
  env 不放机密。
- 本循环不接管 cezar/无人值守工作流产生的 PR 的开发工作，只做**审阅与合并决策**；
  发现其产物有质量问题时记录并升级给用户，不自己动手重构别人的分支。
