# lessons.md — LOOP-01 维护循环经验沉淀

> 每轮有新经验才追加。只记经验，不扩张授权（授权边界见 LOOP-01-maintenance.md）。
> 格式：日期 + 一条经验 + 为什么。旧经验失效时直接删行。

## 2026-12-02（首轮）

- 首轮基线：main HEAD = 0d717b7；open PR = #239/#246/#247；open issue = #243/#245。
- cezar 无人值守工作流产生的 PR（cez/* 分支）标题与首个 commit 可能是原始任务 prompt 转储
  （如 #247），合并前要用 squash 合并并改写标题/正文，不能把 prompt 转储带进 main 历史。
- PR #247 名义上修 #245（ui-src-follow flake），实际混入多个与本机 Windows 环境相关的
  测试环境修复（symlink EPERM、cmd /s 引号陷阱、.bat shim）——这类"按本机环境修测试"的
  改动曾在 #239 被明确撤回过（理由：CI 在 WSL/Linux 跑、会命中门禁保护路径）。合并前必须
  逐文件审 diff，不能只看 CI 绿。
- **合并顺序会产生"自己造的冲突"**：#247 合入后，晚于它开出的 #249 就与 main 在同样 4 个
  测试文件上冲突。教训：合并同主题 PR 时先看是否还有别的 open PR 改了同批文件，优先合
  更完善的那版；发现后不要直接改别人的 cez/* 分支，在 PR 留言给出冲突解决方式并验证。
- **本机默认 node 是 v14.21.3（fnm default）**，仓库要求 >= 20。跑构建/测试必须显式用
  `C:\nvm4w\nodejs\node.exe`（v22.22.0），否则 `npm run build` 因语法不支持直接失败。
- 验证别人分支的冲突解决：用 `git worktree add <tmp> --detach origin/<branch>` 在
  `D:\workspace\playground\` 下隔离操作，`git merge origin/main` → `git checkout --theirs`
  取该分支版本 → 跑 build + 受影响单测 → `merge --abort` + `worktree remove`，全程不动远端。
- **LOOP-03 负责巡检、报 issue；修复由 LOOP-01 实现**（LOOP-03 的 charter 明写「修复工作一律
  交给 LOOP-01」）。issue #250/#AAM-Q9 即由它报出、本轮由 LOOP-01 实现为 PR #251。
- cezar 的 `check` 节点经 `bash -lc`（本机为 WSL bash）执行；Windows git 创建的 worktree 在
  WSL 侧记录的 `.git` 是盘符路径，git/gh 无法解析。跨盘场景必须沿用 auto-merge-gate 的
  `GIT_DIR`/`GIT_WORK_TREE` 兜底（PR #251 的守卫脚本已内置）。
- 新增根级 `scripts/*.mjs` 的单元测试放 `skills/agent-app-manager/scripts/test/`，
  test-all 自动发现；从该目录 import 仓库根要用 `../../../../scripts/...`。
