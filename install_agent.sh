#!/bin/bash
# install_agent.sh - YALS Agent Installer / Updater
#
# Builds from source: clones the repository, compiles the agent, installs the
# binary, then deletes the build sources.
# (Previously this downloaded a prebuilt binary from a mirror.)

set -e

AGENT_DIR="/etc/yals"
AGENT_ENV_FILE="$AGENT_DIR/agent.env"
AGENT_BIN="/usr/bin/yals_agent"
REPO_URL="${YALS_REPO_URL:-https://github.com/K4NAgod/YALS.git}"
REPO_REF="${YALS_REPO_REF:-main}"
SERVICE_FILE="/etc/systemd/system/yals_agent.service"
AGENT_EXTRA_ARGS=""

# 官方 tarball 的 Go 装在 /usr/local/go/bin、snap 装在 /snap/bin，这些目录通常不在
# sudo 的 secure_path 里，会导致"已装 Go 却检测为未安装"。显式补进 PATH。
export PATH="/usr/local/go/bin:/snap/bin:$PATH"

# ---- 依赖自检与自动安装 ----
# 所需的 Go / Node.js 版本以拉取到的源码为准（见 read_requirements）：Go 读
# go.mod 的 go/toolchain 指令。下面的值只在读取失败时兜底。
GO_REQUIRED_DEFAULT="1.25.6"
GO_REQUIRED="$GO_REQUIRED_DEFAULT"
# Go 官方下载源，依次尝试（golang.google.cn 为官方中国大陆镜像）
GO_DL_BASES="${YALS_GO_DL_BASES:-https://go.dev/dl https://golang.google.cn/dl}"
# 默认只用本机已检查过的 Go 编译，不让 go 命令按 go.mod 静默下载其它工具链；
# 仅在官方下载源都不可用时，ensure_go 才会显式改用 GOPROXY 上的指定工具链。
export GOTOOLCHAIN=local

PKG_MGR=""
APT_UPDATED=0

detect_pkg_mgr() {
  for m in apt-get dnf yum pacman apk zypper; do
    if command -v "$m" >/dev/null 2>&1; then PKG_MGR="$m"; return 0; fi
  done
  return 1
}

pkg_install() {
  [ "$#" -gt 0 ] || return 0
  case "$PKG_MGR" in
    apt-get)
      if [ "$APT_UPDATED" -eq 0 ]; then apt-get update -y || true; APT_UPDATED=1; fi
      DEBIAN_FRONTEND=noninteractive apt-get install -y "$@" ;;
    dnf) dnf install -y "$@" ;;
    yum) yum install -y "$@" ;;
    pacman) pacman -Sy --noconfirm "$@" ;;
    apk) apk add --no-cache "$@" ;;
    zypper) zypper install -y "$@" ;;
    *) echo "[WARN] 未识别的包管理器，无法自动安装: $*"; return 1 ;;
  esac
}

ensure_cmd() {
  # ensure_cmd <命令> <包名...> —— 命令缺失时尝试安装对应包
  local cmd="$1"; shift
  command -v "$cmd" >/dev/null 2>&1 && return 0
  echo "[INFO] 缺少 $cmd，尝试自动安装: $*"
  pkg_install "$@" || true
  command -v "$cmd" >/dev/null 2>&1
}

# version_ge A B：点分数字版本 A >= B 时返回 0（忽略 v/go 前缀与 rc 等后缀）
version_ge() {
  local -a a b
  local i x y
  IFS=. read -r -a a <<< "${1#v}"
  IFS=. read -r -a b <<< "${2#v}"
  for i in 0 1 2; do
    x="${a[i]:-0}"; y="${b[i]:-0}"
    x="${x%%[!0-9]*}"; y="${y%%[!0-9]*}"
    x="${x:-0}"; y="${y:-0}"
    [ "$((10#$x))" -gt "$((10#$y))" ] && return 0
    [ "$((10#$x))" -lt "$((10#$y))" ] && return 1
  done
  return 0
}

# read_requirements <源码目录>：从源码读取所需的 Go 版本
read_requirements() {
  local src="$1" v t
  GO_REQUIRED="$GO_REQUIRED_DEFAULT"
  v="$(awk '$1 == "go" { print $2; exit }' "$src/go.mod" 2>/dev/null || true)"
  t="$(awk '$1 == "toolchain" { sub(/^go/, "", $2); print $2; exit }' "$src/go.mod" 2>/dev/null || true)"
  if [ -n "$v" ]; then GO_REQUIRED="$v"; else echo "[WARN] 无法从 go.mod 读取 Go 版本要求，使用默认 $GO_REQUIRED_DEFAULT"; fi
  if [ -n "$t" ] && version_ge "$t" "$GO_REQUIRED"; then GO_REQUIRED="$t"; fi
}

go_current() {
  command -v go >/dev/null 2>&1 || return 1
  go env GOVERSION 2>/dev/null | sed 's/^go//'
}

# use_go_toolchain：让本机 Go (1.21+) 通过 GOPROXY 下载并使用 go$GO_REQUIRED 工具链
use_go_toolchain() {
  local want="$GO_REQUIRED" v
  case "$want" in *.*.*) ;; *) want="${want}.0" ;; esac
  echo "[INFO] 尝试通过 GOPROXY ($(go env GOPROXY 2>/dev/null)) 获取 Go 工具链 go$want ..."
  v="$(GOTOOLCHAIN="go$want" go env GOVERSION 2>/dev/null | sed 's/^go//')"
  if [ -n "$v" ] && version_ge "$v" "$GO_REQUIRED"; then
    export GOTOOLCHAIN="go$want"
    echo "[INFO] 使用 Go 工具链 $v (GOTOOLCHAIN=$GOTOOLCHAIN)"
    return 0
  fi
  echo "[WARN] 无法通过 GOPROXY 获取 Go 工具链 go$want"
  return 1
}

# ensure_go：本机 Go 低于源码要求（或未安装）时，安装官方最新稳定版并校验 SHA256
ensure_go() {
  local cur
  cur="$(go_current || true)"
  if [ -n "$cur" ] && version_ge "$cur" "$GO_REQUIRED"; then
    echo "[OK] Go $cur (需 >= $GO_REQUIRED)"
    return 0
  fi
  echo "[INFO] Go ${cur:-未安装} 不满足要求 (需 >= $GO_REQUIRED)，安装官方最新稳定版..."
  local arch goarch base json ver file sum tmp ok=""
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) goarch="amd64" ;;
    aarch64|arm64) goarch="arm64" ;;
    armv6l|armv7l) goarch="armv6l" ;;
    i386|i686) goarch="386" ;;
    ppc64le) goarch="ppc64le" ;;
    s390x) goarch="s390x" ;;
    riscv64) goarch="riscv64" ;;
    *) echo "[ERROR] 不支持的架构: $arch，请手动安装 Go $GO_REQUIRED+"; exit 1 ;;
  esac
  tmp="$(mktemp -d)"
  for base in $GO_DL_BASES; do
    json="$(curl -fsSL --max-time 30 "$base/?mode=json" 2>/dev/null | tr -d ' \t\r\n' || true)"
    ver="$(echo "$json" | grep -o '"version":"go[0-9][0-9.]*"' | head -n1 | cut -d'"' -f4)"
    [ -n "$ver" ] || { echo "[WARN] 无法从 $base 获取 Go 版本列表"; continue; }
    if ! version_ge "${ver#go}" "$GO_REQUIRED"; then
      echo "[WARN] $base 的最新稳定版 $ver 低于要求 $GO_REQUIRED，改为安装 go$GO_REQUIRED"
      ver="go$GO_REQUIRED"
    fi
    file="${ver}.linux-${goarch}.tar.gz"
    sum="$(echo "$json" | grep -o "\"filename\":\"${file}\"[^}]*" | grep -o '"sha256":"[0-9a-f]*"' | head -n1 | cut -d'"' -f4)"
    echo "[INFO] 下载 $base/$file"
    curl -fsSL "$base/$file" -o "$tmp/go.tar.gz" || { echo "[WARN] 下载失败: $base/$file"; continue; }
    if [ -n "$sum" ] && command -v sha256sum >/dev/null 2>&1; then
      echo "$sum  $tmp/go.tar.gz" | sha256sum -c - >/dev/null 2>&1 || { echo "[WARN] SHA256 校验失败: $file"; continue; }
    else
      echo "[WARN] 未能取得 $file 的 SHA256，跳过校验"
    fi
    ok=1
    break
  done
  if [ -z "$ok" ]; then
    rm -rf "$tmp"
    # 兜底：Go 1.21+ 可通过 GOPROXY（如 goproxy.cn）获取指定版本的工具链
    if [ -n "$cur" ] && version_ge "$cur" "1.21" && use_go_toolchain; then
      return 0
    fi
    echo "[ERROR] 无法下载 Go，请手动安装 Go $GO_REQUIRED+ 后重试"
    exit 1
  fi
  rm -rf /usr/local/go
  tar -C /usr/local -xzf "$tmp/go.tar.gz"
  rm -rf "$tmp"
  export PATH="/usr/local/go/bin:$PATH"
  hash -r
  if [ -d /etc/profile.d ] && [ ! -f /etc/profile.d/go.sh ]; then
    echo 'export PATH=/usr/local/go/bin:$PATH' > /etc/profile.d/go.sh
  fi
  cur="$(go_current || true)"
  if [ -z "$cur" ] || ! version_ge "$cur" "$GO_REQUIRED"; then
    echo "[ERROR] Go 安装后仍不满足版本要求 (当前 ${cur:-无}，需 >= $GO_REQUIRED)"
    exit 1
  fi
  echo "[INFO] 已安装 Go $cur"
}

ensure_base_tools() {
  command -v systemctl >/dev/null 2>&1 || { echo "[ERROR] 当前系统不支持 systemd，无法自动安装"; exit 1; }
  detect_pkg_mgr || echo "[WARN] 未找到受支持的包管理器，将尝试直接使用已有命令"
  ensure_cmd curl curl ca-certificates || { echo "[ERROR] 需要 curl，请手动安装"; exit 1; }
  ensure_cmd tar tar || true
  ensure_cmd git git || { echo "[ERROR] 需要 git，请手动安装"; exit 1; }
}

# build_and_install clones the repo into a temporary directory, checks/upgrades
# the toolchains against what that source requires, builds the
# agent, installs the binary, and finally removes the source tree.
build_and_install() {
  ensure_base_tools
  echo "[INFO] 拉取最新代码并本地编译: $REPO_URL ($REPO_REF)"
  BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/yals-build.XXXXXX")"
  # 无论成功或失败，结束时都删除编译源码目录
  trap 'rm -rf "$BUILD_DIR"' EXIT

  git clone --depth 1 --branch "$REPO_REF" "$REPO_URL" "$BUILD_DIR"

  echo "[INFO] 检查编译依赖（版本要求取自源码）..."
  read_requirements "$BUILD_DIR"
  ensure_go

  echo "[INFO] 编译 yals_agent..."
  ( cd "$BUILD_DIR" && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o yals_agent ./cmd/agent )

  install -D -m 0755 "$BUILD_DIR/yals_agent" "$AGENT_BIN"

  rm -rf "$BUILD_DIR"
  trap - EXIT
  echo "[INFO] 二进制已安装: $AGENT_BIN"
  echo "[INFO] 已删除编译源码目录"
}

write_service() {
  mkdir -p "$AGENT_DIR"
  # 令牌写入仅 root 可读的环境文件，避免出现在进程列表 (ps) 与 unit 文件中
  ( umask 077 && printf 'YALS_AGENT_TOKEN=%s\n' "$AGENT_TOKEN" > "$AGENT_ENV_FILE" )
  chmod 600 "$AGENT_ENV_FILE"
  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=YALS Agent
After=network.target

[Service]
Type=simple
EnvironmentFile=$AGENT_ENV_FILE
ExecStart=$AGENT_BIN -s $SERVER_HOST -p $SERVER_PORT -u $AGENT_UUID$AGENT_EXTRA_ARGS
NoNewPrivileges=true
PrivateTmp=true
Restart=always
RestartSec=5s
User=root
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
}

if [[ "$1" == "update" ]]; then
  echo "========== YALS AGENT 更新模式 =========="
  shift

  # 更新模式只重建二进制并重启，复用已有的 systemd 服务（其中已含原安装参数），
  # 因此不需要 --server-host/--server-port/--uuid/--token；仅接受可选的构建源参数。
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --repo) REPO_URL="$2"; shift 2;;
      --ref) REPO_REF="$2"; shift 2;;
      *)
        echo "未知参数: $1"
        echo "更新模式用法: sudo ./install_agent.sh update [--repo <git地址或本地路径>] [--ref <分支/标签>]"
        exit 1
        ;;
    esac
  done

  if [[ ! -f "$SERVICE_FILE" ]]; then
    echo "[ERROR] 未找到现有服务 $SERVICE_FILE，请先用完整参数执行一次安装"
    exit 1
  fi

  build_and_install
  systemctl daemon-reload
  systemctl restart yals_agent.service || echo "[WARN] 无法重启服务，请检查 systemd 状态"

  echo "✅ [SUCCESS] YALS Agent 已更新并重启"
  echo "🧠 查看状态： systemctl status yals_agent.service"
  echo "🪶 查看日志： journalctl -u yals_agent -f"
  exit 0
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-host) SERVER_HOST="$2"; shift 2;;
    --server-port) SERVER_PORT="$2"; shift 2;;
    --uuid) AGENT_UUID="$2"; shift 2;;
    --token) AGENT_TOKEN="$2"; shift 2;;
    --plaintext) AGENT_EXTRA_ARGS="$AGENT_EXTRA_ARGS -plaintext"; shift;;
    --insecure) AGENT_EXTRA_ARGS="$AGENT_EXTRA_ARGS -insecure"; shift;;
    --ca) AGENT_CA="$2"; shift 2;;
    --repo) REPO_URL="$2"; shift 2;;
    --ref) REPO_REF="$2"; shift 2;;
    *)
      echo "未知参数: $1"
      echo "用法示例:"
      echo "  sudo ./install_agent.sh --server-host lg.example.com --server-port 443 --uuid <uuid> --token <token>"
      echo "可选: --repo <git地址或本地路径> --ref <分支/标签> (默认 $REPO_URL / $REPO_REF)"
      echo "可选: --plaintext 以明文 h2c 直连 tls: false 的服务端（仅限可信内网）"
      echo "可选: --ca <PEM文件> 额外信任的 CA/自签证书；--insecure 跳过证书校验（不推荐）"
      exit 1
      ;;
  esac
done

if [[ -z "$SERVER_HOST" || -z "$SERVER_PORT" || -z "$AGENT_UUID" || -z "$AGENT_TOKEN" ]]; then
  echo "[ERROR] 缺少必要参数: --server-host, --server-port, --uuid, --token"
  exit 1
fi

if [[ -n "$AGENT_CA" ]]; then
  if [[ ! -r "$AGENT_CA" ]]; then
    echo "[ERROR] CA 文件不可读: $AGENT_CA"; exit 1
  fi
  mkdir -p "$AGENT_DIR"
  install -m 0644 "$AGENT_CA" "$AGENT_DIR/agent-ca.pem"
  AGENT_EXTRA_ARGS="$AGENT_EXTRA_ARGS -ca $AGENT_DIR/agent-ca.pem"
fi

echo "[YALS] 正在安装 / 升级 YALS Agent..."
mkdir -p "$AGENT_DIR"

build_and_install
write_service
systemctl daemon-reload
systemctl enable yals_agent.service
systemctl restart yals_agent.service

echo "[SUCCESS] 安装完成 ✅"
echo "[INFO] 运行状态查看命令： systemctl status yals_agent.service"
echo "[INFO] 日志查看命令： journalctl -u yals_agent -f"
