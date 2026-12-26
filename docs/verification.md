# 验证记录 · 0.5.1

2026 年 12 月 26 日在 Windows 上验证。使用 Magpie 0.1.7675、Magpie Bun 1.5.0、Node 22.17.0、Codex CLI 0.180.0-alpha.5.1（同机 Codex 桌面应用构建 26.1218.51550）和 lmfpd 0.0.1798136798414。参考库日期为 2026-12-22。当前自动化测试为 32 项，另通过原生 Codex CLI 端到端测试和隔离的 Magpie 模拟上游测试。

## 如何确认用了 Codex CLI

插件只把模型、推理强度、采样与输出选项交给 [Dubias 的进程采样模式](https://lm.ikale.io/docs/cli/detect)，另一种默认模式则由插件直接驱动原生 `codex app-server`。exec 模式的启动代码在 [Dubias 的 codex-cli.ts](https://github.com/Ikaleio/dubias/blob/fec1f13a4a747eddbe6b787dd07d4d70a6eb5c08/cli/codex-cli.ts) 中。网关地址和账号选择由隔离的 Codex 配置提供。插件会核对报告中的 `request.transport`、型号、推理强度、采样参数和参考库摘要。有效会话重复或缺失时，不显示校准概率。

交互式模式使每条样本成为一次独立的 Codex 桌面端对话。插件以 `Codex Desktop` 身份和本机桌面应用构建号完成 app-server 握手，将 `threadSource` 标为 `user`，并在隔离配置中加入 `version` 请求头与 `x-codex-routing-hint`。临时配置不读取桌面端账号或聊天记录；桌面端构建号依次取自 `owl-app.ini`、Magpie 对同一发行版的记录和内置已知构建号，不会误用 CLI 版本号。

| 检查 | 观察到的结果 |
| --- | --- |
| 本机模拟网关 | 浏览界面期间未触发模型请求。完整采样收到 3 条独立会话，指定的路由、账号、推理强度和提示均符合预期，没有附带个人登录凭据或可调用工具。 |
| 桌面端请求形态 | 本机捕获的交互式请求带有 `originator: Codex Desktop`、`user-agent: Codex Desktop/0.180.0-alpha.5.1 (Windows …; x86_64) unknown (Codex Desktop; 26.1218.51550)`、`version: 0.180.0-alpha.5.1`、`x-codex-routing-hint`、`x-codex-turn-metadata` 中的 `thread_source: user`，请求体含 `client_metadata.originator: Codex Desktop`。对照测试确认 exec 模式不带桌面端身份，注入非法版本号或含换行字符的值会被忽略。 |
| 真实 Magpie + 模拟上游 | 临时 Magpie 配置只有一个本机供应商和一个路由组。3 个独立会话的实际账号均与指定账号一致。网关只把提供给本机测试供应商的假密钥交给模拟上游，没有转发账号固定头。另测 1 条分组请求，查回具体站点并只提供初筛排名。 |
| 仅接受桌面端的模拟上游 | 把模拟上游改为只接受满足上述桌面端请求头与版本组合的请求后，默认的交互式模式经真实 Magpie 转发仍完成 3 条独立会话，固定账号全部核对，3 条对话全部收到释放确认，临时目录清除；exec 模式的请求不具备该身份。 |
| 历史中转站复测（2026-12-26） | 此前返回 HTTP 403“仅允许官方交互式编程客户端”的两条真实路由（一条指定账号、一条由网关自动分配账号）各用默认交互式模式、`low` 强度采 1 条：两条都返回 HTTP 200，路由与自报型号核对一致，对话释放 1/1，临时目录清理完毕。1 条样本只给初筛排名，不输出模型概率。 |
| npm 发布包（2026-12-26） | 从 npm 安装 `npm:magpie-codex-dubias@0.5.1` 到独立的真实 Magpie 配置，使用模拟上游跑完整 7 项检查：三条原生 Codex 采样、分组初筛、HTTP 403 归因、桌面端交互对话拒绝即停、仅接受桌面端的模拟上游三条会话及释放清理、本机报告读写。测试前后未改动日常 Magpie 配置。 |
| 明确的客户端拒绝 | 模拟上游对当前请求仍返回 HTTP 403 和“仅支持最新官方交互式编程客户端”提示时，交互式模式在第 1 条后停止，计划中其余 2 条未发起；报告核对出所选路由、账号与释放确认，页面显示客户端限制且不给出模型判断。exec 模式的 3 条失败样本同样被归为客户端限制。 |
| 异常与取消 | 模拟上游只返回 3 个整数时，检测没有产生候选结论，也没有重复发起请求。另一轮在第一条等待期间取消，没有继续发出第二条。临时配置和工作目录在正常结束和取消后均清理。 |
| 真实 Magpie Web | 用独立配置打开侧边栏的插件页面。在模拟供应商上手动启动 3 条检测，收到 3 个独立会话和对应的账号记录。在插件里改选路由组后，从供应商右键菜单回到插件，确认自动选回单站路由。打开页面和切换入口没有增加模型请求。 |
| 界面 | 在 Chromium 的沙盒框架中另测 Magpie 页面桥接脚本、主题、窄屏、采样、最近检测标签、批量检测、选择历史报告、复制摘要和清空记录。独立测试页标为“模拟网关”。|
| 配置隔离 | 使用单独的 Magpie 数据目录试装和卸载。测试未向日常使用的 Magpie 注册该插件。 |

每条交互式对话都使用 `ephemeral` 线程，不写入 Codex 聊天历史或桌面侧栏；回答或失败后通过 `thread/unsubscribe` 释放并取得确认回执，随后结束进程并删除临时 `CODEX_HOME`。已验证正常完成、上游拒绝、取消三种路径下的释放与清理结果。

[Magpie Web 中的测试报告](magpie-web.png) · [浅色界面](report.png) · [深色界面](report-dark.png)

## 公开留出样本回放

来源为 [Dubias 的固定版本](https://github.com/Ikaleio/dubias/tree/fec1f13a4a747eddbe6b787dd07d4d70a6eb5c08/holdout)。从 `holdout/samples.jsonl` 中选出 GPT 的 accepted 记录，按模型与组号分组，每道题取第一条通过的回答，每组取 3 道不同的题。用附带的 Dubias 检测器经 `--input` 重新评分。离线回放使用相同的模拟路由元数据，只考察排名和报告展示规则。

14 个样本标签，每个 2 组，共 28 组、84 条回答。把使用同一条参考指纹的 GPT-6 Astra 与 GPT-6.1 Sol 映射到该条目后，25 组排名首位与来源标签对应。

| 本插件的展示结果 | 组数 | 解释 |
| --- | ---: | --- |
| 指纹相符 | 19 | 首位候选对应样本标签，达到本插件的 80% 库内概率展示阈值，且无样本分布异常。 |
| 共用指纹 | 4 | 两个标签共享同一条指纹，无法细分。 |
| 样本分布异常 | 4 | 3 组首位与样本标签不一致。另 1 组首位与标签一致，但有一道题的最小有效数字达到 200，也不下结论。 |
| 候选证据不足 | 1 | 首位对应标签，库内概率低于插件显示阈值。 |

Dubias 的 [分布异常提示](https://github.com/Ikaleio/dubias/blob/fec1f13a4a747eddbe6b787dd07d4d70a6eb5c08/cli/detect-ui.tsx#L159)出现在交互式终端里。插件从每条参与评分的最终文本复现该提示。对照原项目的整数解析函数，在 1,007 条公开记录及 5,000 条合成字符串上逐条核对，异常判断一致。以上回放结果中，4 组分布异常和 1 组概率偏低都归入程序状态 `uncertain`。

**局限**　样本量小，公开样本的采集环境与本地 Codex CLI 有差异，且不包含故意换模的真实中转站对照组。不能据此推算实站识别率、误报率或检测某个中转站是否可信。80% 是本插件的提示阈值，没有对应的真实性保证。

## 复现命令

在项目根目录运行。前三条不依赖 Magpie 源码。额外的宿主及回放测试需要在命令行中填入对应路径。

```powershell
npm run check -- --offline
npm test
npm run test:cli

# Windows，传入 Magpie 自带 Bun 的实际路径
$bun = "$HOME/.cache/magpie/bun/1.5.0/magpie-bun.exe"
node test/magpie-e2e.mjs (Get-Command magpie.com).Source $bun
# 可选，手动核对 Magpie 的网页界面。打开终端中该临时实例给出的登录链接，关闭浏览器后在终端按回车退出。
node test/magpie-e2e.mjs (Get-Command magpie.com).Source $bun --browser
node test/host-smoke.mjs $bun C:/src/magpie/internal/plugin/host.js
node test/preview.mjs C:/src/magpie/internal/gui/pagebridge.js
# 上一条命令是预览服务，浏览器核对后按 Ctrl+C 退出
node test/holdout.mjs C:/src/dubias/holdout/samples.jsonl
```

真实 Magpie 测试会创建临时的配置、缓存和数据目录，确认隔离后才添加虚拟供应商和插件。它只把采样发往 `127.0.0.1` 的模拟上游。Magpie 本身仍可能按其默认行为刷新公开模型目录。
