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
| `--install-dir <目录>` | 安装 `fcode` 和 `rg`，默认 `~/.fcode/bin`                                         |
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
- **Windows 替换文件失败**：退出正在运行的 fcode 后重试。
- **安装完成但命令仍旧**：重开终端，检查 PATH 中的安装目录顺序。PATH 修改失败时，按脚本提示手动添加。

不要并行运行多个安装器。下载、校验或构建失败不会替换既有安装；替换阶段的普通文件错误会尝试回滚，强杀或断电不保证多文件原子性。

---

## 二、手动：从 Releases 安装（fcode 改名后的约定）

> 这是改名（#66）后发布工作流产出的命名；改名前的存量 release 资产是 `opencode-*`。

选对应平台的包。解压后 `bin/` 里有 `fcode` 和 `rg`（ripgrep），**两个文件放在同一目录并把该目录加入 PATH**：程序按 PATH 找 `rg`，找不到会去 GitHub 下载。

| 平台 | 资产 |
|---|---|
| Windows x64 | `fcode-windows-x64.zip` |
| macOS Apple Silicon | `fcode-darwin-arm64.tar.gz` |
| macOS Intel | `fcode-darwin-x64.tar.gz` |
| Linux x64 | `fcode-linux-x64.tar.gz` |
| Linux arm64 | `fcode-linux-arm64.tar.gz` |

**Windows**（PowerShell，在下载目录执行）：

```powershell
Expand-Archive .\fcode-windows-x64.zip -DestinationPath $env:TEMP\fcode -Force
New-Item -ItemType Directory -Force "$env:USERPROFILE\.fcode\bin" | Out-Null
Copy-Item "$env:TEMP\fcode\fcode-windows-x64\bin\*" "$env:USERPROFILE\.fcode\bin" -Force
[Environment]::SetEnvironmentVariable("Path", "$env:USERPROFILE\.fcode\bin;" + [Environment]::GetEnvironmentVariable("Path", "User"), "User")
```

重开终端后 `fcode --version` 应显示本版本号。二进制未签名，SmartScreen 若拦截选"仍要运行"。

**macOS / Linux**（把 `darwin-arm64` 换成你的包名；bash 用户把 `~/.zshrc` 换成 `~/.bashrc`）：

```bash
tar -xzf fcode-darwin-arm64.tar.gz
mkdir -p ~/.fcode/bin && cp fcode-darwin-arm64/bin/* ~/.fcode/bin/
echo 'export PATH="$HOME/.fcode/bin:$PATH"' >> ~/.zshrc
```

macOS 若提示"无法打开"（未签名、未公证）：`xattr -dr com.apple.quarantine ~/.fcode/bin`。

装了官方版（`curl … | bash` 或 `npm i -g opencode-ai`）的话，官方版与 fcode 目录分离（`~/.opencode/bin` vs `~/.fcode/bin`），互不覆盖，两份各自升级。fcode 自身的自动更新只从本 fork 的 release 取版本，无需关闭（想关仍然支持，见下文）。

校验：`sha256sum -c sha256sums.txt --ignore-missing`；Windows 用 `Get-FileHash .\fcode-windows-x64.zip` 与 `sha256sums.txt` 对照。

---

## 三、手动：从源码构建

### TL;DR

```bash
# 1) 构建(版本号 + channel 都用环境变量)
bun install                                   # 会应用 patches(如 openai-compatible 修复)
cd packages/opencode
OPENCODE_CHANNEL=dev OPENCODE_VERSION=1.18.31-fmv2.1 bun run script/build.ts --single

# 2) 安装到 PATH 生效位置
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

### 4. 自动更新（可选关闭）

自动更新只从本 fork 的 release 取版本：正式版（`releases/latest`）跟正式版，beta（tag 带 `-beta.N`）跟 beta，互不交叉；比较用 fork 专用顺序（基线 → 代际 → 序号 → 正式版高于其 beta → beta 号），只在目标严格更新时升级，绝不降级。基线 major/minor 变化只提示不自动装。

想关（二选一）：

- config 里 `autoupdate: false`（`false` 完全关 / `"notify"` 只提示 / `true` 自动装，默认 `true`）
- 环境变量 `OPENCODE_DISABLE_AUTOUPDATE=1`（或新前缀 `FCODE_DISABLE_AUTOUPDATE`，旧前缀仍可用）

---

### 备注

- 每次改了 fork 代码想重装:重跑第 1、2 步即可（`bun install` 会重新应用 patches）。
- 想换后缀/channel/安装目录,改对应的环境变量即可,无需改脚本。
- 源码构建产物目录名形如 `dist/fcode-linux-x64/`（与 release 资产同名），其中的二进制是 `bin/fcode`。

---

## 维护者：分支与发版

`main` 是正式线，`dev` 是实验线。改动先落 dev，再由 dev 或其发布分支以 merge commit 晋升 main。
`.github/workflows/fork-release.yml` 按 tag 发版：main 上 `v<upstream>-fmv<N>[.<M>]` 为正式版，dev 上追加 `-beta.<k>` 为预发布；错误分支或不合法名称会被拒绝。
小版本及 beta 序号不写前导零。注释 tag 的内容作为 release notes；轻量 tag 使用 GitHub 自动生成说明。
