# dsh-local-models · 本地模型

把「这台手机 / 局域网里跑着的模型」接进 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的模型选择器。

**English:** A DSH (DeepSeek Harness) Cordis plugin that (1) connects any OpenAI-compatible server on localhost or the LAN — llama.cpp, Ollama, LM Studio, vLLM, an MNN server, a desktop box on the same Wi-Fi — into the harness model picker, (2) imports model zips and serves their GGUF weights with a llama.cpp build the plugin downloads for itself, and (3) has an experimental screen-automation bridge for on-device chat apps that expose no HTTP API. No npm dependencies; the settings page lives under Settings → 本地模型.

```
模型选择器
├─ 本地服务    ← 你已有的 OpenAI 兼容服务（llama.cpp / Ollama / LM Studio / 局域网）
├─ 内置引擎    ← 导入的 GGUF，由插件下载的 llama-server 运行
└─ 手机 App    ← MNN Chat / Edge Gallery（实验，屏幕驱动）
```

## 它解决什么

手机上能跑模型的 App 不少，但和 harness 之间没有桥：MNN Chat、AI Edge Gallery 把权重锁在应用私有目录里，也不对外开 HTTP 接口；llama.cpp 之类的服务端能跑却没有一个地方能把「模型」交给模型选择器。

这个插件补的就是这一段，并且给出三条互不干扰的路线：

1. **接入 OpenAI 兼容服务** —— 填一个以 `/v1` 结尾的地址，插件探测 `/v1/models`，把模型登记进「本地服务」分组；对话走标准 `chat/completions` 流式接口，工具调用（`tools` / `tool_calls`）原样透传。
2. **导入模型 zip 并离线运行** —— zip 解压到插件自己的目录（防 zip-slip），识别其中的 `.gguf`；第一次点「安装引擎」会下载本机架构的 llama.cpp 预编译包（arm64 / x64），之后点「运行」就起一个只监听 127.0.0.1 的 `llama-server`，模型出现在「内置引擎」分组。
3. **手机 App 驱动（实验）** —— 通过宿主的手机工具（`mcp__phone__open` / `type` / `screen`）开应用、输入、读回答案。宿主没暴露这些工具时直接报「不可用」，不会假装成功。

## 安装

这个包没有 npm 依赖、没有构建步骤、没有 postinstall。

```bash
# 1. 放到 workspace 里（任意位置）
cp -r dsh-local-models ~/workspace/

# 2. 在 harness 里安装（会把它链接进当前 profile 并启用）
#    对 agent 说：用 plugin_manager install_bundle 安装 <绝对路径>/dsh-local-models
```

安装后：
- 设置 → **本地模型** 出现新分区（Host 插件的路由在 `/api/local-models`）；
- 模型选择器多出三个分组（分组为空时不显示）。

## 用法

设置 → 本地模型：

| 卡片 | 操作 |
| --- | --- |
| 本地服务 | 填地址（如 `http://127.0.0.1:8099/v1`）→「探测并保存」；行内可停用 / 删除 |
| 模型库 | 填 zip 完整路径（如 `/sdcard/Download/Qwen3-0.6B-Q4.zip`）→「导入」→「运行」 |
| 内置引擎 | 「安装引擎」（约 20–40MB）→ 设端口 / 线程 / 上下文 → 底部看运行日志 |
| 手机 App | 开关 + 手机工具可用状态 |

也可以让 agent 直接配，六个工具：

| 工具 | 作用 |
| --- | --- |
| `local_models_state` | 列出端点、引擎状态、已导入模型 |
| `local_models_connect` | 探测并保存一个 OpenAI 兼容端点 |
| `local_models_disconnect` | 删除端点 |
| `local_models_import` | 解压模型 zip，报告有没有可用 GGUF |
| `local_models_run` / `local_models_stop` | 启停内置引擎 |

## 数据落在哪

| 路径 | 内容 |
| --- | --- |
| `$DSH_HOME/local-models/config.json` | 端点与引擎设置（插件自己管，改设置不会重启插件） |
| `$DSH_HOME/local-models/models/` | 导入并解压的模型 |
| `$DSH_HOME/local-models/engine/` | 下载的 llama.cpp |
| `$DSH_HOME/local-models/engine.log` | 引擎 stdout/stderr |

插件数据放在 `$DSH_HOME` 而不是 profile，所以重装插件不会丢模型，重置 profile 也不会连带几 GB 权重。

## 实现

```
index.js        挂载：注册适配器（3 条路由）、工具、HTTP 路由
src/adapter.js  LlmAdapter 结构实现：providerInfo/listModels/resolveModel/prepareCall/stream
src/openai.js   OpenAI 兼容客户端：/models 探测 + SSE 流式（含 reasoning、tool_calls、usage）
src/messages.js harness 消息 → OpenAI wire（system / user / assistant.tool_calls / tool 结果）
src/engine.js   llama.cpp 运行时：REST 拉取 → 断点续传下载 → 解包 → 自检 → spawn → /models 健康检查
src/zip.js      zip 导入（python3 zipfile，路径逃逸检查，MNN/非 GGUF 给出明确警告）
src/apps.js     手机 App 桥（工具缺失时明确不可用）
src/api.js      设置页后端 + 信任围栏（仅回环 Host、拒绝跨站、校验 Origin/Referer）
src/store.js    插件自己的 JSON 设置文档（原子写）
src/tools.js    6 个 agent 工具
client.js       设置页（settings.section slot，纯主题变量，无第三方依赖）
```

关键契约按 harness 当前的 `LlmAdapter` / `StreamChunk` 实现：`block-start` / `text-delta` / `reasoning-delta` / `tool-call-delta` / `block-end` / `usage` / `finish`，结束原因是 `stop | tool-calls | max-tokens | aborted | error`。

## 测试

```bash
node scripts/selftest.mjs    # 消息映射 + SSE + StreamChunk 协议
node scripts/api-test.mjs    # 设置页接口 + 信任围栏（403 场景）
node scripts/host-test.mjs   # 假上下文挂载整个插件
DSH_HOME=/tmp/lm-test node scripts/engine-test.mjs   # 真下载 llama.cpp + 真推理
```

`engine-test.mjs` 会真的下载约 19MB 的 llama.cpp 和 19MB 的 tiny stories 模型，跑完在 `/tmp/lm-test` 下可以整个删掉。

## 限制

- 内置引擎只认 GGUF；MNN / `.task` 包能导入，但跑不了（原因写在导入结果里）。
- 一次只跑一个引擎模型，换模型会重启进程。
- 手机 App 路线一轮几十秒，依赖宿主工具和前台界面，属于「能用但不稳」。
- llama.cpp 预编译包依赖 `libgomp.so.1`；精简系统上缺失时「安装引擎」会直接告诉你 `apt-get install -y libgomp1`，而不是含糊地报启动超时。
- 设置页的视觉没有在浏览器里跑过回归：样式全部走 `--dsw-alias-*` 主题变量，slot 用 `settings.section`，但明暗主题下的实际观感需要装上看一眼。

## 许可

MIT，见 [LICENSE](LICENSE)。
