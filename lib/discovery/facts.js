/**
 * v0.6.0 — 通用只读发现事实采集（不硬编码任何业务主机 / 目录名）。
 *
 * 只读取：
 *   - 进程工作目录（/proc/<pid>/cwd；用于发现服务根，不依赖 systemd scope）
 *   - 公开 compose / compose(local) YAML 文件与其中的宿主机 bind 路径
 *   - 服务根内 SQLite 文件及当前打开状态（仅读 /proc fd 链接）
 *   - PostgreSQL 容器内数据库清单（只读 SELECT pg_database）
 *   - OpenResty/nginx 活动配置、证书、静态目录（排除 .bak/.old/.orig）
 *   - 自建源码中的绝对路径字面量（仅作为待核实线索，低/中置信度）
 *
 * 所有输入根由调用方从 runtime/systemd/odoo 等真实事实推导；脚本不写任何
 * 远端文件（仅 execRemote 自身需要的临时脚本，框架负责），不启停服务。
 */
import { dirname, basename } from 'node:path';

const ABSOLUTE_PREFIX = /^\/(opt|srv|root|home|var|mnt|data|app|etc|usr\/local)(\/|$)/;
const FORBIDDEN_PREFIX = /^\/(proc|sys|dev|run|tmp|var\/lib\/docker)(\/|$)/;
const SYSTEM_ROOTS = new Set(['/', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/var', '/proc', '/sys', '/dev', '/run', '/tmp', '/boot', '/opt', '/srv', '/root', '/home', '/mnt', '/media']);

export function buildDiscoveryFactsScript() {
  return `set -uo pipefail

ROOTS=""
ADDONS=""
OPENRESTY=""
OMAPS=""
PIDS=""
PGS=""
while IFS=$'\\t' read -r kind a b c; do
  case "\${kind:-}" in
    ROOT) [ -n "\${a:-}" ] && ROOTS="$ROOTS$a"$'\\n' ;;
    ADDONS) [ -n "\${a:-}" ] && ADDONS="$ADDONS$a"$'\\n' ;;
    OPENRESTY) [ -n "\${a:-}" ] && OPENRESTY="$OPENRESTY$a"$'\\n' ;;
    OMAP) [ -n "\${a:-}" ] && [ -n "\${b:-}" ] && OMAPS="$OMAPS$a"$'\\t'"$b"$'\\n' ;;
    PID) [ -n "\${a:-}" ] && PIDS="$PIDS$a"$'\\n' ;;
    PG) [ -n "\${a:-}" ] && PGS="$PGS$a"$'\\t'"\${b:-postgres}"$'\\n' ;;
  esac
done

echo "===PROC_CWD==="
for pid in $PIDS; do
  case "$pid" in ''|*[!0-9]*) continue ;; esac
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null || true)
  [ -n "\${cwd:-}" ] && printf '%s\\t%s\\n' "$pid" "$cwd"
done

echo "===COMPOSE==="
for root in $ROOTS; do
  [ -d "$root" ] || continue
  find "$root" -maxdepth 4 -type f \\( -name 'docker-compose.y*ml' -o -name 'compose.y*ml' \\) \\
    -not -name '*.bak*' -not -name '*.old' -not -path '*/node_modules/*' -not -path '*/venv/*' \\
    -not -path '*/.git/*' -not -path '*/tools/*' -not -path '*/cache/*' \\
    -not -path '*/state-snapshots/*' -not -path '*/installs/*' 2>/dev/null | while IFS= read -r f; do
      [ -z "\${f:-}" ] && continue
      project=$(basename "$(dirname "$f")")
      printf 'CFILE\\t%s\\t%s\\n' "$project" "$f"
      grep -nE '^[[:space:]]*(-[[:space:]]*)?["'\\'']?/(opt|srv|root|home|var|mnt|data|app|usr/local)/[^"'\\'']*:|^[[:space:]]*(source|device|target):[[:space:]]*["'\\'']?/' "$f" 2>/dev/null \\
        | while IFS= read -r ln; do printf 'CLINE\\t%s\\t%s\\n' "$f" "$ln"; done
    done
done

echo "===SQLITE==="
if command -v readlink >/dev/null 2>&1; then
  OPEN_FDS=$(for fd in /proc/[0-9]*/fd/*; do readlink "$fd" 2>/dev/null || true; done)
else
  OPEN_FDS=""
fi
for root in $ROOTS; do
  [ -d "$root" ] || continue
  find "$root" -maxdepth 5 -type f \\( -name '*.db' -o -name '*.sqlite' -o -name '*.sqlite3' \\) \\
    -not -path '*/venv/*' -not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/__pycache__/*' \\
    -not -path '*/backups/*' -not -path '*/site-packages/*' -not -path '*/tools/*' \\
    -not -path '*/cache/*' -not -path '*/state-snapshots/*' -not -path '*/installs/*' 2>/dev/null | while IFS= read -r p; do
      [ -z "\${p:-}" ] && continue
      bytes=$(stat -c '%s' "$p" 2>/dev/null || echo 0)
      active=0
      if [ -n "\${OPEN_FDS:-}" ] && printf '%s\\n' "$OPEN_FDS" | grep -Fqx "$p" 2>/dev/null; then active=1; fi
      wal=0; shm=0
      [ -e "\${p}-wal" ] && wal=1
      [ -e "\${p}-shm" ] && shm=1
      printf 'SQLITE\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$p" "$bytes" "$active" "$wal" "$shm"
    done
done

echo "===PGDB==="
if command -v docker >/dev/null 2>&1; then
  while IFS=$'\\t' read -r c u; do
    [ -z "\${c:-}" ] && continue
    docker exec "$c" psql -U "\${u:-postgres}" -d postgres -tAc \\
      "SELECT datname FROM pg_database WHERE datallowconn AND NOT datistemplate ORDER BY datname" 2>/dev/null \\
      | while IFS= read -r db; do
          [ -z "\${db:-}" ] && continue
          printf 'PGDB\\t%s\\t%s\\n' "$c" "$db"
        done
  done <<EOF
$PGS
EOF
fi

echo "===OPENRESTY==="
for dir in $OPENRESTY; do
  [ -d "$dir" ] || continue
  find "$dir" -maxdepth 3 -type f \\( -name '*.conf' -o -name 'nginx.conf' \\) 2>/dev/null \\
    | grep -Ev '\\.(bak|old|orig|swp)([.~]|$)' | while IFS= read -r f; do
      printf 'OCFG\\t%s\\n' "$f"
      grep -nE '^[[:space:]]*(server_name|ssl_certificate|root|alias|proxy_pass)[[:space:]]' "$f" 2>/dev/null \\
        | while IFS= read -r ln; do printf 'OLINE\\t%s\\t%s\\n' "$f" "$ln"; done
    done
done

echo "===FILE_DEPS==="
for addon in $ADDONS; do
  [ -d "$addon" ] || continue
  find "$addon" -type f \\( -name '*.py' -o -name '*.js' -o -name '*.sh' -o -name '*.ts' \\) \\
    -not -path '*/tests/*' -not -path '*/test/*' -not -name '*.min.js' 2>/dev/null \\
    | xargs -r grep -InoE "['\\\"](/(opt|srv|root|home|var|mnt|data|app)/[^'\\\"]{1,240})['\\\"]" 2>/dev/null \\
    | awk '!seen[$0]++ && ++n<=500' | while IFS= read -r ln; do printf 'FDEP\\t%s\\n' "$ln"; done
done

echo "===ADDON_URLS==="
for addon in $ADDONS; do
  [ -d "$addon" ] || continue
  find "$addon" -type f \\( -name '*.py' -o -name '*.js' -o -name '*.ts' -o -name '*.json' -o -name '*.sh' \\) \\
    -not -path '*/tests/*' -not -path '*/test/*' -not -name '*.min.js' 2>/dev/null \\
    | xargs -r grep -InoE 'https?://[A-Za-z0-9._~:/?#=&%+-]+' 2>/dev/null \\
    | awk '!seen[$0]++ && ++n<=400' | while IFS= read -r ln; do printf 'AURL\\t%s\\n' "$ln"; done
done

echo "===FACTS_RC=0==="
`;
}

function splitSections(text) {
  const sections = new Map();
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^===([A-Z0-9_]+)===$/);
    if (m) {
      current = m[1];
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current) sections.get(current).push(line);
  }
  return sections;
}

function parseLineTabs(line) {
  const t = line.trim();
  if (!t) return [];
  return line.split('\t').map((s) => s.trim());
}

export function parseDiscoveryFacts(stdout, { openrestyMappings = [] } = {}) {
  const text = String(stdout ?? '');
  const sections = splitSections(text);
  if (!text.includes('===FACTS_RC=0===')) {
    return { ok: false, reason: '发现事实采集脚本缺少结束标记（FACTS_RC 缺失）', compose: [], sqlite: [], postgres: [], openresty: [], fileDeps: [], addonUrls: [], processCwds: [] };
  }

  const processCwds = [];
  for (const line of sections.get('PROC_CWD') ?? []) {
    const [pid, cwd] = parseLineTabs(line);
    if (pid && cwd?.startsWith('/')) processCwds.push({ pid: Number(pid), cwd });
  }

  const compose = [];
  const composeByFile = new Map();
  for (const line of sections.get('COMPOSE') ?? []) {
    if (!line.startsWith('CFILE')) continue;
    const [, project, file] = parseLineTabs(line);
    if (!file) continue;
    const entry = { project: project || basename(dirname(file)) || 'compose', file, lines: [] };
    composeByFile.set(file, entry);
    compose.push(entry);
  }
  for (const line of sections.get('COMPOSE') ?? []) {
    if (!line.startsWith('CLINE')) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const file = parts[1];
    const ln = parts.slice(2).join('\t');
    const entry = composeByFile.get(file);
    if (entry) entry.lines.push(ln);
  }
  for (const entry of compose) {
    const data = [];
    for (const raw of entry.lines) {
      const m = raw.match(/:(?:\s*[0-9]+:)?\s*-?\s*["']?(\/(?:opt|srv|root|home|var|mnt|data|app|usr\/local)\/[^"'`]*?)(?=:|["'`]|\s*$)/);
      if (!m) continue;
      const p = normalizeAbs(m[1]);
      if (p && !FORBIDDEN_PREFIX.test(p) && !data.some((d) => d.path === p)) data.push({ path: p, dataType: 'application', necessity: 'recommended' });
    }
    entry.dataPaths = data;
    delete entry.lines;
  }

  const sqlite = [];
  for (const line of sections.get('SQLITE') ?? []) {
    if (!line.startsWith('SQLITE\t')) continue;
    const [p, bytes, active, wal, shm] = parseLineTabs(line.replace(/^SQLITE\t/, ''));
    if (!p?.startsWith('/')) continue;
    sqlite.push({ path: p, bytes: Number(bytes) || 0, active: active === '1', wal: wal === '1', shm: shm === '1' });
  }

  const pgByContainer = new Map();
  for (const line of sections.get('PGDB') ?? []) {
    if (!line.startsWith('PGDB\t')) continue;
    const [container, db] = parseLineTabs(line.replace(/^PGDB\t/, ''));
    if (!container || !db) continue;
    if (!pgByContainer.has(container)) pgByContainer.set(container, []);
    pgByContainer.get(container).push({ name: db });
  }
  const postgres = [...pgByContainer.entries()].map(([container, databases]) => ({ container, databases }));

  const openresty = [];
  const oConfigByFile = new Map();
  for (const line of sections.get('OPENRESTY') ?? []) {
    if (!line.startsWith('OCFG')) continue;
    const [, file] = parseLineTabs(line);
    if (!file) continue;
    if (!oConfigByFile.has(file)) {
      const entry = { file, activeConfigs: [file], certs: [], staticRoots: [], serverNames: [], proxyPasses: [] };
      oConfigByFile.set(file, entry);
      openresty.push(entry);
    }
  }
  const mapContainerPath = (p) => {
    for (const m of openrestyMappings) {
      const prefix = String(m.container ?? '').replace(/\/+$/, '');
      if (prefix && (p === prefix || p.startsWith(`${prefix}/`))) {
        return String(m.host ?? '').replace(/\/+$/, '') + p.slice(prefix.length);
      }
    }
    return p;
  };
  for (const line of sections.get('OPENRESTY') ?? []) {
    if (!line.startsWith('OLINE')) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const file = parts[1];
    const raw = parts.slice(2).join('\t').replace(/^\d+:/, '').trim();
    const entry = oConfigByFile.get(file);
    if (!entry) continue;
    const m = raw.match(/^(server_name|ssl_certificate|root|alias|proxy_pass)\s+(.+?);?$/);
    if (!m) continue;
    const [, key, value] = m;
    if (key === 'server_name') entry.serverNames.push(value.trim());
    else if (key === 'proxy_pass') {
      const target = value.trim().replace(/^['"]|['"]$/g, '');
      if (target && !entry.proxyPasses.includes(target)) entry.proxyPasses.push(target);
    }
    else if (key === 'ssl_certificate') {
      const p = mapContainerPath(value.trim()).split(/\s+/)[0];
      if (p.startsWith('/') && !entry.certs.includes(p)) entry.certs.push(p);
    } else {
      const p = mapContainerPath(value.trim().split(/\s+/)[0]);
      if (p.startsWith('/') && !entry.staticRoots.includes(p)) entry.staticRoots.push(p);
    }
  }
  for (const entry of openresty) {
    const first = entry.serverNames[0]?.split(/\s+/)[0] ?? '';
    entry.domain = first || basename(entry.file).replace(/\.conf$/, '');
    entry.domains = entry.serverNames.map((s) => s.trim()).filter(Boolean);
    entry.service = 'openresty';
    entry.proxyTargets = entry.proxyPasses;
    delete entry.proxyPasses;
    delete entry.serverNames;
    entry.valid = !/\.(bak|old|orig|swp)([.~]|$)/i.test(entry.file);
  }

  const fileDeps = [];
  const seenDep = new Set();
  for (const rawLine of sections.get('FILE_DEPS') ?? []) {
    if (!rawLine.startsWith('FDEP\t')) continue;
    const line = rawLine.replace(/^FDEP\t/, '').trim();
    const m = line.match(/^([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    const [, file, lineNo, matchRaw] = m;
    const quoted = matchRaw.match(/^['"](.+)['"]$/);
    const p = normalizeAbs(quoted ? quoted[1] : matchRaw);
    if (!p || seenDep.has(p)) continue;
    seenDep.add(p);
    fileDeps.push({ path: p, file, line: Number(lineNo), confidence: 'low', uncertainty: '源码路径字面量，需人工或存在性/引用证据确认' });
  }

  const addonUrls = [];
  for (const rawLine of sections.get('ADDON_URLS') ?? []) {
    if (!rawLine.startsWith('AURL\t')) continue;
    const line = rawLine.replace(/^AURL\t/, '').trim();
    const m = line.match(/^([^:]+):(\d+):(.*)$/);
    if (!m) continue;
    const [, file, lineNo, rawUrl] = m;
    const url = rawUrl.trim().replace(/[),.;]+$/, '');
    if (!/^https?:\/\//i.test(url) || url.length > 500 || /[\u0000-\u001f]/.test(url)) continue;
    if (addonUrls.some((a) => a.url === url)) continue;
    addonUrls.push({ file, line: Number(lineNo), url });
  }

  return { ok: true, processCwds, compose, sqlite, postgres, openresty, fileDeps, addonUrls };
}

function normalizeAbs(p) {
  if (typeof p !== 'string') return '';
  let s = p.trim().replace(/\/+$/, '');
  if (!s.startsWith('/')) return '';
  if (s.length > 400 || /[\u0000-\u001f]/.test(s)) return '';
  s = s.replace(/\/{2,}/g, '/');
  if (s === '/') return '';
  return s;
}

export function isServiceRoot(p) {
  const s = normalizeAbs(p);
  if (!s) return false;
  if (SYSTEM_ROOTS.has(s)) return false;
  if (!ABSOLUTE_PREFIX.test(s) && !/^\/usr\/local\/[A-Za-z0-9._-]+/.test(s)) return false;
  if (FORBIDDEN_PREFIX.test(s)) return false;
  if (/^\/(root|home)$/.test(s)) return false;
  if (/^\/root\/\.(cache|local|npm|config|bash_history)$/.test(s)) return false;
  if (/^\/var\/(lib|log|cache)$/.test(s)) return false;
  // 把常见的“根下一层”服务目录保留，但不把 /opt 本身或 /root/.hermes/tools 等子运行时当服务根。
  if (/^\/root\/\.hermes\/(tools|node|cache|state-snapshots|logs)$/.test(s)) return false;
  return true;
}

export function buildCollectorInput({
  roots = [], addonsRoots = [], openrestyDirs = [], openrestyMappings = [],
  processes = [], postgres = [],
} = {}) {
  const lines = [];
  const safe = (s) => String(s ?? '').replace(/[\r\n\t]/g, ' ').trim();
  for (const r of roots) if (r && String(r).startsWith('/')) lines.push(`ROOT\t${safe(r)}`);
  for (const r of addonsRoots) if (r && String(r).startsWith('/')) lines.push(`ADDONS\t${safe(r)}`);
  for (const d of openrestyDirs) if (d && String(d).startsWith('/')) lines.push(`OPENRESTY\t${safe(d)}`);
  for (const m of openrestyMappings) if (m?.container?.startsWith('/') && m?.host?.startsWith('/')) lines.push(`OMAP\t${safe(m.container)}\t${safe(m.host)}`);
  for (const p of processes) if (Number.isInteger(p?.pid) && p.pid > 0) lines.push(`PID\t${p.pid}`);
  for (const pg of postgres) if (pg?.container) lines.push(`PG\t${safe(pg.container)}\t${safe(pg.superUser || 'postgres')}`);
  return lines.join('\n') + (lines.length ? '\n' : '');
}

export function deriveDiscoveryFacts(parsed, { runtime = null, roots = [], addonsRoots = [], addonsContainerPath = '', openrestyMappings = [] } = {}) {
  if (!parsed?.ok) return { hostPaths: [], compose: [], postgres: [], sqlite: [], openresty: [], fileDeps: [], addonUrls: [] };

  // 根目录类事实分两层证据：
  // 1) systemd/调用方明确给出的服务根（roots）：中等置信、可进入自动填充预览；
  // 2) 仅由 /proc 进程工作目录嗅探到的根：低置信、默认 optional，只作人工审阅候选，
  //    不因为某个守护进程的 cwd 落在那里就自动写入正式 extraPaths。
  const declaredRoots = new Set(roots.filter(isServiceRoot).map(normalizeAbs));
  const processRoots = new Set();
  for (const pc of parsed.processCwds ?? []) {
    const p = normalizeAbs(pc.cwd);
    if (isServiceRoot(p) && !declaredRoots.has(p)) processRoots.add(p);
  }
  const hostPaths = [
    ...[...declaredRoots].map((p) => ({
      path: p, dataType: 'application', necessity: 'recommended', confidence: 'medium',
      service: 'service-root', source: 'host_inventory', recommendedAction: 'review-and-backup',
      reason: '服务/进程工作目录（只读线索；存在性待探针验证）',
    })),
    ...[...processRoots].map((p) => ({
      path: p, dataType: 'application', necessity: 'optional', confidence: 'low',
      service: 'service-root', source: 'host_inventory', recommendedAction: 'manual-review-only',
      reason: '仅由进程工作目录嗅探到的服务根（低置信线索，需人工确认与本 Odoo 的依赖关系）',
    })),
  ];
  const effectiveRoots = [...new Set([...declaredRoots, ...processRoots])];

  const normalizedAddons = (addonsRoots ?? []).map(normalizeAbs).filter(Boolean);
  const isInsideAddons = (p) => normalizedAddons.some((a) => p === a || p.startsWith(`${a}/`));
  const mapAddonContainerPaths = (p) => {
    // 容器内 addonsPath 下的路径（如 /mnt/extra-addons/...）属于 addons 本体，
    // 映射到宿主机 addonsRoot 后会被 isInsideAddons 过滤，避免误报为额外依赖。
    const cp = normalizeAbs(addonsContainerPath);
    if (cp && (p === cp || p.startsWith(`${cp}/`)) && normalizedAddons[0]) {
      return normalizeAbs(normalizedAddons[0] + p.slice(cp.length));
    }
    return p;
  };

  const fileDeps = (parsed.fileDeps ?? []).map((d) => {
    const mapped = mapAddonContainerPaths(d.path);
    if (isInsideAddons(mapped)) return null;
    return {
      path: mapped, dataType: 'directory', necessity: 'recommended', confidence: 'low',
      service: 'source-reference', module: basename(dirname(d.file || '')) || '',
      source: 'code_reference', recommendedAction: 'review-and-backup',
      reason: `源码 ${d.file}:${d.line} 引用绝对路径（低置信度线索）`,
      evidence: [{ type: 'source_path_literal', file: d.file, line: d.line }],
    };
  }).filter(Boolean);

  // Postgres：由 runtime 的真实挂载点推出数据目录（容器内 destination -> 宿主机 source）
  const containers = runtime?.containers ?? [];
  const byName = new Map(containers.map((c) => [c.name, c]));
  const pgNames = new Set((parsed.postgres ?? []).map((pg) => pg.container));
  const pgDbByContainer = new Map((parsed.postgres ?? []).map((pg) => [pg.container, pg.databases ?? []]));
  for (const c of containers) {
    if (/postgres|postgis/i.test(`${c?.name ?? ''} ${c?.image ?? ''}`)) pgNames.add(c.name);
  }
  const postgres = [...pgNames].map((container) => {
    const c = byName.get(container);
    const mount = (c?.mounts ?? []).find((m) => /\/var\/lib\/postgresql(\/.*)?$/.test(m.destination));
    return {
      service: container, container,
      dataPath: mount?.source ?? '',
      databases: (pgDbByContainer.get(container) ?? []).map((d) => ({ name: d.name, required: false })),
    };
  }).filter((pg) => pg.dataPath);

  const sqlite = (parsed.sqlite ?? []).map((s) => {
    const owner = effectiveRoots.find((r) => s.path.startsWith(`${r}/`)) ?? '';
    return {
      path: s.path, active: s.active, wal: s.wal, shm: s.shm, bytes: s.bytes,
      service: owner ? basename(owner) : 'sqlite',
    };
  });

  return {
    hostPaths,
    compose: (parsed.compose ?? []).filter((c) => c.valid !== false).map((c) => ({
      name: c.project, project: c.project, files: [c.file], dataPaths: c.dataPaths ?? [],
    })),
    postgres,
    sqlite,
    openresty: (parsed.openresty ?? []).filter((o) => o.valid !== false).map((o) => ({
      service: o.service, domain: o.domain, domains: Array.isArray(o.domains) && o.domains.length ? o.domains.slice() : [o.domain].filter(Boolean), activeConfigs: o.activeConfigs,
      certs: o.certs, staticRoots: o.staticRoots,
      proxyTargets: Array.isArray(o.proxyTargets) ? o.proxyTargets.slice() : [],
    })),
    fileDeps,
    addonUrls: (parsed.addonUrls ?? []).map((u) => ({ file: u.file, line: u.line, url: u.url })),
  };
}
