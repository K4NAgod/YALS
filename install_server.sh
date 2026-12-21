#!/bin/bash
# install_server.sh - YALS Server Installer / Updater
#
# Builds from source: clones the repository, compiles the frontend + server,
# deploys the binary and web assets, then deletes the build sources.
# (Previously this downloaded a prebuilt binary from a mirror.)

set -e

SERVER_DIR="/etc/yals"
SERVER_BIN="/usr/bin/yals_server"
REPO_URL="${YALS_REPO_URL:-https://github.com/K4NAgod/YALS.git}"
REPO_REF="${YALS_REPO_REF:-main}"
CONFIG_FILE="$SERVER_DIR/config.yaml"
SERVICE_FILE="/etc/systemd/system/yals.service"
WEB_DIR="$SERVER_DIR/web"
TLS_CERT=""
TLS_KEY=""

# 官方 tarball 的 Go 装在 /usr/local/go/bin、Node.js 装在 /usr/local/node/bin、snap 装在 /snap/bin，这些目录通常不在
# sudo 的 secure_path 里，会导致"已装却检测为未安装"。显式补进 PATH。
export PATH="/usr/local/go/bin:/usr/local/node/bin:/snap/bin:$PATH"

# ---- 依赖自检与自动安装 ----
# 所需的 Go / Node.js 版本以拉取到的源码为准（见 read_requirements）：Go 读
# go.mod 的 go/toolchain 指令，Node.js 读 frontend/package.json 的 engines.node。下面的值只在读取失败时兜底。
GO_REQUIRED_DEFAULT="1.25.6"
GO_REQUIRED="$GO_REQUIRED_DEFAULT"
# Go 官方下载源，依次尝试（golang.google.cn 为官方中国大陆镜像）
GO_DL_BASES="${YALS_GO_DL_BASES:-https://go.dev/dl https://golang.google.cn/dl}"
# 默认只用本机已检查过的 Go 编译，不让 go 命令按 go.mod 静默下载其它工具链；
# 仅在官方下载源都不可用时，ensure_go 才会显式改用 GOPROXY 上的指定工具链。
export GOTOOLCHAIN=local
NODE_REQUIRED_DEFAULT="22.18.0"
NODE_REQUIRED="$NODE_REQUIRED_DEFAULT"
NODE_LTS_MAJOR=22 # 需要安装时的最低 LTS 大版本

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

# read_requirements <源码目录>：从源码读取所需的 Go 与 Node.js 版本
read_requirements() {
  local src="$1" v t
  GO_REQUIRED="$GO_REQUIRED_DEFAULT"
  NODE_REQUIRED="$NODE_REQUIRED_DEFAULT"
  v="$(awk '$1 == "go" { print $2; exit }' "$src/go.mod" 2>/dev/null || true)"
  t="$(awk '$1 == "toolchain" { sub(/^go/, "", $2); print $2; exit }' "$src/go.mod" 2>/dev/null || true)"
  if [ -n "$v" ]; then GO_REQUIRED="$v"; else echo "[WARN] 无法从 go.mod 读取 Go 版本要求，使用默认 $GO_REQUIRED_DEFAULT"; fi
  if [ -n "$t" ] && version_ge "$t" "$GO_REQUIRED"; then GO_REQUIRED="$t"; fi
  v="$(sed -n 's/.*"node"[[:space:]]*:[[:space:]]*">=[[:space:]]*\([0-9][0-9.]*\)".*/\1/p' "$src/frontend/package.json" 2>/dev/null | head -n1)"
  if [ -n "$v" ]; then NODE_REQUIRED="$v"; else echo "[WARN] 无法从 package.json 读取 Node.js 版本要求，使用默认 $NODE_REQUIRED_DEFAULT"; fi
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

node_current() {
  command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || return 1
  node -v 2>/dev/null | sed 's/^v//'
}

node_ready() {
  local cur
  cur="$(node_current)" && version_ge "$cur" "$NODE_REQUIRED"
}

# node_install_major：要安装的 Node.js 大版本（不低于要求的大版本与 NODE_LTS_MAJOR 的偶数 LTS 版）
node_install_major() {
  local m="${NODE_REQUIRED%%.*}"
  [ "$m" -ge "$NODE_LTS_MAJOR" ] 2>/dev/null || m="$NODE_LTS_MAJOR"
  [ $((m % 2)) -eq 0 ] || m=$((m + 1))
  echo "$m"
}

# install_node_tarball <大版本>：从 nodejs.org 安装官方二进制到 /usr/local/node（校验 SHA256）
install_node_tarball() {
  local major="$1" arch narch file tmp base
  base="https://nodejs.org/dist/latest-v${major}.x"
  if [ -f /etc/alpine-release ]; then
    echo "[WARN] Alpine (musl) 无官方 Node.js 二进制，请通过 apk 安装满足要求的 nodejs/npm"
    return 1
  fi
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) narch="x64" ;;
    aarch64|arm64) narch="arm64" ;;
    armv7l) narch="armv7l" ;;
    ppc64le) narch="ppc64le" ;;
    s390x) narch="s390x" ;;
    *) echo "[WARN] 不支持的架构: $arch"; return 1 ;;
  esac
  file="$(curl -fsSL "$base/SHASUMS256.txt" 2>/dev/null | awk '{print $2}' | grep -E "^node-v[0-9.]+-linux-${narch}\.tar\.gz$" | head -n1)"
  [ -n "$file" ] || { echo "[WARN] 无法获取 Node.js ${major}.x 版本列表"; return 1; }
  echo "[INFO] 下载 $base/$file"
  tmp="$(mktemp -d)"
  if ! curl -fsSL "$base/$file" -o "$tmp/node.tar.gz"; then rm -rf "$tmp"; return 1; fi
  if command -v sha256sum >/dev/null 2>&1; then
    ( cd "$tmp" && curl -fsSL "$base/SHASUMS256.txt" | grep " ${file}\$" | sed "s| ${file}\$| node.tar.gz|" | sha256sum -c - >/dev/null ) \
      || { echo "[ERROR] Node.js 安装包校验失败"; rm -rf "$tmp"; return 1; }
  fi
  rm -rf /usr/local/node
  mkdir -p /usr/local/node
  tar -C /usr/local/node --strip-components=1 -xzf "$tmp/node.tar.gz"
  rm -rf "$tmp"
  export PATH="/usr/local/node/bin:$PATH"
  hash -r
  if [ -d /etc/profile.d ]; then
    echo 'export PATH=/usr/local/node/bin:$PATH' > /etc/profile.d/node.sh
  fi
}

# ensure_node：本机 Node.js 低于源码要求（或未安装）时安装/升级到对应 LTS
ensure_node() {
  local cur major
  cur="$(node_current || true)"
  if node_ready; then
    echo "[OK] Node.js $cur / npm $(npm -v) (需 >= $NODE_REQUIRED)"
    return 0
  fi
  major="$(node_install_major)"
  echo "[INFO] Node.js ${cur:-未安装} 不满足要求 (需 >= $NODE_REQUIRED)，安装/升级到 Node.js ${major} LTS..."
  case "$PKG_MGR" in
    apt-get)
      curl -fsSL "https://deb.nodesource.com/setup_${major}.x" | bash - || true
      APT_UPDATED=0
      pkg_install nodejs || true ;;
    dnf|yum)
      curl -fsSL "https://rpm.nodesource.com/setup_${major}.x" | bash - || true
      pkg_install nodejs || true ;;
    *)
      pkg_install nodejs npm || true ;;
  esac
  hash -r
  if ! node_ready; then
    echo "[INFO] 系统包提供的 Node.js 仍不满足要求，改用 nodejs.org 官方二进制..."
    install_node_tarball "$major" || true
  fi
  if node_ready; then
    echo "[INFO] 已安装 Node.js $(node_current) / npm $(npm -v)"
  else
    echo "[ERROR] 无法安装满足要求的 Node.js (需 >= $NODE_REQUIRED)，请手动安装后重试"
    exit 1
  fi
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
# frontend and the server, installs them, and finally removes the source tree.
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
  ensure_node

  echo "[INFO] 构建前端 (vite)..."
  ( cd "$BUILD_DIR/frontend" && npm ci --no-audit --no-fund && npm run build )

  echo "[INFO] 编译 yals_server..."
  ( cd "$BUILD_DIR" && CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o yals_server ./cmd/server )

  install -D -m 0755 "$BUILD_DIR/yals_server" "$SERVER_BIN"

  echo "[INFO] 部署前端到 $WEB_DIR ..."
  mkdir -p "$WEB_DIR"
  rm -rf "$WEB_DIR/assets"
  ( cd "$BUILD_DIR/web" && for item in *; do
      # 保留运营方已存在的 custom/（含自定义 config.json 等）
      if [ "$item" = "custom" ] && [ -d "$WEB_DIR/custom" ]; then
        continue
      fi
      cp -a "$item" "$WEB_DIR/"
    done )

  rm -rf "$BUILD_DIR"
  trap - EXIT
  echo "[INFO] 二进制已安装: $SERVER_BIN"
  echo "[INFO] 已删除编译源码目录"
}

write_config() {
  mkdir -p "$SERVER_DIR"

  if [ -f "$CONFIG_FILE" ]; then
    cp -p "$CONFIG_FILE" "$CONFIG_FILE.bak"
    chmod 600 "$CONFIG_FILE.bak"
    echo "[INFO] 旧配置已备份为 $CONFIG_FILE.bak"
  fi

  # 转义 YAML 双引号字符串中的 \ 与 "
  local escaped_password="${SERVER_PASSWORD//\\/\\\\}"
  escaped_password="${escaped_password//\"/\\\"}"

  ( umask 077 && cat > "$CONFIG_FILE" <<EOF
# YALS Server Configuration

server:
  host: "$SERVER_HOST"
  port: $SERVER_PORT
  password: "$escaped_password"
  # tls: true 使用下方证书提供 HTTPS（证书续期后自动重新加载）
  # tls: false 为明文 HTTP + h2c，由 nginx/Caddy 等外部程序终止 TLS
  tls: $SERVER_TLS
  cert_path: "$TLS_CERT"
  key_path: "$TLS_KEY"
  log_level: "info"

database:
  path: "$SERVER_DIR/data/yals.db"
EOF
  )
  chmod 600 "$CONFIG_FILE"

  echo "[INFO] 配置文件已生成: $CONFIG_FILE"
}

write_service() {
  cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=YALS Server
After=network.target

[Service]
Type=simple
ExecStart=$SERVER_BIN -c $CONFIG_FILE -w $WEB_DIR
Restart=always
RestartSec=5s
User=root
NoNewPrivileges=true
PrivateTmp=true
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
}

if [[ "$1" == "update" ]]; then
  echo "========== YALS SERVER 更新模式 =========="
  build_and_install
  write_service
  systemctl daemon-reload
  systemctl restart yals.service
  echo "✅ [SUCCESS] 更新完成并已重启服务"
  echo "🧠 查看运行状态: systemctl status yals.service"
  exit 0
fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    --server-host) SERVER_HOST="$2"; shift 2;;
    --server-port) SERVER_PORT="$2"; shift 2;;
    --server-password) SERVER_PASSWORD="$2"; shift 2;;
    --web-dir) WEB_DIR="$2"; shift 2;;
    --tls-cert) TLS_CERT="$2"; shift 2;;
    --tls-key) TLS_KEY="$2"; shift 2;;
    --repo) REPO_URL="$2"; shift 2;;
    --ref) REPO_REF="$2"; shift 2;;
    *)
      echo "未知参数: $1"
      echo "用法示例:"
      echo "  sudo ./install_server.sh --server-host 0.0.0.0 --server-port 8080 --server-password abc123 --web-dir /etc/yals/web"
      echo "可选: --repo <git地址或本地路径> --ref <分支/标签> (默认 $REPO_URL / $REPO_REF)"
      echo "可选: --tls-cert <证书PEM路径> --tls-key <私钥PEM路径> 启用 HTTPS；不传则为明文 HTTP/h2c，由 nginx/Caddy 等外部程序终止 TLS"
      exit 1
      ;;
  esac
done

SERVER_TLS="false"
if [[ -n "$TLS_CERT" || -n "$TLS_KEY" ]]; then
  if [[ -z "$TLS_CERT" || -z "$TLS_KEY" ]]; then
    echo "[ERROR] --tls-cert 与 --tls-key 必须同时提供"; exit 1
  fi
  if [[ ! -r "$TLS_CERT" || ! -r "$TLS_KEY" ]]; then
    echo "[ERROR] 证书或私钥文件不可读: $TLS_CERT / $TLS_KEY"; exit 1
  fi
  SERVER_TLS="true"
fi

if [[ -z "$SERVER_HOST" || -z "$SERVER_PORT" || -z "$SERVER_PASSWORD" ]]; then
  echo "[ERROR] 缺少必要参数: --server-host, --server-port, --server-password"
  exit 1
fi

echo "========== YALS SERVER 安装 / 升级开始 =========="
mkdir -p "$SERVER_DIR"
mkdir -p "$WEB_DIR"
mkdir -p "$SERVER_DIR/data"

build_and_install
write_config
write_service
systemctl daemon-reload
systemctl enable yals.service
systemctl restart yals.service

echo "✅ [SUCCESS] 安装完成"
echo "📁 配置文件路径: $CONFIG_FILE"
echo "🌐 前端目录路径: $WEB_DIR"
echo "🧠 查看运行状态: systemctl status yals.service"
echo "🪶 实时日志查看: journalctl -u yals.service -f"
if [[ "$SERVER_TLS" == "false" ]]; then
  echo "⚠️  未启用 TLS（明文 HTTP/h2c）：请由反向代理终止 TLS，并确保该端口只对代理开放（建议 --server-host 127.0.0.1）"
fi
