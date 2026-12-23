#!/usr/bin/env bash
# Runs in the sandbox: bash suite.sh <outdir> [rust|django|docker|web|vue|shell|app ...]
# Tools are pinned and installed in ~/sbx, so every provider does the same work.
# results.tsv: step status seconds user% system% iowait% steal% idle% start reason ("-" = no value)

# Alpine has only sh: install bash and start over.
if [ -z "${BASH_VERSION:-}" ]; then
  if ! command -v bash >/dev/null 2>&1; then
    t=$(date +%s)
    root=
    [ "$(id -u)" = 0 ] || root="sudo -n"
    if command -v apk >/dev/null 2>&1; then $root apk add --no-cache bash
    elif command -v apt-get >/dev/null 2>&1; then $root apt-get update; $root apt-get install -y bash
    fi
    SBX_BASH_S=$(($(date +%s) - t))
    export SBX_BASH_S
  fi
  command -v bash >/dev/null 2>&1 && exec bash "$0" "$@"
  o=${1:-$HOME/sbx-tasks}
  mkdir -p "$o"
  : >"$o/log.txt"
  echo "[$(date +%T)] no bash in the image, and it could not be installed" >"$o/progress.txt"
  printf 'setup_base\tunavailable\t-\t-\t-\t-\t-\t-\t-\tbash is not in the image and could not be installed\n' >"$o/results.tsv"
  echo "kernel: $(uname -srm)" >"$o/machine.txt"
  date +%s >"$o/done"
  exit 1
fi
set -u

# Some images set HOME to nothing or to a folder we can't write to.
if [ -z "${HOME:-}" ] || ! mkdir -p "$HOME" 2>/dev/null || [ ! -w "$HOME" ]; then
  export HOME=/tmp/sbx-home
  mkdir -p "$HOME"
fi

OUT=${1:-$HOME/sbx-tasks}
shift || true
GROUPS_WANTED=${*:-rust django docker web vue shell}
FILES=$(cd "$(dirname "$0")" && pwd)/sbx-files
STEP_LIMIT_S=${SBX_STEP_LIMIT_S:-1200}
SUITE_LIMIT_S=${SBX_SUITE_LIMIT_S:-2400}  # the shortest session is 45 min (Vercel)

NODE=24.22.1
PNPM=12.29.0
RUST=1.97.1
UV=0.12.24
PY=3.12
VUE=v3.5.48
RG=15.1.0
DJANGO=6.0.11
PG=17.12.0
DB_ROWS=1000000
GO_IMAGE=public.ecr.aws/docker/library/golang:1.23-alpine
BASE_IMAGE=public.ecr.aws/docker/library/alpine:3.20
EXCLUDE_NEWER=2026-12-01T00:00:00Z   # freezes Django's unpinned dependencies

SBX=$HOME/sbx
W=$HOME/sbx-work
rm -rf "$OUT" "$W"
mkdir -p "$OUT" "$SBX/bin" "$W"
RES=$OUT/results.tsv
LOG=$OUT/log.txt
PROG=$OUT/progress.txt
WHY=$OUT/.why
: >"$RES"
: >"$LOG"
: >"$PROG"

case $(uname -m) in
  x86_64) NARCH=x64 ;;
  aarch64) NARCH=arm64 ;;
  *) NARCH=$(uname -m) ;;
esac

# Alpine uses musl, where glibc programs don't start.
LIBC=gnu
if ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
  if [ -e /etc/alpine-release ] || ldd --version 2>&1 | grep -qi musl; then LIBC=musl; fi
fi
NODE_URL=https://nodejs.org/dist/v$NODE/node-v$NODE-linux-$NARCH.tar.gz
if [ $LIBC = musl ]; then
  NODE_URL=https://unofficial-builds.nodejs.org/download/release/v$NODE/node-v$NODE-linux-$NARCH-musl.tar.gz
fi

unset RUSTUP_TOOLCHAIN CARGO_BUILD_JOBS NODE_OPTIONS VIRTUAL_ENV PYTHONPATH
# The image's own PATH goes last: Namespace has docker in /vendor/docker.
export PATH=$SBX/bin:$SBX/node/bin:$SBX/cargo/bin:$SBX/uv:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin${PATH:+:$PATH}:/vendor/docker
export RUSTUP_HOME=$SBX/rustup CARGO_HOME=$SBX/cargo CARGO_TERM_COLOR=never
export npm_config_store_dir=$SBX/pnpm-store npm_config_cache=$SBX/npm-cache
export COREPACK_ENABLE_STRICT=0 PUPPETEER_SKIP_DOWNLOAD=1 CI=1 FORCE_COLOR=0 NO_COLOR=1
export UV_CACHE_DIR=$SBX/uv-cache UV_PYTHON_INSTALL_DIR=$SBX/python UV_PYTHON_PREFERENCE=only-managed
export UV_EXCLUDE_NEWER=$EXCLUDE_NEWER UV_NO_PROGRESS=1
export DOCKER_BUILDKIT=1 BUILDKIT_PROGRESS=plain
export UV_PYTHON_BIN_DIR=$SBX/python-bin
export GIT_TERMINAL_PROMPT=0
export GIT_PAGER=cat PAGER=cat NEXT_TELEMETRY_DISABLED=1 PLAYWRIGHT_BROWSERS_PATH=$SBX/browsers

say() { echo "[$(date +%T)] $*" | tee -a "$PROG" >>"$LOG"; }
have() { command -v "$1" >/dev/null 2>&1; }
free_mb() { df -Pk "$HOME" 2>/dev/null | awk 'NR == 2 { printf "%d", $4 / 1024 }'; }
# busybox date has no nanoseconds.
now() { if [ -n "${EPOCHREALTIME:-}" ]; then echo "${EPOCHREALTIME/,/.}"; else date +%s.%N; fi; }

ROOT_VIA=none
if [ "$(id -u)" = 0 ]; then ROOT_VIA=root
elif have sudo && sudo -n -E true 2>/dev/null; then ROOT_VIA="sudo -n -E"
elif have sudo && sudo -n true 2>/dev/null; then ROOT_VIA="sudo -n"
fi
as_root() {
  case $ROOT_VIA in
    root) "$@" ;;
    none) return 1 ;;
    *) $ROOT_VIA env PATH="$PATH" "$@" ;;
  esac
}

# gVisor reports zeros and containers report the whole host. Neither is this sandbox.
cpu_quota() {   # empty = no limit
  local p best="" q
  p=$(awk -F: '$1 == 0 { print $3 }' /proc/self/cgroup 2>/dev/null)
  while :; do
    q=$(awk '$1 != "max" && $2 > 0 { printf "%.2f", $1 / $2 }' "/sys/fs/cgroup$p/cpu.max" 2>/dev/null)
    [ -n "$q" ] && best=$(printf '%s\n' $best "$q" | sort -n | head -1)
    case $p in "" | /) break ;; esac
    p=${p%/*}
  done
  if [ -z "$best" ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ]; then
    best=$(awk 'NR == FNR { q = $1; next } q > 0 && $1 > 0 { printf "%.2f", q / $1 }' \
      /sys/fs/cgroup/cpu/cpu.cfs_quota_us /sys/fs/cgroup/cpu/cpu.cfs_period_us 2>/dev/null)
  fi
  echo "$best"
}
# user+nice  system+irq+softirq  idle  iowait  steal
cpu() { [ "$CPU_STATS" = ok ] && awk '/^cpu /{print $2+$3, $4+$7+$8, $5, $6, $9; exit}' /proc/stat; }

check_cpu_stats() {
  local n usable a b
  CPU_STATS=ok
  [ -r /proc/stat ] || { CPU_STATS="no /proc/stat"; return; }
  n=$(grep -c '^cpu[0-9]' /proc/stat)
  a=$(cpu); sleep 1; b=$(cpu)
  # A real kernel counts 100 ticks per CPU per second.
  if ! awk -v n="$n" -v a="$a" -v b="$b" 'BEGIN {
      split(a, x, " "); split(b, y, " "); for (i = 1; i <= 5; i++) t += y[i] - x[i]
      exit !(n > 0 && t >= 30 * n) }'; then
    CPU_STATS="/proc/stat does not count CPU time here"
    return
  fi
  usable=$(env -u OMP_NUM_THREADS -u OMP_THREAD_LIMIT nproc 2>/dev/null || echo "$n")
  [ -n "$QUOTA" ] && usable=$(awk -v u="$usable" -v q="$QUOTA" 'BEGIN { c = int(q); if (q > c) c++; print (c < u ? c : u) }')
  if [ "$n" -gt "$usable" ]; then CPU_STATS="/proc/stat covers $n CPUs, but the sandbox can use $usable"; fi
}

# Makes room and tries again if the disk is full.
emit() {
  local line
  line=$(printf '%s\t' "$@")
  echo "${line%$'\t'}" >>"$RES" 2>/dev/null || { rm -rf "$W"; echo "${line%$'\t'}" >>"$RES"; }
}
not_run() {   # step  skipped|unavailable  reason
  emit "$1" "$2" - - - - - - - "$3"
  say "--- $1 $2: $3"
}

oom_kills() { cat /proc/vmstat /sys/fs/cgroup/memory.events 2>/dev/null | awk '/^oom_kill /{ s += $2 } END { print s + 0 }'; }

fail_reason() {   # step  exit  log-offset  oom-kills-before
  local part line=""
  part=$(tail -c "+$(($3 + 1))" "$LOG" | tail -c 200000 | tr -d '\000' | tr '\t\r' '  ' | sed 's/\x1b\[[0-9;]*m//g')
  if [ "$2" = 124 ] && [ -e "$OUT/.timeout" ]; then echo "stopped after $(cat "$OUT/.timeout") s without finishing"; return; fi
  if grep -qiE 'no space left on device|ENOSPC|disk quota exceeded' <<<"$part"; then echo "ran out of disk space"; return; fi
  if [ "$2" = 137 ] || [ "$(oom_kills)" -gt "$4" ] ||
    grep -qE 'heap out of memory|Cannot allocate memory|ENOMEM|signal: 9|SIGKILL' <<<"$part"; then echo "ran out of memory"; return; fi
  case $1 in
    vue_test) line=$(grep -E '^ *(Test Files|Tests) .*failed' <<<"$part" | tail -1) ;;
    django_test) line=$(grep -E '^FAILED \(' <<<"$part" | tail -1) ;;
    shell_inside) line=$(grep -E '^step [0-9]+ ' <<<"$part" | head -1) ;;
  esac
  [ -n "$line" ] || line=$(grep -E 'curl: \([0-9]+\)|Could not resolve host|ETIMEDOUT|ECONNRESET|ENOTFOUND|EAI_AGAIN' <<<"$part" | tail -1)
  [ -n "$line" ] || line=$(grep -iE 'error|fatal|fail|denied|cannot|not found|panic' <<<"$part" | grep -v 'returned an error$' | tail -1)
  [ -n "$line" ] || line=$(grep -v '^ *$' <<<"$part" | tail -1)
  echo "exit $2: $(sed 's/^ *//; s/  */ /g' <<<"$line" | cut -c1-200)"
}

# Some sandboxes only allow certain hosts. If one we need is blocked, the step is unavailable.
blocked() {
  local hosts host i err
  case $1 in
    setup_node) hosts="$(cut -d/ -f3 <<<"$NODE_URL") registry.npmjs.org" ;;
    vue_install | web_install) hosts=registry.npmjs.org ;;
    setup_browser) hosts=cdn.playwright.dev ;;
    setup_rust) hosts=static.rust-lang.org ;;
    rust_fetch) hosts="index.crates.io static.crates.io" ;;
    setup_uv | setup_postgres) hosts="github.com release-assets.githubusercontent.com" ;;
    django_install) hosts="pypi.org files.pythonhosted.org" ;;
    *_clone) hosts=github.com ;;
    *) return 1 ;;
  esac
  reach() { curl -sS -o /dev/null --connect-timeout 10 --max-time 15 "https://$1/" 2>&1; }
  for host in $hosts; do
    for i in 1 2 3; do
      err=$(reach "$host") && continue 2
      sleep 2
    done
    for i in registry.npmjs.org github.com pypi.org; do
      if [ "$i" != "$host" ] && reach "$i" >/dev/null; then
        echo "$host cannot be reached from this sandbox: $(sed 's/^curl: ([0-9]*) //' <<<"$err" | head -1)"
        return 0
      fi
    done
  done
  return 1
}

EXTRA_S=0
step() {
  local name=$1 c0 c1 t0 t1 rc pid dog limit left from oom why status=ok reason=""
  left=$((SUITE_LIMIT_S - SECONDS))
  if [ $left -lt 10 ]; then
    not_run "$name" skipped "the suite reached its $((SUITE_LIMIT_S / 60)) min limit"
    return 1
  fi
  limit=$STEP_LIMIT_S
  [ $left -lt "$limit" ] && limit=$left
  rm -f "$WHY" "$OUT/.timeout"
  say ">>> $name"
  from=$(wc -c <"$LOG")
  oom=$(oom_kills)
  # Its own process group, so a hung step can be killed with its children.
  set -m
  c0=$(cpu)
  t0=$(now)
  # If memory runs out, kill the step, not this script.
  (set -o pipefail; { echo 500 >/proc/self/oom_score_adj; } 2>/dev/null; "task_$name") </dev/null >>"$LOG" 2>&1 &
  pid=$!
  (sleep "$limit"; echo "$limit" >"$OUT/.timeout"; kill -TERM -- -$pid; sleep 5; kill -KILL -- -$pid) </dev/null >/dev/null 2>&1 &
  dog=$!
  wait $pid
  rc=$?
  t1=$(now)
  c1=$(cpu)
  kill -KILL -- -$dog 2>/dev/null
  wait $dog 2>/dev/null
  set +m
  [ -e "$OUT/.timeout" ] && [ $rc != 0 ] && rc=124
  if [ $rc = 77 ] && [ -s "$WHY" ]; then
    status=unavailable
    reason=$(head -1 "$WHY" | tr '\t' ' ')
  elif [ $rc != 0 ]; then
    status=failed
    reason=$(fail_reason "$name" $rc "$from" "$oom")
    if why=$(blocked "$name"); then
      status=unavailable
      reason=$why
    fi
  fi
  local nums
  nums=$(awk -v t0="$t0" -v t1="$t1" -v extra="$EXTRA_S" -v a="$c0" -v b="$c1" 'BEGIN {
    n = split(a, x, " "); split(b, y, " "); tot = 0
    for (i = 1; i <= 5; i++) { d[i] = y[i] - x[i]; tot += d[i] }
    printf "%.2f ", t1 - t0 + extra
    if (n < 5 || tot <= 0) { print "- - - - -"; exit }
    printf "%.1f %.1f %.1f %.1f %.1f\n",
      100 * d[1] / tot, 100 * d[2] / tot, 100 * d[4] / tot, 100 * d[5] / tot, 100 * d[3] / tot
  }')
  EXTRA_S=0
  # shellcheck disable=SC2086
  emit "$name" $status $nums "$t0" "$reason"
  say "<<< $name exit=$rc ${nums%% *}s${reason:+ ($status: $reason)}"
  [ $status = ok ]
}

# After one fails, the rest are skipped.
group() {
  local how="" why="" s
  for s in "$@"; do
    if [ -n "$how" ]; then
      not_run "$s" $how "$why"
    elif ! step "$s"; then
      IFS=$'\t' read -r _ how _ _ _ _ _ _ _ why < <(tail -1 "$RES")
      [ "$how" = unavailable ] || { how=skipped; why="$s did not succeed"; }
    fi
  done
}

wants() { case " $GROUPS_WANTED " in *" $1 "*) return 0 ;; esac; return 1; }

has_certs() {
  local f
  for f in "${SSL_CERT_FILE:-}" /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt /etc/ssl/ca-bundle.pem /etc/ssl/cert.pem; do
    [ -n "$f" ] && [ -s "$f" ] && return 0
  done
  return 1
}
# A compiler without the C library's files is useless, so link something.
has_cc() { echo 'int main(void) { return 0; }' | cc -x c - -o "$SBX/cc-test" >/dev/null 2>&1 && "$SBX/cc-test"; }
has_libstdcxx() { [ -n "$(ls /usr/lib/libstdc++.so.6 /usr/lib64/libstdc++.so.6 /usr/lib/*/libstdc++.so.6 /lib/*/libstdc++.so.6 2>/dev/null)" ]; }

has_gnu_grep() { echo x | grep -q --include='*.ts' x 2>/dev/null; }   # BusyBox has no --include
missing() {
  local t
  for t in git curl tar gzip; do have $t || echo $t; done
  has_certs || echo certificates
  if wants vue || wants web || wants shell || wants app; then has_libstdcxx || echo libstdc++; fi
  if wants django; then [ -e /usr/share/zoneinfo/America/Chicago ] || echo tzdata; fi
  if wants shell; then has_gnu_grep || echo grep; fi
  if wants rust; then
    has_cc || echo compiler
    [ $LIBC = gnu ] || have make || echo make   # ripgrep builds jemalloc on musl
  fi
}
words() { case $1 in certificates) echo "CA certificates" ;; tzdata) echo "time zones" ;; grep) echo "GNU grep" ;; compiler) echo "a C compiler" ;; *) echo "$1" ;; esac; }

PM=none
for pm in apt-get apk dnf microdnf yum zypper; do have $pm && { PM=$pm; break; }; done

package() {
  case $1:$PM in
    git:dnf | git:microdnf) echo git-core ;;
    certificates:zypper) echo ca-certificates-mozilla ;;
    certificates:*) echo ca-certificates ;;
    compiler:apt-get) echo gcc libc6-dev ;;
    compiler:apk) if [ $LIBC = musl ]; then echo gcc musl-dev; else echo gcc glibc-dev; fi ;;   # glibc: Wolfi
    compiler:*) echo gcc glibc-devel ;;
    libstdc++:apt-get | libstdc++:zypper) echo libstdc++6 ;;
    *) echo "$1" ;;
  esac
}
install_packages() {
  case $PM in
    apt-get)
      # A new VM may still hold the lock for its own updates.
      as_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 update
      as_root env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a apt-get -o DPkg::Lock::Timeout=120 -o Acquire::Retries=3 install -y --no-install-recommends "$@"
      ;;
    apk) as_root apk add --no-cache "$@" ;;
    zypper) as_root zypper --non-interactive install --no-recommends "$@" ;;
    *) as_root "$PM" install -y --setopt=install_weak_deps=0 "$@" ;;
  esac
}
task_setup_base() {
  local lack t list=() names=""
  lack=$(missing)
  [ -n "$lack" ] || { echo "nothing to install"; return 0; }
  for t in $lack; do
    # shellcheck disable=SC2207
    list+=($(package "$t"))
    names="$names${names:+, }$(words "$t")"
  done
  echo "missing: $names"
  if [ "$ROOT_VIA" = none ]; then echo "the image lacks $names, and there is no root access to install it" >"$WHY"; return 77; fi
  if [ $PM = none ]; then echo "the image lacks $names, and has no package manager we know" >"$WHY"; return 77; fi
  echo "${list[*]}" >"$OUT/.installed"
  echo "installing with $PM: ${list[*]}"
  # Package managers also fail over unrelated packages, so check the tools.
  install_packages "${list[@]}" || echo "$PM returned an error"
  lack=$(missing)
  [ -z "$lack" ] || { echo "still not there:" $lack; return 1; }
}

# Some disks are small, so every group's files go afterwards. Not timed.
WORK_BYTES=0
PGROOT=$SBX/pg
[ "$(id -u)" = 0 ] && PGROOT=/sbx-pg
clean_up() {
  local b f
  stop_app
  stop_pg
  b=$({ du -sb "$W" || du -sk "$W" | awk '{ printf "%.0f", $1 * 1024 }'; } 2>/dev/null | head -1 | cut -f1)
  WORK_BYTES=$(awk -v a="$WORK_BYTES" -v b="${b:-0}" 'BEGIN { printf "%.0f", a + b }')
  f=$(free_mb)
  [ "${f:-0}" -lt "${FREE_LOW:-0}" ] && FREE_LOW=$f
  rm -rf "$W" "$SBX/node" "$SBX/npm-cache" "$SBX/pnpm-store" "$HOME/.local/share/pnpm/store" "$HOME/.cache/pnpm" \
    "$SBX/rustup" "$SBX/rustup-init" "$SBX/cargo" "$SBX/uv" "$SBX/uv-cache" "$SBX/python" "$SBX/python-bin" "$SBX/browsers" "$PGROOT"
  mkdir -p "$W"
}

# run_group <group> "<tools>" <step>...
run_group() {
  local needs=$2 t s how="" why=""
  shift 2
  for t in $needs; do
    case " $STILL_MISSING " in *" $t "*)
      how=$BASE_STATUS
      why=$BASE_REASON
      [ $how = unavailable ] || why="$(words "$t") could not be installed: $BASE_REASON"
      break ;;
    esac
  done
  if [ -n "$how" ]; then
    for s in "$@"; do not_run "$s" "$how" "$why"; done
    return
  fi
  group "$@"
}

# tar -o: root would otherwise chown to ids that may not exist.
task_setup_node() {
  rm -rf "$SBX/node" && mkdir -p "$SBX/node" &&
    curl -fsSL "$NODE_URL" | tar -xzo -C "$SBX/node" --strip-components=1 &&
    npm install -g --no-fund --no-audit --prefix "$SBX/node" "pnpm@$PNPM" &&
    node -v && pnpm -v
}
task_vue_clone() { git clone -q --depth 1 --branch "$VUE" https://github.com/vuejs/core "$W/vue"; }
task_vue_install() { cd "$W/vue" && pnpm install --frozen-lockfile --reporter=append-only; }
task_vue_typecheck() { cd "$W/vue" && pnpm run check; }
task_vue_test() { cd "$W/vue" && pnpm exec vitest run --project 'unit*'; }
task_vue_build() { cd "$W/vue" && pnpm run build; }
task_vue_reinstall() {
  cd "$W/vue" && rm -rf node_modules packages/*/node_modules packages-private/*/node_modules &&
    pnpm install --frozen-lockfile --offline --reporter=append-only
}

task_setup_rust() {
  curl -fsSL "https://static.rust-lang.org/rustup/dist/$(uname -m)-unknown-linux-$LIBC/rustup-init" -o "$SBX/rustup-init" &&
    chmod +x "$SBX/rustup-init" &&
    "$SBX/rustup-init" -y -q --no-modify-path --profile minimal --default-toolchain "$RUST" &&
    cargo -V && rustc -V
}
task_rust_clone() { git clone -q --depth 1 --branch "$RG" https://github.com/BurntSushi/ripgrep "$W/rg"; }
task_rust_fetch() { cd "$W/rg" && cargo fetch --locked; }
task_rust_build() { cd "$W/rg" && cargo build --release --locked --offline && ./target/release/rg --version; }

task_setup_uv() {
  rm -rf "$SBX/uv" && mkdir -p "$SBX/uv" &&
    curl -fsSL "https://github.com/astral-sh/uv/releases/download/$UV/uv-$(uname -m)-unknown-linux-$LIBC.tar.gz" | tar -xzo -C "$SBX/uv" --strip-components=1 &&
    uv --version && uv python install "$PY"
}
# Postgres refuses to run as root, and the user nobody can't reach root's home.
as_pg() {
  if [ "$(id -u)" != 0 ]; then "$@"
  elif command -v setpriv >/dev/null 2>&1 && setpriv --reuid=65534 --regid=65534 --clear-groups true 2>/dev/null; then
    setpriv --reuid=65534 --regid=65534 --clear-groups "$@"
  elif command -v su >/dev/null 2>&1; then su -s /bin/sh nobody -c "$(printf '%q ' "$@")"
  else chroot --userspec=65534:65534 / "$@"
  fi
}
pg_up() {
  (cd "$PGROOT" && as_pg "$PGROOT/bin/pg_ctl" -D "$PGROOT/data" -l "$PGROOT/data/server.log" -w -t 120 -o "-p 5433 -k '' -c listen_addresses=127.0.0.1" start) </dev/null
}
stop_pg() { [ -n "$PGROOT" ] && [ -d "$PGROOT/data" ] && (cd "$PGROOT" && as_pg "$PGROOT/bin/pg_ctl" -D "$PGROOT/data" -m fast stop) >/dev/null 2>&1; }
sql() { "$PGROOT/bin/psql" -h 127.0.0.1 -p 5433 -U postgres -v ON_ERROR_STOP=1 -q "$@"; }
task_setup_postgres() {
  rm -rf "$PGROOT" && mkdir -p "$PGROOT" &&
    curl -fsSL "https://github.com/theseus-rs/postgresql-binaries/releases/download/$PG/postgresql-$PG-$(uname -m)-unknown-linux-$LIBC.tar.gz" | tar -xzo -C "$PGROOT" --strip-components=1 &&
    mkdir "$PGROOT/data" || return 1
  if [ "$(id -u)" = 0 ]; then chown 65534:65534 "$PGROOT/data" || return 1; fi
  "$PGROOT/bin/postgres" --version
}
task_postgres_start() {
  (cd "$PGROOT" && as_pg "$PGROOT/bin/initdb" -D "$PGROOT/data" -U postgres --auth=trust --no-locale -E UTF8) && pg_up && sql -c 'select version()'
}
task_postgres_load() {
  sql <<SQL
create table orders (id bigint primary key, customer text not null, placed timestamptz not null, total numeric(10, 2) not null, note text);
insert into orders
  select i, 'customer-' || (i * 7919 % 50000), timestamptz '2026-01-01' + (i % 31536000) * interval '1 second', (i * 104729 % 100000) / 100.0, repeat(md5(i::text), 3)
  from generate_series(1::bigint, $DB_ROWS) i;
create index on orders (customer, placed);
create index on orders (placed);
analyze orders;
select customer, count(*), sum(total) from orders group by customer order by 3 desc limit 5;
SQL
}
task_django_clone() { git clone -q --depth 1 --branch "$DJANGO" https://github.com/django/django "$W/django"; }
task_django_install() { cd "$W/django" && uv venv -q --python "$PY" .venv && uv pip install -p .venv -e . 'psycopg[binary]' tblib jinja2 pyyaml; }
# Not one per visible CPU: that makes 64 databases on a big host.
task_django_test() {
  cat >"$W/django/tests/sbx_settings.py" <<'EOF'
DATABASES = {
    alias: {"ENGINE": "django.db.backends.postgresql", "HOST": "127.0.0.1", "PORT": "5433", "USER": "postgres", "NAME": name}
    for alias, name in [("default", "django"), ("other", "django2")]
}
SECRET_KEY = "not a secret"
PASSWORD_HASHERS = ["django.contrib.auth.hashers.MD5PasswordHasher"]
USE_TZ = False
EOF
  sql -c 'create database django' && sql -c 'create database django2' || return 1
  cd "$W/django/tests" && ../.venv/bin/python runtests.py --settings=sbx_settings --parallel=2 \
    queries aggregation expressions model_fields transactions select_for_update admin_views
}

APP=$HOME/sbx-app
app_url=http://localhost:3100
# Detached, with no output held open: some APIs wait for it to close.
app_up() {
  (cd "$APP" && $(command -v setsid) nohup sh -c 'echo $$ >.pid; exec node_modules/.bin/next dev -p 3100' >dev.log 2>&1 </dev/null &) >/dev/null 2>&1 </dev/null
}
stop_app() {
  if [ -s "$APP/.pid" ]; then kill -KILL -- "-$(cat "$APP/.pid")" 2>/dev/null || kill -KILL "$(cat "$APP/.pid")" 2>/dev/null; fi
  rm -f "$APP/.pid"
}
app_shows() { until curl -fsS -m 60 "$app_url/" 2>/dev/null | grep -q "$1"; do sleep 0.05; done; }

task_web_install() {
  stop_app
  rm -rf "$APP" && cp -r "$FILES/webapp" "$APP" && cd "$APP" && pnpm install --frozen-lockfile --reporter=append-only
}
task_web_dev() { app_up; app_shows 'Orders this month'; }
task_web_edit() { sed -i 's/Orders this month/Orders this quarter/' "$APP/components/heading.tsx" && app_shows 'Orders this quarter'; }
task_setup_browser() {
  cd "$APP" || return 1
  if [ $PM = apk ]; then
    if [ "$ROOT_VIA" = none ]; then echo "the image has no browser, and there is no root access to install one" >"$WHY"; return 77; fi
    as_root apk add --no-cache chromium || return 1
    as_root apk add --no-cache ttf-freefont || echo "no extra fonts"
    command -v chromium-browser || command -v chromium
  else
    pnpm exec playwright install --with-deps --only-shell chromium
  fi
}
task_web_screenshot() {
  cd "$APP" || return 1
  if [ $PM = apk ]; then CHROMIUM=$(command -v chromium-browser || command -v chromium); export CHROMIUM; fi
  node shot.mjs "$app_url/" 'Orders this quarter' "$APP/shot.png" && ls -l shot.png
}
task_web_build() { cd "$APP" && node_modules/.bin/next build; }

# The bug: one rule taken out of Vue's watch(). session.txt finds and restores it.
SHELL_RESULT="2928916490 3933"
write_shell_scripts() {
  export -p | grep -E '^declare -x (PATH|HOME|CI|FORCE_COLOR|NO_COLOR|GIT_[A-Z_]*|PAGER|COREPACK_ENABLE_STRICT|npm_config_[a-z_]*)=' | sed 's/^declare -x /export /' >"$SBX/env.sh"
  cat >"$SBX/shell-reset.sh" <<EOF
. "$SBX/env.sh"
cd "$W/vue" && git reset -q --hard $VUE && git clean -fdqx -e node_modules && rm -rf node_modules/.vite node_modules/.vite-temp node_modules/.vitest .git/COMMIT_NOTE &&
sed -i -e '/for multiple sources, the depth applies/d' -e '/the array wrapping them/d' -e 's/traverse(baseGetter(), isMultiSource ? depth + 1 : depth)/traverse(baseGetter(), depth)/' packages/reactivity/src/watch.ts &&
git -c user.name=setup -c user.email=setup@example.com -c core.hooksPath=/dev/null commit -qam 'the version with the bug'
EOF
  cat >"$SBX/shell-check.sh" <<EOF
. "$SBX/env.sh"
cd "$W/vue" && [ "\$(git diff HEAD~1 HEAD | grep '^[+-]' | cksum)" = "$SHELL_RESULT" ]
EOF
}
task_shell_prepare() { write_shell_scripts && sh "$SBX/shell-reset.sh" && cd "$W/vue" && git log --oneline -n 2 && git show --stat HEAD; }
# One new shell per command, like a coding agent.
task_shell_inside() {
  local kind="" want="" cmd="" line n=0 bad=0 a b rc
  cd "$W/vue" || return 1
  : >"$OUT/session.tsv"
  one() {
    [ -n "$cmd" ] || return 0
    n=$((n + 1))
    a=$(now)
    sh -c "$cmd" </dev/null >"$OUT/.step" 2>&1
    rc=$?
    b=$(now)
    awk -v n=$n -v k="$kind" -v a="$a" -v b="$b" -v rc=$rc 'BEGIN { printf "%d\t%s\t%.1f\t%d\n", n, k, (b - a) * 1000, rc }' >>"$OUT/session.tsv"
    if [ $rc != "$want" ]; then
      bad=$((bad + 1))
      echo "step $n ($kind) ended with $rc instead of $want: $(head -1 <<<"$cmd" | cut -c1-120)"
      tail -n 40 "$OUT/.step"
    fi
  }
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      "@ "*) one; read -r _ kind want <<<"$line"; cmd="" ;;
      *) if [ -n "$kind" ]; then cmd="$cmd$line"$'\n'; fi ;;
    esac
  done <"$FILES/session.txt"
  one
  echo "$n steps, $bad went wrong"
  [ $bad = 0 ] || return 1
  sh "$SBX/shell-check.sh" || { echo "error: the session did not end with the expected fix"; return 1; }
}

# up.sh starts whatever isn't running, and waits until the app and database answer.
task_app_start() {
  export DATABASE_URL=postgres://postgres@127.0.0.1:5433/postgres
  {
    echo '#!/usr/bin/env bash'
    export -p
    declare -p PGROOT APP app_url DB_ROWS
    declare -f as_pg pg_up app_up stop_app
    cat <<'EOF'
counts() { [ "$(curl -fsS -m 60 "$app_url/api/count" 2>/dev/null)" = "{\"orders\":$DB_ROWS}" ]; }
shows() { curl -fsS -m 60 "$app_url/" 2>/dev/null | grep -q 'Orders this month'; }
end=$((SECONDS + 150))
if counts && shows; then echo kept; exit 0; fi
did=
if ! "$PGROOT/bin/pg_isready" -q -h 127.0.0.1 -p 5433; then pg_up >/dev/null 2>&1; did="$did database"; fi
if ! curl -sS -o /dev/null -m 60 "$app_url/" 2>/dev/null; then stop_app; app_up; did="$did app"; fi
until counts && shows; do
  [ $SECONDS -lt $end ] || { echo "not back after 150 s"; tail -5 "$APP/dev.log" "$PGROOT/data/server.log"; exit 1; }
  sleep 0.05
done
echo "restarted$did"
EOF
  } >"$SBX/up.sh"
  bash "$SBX/up.sh"
}

task_docker_build() {
  mkdir -p "$W/dk" && cd "$W/dk" || return 1
  cat >main.go <<'EOF'
package main

import "fmt"

func main() { fmt.Println("hello from a multi-stage build") }
EOF
  cat >Dockerfile <<EOF
FROM $GO_IMAGE AS build
WORKDIR /src
COPY main.go .
RUN go mod init sbx && CGO_ENABLED=0 go build -o /hello .
FROM $BASE_IMAGE
COPY --from=build /hello /hello
ENTRYPOINT ["/hello"]
EOF
  docker build --no-cache --pull -t sbx-bench . && docker run --rm sbx-bench
}

docker_ok() { timeout 20 docker ps -q >/dev/null 2>&1; }
# The daemon may only answer root.
docker_as_root() {
  local real
  case $ROOT_VIA in root | none) return 1 ;; esac
  real=$(command -v docker)
  as_root timeout 20 "$real" ps -q >/dev/null 2>&1 || return 1
  printf '#!/bin/sh\nexec %s %s "$@"\n' "$ROOT_VIA" "$real" >"$SBX/bin/docker"
  chmod +x "$SBX/bin/docker"
}
task_setup_docker() {
  local i dlog=$OUT/dockerd.log
  if [ "$ROOT_VIA" = none ]; then echo "the Docker daemon is not running, and there is no root access to start it" >"$WHY"; return 77; fi
  if [ -d /run/systemd/system ] && systemctl cat docker.service >/dev/null 2>&1; then
    as_root timeout 90 systemctl start docker
  elif as_root sh -c 'command -v dockerd' >/dev/null 2>&1; then
    as_root sh -c "$(have setsid && echo setsid) nohup sh -c 'dockerd >$dlog 2>&1; : >$dlog.exited' </dev/null >/dev/null 2>&1 &"
  else
    echo "the docker command is in the image, but the Docker daemon is not" >"$WHY"
    return 77
  fi
  for i in $(seq 60); do
    if docker_ok || docker_as_root; then echo "daemon up after about $i s"; return 0; fi
    [ -e "$dlog.exited" ] && break
    sleep 1
  done
  [ -s "$dlog" ] || as_root journalctl -u docker -n 30 --no-pager >"$dlog" 2>/dev/null
  tail -20 "$dlog"
  echo "the Docker daemon does not start here: $(grep -iE 'failed|error|fatal' "$dlog" 2>/dev/null | tail -1 | sed 's/^.*msg=//; s/^time=[^ ]* *//' | tr -d '"' | cut -c1-200)" >"$WHY"
  return 77
}
run_docker() {
  if ! have docker; then not_run docker_build unavailable "Docker is not in the image"; return; fi
  if docker_ok || docker_as_root; then group docker_build; else group setup_docker docker_build; fi
}

V_NODE="" V_PNPM="" V_RUSTC="" V_PYTHON=""
finish() {
  trap - EXIT INT TERM HUP
  {
    echo "kernel: $(uname -srm)"
    echo "os: $(. /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown}")"
    echo "libc: $LIBC"
    echo "disk_type: $(df -PkT "$HOME" 2>/dev/null | awk 'NR == 2 { print $2 }')"
    echo "user: $(id -un 2>/dev/null | grep -v "^[0-9]*$" || id -u)"
    echo "root_through: $ROOT_VIA"
    echo "nproc: $(nproc 2>/dev/null)"
    echo "cpu_quota: ${QUOTA:-}"
    echo "memory_limit_bytes: $(cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null | grep -m1 '^[0-9]')"
    echo "memory_bytes: $(awk '/^MemTotal:/{ printf "%.0f", $2 * 1024 }' /proc/meminfo 2>/dev/null)"
    echo "cpu_stats: $CPU_STATS"
    echo "installed_packages: $(cat "$OUT/.installed" 2>/dev/null)"
    echo "node: $V_NODE"
    echo "pnpm: $V_PNPM"
    echo "rustc: $V_RUSTC"
    echo "python: $V_PYTHON"
    echo "docker: $(timeout 20 docker version --format '{{.Server.Version}}' 2>/dev/null)"
    echo "work_bytes: $WORK_BYTES"
    echo "disk_free_low_mb: $FREE_LOW"
  } >"$OUT/machine.txt"
  say "suite done"
  # The harness waits for this file, so make room if the disk is full.
  date +%s >"$OUT/done" 2>/dev/null
  [ -s "$OUT/done" ] || { rm -rf "$W" "$SBX"; date +%s >"$OUT/done"; }
}

QUOTA=$(cpu_quota)
CPU_STATS=ok FREE_LOW=$(free_mb)
trap finish EXIT
trap 'exit 1' INT TERM HUP

check_cpu_stats
say "suite start: groups=$GROUPS_WANTED"
[ "$CPU_STATS" = ok ] || say "CPU shares not available: $CPU_STATS"

EXTRA_S=${SBX_BASH_S:-0}
STILL_MISSING="" BASE_STATUS="" BASE_REASON=""
if ! step setup_base; then
  STILL_MISSING=$(missing | tr '\n' ' ')
  IFS=$'\t' read -r _ BASE_STATUS _ _ _ _ _ _ _ BASE_REASON < <(tail -1 "$RES")
  [ "$BASE_STATUS" = unavailable ] || BASE_STATUS=skipped
fi

# Ignore proxies in the image's git config.
export GIT_CONFIG_NOSYSTEM=1
worked() { awk -F'\t' -v n="$1" '$1 == n && $2 == "ok" { ok = 1 } END { exit !ok }' "$RES"; }
NODE_NEEDS="git curl tar gzip certificates"
with_node() { [ -x "$SBX/node/bin/pnpm" ] || echo setup_node; }

if wants rust; then
  run_group rust "git curl certificates compiler make" setup_rust rust_clone rust_fetch rust_build
  V_RUSTC=$("$SBX/cargo/bin/rustc" -V 2>/dev/null)
  clean_up
fi
if wants django; then
  run_group django "git curl tar gzip certificates" setup_uv setup_postgres django_clone django_install postgres_start postgres_load django_test
  V_PYTHON=$("$W/django/.venv/bin/python" -V 2>/dev/null)
  clean_up
fi
if wants docker; then run_docker; fi
if wants web; then
  # shellcheck disable=SC2046
  run_group web "$NODE_NEEDS" $(with_node) web_install web_dev web_edit
  if worked web_edit; then
    group setup_browser web_screenshot
    stop_app
    group web_build
  else
    for s in setup_browser web_screenshot web_build; do not_run $s skipped "the app did not start"; done
  fi
  stop_app
  rm -rf "$APP" "$SBX/browsers" "$SBX/pnpm-store" "$HOME/.local/share/pnpm/store" "$HOME/.cache/pnpm"
fi
if wants vue; then
  # shellcheck disable=SC2046
  run_group vue "$NODE_NEEDS" $(with_node) vue_clone vue_install vue_typecheck vue_test vue_build vue_reinstall
elif wants shell; then
  # shellcheck disable=SC2046
  run_group vue "$NODE_NEEDS" $(with_node) vue_clone vue_install
fi
if wants shell; then
  # Files stay: shell_outside needs them.
  if [ -d "$W/vue/node_modules" ]; then group shell_prepare shell_inside
  else for s in shell_prepare shell_inside; do not_run $s skipped "Vue could not be installed"; done
  fi
fi
if wants app; then
  # shellcheck disable=SC2046
  run_group app "$NODE_NEEDS" $(with_node) web_install setup_postgres postgres_start postgres_load app_start
fi
V_NODE=$("$SBX/node/bin/node" -v 2>/dev/null) V_PNPM=$("$SBX/node/bin/pnpm" -v 2>/dev/null)
exit 0
