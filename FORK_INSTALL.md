# 安装与更新

本 fork 使用 [`script/fm-install.py`](script/fm-install.py)。只需 **Python 3.9+** 即可下载发布版；脚本自动选择平台、校验下载包、安装 `fcode` 与 `rg`、配置用户 PATH，并关闭官方自动更新与官方模型 provider。

> release 构建固定 `OPENCODE_CHANNEL=latest`（数据库名 `opencode.db`）；本地从源码构建时安装器固定 `OPENCODE_CHANNEL=dev`（数据库名 `opencode-dev.db`），与 release 库是两份文件，见下文「迁移」。

## 下载脚本

macOS / Linux：

```bash
curl -fsSL https://raw.githubusercontent.com/lihaokun/opencode/dev/script/fm-install.py -o fm-install.py
```

Windows PowerShell：

```powershell
Invoke-WebRequest https://raw.githubusercontent.com/lihaokun/opencode/dev/script/fm-install.py -OutFile fm-install.py
```

下文使用 `python3 fm-install.py`；Windows 改用 `python .\fm-install.py`。已有仓库时，也可在仓库根目录运行 `python3 script/fm-install.py`。

## 下载发布版

选择其中一种：

```bash
python3 fm-install.py                 # 最新正式版，默认方式
python3 fm-install.py --channel beta  # 最新 beta
```

安装后重开终端，执行 `fcode --version`。发布版的版本号包含 `fmv`；如果仍显示旧版本，检查 `~/.fcode/bin` 是否位于 PATH 前面。Windows 的终端宿主可能需要完全退出后重开。

固定版本时，从 [Releases](https://github.com/lihaokun/opencode/releases) 复制完整 tag，例如：

```bash
python3 fm-install.py --version v1.18.31-fmv2.1
```

`--version` 会自动识别正式或 beta，不必同时写 `--channel`。安装器按数字版本号选择最新版本；上述固定 tag 示例不代表最新版本。

**更新方式相同**：重新下载脚本，再运行原来的通道命令；`fcode upgrade` 也可以（只从本 fork 的 release 取版本）。不要使用 `opencode upgrade`（老二进制）或上游的 npm / Homebrew / 官方安装脚本更新本 fork。

## 源码构建

预先准备 Git、ripgrep（`rg`）、目标源码 `package.json` 中 `packageManager` 指定的 **精确 Bun 版本**，以及项目所需原生构建依赖。脚本不会代装这些依赖，也不会替换全局 Bun。

```bash
python3 fm-install.py --mode build                 # 临时克隆 fork 的 dev，再构建安装
python3 fm-install.py --mode build --ref main      # 构建 main，也可传其他分支或 tag
python3 fm-install.py --mode build --source .      # 构建当前本地仓库
```

`--source` 不切换分支、不清理已有修改，但会写入依赖和 `dist`。它与 `--ref` 互斥。`--channel` / `--version` 仅用于下载发布版，不用于构建。

源码版本显示为 `0.0.0-source.g<提交>`，存在本地修改时加 `.dirty`。源码构建固定 `OPENCODE_CHANNEL=dev`（数据库名 `opencode-dev.db`），与 release 包（`latest` → `opencode.db`）是两份文件；这里的 channel 不是正式/beta 选择，也不是 Git 分支。

## 默认设置与常用选项

所有模式都设置以下全局默认值：

```json
{
  "autoupdate": false,
  "disabled_providers": ["opencode", "opencode-go"]
}
```

自定义 provider、密钥、模型、其他配置和原有 disabled providers 均保留。程序发布和自动克隆的源码只来自 `lihaokun/opencode`；构建依赖仍使用仓库原有的依赖源。

说明：#65 之后 `fcode` 自身的自动更新只从本 fork 的 release 取版本（正式版跟正式版、beta 跟 beta，不降级、不跨渠道），关闭不再是安全必需；安装器默认关闭属保守选择，可自行改回 `"autoupdate": true`（未配置时程序默认自动装 patch 级更新）。

| 选项                   | 用途 / 默认值                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------- |
| `--install-dir <目录>` | 安装 `fcode` 和 `rg`，默认 `~/.fcode/bin`。用自定义目录（如 `~/.local/bin`）时：`fcode upgrade`/`fcode uninstall` 把它当作 release 安装（与 `~/.fcode/bin` 同等识别）；升级不会往该目录放 `package.json`；**`fcode uninstall` 只清理指向默认目录 `~/.fcode/bin` 的 PATH 行**，自定义目录的 `# fcode` 块要自己删 |
| `--config-dir <目录>`  | 要修改的全局配置目录，默认 `$XDG_CONFIG_HOME/fcode`，未设置时为 `~/.config/fcode` |
| `--no-modify-path`     | 不修改 shell 配置或 Windows 用户 PATH，改由自己添加安装目录                             |
| `--help`               | 查看全部参数、依赖要求与示例                                                            |

配置目录内按 `config.json` → `opencode.json` → `opencode.jsonc` 的顺序选择最后一个存在的文件修改；都不存在则创建 `opencode.json`。支持 JSONC 注释和尾逗号，保留其他字段。Windows 同样使用用户目录下的 `.config/fcode`。

这些是全局默认值，更高优先级的项目或环境配置仍可覆盖。`--config-dir` 只改变安装器修改的位置，不改变 fcode 的运行时配置路径。若仍有旧式 TOML `config` 文件，先迁移到 JSON/JSONC 并备份移走旧文件，再重跑脚本。

## 平台与手动安装

脚本自动选包；手动安装时，从同一个 [Release](https://github.com/lihaokun/opencode/releases) 下载对应资产和 `sha256sums.txt`：

| 平台                | 资产                           |
| ------------------- | ------------------------------ |
| macOS Apple Silicon | `fcode-darwin-arm64.tar.gz` |
| macOS Intel         | `fcode-darwin-x64.tar.gz`   |
| Linux x64           | `fcode-linux-x64.tar.gz`    |
| Linux arm64         | `fcode-linux-arm64.tar.gz`  |
| Windows x64         | `fcode-windows-x64.zip`     |

Linux 包要求 glibc，x64 发布包要求 AVX2。目前没有 musl、Windows ARM64 或 baseline 资产；安装器不会回退到上游程序。二进制没有系统代码签名。

手动安装步骤：

1. 将下载包的 SHA-256 与 `sha256sums.txt` 对照。Linux 用 `sha256sum <文件>`，macOS 用 `shasum -a 256 <文件>`，PowerShell 用 `Get-FileHash <文件> -Algorithm SHA256`。
2. 解压，将包内 `bin/` 的 `fcode` 与 `rg`（Windows 为 `.exe`）一起放进安装目录，并把该目录加入 PATH。
3. 在实际使用的全局配置中合并上方的 `autoupdate` 和 `disabled_providers` 设置，保留自己的 provider 配置。
4. 重开终端，执行 `fcode --version` 确认版本。

## 常见问题

- **找不到 Python**：先安装 Python 3.9+；Windows 使用 `python`，macOS / Linux 通常使用 `python3`。
- **Bun 版本不符**：按所选源码的 `packageManager` 安装精确版本；下载发布版无需 Bun。
- **配置解析失败**：修复提示的 JSON/JSONC 文件后再运行，脚本不会覆盖无法解析的配置。
- **Windows 替换文件失败**：退出正在运行的 fcode 后重试。`fcode upgrade` 自身替换失败时会把旧的 `fcode.exe` 从 `.old` 改回；若连改回也失败，错误里会给出 `.old` 的位置，手工改名回去即可，再重跑一次升级。
- **安装完成但命令仍旧**：重开终端，检查 PATH 中的安装目录顺序。PATH 修改失败时，按脚本提示手动添加。

不要并行运行多个安装器。下载、校验或构建失败不会替换既有安装；替换阶段的普通文件错误会尝试回滚，强杀或断电不保证多文件原子性。

---

## 附：从源码手动构建（不经过安装器）

### TL;DR

```bash
# 1) 构建(版本号 + channel 都用环境变量)
bun install                                   # 会应用 patches(如 openai-compatible 修复)
cd packages/opencode
OPENCODE_CHANNEL=dev OPENCODE_VERSION=1.18.31-fmv2.1 bun run script/build.ts --single

# 2) 安装到 PATH 生效位置
mkdir -p ~/.fcode/bin
install -m 0755 dist/fcode-linux-x64/bin/fcode ~/.fcode/bin/fcode
```

验证:`fcode --version` 应显示 `1.18.31-fmv2.1`。

### 1. 版本号:只能用 `OPENCODE_VERSION` 环境变量

版本号由 `packages/script/src/index.ts` 决定,优先级:

1. **`OPENCODE_VERSION` 环境变量** → 逐字采用(我们就用这个:`1.18.31-fmv2.1`)；
2. 否则是 preview 构建 → `0.0.0-<channel>-<时间戳>`（例：`0.0.0-dev-202608161430`）；
3. 否则(官方发布)→ 从 npm 拉 `opencode-ai/latest` 再 bump。

**注意几个"不行"**:

- ❌ **改 `package.json` 的 `version` 没用** —— 构建逻辑根本不读它(官方 package.json 由上游的 `sync release versions` 提交维护,当前是 `1.18.31`,实际发布版本仍走 npm+bump)。
- ❌ **加 git tag 也没用** —— 版本逻辑不读任何 tag(`git describe`/`refs/tags` 都没用到)。CI 发版时是 workflow 把 tag 名去掉前缀 `v` 后塞进 `OPENCODE_VERSION`，本地构建仍要自己传。
- ℹ️ 唯一沾 git 的是**分支名 = channel**（`git branch --show-current`），只影响 preview 版本里的 `<channel>` 段,不是 tag。

所以自定义版本**必须**在构建时传 `OPENCODE_VERSION`。

### 2. Channel:用 `OPENCODE_CHANNEL` 决定数据目录

- release 包固定 `OPENCODE_CHANNEL=latest` → 数据库名 `opencode.db`（干净名，无渠道后缀）。
- 本地源码构建不设该变量时取当前分支名（dev → `opencode-dev.db`，main → `opencode-main.db`），与 release 库互不干扰。
- Channel 与版本号**互不干扰**（一个走 `OPENCODE_CHANNEL`，一个走 `OPENCODE_VERSION`）。

### 3. 安装到哪

release 包解压出的 `bin/` 里有 `fcode` 和 `rg` 两个文件，把所在目录加入 PATH 即可（推荐 `~/.fcode/bin`）：

```bash
mkdir -p ~/.fcode/bin
install -m 0755 dist/fcode-linux-x64/bin/* ~/.fcode/bin/
echo 'export PATH="$HOME/.fcode/bin:$PATH"' >> ~/.zshrc
```

若 `~/.local/bin` 里还留着旧的 `opencode`/`fcode`，一并清理，避免 PATH 顺序命中旧版本。

### 备注

- 每次改了 fork 代码想重装:重跑第 1、2 步即可（`bun install` 会重新应用 patches）。
- 想换后缀/channel/安装目录,改对应的环境变量即可,无需改脚本。
- 源码构建产物目录名形如 `dist/fcode-linux-x64/`（与 release 资产同名），其中的二进制是 `bin/fcode`。

---

## 自动更新

`fcode` 的自动更新只从本 fork 的 release 取版本：正式版（`releases/latest`）跟正式版，beta（tag 带 `-beta.N`）跟 beta，互不交叉；比较用 fork 专用顺序（基线 → 代际 → 序号 → 正式版高于其 beta → beta 号），只在目标严格更新时升级，绝不降级。基线 major/minor 变化只提示不自动装。手动 `fcode upgrade [target]` 是显式指令，允许降级和跨渠道。

- 未配置 `autoupdate`（默认）：自动安装 patch 级更新。
- `autoupdate: "notify"`：只提示；`autoupdate: false`：完全不检查。
- `OPENCODE_DISABLE_AUTOUPDATE=1`（或 `FCODE_DISABLE_AUTOUPDATE=1`）：环境变量级关闭。
- 安装器默认写入 `"autoupdate": false`，这是保守选择；自从更新器只读本 fork 的 release（#65）起不再是安全必需，可自行改为 `true`。

Windows 上升级时正在运行的 `fcode.exe` 会被改名为 `fcode.exe.old` 占位（运行中的文件不能删除），**下一次升级**开始时清理它——期间多出一个 `.old` 文件属正常。

### 卸载

`fcode uninstall` 删除数据、缓存、状态目录（配置目录可选保留）并清理 shell 配置里 fcode 自己的 PATH 行。边界如实说明：

- **PATH 行的识别**：只认安装器写入的形态——`# fcode` 标记紧跟一条指向 `~/.fcode/bin` 的 `export PATH=` / `fish_add_path`，或一条独立的指向 `~/.fcode/bin` 的 PATH 行。一行裸 `# fcode` 注释不算 fcode 的（注释下面你自己写的 PATH 行不会被删）；`--install-dir` 自定义目录的块也不算（卸载时无法得知当时的目录），需要自己删。所有含 fcode 块的 profile 都会被清理，不只是第一个。
- **二进制不自动删**（运行中的程序不能可靠地自删）：结束时会提示 `rm` 掉 `fcode` 和同目录的 `rg`；默认目录下再 `rmdir ~/.fcode/bin`（只在空目录时成功，里面装过的 LSP server 等不会被删）。
- **Windows 用户 PATH（注册表）**：安装器会写入，卸载**不**清理，需在「环境变量」里手动移除。

---

## 从旧版 fork（`opencode` 命名）迁移

改名前的 fork release（≤ `v1.18.31-fmv3-beta.22`）二进制叫 `opencode`、装在 `~/.opencode/bin`、资产名 `opencode-*`。fcode 与它目录隔离、互不覆盖，迁移步骤：

1. **不要**在旧二进制上运行 `opencode upgrade`——旧版的更新器走上游渠道，会装回官方版。直接用本页顶部的安装器安装 `fcode`（安装器只认 `fcode-*` 资产；要装改名前的旧 tag 请用那个 tag 页面里钉死的旧安装器）。
2. 想带走会话历史，先退出所有进程，再移动数据库——注意 **release 的 channel 已从 `dev` 改为 `latest`，文件名要跟着改**（旧 release 的库是 `opencode-dev.db`，新 release 读 `opencode.db`）。数据目录是 XDG 的 `<data>/opencode` → `<data>/fcode`；`xdg-basedir` 在所有平台（**含 macOS**）都回退到 `~/.local/share/`，不走 `~/Library/Application Support`（2026-12-04 评审修正），下面以 Linux 为例：
   ```bash
   mkdir -p ~/.local/share/fcode
   mv ~/.local/share/opencode/opencode-dev.db ~/.local/share/fcode/opencode.db
   mv ~/.local/share/opencode/opencode-dev.db-wal ~/.local/share/fcode/opencode.db-wal 2>/dev/null
   mv ~/.local/share/opencode/opencode-dev.db-shm ~/.local/share/fcode/opencode.db-shm 2>/dev/null
   ```
3. 迁移配置时保留文件名。若目标文件已存在，请手动合并配置，跳过下面的复制命令。凭据保存在各自数据目录的 `auth.json` 中，首次使用 fcode 需要重新登录并重新授权 MCP。
   ```bash
   mkdir -p ~/.config/fcode
   cp ~/.config/opencode/opencode.json ~/.config/fcode/
   ```
4. 把 `~/.fcode/bin` 放到 PATH 前面（安装器会做），确认 `fcode --version`，然后删除旧的 `~/.opencode/bin` 和 shell 配置里的 `# lihaokun/opencode` 行（`fcode uninstall` 只清 fcode 自己的 `# fcode` 标记，不会动旧行）。

---

## 维护者：分支与发版

`main` 是正式线，`dev` 是实验线。改动先落 dev，再由 dev 或其发布分支以 merge commit 晋升 main。
`.github/workflows/fork-release.yml` 按 tag 发版：main 上 `v<upstream>-fmv<N>[.<M>]` 为正式版，dev 上追加 `-beta.<k>` 为预发布；错误分支或不合法名称会被拒绝。
小版本及 beta 序号不写前导零。注释 tag 的内容作为 release notes；轻量 tag 使用 GitHub 自动生成说明。
