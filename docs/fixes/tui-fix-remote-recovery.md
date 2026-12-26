# FMV 远程 TUI 弱网使用手册

适用于完整 TUI 的 HTTP/SSE 连接。除了 `fcode attach`，在本机用 `fcode --port <端口>`、`fcode --hostname <地址>` 或启用 mDNS 启动的完整 TUI 也会显示 `Remote` 底栏并启用相同的恢复功能。普通本地 worker 使用原来的事件源，`--mini` 使用另一套客户端。无需更换 SSH 隧道或修改服务端协议。

**画面不更新，用 `/reconnect`；上一条输入送达不明，先查会话，再决定 `/recover` 或 `/dismiss`。** 三个命令都不会重发上一条输入。

## 快速选择

在 TUI 的普通输入模式下输入斜杠命令，从候选中选中它并回车。输入框已有草稿时，按 `Ctrl+P`（默认快捷键）打开命令面板，搜索下表中的英文名称，不必清空输入框。

| 命令         | 命令面板名称                         | 何时用                                                           | 执行结果                                                                                                      |
| ------------ | ------------------------------------ | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `/reconnect` | Reconnect and refresh remote session | 画面停住、一直转圈、任务结果没显示或刷新失败                     | 在原窗口重新订阅事件，连上后拉取会话数据。保留当前草稿，不取消远端任务。                                      |
| `/recover`   | Restore unconfirmed input            | `Delivery unknown`，未发现上次提交的记录，希望找回原文           | 确认后再次核对可查询的消息 ID。若已收件，显示会话结果；仍无法确认时，把原输入恢复为草稿，等待你决定是否发送。 |
| `/dismiss`   | Dismiss unconfirmed input            | `Delivery unknown`，已确认远端在执行、已收到，或决定放弃这次输入 | 确认后清掉这一条本地待确认记录，允许继续提交。不会撤销任务或删除服务器消息。                                  |

`/recover` 和 `/dismiss` 只在**当前会话**有 `Delivery unknown` 时可用。若重连补回了相符的用户消息，提示会自动消失，无需再执行这两个命令。

## 看懂底栏

`Remote · connected` 表示实时消息已连通。即使历史记录还在下载，或某条输入仍是 `Delivery unknown`，新回复也会继续显示。

| 显示                                   | 建议操作                                                               |
| -------------------------------------- | ---------------------------------------------------------------------- |
| `Remote · connecting` / `reconnecting` | 正在连接或自动重连。可以继续编辑，回车不会发送，连上后也不会自动补发。 |
| `connected · syncing…`                 | 正在补齐断线期间的记录。大段历史可能需要几分钟，请等待下载完成。       |
| `connected · … · retrying…`            | 正在重试失败的读取，其他内容仍可更新。                                 |
| `connected · … · /reconnect`           | 重试已用尽。实时消息仍可用，网络恢复后用 `/reconnect` 再试。           |
| `Remote · connected`                   | 已连通。如果画面明显落后，可手动 `/reconnect`，不用等超时。            |
| `Waiting for delivery confirmation…`   | 正在确认上一条输入。可编辑下一条，但同一会话暂时不能再次发送。         |
| `Delivery unknown`                     | 服务端可能已执行。查会话和实际结果，按下面的步骤处理。                 |

例如，`Remote · connected · history sync failed (idle timeout) · /reconnect` 表示历史下载连续 30 秒没有进展。`HTTP 503` 表示服务暂时不可用，`time limit` 表示本轮达到 5 分钟上限。

## 常见场景

### 1. 正在生成的回答不动了，但我又写了半段话

按 `Ctrl+P` → **Reconnect and refresh remote session**。等待底栏恢复 `connected`，查看最新回复、待答问题和权限请求。输入框里的半段话仍是草稿。若只有画面停住，没有 `Delivery unknown`，不需要 `/recover`。

### 2. 按了回车，输入消失了，不知道远端有没有收到

1. 若显示 `Waiting for delivery confirmation…`，等客户端核对。若显示 `Reconnecting. Your input has not been sent.`，表示这次提交被拦下，原文仍在输入框，连上后再按回车即可。
2. 若显示 `Delivery unknown`，先 `/reconnect`，看原会话有没有这条用户消息、工具输出或实际执行结果。看到了就不要重发。若提醒仍在，选 `/dismiss`。
3. 若仍无法确认且想找回原文，选 `/recover` 并确认。可按 ID 查询的输入会再查一次。查到就不会填回输入框；查不到或网络仍不可用时，只恢复草稿。**查不到不等于没有执行。**
4. 检查草稿和输入模式，尤其是 Shell 命令。只有确定要再执行一次时才按回车。已经改过文件或启动过任务的命令，应先检查实际结果。

### 3. 已经在写下一条，但想找回上一条

`/recover` 不会覆盖非空输入框。先用 `Ctrl+P` → **Stash prompt** 暂存新草稿，处理上一条；等输入框为空，再用 **Stash pop** 取回最新暂存内容，或用 **Stash list** 选择。切换会话后，请回到原会话处理它的待确认记录。

### 4. 窗口已经退出，或 SSH 隧道也断了

**原窗口还在**：先在另一个终端恢复 SSH 隧道，再回到原窗口等待自动重连，或执行 `/reconnect`。这样可以保留当前草稿。

**原窗口已经退出**：恢复隧道后，用 `fcode attach` 加 `--session` 打开原会话。只有确定要回到最近会话时才用 `--continue`。具体命令见下方 [SSH 连接示例](#ssh-连接示例)。

待确认记录只保存在当前 TUI 进程内。另开窗口或退出后，新窗口不会继承旧窗口的 `/recover` 状态。先核对远端会话，再在空输入框按 `↑` 查找已提交的输入历史；历史记录不是送达凭证。未提交的草稿请在退出前自行保存。

## SSH 连接示例

假设本地能用 `ssh devbox` 登录远端，项目在远端的 `/srv/example`。下文用本地 `127.0.0.1:14096` 转发到远端 `127.0.0.1:4096`。请替换 SSH 主机别名和项目路径。两端均使用 Bash 和 `fcode`，本地客户端需包含本补丁。

**1. 远端启动服务。** 登录远端后，建议先执行 `tmux new -s fcode-serve`，再在里面运行以下命令。服务只监听远端回环地址。输入自选的服务密码（与 SSH 登录密码无关），启动后按 `Ctrl+B` 再按 `D` 离开 tmux，让服务在 SSH 断线后继续运行。

```bash
IFS= read -rsp '服务密码: ' password; printf '\n'
OPENCODE_SERVER_PASSWORD="${password:?密码不能为空}" fcode serve --hostname 127.0.0.1 --port 4096
```

**2. 本地终端 A 建立隧道。** 保持此命令运行。若 SSH 退出，重新执行同一条命令即可恢复转发。

```bash
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
  -L 127.0.0.1:14096:127.0.0.1:4096 devbox
```

**3. 本地终端 B 打开 TUI。** 输入第 1 步设置的服务密码。`--dir` 指向**远端**项目目录。要继续指定会话，在命令末尾追加 `--session ses_...`，替换为实际会话 ID。

```bash
IFS= read -rsp '服务密码: ' password; printf '\n'
OPENCODE_SERVER_PASSWORD="${password:?密码不能为空}" \
  fcode attach http://127.0.0.1:14096 --dir /srv/example
```

<details>
<summary>可选：用 opencode-remote 脚本管理隧道和重连</summary>

以下是脱敏精简版，替代第 2、3 步。`opencode-remote` 是示例脚本，需自行保存，不随 `fcode` 安装。它用本地 `tmux` 在后台运行 `autossh`，最后仍调用 `fcode attach`。远端服务按第 1 步单独管理。

本地需安装 `tmux` 和 `autossh`，并确认 `ssh -o BatchMode=yes devbox true` 能免交互登录。若已手动建立隧道，先在终端 A 按 `Ctrl+C` 释放端口。将以下内容保存为本地 `opencode-remote`，修改开头的 `host` 和 `project`：

```bash
#!/usr/bin/env bash
set -euo pipefail
host=devbox
project=/srv/example
port=14096
socket="$HOME/.ssh/fcode-%C-$port"

tm() { tmux -L fcode-example -f /dev/null "$@"; }
connected() { ssh -S "$socket" -O check "$host" >/dev/null 2>&1; }

case "${1:-}" in
  status) exec ssh -S "$socket" -O check "$host" ;;
  stop-tunnel) tm send-keys -t '=tunnel' C-c; exit ;;
  up|reconnect)
    if ! tm has-session -t '=tunnel' 2>/dev/null; then
      tm new-session -d -s tunnel env AUTOSSH_GATETIME=0 autossh -M 0 -NT \
        -o BatchMode=yes -o ExitOnForwardFailure=yes -o ControlMaster=yes -S "$socket" \
        -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
        -L "127.0.0.1:$port:127.0.0.1:4096" "$host"
    fi
    for _ in {1..15}; do connected && break; sleep 1; done
    connected || { printf 'SSH 尚未就绪，请检查连接后重试。\n' >&2; exit 1; }
    if [[ $1 == up ]]; then exit 0; fi
    ;;
  attach) connected || { printf '请先运行 up 建立隧道。\n' >&2; exit 1; } ;;
  *) printf '用法: %s up|status|stop-tunnel|attach|reconnect [--session ID|--continue]\n' "$0" >&2; exit 2 ;;
esac
shift
IFS= read -rsp '服务密码: ' OPENCODE_SERVER_PASSWORD; printf '\n'
: "${OPENCODE_SERVER_PASSWORD:?密码不能为空}"
export OPENCODE_SERVER_PASSWORD
export NO_PROXY="127.0.0.1,localhost${NO_PROXY:+,$NO_PROXY}"
export no_proxy="127.0.0.1,localhost${no_proxy:+,$no_proxy}"
exec fcode attach "http://127.0.0.1:$port" --dir "$project" "$@"
```

在本地终端按需执行下列命令。`status` 只检查 SSH 连接；如果 SSH 已连通但 `attach` 失败，请检查远端服务和两端的服务密码。

```bash
bash ./opencode-remote up                         # 仅建立或复用隧道，保留原 TUI
bash ./opencode-remote status                     # 检查 SSH 连接
bash ./opencode-remote attach                     # 用现有隧道打开 TUI
bash ./opencode-remote reconnect --session ses_... # 恢复隧道并新开 TUI，替换会话 ID
bash ./opencode-remote stop-tunnel                # 只停止示例隧道
```

**留在原窗口**时用 `up` 恢复隧道，再在 TUI 内用 `/reconnect`。**需要新窗口**时才用脚本的 `reconnect`。

</details>

## 恢复边界

`/global/event` 是实时流。SSH 恢复监听并不保证旧的 HTTP 流仍可用，也不会补发断线期间的事件。客户端在 60 秒无事件（正常心跳 10 秒）、流结束或异常时重连，等待从 1 秒退避到最多 30 秒，收到事件后复位。取消读流时处理 `reader.cancel()` 的异步拒绝；修复同时在 SDK 生成脚本中维护。

恢复后拉取当前会话最近 100 条消息、状态、会话列表、待答问题及权限请求，包括在断线期间开始又结束的任务。其他已加载的忙碌会话也会刷新，空闲会话在下次访问时更新。新一轮恢复取代旧请求，消息快照失败时保留原画面。

重连时，每次收到历史数据都会重新开始计算 30 秒等待时间；实时消息和心跳不会延长历史下载的等待时间。其他读取每次限时 30 秒。一次恢复从开始到结束（含重试）最长 5 分钟。

每个读取请求失败后分别等待 2、4、8 秒，最多自动重试 3 次。只重试失败的请求。例如，审批列表加载失败时，已经下载的历史可以直接查看，正在下载的历史也会继续。手动 `/reconnect` 会取消本轮读取和等待中的重试，重新订阅并刷新整个会话。

自动重连和 `/reconnect` 都会逐条核对审批和提问。重连时若已弹出一条审批，补回的旧审批会排在后面。选择「允许一次」后，下一条仍待处理的审批会自动显示，无需再次重连。

普通远程提示使用 `prompt_async`，HTTP 204 仅表示已调度。客户端为提示、服务端斜杠命令和 shell 输入生成消息 ID，通过同会话的用户消息事件、快照或按 ID 查询核对。请求失败或 15 秒无确认时发起只读核对（最长 8 秒）。命令及 shell 的成功响应也可确认收件。子 Agent 收件接口不接受客户端消息 ID，只能依赖接口回执。送达不等于执行成功；V1 的写请求没有通用幂等保证，因此不自动重放。

## 验证

在 `packages/tui` 下运行 `bun typecheck`、`bun test --timeout 30000`。实际环回 SSE 测试覆盖无心跳、重连失败、再次连接和退出；同步与提交测试覆盖漏掉完成事件、空闲窗口、快照失败与乱序、回执丢失和重复提交保护。在 `packages/sdk/js` 下运行 `bun typecheck`、`bun test`。

端到端验收可用隔离的 `serve`、一个仅转发到该服务的本地测试端口和 `attach`：

1. 输入草稿，关闭事件流，确认回车不发送。在服务端用 `noReply: true` 插入一条消息，再恢复事件流。原 TUI 应同时显示这条消息和草稿。
2. 用 `/reconnect` 确认出现新订阅。让下一条提交在转发前返回 503，确认 `/recover` 只填回输入，且未新增写请求。
3. 手动再次提交，检查只有一条对应的用户消息。另测服务端已收件但响应丢失的情况，客户端应只查询原 ID，避免重复执行。
