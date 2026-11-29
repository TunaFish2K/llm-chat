# 生产部署运维手册

本手册面向用户自己的 `served` 管理器。管理器负责启动、停止、重启、单副本约束和停止宽限期；可选的
HTTPS 反向代理负责证书、TLS 和对外入口。本仓库不生成 `served`、容器、systemd 或 nginx 配置，也不替
运维者选择具体的管理器或代理。

## 运行约束

- 每个配置文件指定的 `dataDir` 只能有一个 llm-chat 进程。不要让两个副本使用同一个目录，即使端口不同。
- 重启必须先停止旧进程并等待它退出，再启动新进程。锁会在应用完成关闭后释放；不要用删除锁文件的方式
  绕过占用检查。
- 发布代码和 `apps/web/dist` 是不可变发布产物。`dataDir` 是独立的、可写的持久化目录。
  Plugin、Skill 修订、任务日志和工具输出都在该目录内。
- 远程访问必须启用密码或 [OIDC 认证](OIDC.md)。纯 HTTP 可运行，但不能保护密码和会话免受网络窃听。

## 前置条件

准备以下内容：

1. Node.js 24 或更高版本，以及 pnpm 11.7.0。
2. 一个由服务账号拥有且可写的持久化数据目录，例如 `/srv/llm-chat/data`。目录权限应限制为服务账号；
   数据目录包含密钥和用户数据。
3. 一个独立的发布目录。发布完成后不要在该目录中改写源码或构建产物。
4. 可选的 DNS、TLS 证书和可信 HTTPS 代理。纯内网 HTTP 部署不要求这些组件。
5. 管理器的停止宽限期。它必须严格大于应用固定的 30 秒关闭期限，并且不能在该期限前
   发送 `SIGKILL`。

## 安装和构建

### 可选的浏览器工具

使用 `browser_fetch` 时，以服务运行用户安装 Firefox：

```bash
pnpm --filter @llm-chat/server exec playwright-core install firefox
```

### 可选的只读命令沙箱

`workspace_shell_readonly` 需要 Linux x86-64 或 ARM64、Bubblewrap 0.12.0 或更高版本，以及可用的非特权
用户命名空间和 seccomp。服务从启动时的 `PATH` 查找 `bwrap`，固定其绝对路径，并在启动时实际运行隔离
探测。缺少依赖或探测失败时，聊天服务仍可启动；只读命令在工具目录中标记为不可用，Agent 编辑页显示原因。
安装或升级 Bubblewrap 后重启服务以重新探测。容器部署还需允许创建所需命名空间。

先用发行版包管理器安装 Bubblewrap，并通过 `bwrap --version` 确认版本。旧于 0.12.0 的版本不满足本项目
的挂载路径隔离要求。Ubuntu 若因 AppArmor 拒绝用户命名空间，使用发行版提供、与 `bwrap` 安装路径匹配的
AppArmor 配置；不要通过关闭整台主机的限制来解决。CI 使用 `scripts/install-ci-bubblewrap.sh` 构建固定
版本，并为 CI 二进制配置路径限定的用户命名空间权限；该脚本仅用于临时 CI 主机。

沙箱只映射当前会话的项目目录、附件和系统程序、库及必要配置。项目目录为 `/workspace`，附件为
`/attachments`，`cwd` 相对于所选工作区。系统 `/usr/bin` 中的命令可直接调用，应用使用的 Node 可执行文件
也映射到沙箱；Python 等其他分析程序需安装到系统路径。用户目录中的运行时、配置文件和虚拟环境不会自动
暴露给沙箱。符号链接只能访问已映射的目标。工作目录内容为实时只读视图，不是文件快照。

网络和宿主机 IPC 被隔离，socket 创建被 seccomp 拒绝，工作目录中的 socket、FIFO 和设备文件会被替换为
沙箱中的只读空文件。`HOME` 指向临时目录，宿主机环境变量及登录 Shell 配置不会传入。
`/tmp` 上限为 64 MiB，每次调用独立，结束后清空。命令通过标准输出返回结果；宿主机中的项目和附件不允许写入。
命令的默认时限为 30 秒，上限为 120 秒，包含工作区检查；超时、取消或服务关闭时清理沙箱及其子进程。

Linux 上的 `pnpm test` 会运行真实沙箱测试，需要上述依赖及系统 Python 3；依赖缺失会导致测试失败。
其他平台仍测试不可用分支，但不宣称通过 Linux 隔离验证。普通 `workspace_shell` 不使用此沙箱，默认审批
策略保持独立；只读命令失败时不会自动调用普通 Shell。

### 构建发布产物

在新的发布目录执行：

```bash
pnpm install --frozen-lockfile
pnpm build
```

`pnpm build` 先构建 Web，再构建服务端，并生成 `apps/web/dist/index.html`、`apps/server/dist/index.js`
和 `apps/server/dist/auth-reset.js`。服务始终提供 Web 页面，缺少 Web 入口时不会启动。
完成验证后，将整个发布目录作为不可变代码版本交给管理器；不要把可写数据目录放进代码发布目录。

质量门禁见[验证和 CI](#验证和-ci)。`pnpm test:deploy` 需要已经构建的服务端产物；新检出目录可先执行
`pnpm check` 或上面的 `pnpm build`。

## 启动配置

服务的常规运行配置只读取 JSON 文件，不读取旧的通用 `LLM_CHAT_*` 运行时环境变量。从发布目录根执行
`pnpm start` 时，默认使用项目根目录的 `config.json`。如果文件不存在，服务会以 `0600` 权限
排他创建完整默认配置，然后继续启动；已有但无效的配置不会被覆盖。

```json
{
  "host": "0.0.0.0",
  "port": 3000,
  "dataDir": "/srv/llm-chat/data"
}
```

也可以把配置放在发布目录外，并从发布目录根启动：

```bash
pnpm start --config /etc/llm-chat/config.json
```

显式配置路径的父目录必须已经存在；缺失文件会在该目录内自动生成。`dataDir` 的相对路径按配置文件
所在目录解析。浏览器可以通过 localhost、回环 IP、内网 IP 或反向代理域名访问，无需声明公开地址。
服务忽略代理转发的协议和客户端 IP。反向代理后的请求按直接连接设置会话 Cookie；通过同一代理的客户端共用该代理地址的登录限流。

运行时配置的默认值和解析规则如下：

| 配置项 | 默认值 | 规则 |
| --- | --- | --- |
| `host` | `127.0.0.1` | 非空单行字符串 |
| `port` | `3000` | 1 到 65535 的整数 |
| `dataDir` | `./data` | 非空路径；相对配置文件解析；与其他进程共享会触发实例锁 |

服务固定启用密码认证，所有环境均须登录；开发和测试没有免认证开关。`pnpm dev` 先准备 Web
产物，再启动前后端监听进程。应用始终提供 Web 页面，且始终在启动和就绪检查中验证 Web 入口。

升级旧配置时，删除 `authMode`、`trustProxy`、`serveWeb`、`shutdownTimeoutMs` 和 `buildId`。
解析器会列出已移除字段并拒绝启动，不会静默忽略或自动改写配置。修改前备份原配置；保留原来的
`host`、`port`、`dataDir`，密码和会话数据无需迁移。

配置文件是明文 JSON，应用不加密也不改写已有文件。当前运行配置不包含模型 API Key；这些业务密钥仍
保存在 SQLite。仍应限制配置文件所有者和权限，并将外置配置与 `dataDir` 分别备份。

## 锁和副本

读取并验证配置后，进程为规范化后的 `dataDir` 取得实例锁，然后才创建 `Store` 和 SQLite。锁使用数据目录
中的 `.llm-chat-instance` 标记文件；同一目录的绝对路径、相对路径或符号链接别名都不能绕过它。占用
时启动会失败并报告数据目录已被另一个 llm-chat 进程占用。

因此，`served` 必须配置一个副本，并将滚动更新实现为停止旧进程、确认其退出、启动新进程的顺序。不能
让新旧进程重叠，也不能用不同端口规避锁。离线认证重置 CLI 也取得同一把锁，所以必须遵守相同的停服
要求。

## HTTP 边界和探针

服务可以直接监听内网地址，也可以位于反向代理之后。浏览器写请求通过专用请求头和 Fetch Metadata
校验抵御跨站请求，不依赖固定公开地址。密码和会话 Cookie 在纯 HTTP 中可能被截获；需要传输安全时应使用 HTTPS 代理。

### 服务器通道

同一服务可以有多个访问地址，例如经 CDN 的 `https://v4.example.com` 和 IPv6 直连的
`https://chat.example.com:9443`。在「设置 → 通用 → 服务器通道」中添加其他地址并切换后，页面仍从
安装地址启动，API、事件流和图片改走所选通道。通道列表只保存在当前设备，不需要连上服务器即可编辑。

- 通道须与页面同协议，不再限制同一父域名或同一 IP。同站通道继续使用会话 Cookie；跨站通道不会接受浏览器自动携带的 Cookie，密码登录后改用当前设备保存的 Bearer 会话令牌，未携带有效令牌的跨站写请求仍被拒绝。
- 会话仍按通道隔离，每个通道需单独登录一次。登录页列出已保存的通道，可直接切回。
- `GET /api/identity` 无需登录，返回持久的服务器标识；所有 `/api/*` 响应带 `x-llm-chat-server-id`。
  浏览器首次连接时绑定该标识，此后报告其他标识的通道不会收到任何业务请求，离线历史和启动缓存
  因此始终来自同一数据源。确需更换服务器时，在设置中「重置服务器绑定」，会同时清除离线数据。
- CSP 的 `connect-src`、`img-src` 放行 `https:` 和 `http:` 来源，`Cross-Origin-Resource-Policy` 为
  `cross-origin`。反向代理不得覆盖这些响应头和 CORS 头，并应原样转发 `OPTIONS` 预检。

管理器应使用以下端点：

```bash
curl -sS -i http://127.0.0.1:3000/healthz
curl -sS -i http://127.0.0.1:3000/readyz
```

- `/healthz` 是存活探针。服务开始监听后返回 HTTP `200`、`ok: true` 和当前 `buildId`，不执行 SQLite
  查询。关闭排空时它仍可能返回 `200`，所以不要用它决定是否继续接收流量。
- `/readyz` 是就绪和流量探针。启动完成后，它检查 SQLite 的 `SELECT 1`，并检查
  `apps/web/dist/index.html` 和 `apps/web/dist/app-shell.json`。通过时返回 HTTP `200`、`ok: true` 和 `buildId`；启动未完成、检查失败
  或关闭排空时返回 HTTP `503`、`ok: false` 和 `buildId`。

关闭收到 `SIGTERM` 后会立即撤回 readiness。应用先中止并等待活动生成，再关闭后台任务、Plugin/MCP
资源、Fastify 和 SQLite，最后释放实例锁。后台任务先向进程组发送 `SIGTERM`，单个任务最多等待 2 秒；
仍未退出时发送 `SIGKILL`。整个应用关闭的上限固定为 30 秒；清理完成即退出，超时以退出码 1 强制退出。
管理器宽限期必须严格超过此值，并应使用 `/readyz` 先摘流量。

## 大文件上传

普通聊天附件支持单文件 2 GiB、单条消息合计 4 GiB，最多 8 个附件。浏览器用 4 MiB 分块上传，
临时文件写入 `dataDir/file-uploads`，SQLite v46 保存元数据和已确认偏移。上传完成后服务端流式校验
SHA-256，再发布到现有文件资产目录；下载也按流或 Range 读取，不将整个文件载入服务端内存。

同一标签页最多同时上传两个文件，切换会话或设置后继续。单个不超过 64 MiB 的文件会先暂存到
浏览器本地，上传失败可直接重试，刷新或重新打开页面后自动从服务端已确认位置继续。更大的文件
只保存上传记录，刷新后需重新选择原文件并通过内容校验。本地空间不足或存储不可用时会提示，
当前页面仍可继续上传。暂存按服务器隔离，完成、取消、删除会话或退出登录后清理，未完成记录
最多保留 30 天。多个标签页通过上传租约互斥，支持 Web Locks 的浏览器可在旧页面关闭后及时接管。
服务重启同样保留进度。连续 24 小时无活动的上传任务过期；
应用启动时及每小时清理过期任务和遗留临时文件。取消上传会删除其临时文件。

反向代理必须允许 `PATCH`、`DELETE` 及至少 4 MiB 的请求体，并允许上传所需的请求时长。
不必把整个站点的单请求限制提高到 2 GiB。代理返回错误时，上传列表保留进度供重试。

为临时文件、已完成的文件资产和会话附件工作区预留磁盘空间。会话附件副本优先使用文件系统的写时复制；
不支持时会实际复制，因此发送和分叉可能额外占用一份文件大小。磁盘不足会报错；释放空间后重试。
角色卡等需要完整解析的入口仍执行各自较小的限额。

聊天中的图片同样走分块上传，单张上限由「设置 → 通用 → 单张图片大小上限」决定，默认 100 MB，
每条消息最多 4 张、合计不超过单张上限的 4 倍。原图保留；发给模型前服务端用 sharp 按提供商要求压缩
（Anthropic 长边 1568 px、单张约 3.75 MB；OpenAI 兼容接口长边 2048 px），结果缓存在
`dataDir/image-derivatives`，原图被清理时一并删除。单次请求的图片总量超过约 24 MiB（Anthropic）或
36 MiB（OpenAI 兼容）时，较早的图片改由备用识图模型描述。用户选择“上传文件”时，即使内容是图片也按
附件保存，不进入模型上下文，只受附件上限约束。

`pnpm test:upload:large` 在临时目录运行独立服务，实际上传并下载 2 GiB，校验内容和 Range/HEAD，
记录服务端内存峰值。临时目录需至少 2 GiB 可用空间；测试结束后清理数据。

升级到 v46 前备份完整 `dataDir`。上传临时文件与数据库必须一起备份和恢复；只恢复数据库无法恢复进度。
回滚到仅支持 v45 的版本时，恢复升级前的完整备份。

## 更新和回滚

### 新 tag 经 CI 验证后自动部署

推送新 tag 会运行 CI。它先检查同一提交 SHA 最新一次 `main` 分支 CI：成功时复用结果，
没有记录时运行完整验证，失败或取消时阻止部署。正在验证的提交最多等待 30 分钟（verification 步骤的
`LLM_CHAT_MAIN_CI_WAIT` 环境变量可调整秒数），因此推送 `main` 后可以立即推送 tag，
主分支验证通过即自动部署。同一分支的新推送会取消旧的主分支 CI；被取消的提交不能部署，
应等新提交验证通过后为其推送新 tag。`verified` 门禁通过后，`deploy` 任务调用
`scripts/deployment/notify.py`，向仓库变量 `LLM_CHAT_DEPLOY_URL` 指向的部署器地址（路径为 `/hooks/llm-chat`）
发送签名请求，并等待服务器完成部署。所有 tag 名称均可使用；分支、PR、删除 tag 和强制修改
已有 tag 不部署，不需要创建 GitHub Release。tag 必须包含这版 CI 工作流；历史版本不会自动获得新工作流。
GitHub 一次推送超过三个 tag 时可能不产生对应事件，因此发布 tag 应逐个推送。

GitHub 仓库变量 `LLM_CHAT_DEPLOY_URL` 保存部署器的完整 URL，Secret `LLM_CHAT_DEPLOY_SECRET`
与服务器的 `webhook.secret` 保持一致。通知携带仓库、tag、提交 SHA、CI run ID、run number 和
attempt；签名覆盖时间戳、HTTP 方法、路径及原始请求体，有效窗口为五分钟。密钥至少 32 字节，
只存入 Actions Secret 和权限为 `0600` 的服务器文件，不进入仓库、命令输出或部署日志。

`scripts/deployment/service.py` 使用 Python 3 标准库，依赖服务器已有的 Git、curl、tar、Node、
pnpm、served 和 llm-chat lifecycle 脚本。配置字段见同目录的 `config.example.json`。
部署器作为独立服务运行，只监听配置中 `port` 指定的回环端口。由现有反向代理按 Host 或端口把部署
地址转发给它，其余请求仍转发给聊天应用。

反向代理只负责分流，HMAC 签名负责授权。部署器仅提供 `POST /hooks/llm-chat` 和
`GET /hooks/llm-chat/<run_id>`，两者都验证签名；其他请求不提供管理能力。新增任务持久落盘后
返回 `202`，查询结果包含 `id`、`status`、`phase`、`error`。状态为 `queued`、`running`、
`succeeded`、`failed` 或 `superseded`；详细日志仅保存在服务器。

服务器重新获取 tag，并将轻量或附注 tag 解析为提交，与通知 SHA 比较。它在独立目录安装冻结
依赖、构建并运行部署冒烟检查，切换前再次核对 tag。构建失败不会停服。切换时立即平滑停止
应用及其进行中的任务，备份完整数据、配置和 lifecycle，然后启动新程序；本机与两个公网
`/readyz` 必须返回目标 `buildId`。不用 served 自身的短停止期限直接终止应用。

同一时间只执行一个部署，使用与手动发布共用的 `deploy.lock`。run ID 防止重复部署，run number
决定发布顺序：保留最新待部署任务，迟到的旧通知不能覆盖新版本。一个失败任务只有在 Actions
重新运行、attempt 增加后才重试；成功任务重跑只查询已有结果。通知网络失败会重试，Actions
等待超时不会取消服务器已保存的任务，可重跑 `deploy` 任务重新连接。

部署器恢复时会检查阶段和实际版本：构建中断可重建，已健康启动的新版本可直接确认成功，
停服或切换中断则恢复旧程序。切换失败时先停止新程序，只有数据库 `user_version` 未变化才
自动恢复旧程序；发生迁移或恢复失败时，暂停后续部署并保留数据及备份，不自动覆盖数据库。

服务器文件及运维入口（路径由部署器配置决定，字段见 `config.example.json`）：

- 程序：部署器安装目录；更新部署器程序需单独安装，应用 tag 不会替换运行中的部署器。
- 配置及密钥：部署器配置文件和 `secret_file` 指向的文件。
- 队列：`state_dir/jobs.sqlite`；日志：`state_dir/logs/<run_id>.log`。
- 发布与备份使用配置中的 `releases_dir`、`backups_dir`；不自动删除旧版本，旧会话容器可能仍引用其运行时文件。
- 进程管理器查看部署器服务状态；Actions 的 `deploy` 任务显示进度和最终结果。

如果部署因数据库迁移而暂停，按下文的停服、完整数据恢复规则处理。人工确认旧版或新版恢复
健康后，在服务器运行以下命令解除暂停，再重跑失败的 Actions `deploy` 任务：

```bash
python3 <部署器安装目录>/service.py --config <部署器配置文件> --clear-block
```

自动化测试：`python3 -m unittest discover -s scripts/deployment/tests -v`。测试使用临时 Git 仓库、
SQLite 和发布目录，覆盖请求认证、重复与乱序通知、tag 变化、备份与回滚、迁移失败和中断恢复。

### 手动发布

更新时先在新的发布目录安装依赖并构建。构建将版本标识直接写入服务端代码，同时输出
`apps/server/dist/build-info.json` 供部署核对；运行时不读取配置或环境变量覆盖标识。

构建标识优先取 Git 提交号前 12 位。参与构建的源码存在未提交改动时追加 `-dirty-<内容哈希>`。
`git archive` 通过 `BUILD_REVISION` 的 `export-subst` 携带提交号，没有 `.git` 也能识别版本；没有
Git 和归档提交信息时使用 `source-<内容哈希>`。直接运行源码的开发模式显示 `development`。

然后按停服顺序切换管理器：

1. 停止旧进程，等待旧进程退出并确认旧数据目录不再被占用。
2. 启动新发布目录中的 `pnpm start --config <path>`，使用同一份外置配置或等效的 `dataDir`。
3. 轮询 `/readyz`，确认 HTTP `200` 且响应中的 `buildId` 与新制品的 `build-info.json` 一致；再把流量切换到新进程。

回滚使用同样的停服和单副本顺序，选择以前的不可变发布目录并保留同一个数据目录。启动前确认该版本
支持当前数据库架构；数据库迁移在启动时向前执行，旧版本可能拒绝比它更新的数据库版本，不要假设可以
自动降级。若需要回到迁移前状态，停止服务并恢复更新前保存的完整数据目录备份。

### 模型协议升级（v42）

本版本将 SQLite 升级到 v42，为模型增加可空的手动协议和自动识别协议。旧模型保留 ID、配置和历史，
默认继续使用自动模式。已有 OpenCode Go 的 Grok 4.6 会直接使用 Responses，无需删除或重建连接。
部署前停服并备份完整数据目录；回滚到 v41 服务时恢复迁移前备份。协议优先级和目录刷新规则见
[模型协议](MODEL-PROTOCOLS.md)。

### 通用原生档位升级（v43）

SQLite v43 增加模型的手动和自动识别档位列表，回填确切匹配的已有目录数据。历史请求和旧 `none`
语义保留。旧客户端修改新格式的推理设置时需要刷新页面。未知档位的模型只提供“默认”，需要时
在模型设置中手动填写原生值。部署前停服并备份完整数据目录；回滚到 v42 服务需恢复迁移前备份。

### 从含 Codex 专用集成的版本升级

Codex 专用面板、工具和 `/api/codex/*` 接口已移除。平台不再读取 `LLM_CHAT_CODEX_BIN`、
`LLM_CHAT_CODEX_SOCKET` 和 `LLM_CHAT_CODEX_PROFILE`，也不再自动连接或恢复 Codex 会话。
升级前确认没有仍需处理的 Codex 任务，再按上述停服、备份和切换流程部署。刷新旧标签页以载入新界面。

旧 Codex 数据表与记录保留。平台自带的 `coding-supervisor` 会停用并从可选目录中隐藏；
旧安装记录和 Skill 修订保留，重新加载不能恢复它。用户安装的 Skill、主机上的 Codex 安装及其数据不受影响。
通用后台任务与交互式命令继续可用。定位与兼容边界见 [ADR-007](ADR-007-conversation-and-lightweight-tasks.md)。

## 停服备份和恢复

`dataDir` 指向的目录是唯一的运行数据备份/恢复单元，不能只复制 `llm-chat.sqlite`。除了 SQLite 及其
`-wal`/`-shm` 旁车文件，目录还保存：

- Plugin 内容寻址修订和配置材料；
- Skill 内容寻址修订、发现源副本和内置 Skill；
- `tasks/<task-id>/` 下的后台任务日志；
- `tool_outputs/` 下超过内存返回上限后持久化的大型工具输出；
- `image-assets/` 下的不可变文件资产、`attachment-workspaces/` 下的会话副本，以及 `file-uploads/` 下的续传临时文件；
- 工作目录和其他服务端状态。

SQLite 还包含 API Key、秘密请求头、密码哈希和会话相关材料。整个目录必须按秘密材料保护，不要把归档
上传到不受控的位置。

简单且受支持的流程必须在服务完全停止后执行：

1. 让 `served` 摘除 readiness，发送停止信号，并等待进程退出。确认没有第二个进程使用该数据目录。
2. 原样归档完整目录。例如数据目录是 `/srv/llm-chat/data` 时：

   ```bash
   tar --create --file /srv/llm-chat/backup/llm-chat-data.tar \
     --directory /srv/llm-chat data
   ```

3. 恢复时保持管理器停止，将现有目录移出目标路径，再把归档完整解包回 `/srv/llm-chat/data`；保持服务
   账号所有者和目录/文件权限，不要将新旧目录内容混合。例如：

   ```bash
   mv /srv/llm-chat/data /srv/llm-chat/data.before-restore
   tar --extract --file /srv/llm-chat/backup/llm-chat-data.tar \
     --directory /srv/llm-chat
   ```

4. 使用指向同一 `dataDir` 的配置启动服务，检查 `/healthz` 和 `/readyz`，再恢复流量。

不要在服务运行时用普通文件复制替换 SQLite，也不要只恢复数据库而遗漏修订、任务日志或工具输出。

若管理器的停止宽限期不超过 30 秒，先向应用 PID 发送 `SIGTERM` 并等待其自行退出，再执行管理器的停用和切换操作。不要让短宽限期提前强制终止清理。

### 保留数据的交互版本回退

此前的交互回退恢复了 `ae9e249` 的界面与交互，并兼容 v40 数据库。该回退版本新建 v39 数据库，
打开已有 v40 数据库时保留其版本、消息、会话和提交收据。

当前国际化版本升级到 v41，为错误增加可空的语言元数据；保留 v39/v40 的历史内容和已有提交收据。
部署前备份完整数据目录。回滚到交互回退版本时，需恢复对应的迁移前备份。详情见[国际化说明](I18N.md)。

部署时使用包含兼容处理的新发布包，不要直接启动原始 `ae9e249` 制品。停服后先备份当前完整数据目录，
再使用原数据目录启动新发布包，无需恢复更新前的 v39 备份。尚未刷新的标签页携带 `clientRequestId`
提交时会收到 `409 client_update_required`；刷新页面后使用恢复的交互继续操作。

## 离线密码重置

该操作只能在服务停止后执行。服务端构建产物必须存在；从发布目录根目录运行以下精确命令：

```bash
pnpm --filter @llm-chat/server auth:reset \
  --config /etc/llm-chat/config.json \
  --confirm-reset-password
```

不要写成 `auth:reset -- --config ...`，额外的 `--` 会被转发，CLI 会拒绝执行。CLI 只接受
`--config <path>` 和 `--confirm-reset-password`。它不会自动生成缺失配置；读取配置中的
`dataDir` 后取得数据目录实例锁，服务仍在运行时会失败。

成功时，CLI 会在事务中：

- 生成并保存新的 8 位数字密码；
- 撤销所有登录会话；
- 保留聊天、Agent、连接、工具和任务数据。

输出会列出新 `initialPassword` 和 `sessionsRevoked`。使用新密码登录后，可在“设置 > 安全”修改。

## 验证和 CI

CI 使用 Node.js 24、pnpm 11.7.0，并执行冻结安装。线上 CI 只做快速验证：一个 `test` 任务安装只读沙箱
运行时、构建生产产物（部分服务端测试需要构建出的 Web 入口），再运行全部 vitest 单元测试，超时 15 分钟。
类型检查、覆盖率、Web 测试耗时预算、依赖审计、部署冒烟、浏览器 e2e 和性能预算都不在线上运行。

浏览器和 e2e 验证只在本机实机运行，并且只针对本次修改涉及的用例；没有相关修改时不主动跑全量。
`Performance` 工作流仅保留手动触发。

本地完整验证命令如下：

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm audit --prod
pnpm test:deploy
pnpm exec playwright install --with-deps chromium firefox webkit
pnpm test:e2e
pnpm test:e2e:perf
```

`pnpm check` 包含类型检查、Web 预算检查、覆盖率测试和生产构建。`pnpm test:deploy` 会启动临时服务
并验证 Web 入口、`/healthz`、`/readyz`、build ID、单实例锁、运行中重置拒绝、SIGTERM 后生成/后台
任务回收，以及停服后的离线重置。

覆盖率门槛为全局语句和行 95%、分支 90%、函数 90%；关键文件另有独立门槛。覆盖范围保持在
`vitest.config.ts` 中，页面交互由 Playwright 验证。定位不稳定场景时使用
`pnpm exec playwright test <测试文件> --repeat-each=3 --retries=0`，确认连续通过。

E2E 在每个用例后清理新建会话、Agent 和连接。需要拦截 API 的用例应禁用 Service Worker，避免
请求绕过拦截；离线缓存用例保留真实 Service Worker。WebKit 在 Linux 下通过临时本机代理切断
浏览器及 Worker 的上游连接，避免原生断网模拟直接拒绝缓存导航；测试 API 客户端仍可访问临时服务。

浏览器自动化项目是桌面 Chromium、Firefox、WebKit，以及 390x844 的移动 Chromium。每个项目都执行真实
密码登录。手动验收应使用当前版本的桌面 Safari、Chrome、Firefox，以及平台提供的移动 Safari、Chrome、
Firefox。非本机 HTTP 下普通网页可用，但 Service Worker、PWA 安装和离线缓存不作保证。

## 客户端更新与开屏

在「设置 → 通用 → 应用更新」中，「检查更新」准备新版本，「更新并刷新」启用已下载的版本。
构建在 `apps/web/dist/app-shell.json` 中列出应用外壳文件及其 SRI 摘要。Service Worker 自行管理外壳缓存：
从当前服务器通道下载清单列出的全部文件，逐个校验摘要后暂存，用户确认后切换；上一版外壳保留到下一次
更新，供仍在运行的旧页面加载按需代码。因此安装地址不可达时，也能经其他通道更新。

Service Worker 脚本本身只能由浏览器从安装地址更新。修改 Worker 与页面之间的约定或外壳格式时，递增
`apps/web/src/app-shell-protocol.json`；协议不同的新版不会经其他通道安装，页面提示在能访问安装地址的
网络下检查更新。

如果页面更新异常、资源缺失，或显示最新版本但怀疑缓存损坏，使用「强制更新」。它会绕过 HTTP 缓存
重新下载并校验当前通道发布的全部外壳文件，完整下载后替换前端缓存，最后刷新当前页面。离线、下载失败或
发布版本在下载中变化时显示错误，恢复联网后可重试。
登录 Cookie、草稿、显示偏好、IndexedDB 历史和离线图片保留。

PWA 的系统开屏背景和初始网页背景固定为黑色。网页启动后应用已保存的浅色、深色或纯黑主题，
系统栏仍随页面主题变化。Android 已安装 PWA 的系统开屏来自 Chrome 保存的安装信息；
网页的「强制更新」能修复网页资源，但不能直接强制 Chrome 更新 WebAPK。
如果新版网页已生效而系统开屏仍是旧色，按
[Chrome 的 manifest 更新说明](https://web.dev/articles/manifest-updates#updates_on_chrome_for_android)
检查安装信息；系统开屏需在 Android 真机上验收。

## 故障诊断

启用日志时，服务每 60 秒输出一条 `Runtime memory`，记录 `rss`、`heapTotal`、`heapUsed`、`external`、
`arrayBuffers`（单位为字节）、`activeGenerations`、`activeSse` 和 `sseBufferedBytes`。
结合负载消退后的多次采样判断是否持续增长；单次 RSS 上升不能证明泄漏。

`SSE connection closed` 记录断开原因：`client-disconnected` 为客户端断开，`generation-ended` 为生成结束，
`shutdown` 为服务关闭，`write-error` 为写入失败。`queue-overflow` 表示待发送队列超过 2 MiB，
`drain-timeout` 表示写缓冲连续 15 秒未排空。单个大快照允许直接写入，后续积压仍受队列上限约束；
客户端重连后重新读取快照。排查断连时，同时核对代理或隧道日志与进程退出记录。

### 排查 OOM 和性能瓶颈

- 服务每 15 秒检查一次 V8 堆；用量超过堆上限的 80% 时输出一次 `heap usage is close to the V8 limit`，
  附带 `heapUsedMiB`、`heapLimitMiB`、`rssMiB`、`arrayBuffersMiB`、`activeGenerations` 和 `activeSse`，
  回落后输出 `heap usage recovered`。先据此判断压力来自生成任务还是 SSE 连接。
- 进程因致命错误（包括堆耗尽）退出时，Node 在 `dataDir/diagnostics` 写入 JSON 诊断报告，包含堆统计和
  JavaScript 调用栈，可直接查看崩溃前正在执行的代码。
- 需要堆快照时，临时为服务设置
  `NODE_OPTIONS="--heapsnapshot-near-heap-limit=1 --diagnostic-dir=<dataDir>/diagnostics"`，复现后用
  Chrome DevTools 的 Memory 面板打开 `.heapsnapshot`。快照大小接近堆大小，写入时进程会暂停，排查后移除。
- 机器内存足够但堆上限偏小时，可用 `NODE_OPTIONS=--max-old-space-size=<MiB>` 提高上限。
- 已知的大内存路径都有上限：模型请求中的图片会被压缩并受单次请求预算限制，每次生成只读取一次；
  远程图片、文件和网页抓取按字节流式读取，超过上限立即中止；流式回复只推送新增文本。

### 网络错误提示

服务端会解析 Node `fetch failed` 的底层原因，并显示具体提示：域名无法解析、连接被拒绝、连接超时、
连接被重置（常见于请求体过大或代理断开）、TLS 证书错误、网络不可达和响应超时。提示包含目标主机，
错误码为 `network_*`。Node 默认不读取 `HTTP_PROXY`/`HTTPS_PROXY`；需要代理时为服务设置
`NODE_USE_ENV_PROXY=1`。浏览器端无法获知底层原因，只区分“设备已离线”和“无法连接到服务器”。

浏览器历史仍保存在原 IndexedDB 数据库。升级后按记录补齐大小和图片索引，不需要清除历史或迁移数据库版本。

| 现象 | 检查和处理 |
| --- | --- |
| 启动报告 Web build artifact missing | 在当前不可变发布目录执行 `pnpm build`，确认 `apps/web/dist/index.html` 存在，并确认管理器使用的是该发布目录。 |
| 报告数据目录被另一个 llm-chat 进程占用 | 检查 `served` 是否有旧副本、端口不同的副本或同一目录的别名进程。先停止并等待旧进程退出；不要删除锁文件绕过保护。 |
| 配置文件无法生成 | 确认显式路径的父目录已经存在并允许服务账号写入；服务不会递归创建配置目录。 |
| 配置文件不是有效 JSON 或包含未知字段 | 修正原文件；服务不会覆盖或“修复”已有配置。可以对照 `config.example.json`。 |
| `/healthz` 为 200 但 `/readyz` 为 503 | 这是启动检查失败或关闭排空的预期信号。查看日志中的 `buildId`，确认 SQLite 可读写、Web 入口存在且进程没有收到停止信号；排空时等待进程退出，不要立刻重叠启动。 |
| 两个探针都无法连接 | 进程可能尚未监听、已退出或管理器已强制终止。检查管理器退出状态和启动日志，再确认端口、发布目录和运行时环境。 |
| 密码始终错误 | 检查是否使用当前数据目录首次启动时输出的密码。忘记密码时停服并执行离线密码重置。 |


## 会话容器（v45）

Agent 执行设置可选择本机 Linux Docker 或 Podman，以及基于项目运行镜像的自定义镜像。应用使用本机引擎，不连接远程 Docker context。引擎必须能让容器实际加入应用宿主机的网络空间；不能满足此条件的 rootless Docker 配置会被拒绝。Podman 使用本机 rootless 模式时通过 keep-id 映射文件所有者。

新建配置默认使用 Alpine，在「设置 → 容器资源下载」选择节点并下载资源即可。应用会在首次执行前安装所选资源并保存共享镜像，无需运行构建脚本。完整使用方法见[容器资源](CONTAINER-RESOURCES.md)。

旧 Debian 镜像继续可用。需要手动重建旧镜像时执行：

```sh
sh containers/build.sh docker
sh containers/build.sh podman
```

两者分别创建各自引擎中的 `llm-chat-runtime:local`。自定义镜像使用该镜像作为 `FROM`，保留运行时标签和 Node、Shell、用户管理及 sudo 工具。镜像必须在首次执行前准备好；查询设置和普通聊天不会构建、拉取或启动容器。构建过程中若主机 IPv6 出口不可用，可使用 `LLM_CHAT_APT_FORCE_IPV4=true sh containers/build.sh docker`。

应用从 PATH 查找引擎。运行账号需要对应引擎访问权限。不要向会话容器挂载 Docker socket 或整个应用数据目录。运行辅助脚本从对应发布目录只读挂载；保留仍被容器引用的旧发布目录，或在删除该发布目录前重置对应环境。

容器固定使用 host 网络，localhost 即宿主机，路由沿用宿主机 TUN。启动、恢复和执行前同步 DNS 与 hosts；主机代理如按 UID 或进程分流，部署时实际测试对应命令。不同会话运行服务时必须使用不同端口。

后台任务和容器按应用关闭顺序停止。应用重启后会清理遗留执行并保留环境；活动后台任务标记中断，不自动重放。停止环境保留容器可写层，重置环境删除安装的依赖而保留工作目录和附件。容器中自行启动并脱离任务管理的服务不会阻止空闲停止。

SQLite v45 增加容器资源记录和环境预载选择；v44 的已有环境自动保留。升级前停止服务并备份数据。回滚到旧服务需要恢复对应版本的数据库备份；资源缓存和引擎内镜像应随应用数据一起保存。

### 容器环境备份

备份前停止应用并确认托管容器全部停止。除完整 `dataDir` 外，还需备份用户选择的外置工作目录。针对每个环境记录的 `container_name`，使用对应引擎保存可写层与配置：

```sh
docker inspect <container-name> > <backup-dir>/container.json
docker commit <container-name> llm-chat-backup:<environment-id>
docker save -o <backup-dir>/environment.tar llm-chat-backup:<environment-id>
```

Podman 使用相同子命令。镜像归档不包含 bind mount 中的工作目录、附件和运行脚本；它们必须随应用数据、外置目录和发布目录分别备份。归档可能包含容器内凭据，备份目录权限应为 `0700`。

恢复时先载入归档镜像，再按保存的 inspect 配置重建原容器名、所有权标签、host 网络和挂载；不要运行原任务。恢复应用数据与外置目录后启动应用。程序会检查容器所有权并清理旧进程。

真实引擎测试使用独立临时数据和带服务标识的测试容器：

```sh
LLM_CHAT_TEST_CONTAINER_ENGINES=docker,podman pnpm exec vitest run apps/server/src/container-integration.test.ts
```

未指定该变量时常规测试不启动容器；不要将未运行的引擎集成测试报告为已通过。

桌面和手机端的容器设置、免审批执行及停止、重置流程可使用：

```sh
LLM_CHAT_TEST_CONTAINER_ENGINES=docker pnpm exec playwright test e2e/container-environments.spec.ts --project=chromium --project=mobile-chromium
```

## 模型识别回填（v48）

SQLite v48 只回填模型的自动识别协议和推理档位，不改动手动设置、会话或生成记录。升级前照常备份；
回滚到旧服务需要恢复升级前的数据库备份。升级后对预设连接执行一次“发现模型”，即可按提供商级 SDK
重新识别协议。

## 连接协议移除（v49）

SQLite v49 把旧的连接协议回退写入受影响模型的手动协议，连接本身不再选择协议。`connections.protocol`
列保留，回滚到旧服务时仍可读取；回滚前仍应恢复升级前备份，以免旧服务忽略新加的手动协议来源。

## 图片上限设置（v50）

SQLite v50 为 `app_settings` 增加 `max_image_upload_mib`（默认 100），为 `file_uploads` 增加 `kind`，
记录用户选择的是图片还是附件。升级前创建的上传任务 `kind` 为空，保持按内容识别图片的旧行为。
回滚到 v49 的服务需要恢复升级前的数据库备份。

## OIDC 登录与 schema 52

可选 OIDC 配置见 [OIDC 登录](OIDC.md)。升级自动迁移旧密码会话；回滚需要恢复升级前的 schema 51 数据库、程序和配置。
