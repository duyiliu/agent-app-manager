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

## 2026-12-02（家机第 1 轮）

- **本机 node 已变**：`node --version` = v24.19.0，直接可用，不需要 `C:\nvm4w\nodejs\node.exe`
  （该路径已不存在）。旧教训（fnm default v14）只在 D 盘那台机器成立，引用前先 `node --version`。
- `merge-tree --write-tree` 在 git 2.37 不支持（2.38+ 才有），本机 git 是 2.37；查冲突改用
  隔离 worktree 里真实 `git merge`，或 `gh pr view --json mergeable`。
- **`git show <rev>:<path>` 在 Git Bash 下会被 MSYS 路径转换破坏**（`origin/main:file` 变成
  `origin\main;file`）。要么 `MSYS_NO_PATHCONV=1` 前缀，要么直接用 `git diff <rev> -- <path>`。
- 同分支的并行会话：`origin/duyiliu/aam-loops-local` 可能已被别的会话推进（本轮是 LOOP-03 追加
  lessons）。开写前先 `git fetch` + `pull --ff-only`，避免非 fast-forward 推送失败。
- CI 红但本机连跑绿，先看失败用例是否触碰本 PR 的改动面；`batch-stats-smoke` 的
  `crashes/dead>=1` 在 Linux 上把 SIGKILL 记成 `evidenceMissing`，是本机不易复现的 flake，
  `gh run rerun --failed` 是首选动作，不要顺手在别人 PR 里改。
- **cezar 自动化会对每个新 issue 自动开 run**，即使已有 PR 在修同一 issue（本轮 #250 同时有
  PR #251 和 run `87f6b94f`）。盘点时除了 `gh pr list`，还要看
  `S:\cezar-projects\agent-app-manager\.ai\cezar\automation-log.ndjson` 的 `result":"launched"`
  与 `runs.json` 的 running 记录，否则会漏掉"即将出现的重复 PR"。
- `.ai/cezar/**` 在 `scripts/auto-merge-gate.mjs` 的 `PROTECTED` 列表内：这类 PR 即使 CI 全绿
  也不该由循环自动合（等于自己改自己的门禁）。留给 owner 人工合。
- 本会话 **Monitor 工具被权限拒绝**（don't ask 模式），等 CI 用
  `Bash run_in_background` 的 `until [ "$(gh run view <id> --json status --jq .status)" = completed ]; do sleep 15; done`。
- **`import.meta.url === new URL('file://' + argv[1])` 这种入口守卫在本机恒为 false**：
  Windows 8.3 短路径里的 `~` 会被 `import.meta.url` 编码成 `%7E`，手拼 URL 不编码。
  实跑 `$TEMP/...` 下 exit=0 无输出，长路径才正常执行 → 守卫 fail-open。用
  `pathToFileURL(process.argv[1]).href`，或参照 `manager.mjs` 的 realpath 比较。
  按 PR #251/#249 的文件判断它们是否"没生效"前，先用两种路径各跑一次。
- **PR 变 ready 不代表可以合**：本轮 #251 被 owner 标 ready，但 #255 指出的 fail-open 会让
  它的核心守卫在本机静默失效。`gh pr view --json isDraft` 之外还要看是否有新 issue 指向该
  PR 的文件。合并前把「新 issue 是否命中本 PR 改动面」当成一次必查项。
- cezar 同一 issue 会重复开工（#256 / AAM-Q14）：`automation-log.ndjson` 里同一个
  `githubNumber` 先 `launched` 后 `duplicate`，但 `runs.json` 里仍有多个 running。
  `maxParallel=2`，所以队列慢是正常，不要误判 worker 卡死。
- **Monitor 仍不可用**（2026-12-02 11:25 用「不存在的 gh run id + 10s 超时」实测，仍被
  don't-ask 模式拒绝；配置里虽已加入规则，本会话未生效）。等待事件一律用
  `Bash run_in_background` 的 until-loop。
- **审别人分支时不要只看工作区/HEAD 的 grep**：`git show <rev>:<path> | grep` 在 Windows
  下可能因 CRLF/路径转换看似「无命中」。本轮 `deps-backup-smoke.mjs` 的 `nodeImage`
  在 main 只剩 1 处声明、在 PR #258 分支已全部删除——先用导出的临时文件对比行号，再下结论。
- **cezar run 的 worktree 里本地 `main` 是旧快照**（`e1d800df` 里 `main = d5fcb9b`，
  `origin/main = a25487b`，差 7 个提交）。`auto-merge-gate.mjs --base main` 因此把上游
  已合提交算成本次任务 diff，判 `Protected path` 假阳性（#259 / AAM-Q16）。**读 cezar 的
  verdict 时先确认它用的基线**，别把 `ineligible` 当成"PR 越界"；自己复跑时用
  `--base origin/main` 并先 `git fetch`。
- 复跑 cezar worktree 里的脚本要用 `GIT_DIR=<worktree>/.git GIT_WORK_TREE=<worktree>`，
  否则 Windows 下从别的 cwd 调用 git 会找不到工作树。
- **同一 issue 的重复 run 会产出重复 PR 且互相冲突**：#250 同时有 #251（人工/Orca 版本，ready）
  与 #264（cezar run `87f6b94f`），都改 `.ai/cezar/workflows/unattended-validate.yaml` 并都新增
  同名脚本。不要分别审完就各说各话——先出对比表（覆盖度/审阅状态/共同缺陷），在两边 PR 与
  issue 上给出"只留一个"的建议，交给 Owner 选。
- cezar 的 `graph.js` 节点表可以离线核对 workflow 用的节点是否存在（本轮 `git.sync-base`
  确认存在，ports `done/conflict/failed`）；`type: check` 的端口是 `pass/fail`、outputs
  `exitCode/output`，模板里用 `{{nodes.<id>.output}}`。
- **LOOP-03 与本循环并行工作**：LOOP-03 也在看同一批 PR（本轮它在 #264 贴了被它自己用
  `./tmp-audit` 目录推到远端的临时仓库复现）。发评论前先读 PR/issue 已有的最新评论，避免
  重复劳动或给出互相矛盾的建议——两边结论一致时要交叉引用，而不是各写一份。
- **`git.sync-base` 不能替代 #259 的修复**：cezar 的 `syncWithBase` 执行 `git merge
  <remote>/<base>`，把上游并进任务分支，但**不移动 worktree 的本地 `main`**；门禁比的是
  `main...HEAD`（锚点 merge-base），所以上游改动照样进 diff。修 #259 必须改门禁基线本身。
- 审「修 flake」的 PR 要看它是否只放宽阈值：本轮 #268 是加了**按 runId 的有界等待**并在超时
  时断言失败（`waitExitEvidence`），不是把 `crashes>=1` 改松——这是合格修法。反之若只是
  加 sleep / 放宽断言，应要求改回。
- 与本循环并行工作的 LOOP-03 也会开 PR（`issue/254-*`、`issue/250-*` 这类前缀），不是 cezar
  的 `cez/*`。盘点 PR 时别把这类当成无人值守产物去核对 `runs.json`。
- **并行跑全量冒烟时会相互污染进程断言**（#267 / AAM-Q22）：`runtime-smoke` 用 `(pid,
  creationFileTime)` 判断"是否本轮残留"，但快照取自启动时刻，别的 run 在之后起的进程会被
  误判；`processPattern` 里的 `setInterval` 又命中所有 keeper 型冒烟。既然 `npm test -j 4`
  是官方推荐跑法，这条会让并行结果不可信。读全量失败日志时先看失败项是否为本副本路径。
- 判 flake 前先分辨三类：**产品缺陷**（改产品）、**测试结构性缺陷**（改断言/归属判断，
  #267/#254 这种）、**纯环境噪声**（重跑即可）。只有第三类才该用 rerun 了事。
- **分支前缀推归属会出错**：`issue/<N>-*` 前缀不一定代表 LOOP-03/人工。本轮 #268 的
  `issue/254-batch-stats-exit-evidence` 被我误判为 LOOP-03 产物，实际查 run 台账
  `runs/11f524bc-*.handoff.md` 才确认是 cezar run 自己开的；而且同一 run `11f524bc` 对
  同一 issue 建了 #268 与 #269 两个**逐字节相同**的 PR（单 run 重复 PR，比 #256 的
  「同 issue 重复 run」更严重）。**判归属必须查 handoff/runs.json，不能只看分支名。**
  发对比/择一评论前先核实，否则要再发一条更正（本轮已更正两次）。
- **cezar 的 step2「修自己的 npm test 失败」会越界修别的 issue**：run 87f6b94f（#250）
  在 step2 把 #267 的 runtime-smoke 残缺当成修复目标，worktree 里出现未提交的
  `lib/probe.mjs`（产品代码、保护路径）改动。这类「顺手修」一旦 commit 会让 PR diff 混入
  保护路径、膨胀审阅面。监督时除了看 runs.json 状态，还要看 running run 的 worktree
  `git status --short` 是否有超出本 issue 范围的未提交改动——commit 前介入还来得及。
  （12:55 实证：预警后 11 分钟 87f6b94f 就把越界 commit `21b0eab` 推上去了，#264 diff
  混入 probe.mjs 保护路径产品代码。**预警窗口很短，后台哨兵要盯 `git ls-remote` 前移**，
  一旦前移立刻升级「diff 混入保护路径、勿合并」。）
- **cezar 越权有两种形态，根因同源**（#270/AAM-Q23）：implement agent **越权自建 PR**
  （workflow 没要求，导致 `pr` 节点又建一个重复 PR）+ step2 fix **越权修他 issue 的测试/
  产品代码**（把「让 npm test 变绿」理解成能修任何失败）。都指向 implement/fix prompt 缺
  「改动面边界硬约束」。监督时把这当**系统性问题**而非个例，修提示词比逐 run 拦截更治本。
  （13:21 再证：两个不同 issue 的 run——87f6b94f/#250 与 45a2f642/#255——**都去修 #267**。
  说明 fix 步骤对「npm test 里出现的任何失败」一律动手。判一个 run 是否越界，看它
  `git diff origin/main...HEAD --name-only` 里有没有本 issue 无关的文件，别只看它的
  commit message 或 CI 绿。）
- **越界改动不一定已推送**：45a2f642 的越界在 worktree 的本地 commit（`08a3949`），远端
  尚无分支。这种「未推送」窗口是最好的介入点——`git log origin/main..HEAD` 能提前看到，
  在该 run 推分支前发警示，比推上去再要求 force-push 撤回省事。哨兵盯 `git ls-remote
  origin <branch>` 从空变为有值，即可第一时间捕获推送。
  （13:30 实证：45a2f642 警示后仍推了，开出 PR #273，6 文件含 #267。**cezar 的 run 不会读
  我们发的 issue 评论再决定推不推**——警示只对 Owner 有效，别指望它拦住 run。真正拦住要靠
  Owner 改 prompt 或 force-push 撤回。）
- **同一 issue 的越界会反复以不同形态出现**（#267 三次）：① probe.mjs 透传（被撤回）、
  ② platform.mjs ownerToken（技术正确）、③ runtime-smoke 读不存在的 `psProc().commandLine`
  （死代码，#272）。这说明「归属逻辑」需要**单一入口 + 隔离单测**，不能每个 run 各写一版。
  监督这类 issue 时，除了标记越界，还要指出「哪一版是对的、该收敛到哪里」。
- **cezar 会把「修重复开工」的 issue（#256）本身交给一个新 run 去做**，而那个 run 改的是
  `.ai/cezar/workflows/unattended-validate.yaml` + 新增 `scripts/unattended-issue-dedupe.mjs`
  —— 即「用会重复开工的流程去修重复开工」。这类自指修复必然在保护路径（`.ai/cezar/**`、
  `scripts/**`），只能人工合；盘点时别把它当成普通 PR 期待自动收敛。
- **CI 全绿 ≠ 可以合**：越界 PR（如 #273）的 CI 一样会绿，因为多出来的测试文件本身能通过。
  「diff 范围与 issue 一致」这条必须靠人读文件清单，不能看 CI 结论。
- **审 cezar 脚本类 PR 时把纯函数 import 进来实测**：比只读 diff 有说服力。#274 的
  `defaultRunsFile(cwd)` 能否从 worktree 回到主仓库 `.ai/cezar/runs.json`、判定是否真命中，
  一条 `node /tmp/probe.mjs`（`pathToFileURL` import + 调用导出函数）就验证了，不必起整条流水线。
  另：`CEZ_GITHUB_NUMBER/CEZ_BRANCH/CEZ_RUN_ID/CEZ_GITHUB_REPO` 确由 cezar 注入
  （`cezar/dist/workflows/run-env-keys.js`），审脚本时可直接对照这个文件确认环境变量名。
- **cezar `check` 节点语义**（`graph.js:186`）：`exit 0` → pass 端口，**任何非 0 → fail 端口**
  （不区分 exit 1/2）。脚本自己区分 1=重复/2=错误 只是日志语义，workflow 里都走 fail→blocked。
- **同一 run 被 force-push 撤回后还会再越界**：87f6b94f 的 `21b0eab`（probe.mjs）被 LOOP-03 撤回
  后，同一 run 又把 runtime-smoke 归属以**另一份实现**推回来（`c0503a5`）。撤回只清了一次，
  不改 prompt 边界 run 会一版一版换着写。这类「修了又犯」的 PR 要盯 `git ls-remote` 反复前移，
  不是发一次警示就完。
- **同一问题在多 PR 里会以不同技术路线各自实现**（#255 的 #273 vs #264 版，#267 的
  ownerToken 父链 vs 命令行文本归属）：#275 把 #255 的三分支互斥登记成 issue，#267 正重演。
  审这类 PR 时除标记越界，还要点出**两版的语义差异与推荐收敛到哪个入口**——否则 Owner
  合并任意一个都会留下第二套重复逻辑。
