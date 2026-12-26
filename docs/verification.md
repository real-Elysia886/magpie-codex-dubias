# 验证记录 · 0.6.0

2026 年 12 月 27 日在 Windows 上验证。使用 Magpie 0.1.7760、Magpie Bun 1.5.0、Node 22.17.0、Codex CLI 0.180.0-alpha.5.1（同机 Codex 桌面应用构建 26.1218.51550）和 lmfpd 0.0.1798136798414。参考库日期为 2026-12-22。当前自动化测试为 52 项，另通过真实 Codex CLI 端到端测试、隔离的 Magpie 模拟上游测试和浏览器界面检查。

## 如何确认用了 Codex 桌面端对话

0.6.0 只保留 Codex 桌面端交互对话采样。每条样本由原生 `codex app-server --stdio --strict-config` 发起一个独立的临时会话，插件以 `Codex Desktop` 身份和本机桌面应用构建号完成握手，将 `threadSource` 标为 `user`，并在隔离配置中加入桌面端的 `version` 请求头与 `x-codex-routing-hint`。临时配置不读取桌面端账号、配置或聊天记录；桌面端构建号依次取自 `owl-app.ini`、Magpie 对同一桌面发行的记录和内置已知构建号，不会误用 CLI 版本号。

`lmfpd` 只以离线评分器运行：插件把已完成的最终数字回答写入临时 `outputs.json`，调用 `lmfpd --input … --json --no-update-check`，再核对离线报告的 schema、参考库摘要与数量、唯一一轮、每条 `rawText` 与 `expectedCount`，以及不存在 `request` 字段。`lmfpd` 不访问上游或网络。`mode: "exec"`、分组路由和自定义型号在 API 与服务端校验中都会被拒绝；旧版 `codex exec` 历史记录仍可读取、显示、复制、载入其余设置和删除。

| 检查 | 观察到的结果 |
| --- | --- |
| 本机模拟网关 | 打开页面和宿主导航期间 `mock.calls.length === 0`，没有触发模型请求。完整单次采样收到 3 个独立会话，桌面端握手身份、路由、账号、推理强度和提示均符合预期，没有附带个人登录凭据或可调用工具。 |
| 桌面端请求形态 | 捕获的并发请求带有 `originator: Codex Desktop`、`user-agent: Codex Desktop/0.180.0-alpha.5.1 (Windows …; x86_64) unknown (Codex Desktop; 26.1218.51550)`、`version: 0.180.0-alpha.5.1`、`x-codex-routing-hint`、`x-codex-turn-metadata` 中的 `thread_source: user`，请求体含 `client_metadata.originator: Codex Desktop`。配置单元测试确认注入的任意版本号会被忽略，含换行或非 ASCII 路由不会进入请求头，exec 配置会直接抛错。 |
| 真实 Magpie + 模拟上游 | 临时 Magpie 配置只有一个本机测试供应商和一个路由组。页面 bootstrap 返回的 `providers` 含 `relay-test` 及其检测到的 GPT 型号，且不含路由组；显式请求分组路由返回 400。并发上限设为 3 的 3 条桌面端对话经真实 Magpie 网关完成，Magpie 去掉了插件传入的账号固定头但按其路由记录核对到正确账号，三条均 `pinOK` 且释放 3/3；历史记录落盘 3 条，单条移除和清空都能持久化。 |
| 仅接受桌面端的模拟上游 | 把模拟上游改为只接受上述桌面端身份与版本组合后，3 条并发对话经真实 Magpie 转发仍全部成功，3 个独立会话、3 条释放回执、参考库排名相符，临时目录清理。不支持桌面端握手的请求会被拒绝。 |
| 并发与提前停止 | 真实 Codex CLI 在 `delay=500ms` 的模拟网关上并发 3 条，观察到的同时活跃请求峰值至少为 2，三条独立临时对话均释放并清理；`runThreads` 样本池上限 2 时活跃样本峰值为 2，批量服务测试中 4 个目标共享上限 2 时活跃目标峰值为 2。并发 1 首条收到 HTTP 403 客户端限制后不再发起其余 2 条；并发 3 下已发出的同组样本被标为 `stopped-early`，没有自动重试或回退。报告显示客户端限制、路由/账号核对与失败状态，不含固定头原值、提示原文或原始错误文本。 |
| 取消与失败路径 | 等待期间取消（并发 1 和 3）会及时中止正在进行的对话、跳过队列中未开始的样本，不增加上游请求，并清除临时目录。单样本失败不会重试；无效整数回答不产生候选结论。批处理中单个目标失败不会停止其他目标；取消整批时正在运行的目标记录为已取消，尚未开始的目标记为跳过且不写入历史。 |
| 历史中转站复测 | 0.5.1 曾用两条返回 HTTP 403“仅允许官方交互式编程客户端”的真实路由（一条指定账号、一条按策略分配）各采 1 条，改用桌面端交互对话后均返回 HTTP 200、路由和上游自报型号核对一致、释放 1/1。0.6.0 的采样握手沿用该实现，但本次未重新向真实中转站发送请求，只使用隔离 Magpie 和 `127.0.0.1` 模拟上游。 |
| 批量与持久化服务测试 | 批量参数在开始前全部校验；相同路由/账号/推理强度判重，最多 20 项，条目内不允许自带 `concurrency`。单次与批量共享上限；进行中的批量在完成后按顺序串行写入本机文件，与再次读取结果一致；每个历史行不保存会话级并发字段，`created` 等允许字段保留。 |
| 旧版历史兼容 | 预置 `mode: "exec"` 的旧记录后，页面仍正常显示“旧版 codex exec”和“旧版采样（codex exec）”，可展开、复制摘要、删除与清空；`载入设置` 会核对当前目录的供应商和检测到的型号并提示旧记录仅保留只读查看。型号不匹配的旧记录会拒绝载入。 |
| 浏览器界面（Chromium 沙盒、模拟网关、Playwright） | 供应商下拉只含 `relay-test`、`second`、`relay-next`，不含路由组或 `供应商/型号` 组合；切换供应商后“标称 GPT 型号”只列出该供应商检测到的型号。批量勾选 3 家供应商、多账号选“全部账号”一次加入 4 项，重复加入被排除；选择单账号时汇总即时更新；同型号各站只勾选匹配的两家。并发上限调为 2 后运行 3 个目标共 9 条样本，观察到的同时运行目标最多 2 个，进度标题显示“同时进行 2 条对话”，完成后 3/3 均有效并显示供应商名称而非原始路由串；DOM 中未出现账号固定值。历史搜索、结果筛选、展开、复制回退、单次 2 样本初筛、深色主题、390px 窄屏（无横向溢出）均通过。 |
| 真实 Magpie Web | 用独立 Magpie 配置打开侧边栏的“GPT 指纹 · Codex 桌面端”页面；供应商下拉只有 `Relay Test`，型号只有 `gpt-6.3-astra`。在模拟供应商上手动启动 3 条检测，收到 3 个独立桌面端会话、3 条释放回执和本机离线排名，生成 [Magpie Web 截图](magpie-web.png)。测试期间未改动日常 Magpie 配置。 |
| 发现页中文名 | 核对 Magpie 0.1.7760 的发现页逻辑：npm 搜索结果固定显示包名，而带 `magpie-plugin` GitHub 话题的仓库由社区 `tagged.json` 收录并显示包内的 `magpie.name` 与 `magpie.summary`。本仓库已是公开仓库并带有该话题；摘要以 `Codex Dubias` 开头，使 `codex dubias` 也能匹配到收录条目。用本地目录服务模拟刷新后的收录列表（仅含本插件，名称和摘要取自 `package.json`），在隔离 Magpie 中搜索 `codex dubias`、`dubias` 和 `指纹`，卡片均显示“GPT 指纹检测 · Codex 桌面端”、中文摘要和 `v0.6.0`，npm 区的同名原始包卡片不再重复出现。测试时公开的社区 `tagged.json` 仍由上一个定时任务生成（尚未包含本仓库）；下一次社区索引构建后生效。 |
| 配置隔离 | 测试使用单独创建的 Magpie 数据目录，先由 Magpie CLI 确认隔离路径后才注册插件；未向日常 Magpie 配置注册该插件。测试结束后清理临时配置和目录。 |

每次桌面端对话都使用 `ephemeral` 线程，不写入 Codex 聊天历史或桌面侧栏；回答或失败后通过 `thread/unsubscribe` 释放并取得确认回执，随后结束进程并删除该样本的临时 `CODEX_HOME`。同一轮的所有样本位于一个 `dubias-run-*` 根目录，结束后删除；若进程被强制终止或文件被占用，可能残留该目录，可先确认没有检测在运行后手动删除。

**并发的边界**　共享并发池只缩短等待时间，不会消除上游的 403/429/499、模型拒绝或超时。并发下已发出的兄弟请求仍可能被上游计费；遇到限流或严格校验时，请把“同时对话数”调低（例如 1 或 2）、提高单条时限或稍后复测。插件不会自动重试。

[Magpie Web 中的测试报告](magpie-web.png) · [浅色界面](report.png) · [深色界面](report-dark.png)

## 公开留出样本回放

沿用 0.5.1 的离线回放，样本与展示规则未改变。来源为 [Dubias 的固定版本](https://github.com/Ikaleio/dubias/tree/fec1f13a4a747eddbe6b787dd07d4d70a6eb5c08/holdout)。从 `holdout/samples.jsonl` 中选出 GPT 的 accepted 记录，按模型与组号分组，每道题取第一条通过的回答，每组取 3 道不同的题。用附带的 Dubias 检测器经 `--input` 重新评分。离线回放使用相同的模拟路由元数据，只考察排名和报告展示规则。

14 个样本标签，每个 2 组，共 28 组、84 条回答。把使用同一条参考指纹的 GPT-6 Astra 与 GPT-6.1 Sol 映射到该条目后，25 组排名首位与来源标签对应。

| 本插件的展示结果 | 组数 | 解释 |
| --- | ---: | --- |
| 指纹相符 | 19 | 首位候选对应样本标签，达到本插件的 80% 库内概率展示阈值，且无样本分布异常。 |
| 共用指纹 | 4 | 两个标签共享同一条指纹，无法细分。 |
| 样本分布异常 | 4 | 3 组首位与样本标签不一致。另 1 组首位与标签一致，但有一道题的最小有效数字达到 200，也不下结论。 |
| 候选证据不足 | 1 | 首位对应标签，库内概率低于插件显示阈值。 |

Dubias 的[分布异常提示](https://github.com/Ikaleio/dubias/blob/fec1f13a4a747eddbe6b787dd07d4d70a6eb5c08/cli/detect-ui.tsx#L159)出现在交互式终端里。插件从每条参与评分的最终文本复现该提示。对照原项目的整数解析函数，在 1,007 条公开记录及 5,000 条合成字符串上逐条核对，异常判断一致。以上回放结果中，4 组分布异常和 1 组概率偏低都归入程序状态 `uncertain`。

**局限**　样本量小，公开样本的采集环境与本地 Codex CLI 有差异，且不包含故意换模的真实中转站对照组。不能据此推算实站识别率、误报率或检测某个中转站是否可信。80% 是本插件的提示阈值，没有对应的真实性保证。

## 复现命令

在项目根目录运行。前三条不依赖 Magpie 源码。

```powershell
npm run check -- --offline
npm test
npm run test:cli

# Windows，传入 Magpie 自带 Bun 的实际路径
$bun = "$HOME/.cache/magpie/bun/1.5.0/magpie-bun.exe"
node test/magpie-e2e.mjs (Get-Command magpie.com).Source $bun
# 可选，手动核对 Magpie 的网页界面。打开终端中该临时实例给出的登录链接，关闭浏览器后在终端按回车退出。
node test/magpie-e2e.mjs (Get-Command magpie.com).Source $bun --browser

# 浏览器预览：模拟网关 + 本机原生 Codex，终端打印本地地址
node test/preview.mjs
# 可选，传入 Magpie 源码中的页面桥接脚本以测试宿主桥接
node test/preview.mjs C:/src/magpie/internal/gui/pagebridge.js
# 以下需要本机存在对应源码或公开样本文件
node test/host-smoke.mjs $bun C:/src/magpie/internal/plugin/host.js
node test/holdout.mjs C:/src/dubias/holdout/samples.jsonl
```

真实 Magpie 测试会创建临时的配置、缓存和数据目录，确认隔离后才添加虚拟供应商和插件。它只把采样发往 `127.0.0.1` 的模拟上游。Magpie 本身仍可能按其默认行为刷新公开模型目录。
