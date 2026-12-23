/**
 * v0.6.0 — 服务器稳定身份（纯函数，无 IO）。
 *
 * 身份主键是**插件控制端生成并持久化的 UUID**，不是 IP、主机名或单一硬件指纹。
 * SSH 主机密钥、machine-id、hostname 只作为辅助证据：
 *  - IP / 主机名变化：仍保持同一 serverId（只记录 evidence 变化）；
 *  - machine-id / system-uuid 冲突：拒绝合并，标记 conflict；
 *  - 主机密钥轮换（强机器标识仍相同）：标记 host_key_rotated，不悄悄判定为新机器；
 *  - 缺少证据：unverified，不阻断本地隔离键（仍然按 serverId 隔离），但阻断自动跨机恢复。
 */
import { createHash, randomUUID } from 'node:crypto';
import { serverIdOf } from './server-id.js';

export const SERVER_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function normalizeServerId(value) {
  if (typeof value !== 'string') return '';
  const v = value.trim().toLowerCase();
  return SERVER_ID_RE.test(v) ? v : '';
}

export function generateServerId() {
  return randomUUID();
}

function clean(value) {
  if (value === undefined || value === null) return '';
  const s = String(value).trim();
  return s.length > 512 ? s.slice(0, 512) : s;
}

export function normalizeIdentityEvidence(input = {}) {
  const ev = input && typeof input === 'object' ? input : {};
  return {
    machineId: clean(ev.machineId ?? ev.machine_id),
    systemUuid: clean(ev.systemUuid ?? ev.system_uuid ?? ev.productUuid),
    hostKeyFingerprint: clean(ev.hostKeyFingerprint ?? ev.host_key_fingerprint ?? ev.fingerprint),
    hostname: clean(ev.hostname),
  };
}

export function evidenceDigest(evidence) {
  const e = normalizeIdentityEvidence(evidence);
  return createHash('sha256')
    .update(JSON.stringify([e.machineId, e.systemUuid, e.hostKeyFingerprint, e.hostname]))
    .digest('hex');
}

/** 机器标识只取强证据；主机名不参与冲突判定。 */
function strongConflict(a, b) {
  if (a.machineId && b.machineId && a.machineId !== b.machineId) return 'machine_id_mismatch';
  if (a.systemUuid && b.systemUuid && a.systemUuid !== b.systemUuid) return 'system_uuid_mismatch';
  return '';
}

export function compareIdentityEvidence(left, right) {
  const a = normalizeIdentityEvidence(left);
  const b = normalizeIdentityEvidence(right);
  const known = Boolean(
    a.machineId || a.systemUuid || a.hostKeyFingerprint
    || b.machineId || b.systemUuid || b.hostKeyFingerprint,
  );
  const conflict = strongConflict(a, b);
  if (conflict) return { compatible: false, known, status: 'conflict', reason: conflict, hostKeyRotated: false };
  const strongMatch = Boolean(
    (a.machineId && b.machineId && a.machineId === b.machineId)
    || (a.systemUuid && b.systemUuid && a.systemUuid === b.systemUuid),
  );
  const hostKeyRotated = Boolean(
    a.hostKeyFingerprint && b.hostKeyFingerprint && a.hostKeyFingerprint !== b.hostKeyFingerprint,
  );
  if (strongMatch) {
    return {
      compatible: true, known: true,
      status: hostKeyRotated ? 'host_key_rotated' : 'confirmed',
      reason: hostKeyRotated ? 'host_key_rotated_but_machine_identity_matches' : 'machine_identity_matches',
      hostKeyRotated,
    };
  }
  if (hostKeyRotated) {
    return { compatible: false, known: true, status: 'conflict', reason: 'host_key_changed_without_strong_identity', hostKeyRotated: true };
  }
  const hostKeyMatch = Boolean(a.hostKeyFingerprint && b.hostKeyFingerprint && a.hostKeyFingerprint === b.hostKeyFingerprint);
  return {
    compatible: true,
    known,
    status: known ? (hostKeyMatch ? 'confirmed' : 'unverified') : 'unverified',
    reason: known ? (hostKeyMatch ? 'host_key_matches' : 'no_overlapping_strong_evidence') : 'no_evidence',
    hostKeyRotated: false,
  };
}

/** 仅用于隔离键：有 serverId 用稳定标识，没有时退回旧 serverIdOf 防止旧状态丢失。 */
export function identityKeyOf(server) {
  const sid = normalizeServerId(server?.serverId ?? server?.server_id);
  if (sid) return `sid:${sid}`;
  const legacy = serverIdOf(server ?? {});
  return legacy ? `legacy:${legacy}` : '';
}

/**
 * 解析一台服务器的身份，不直接持久化。
 * 调用方（index/save-servers 或 store）负责把返回的 serverId 写回配置。
 */
export function resolveServerIdentity({ server = {}, existing = null, evidence = {}, now = new Date().toISOString() } = {}) {
  const configured = normalizeServerId(server?.serverId ?? server?.server_id);
  const persisted = normalizeServerId(existing?.serverId);
  const serverId = configured || persisted || generateServerId();
  const normalizedEvidence = normalizeIdentityEvidence(evidence);
  const binding = existing?.binding ? normalizeIdentityEvidence(existing.binding) : null;
  const hasEvidence = Boolean(
    normalizedEvidence.machineId || normalizedEvidence.systemUuid || normalizedEvidence.hostKeyFingerprint,
  );

  if (!existing || (!persisted && !binding)) {
    const status = hasEvidence ? 'new' : 'unverified';
    return {
      ok: true,
      serverId,
      generated: !configured && !persisted,
      status,
      reason: hasEvidence ? 'first_verified_connection' : 'no_identity_evidence_yet',
      binding: normalizedEvidence,
      evidence: normalizedEvidence,
      conflict: false,
      hostKeyRotated: false,
      updatedAt: now,
    };
  }

  if (!hasEvidence) {
    return {
      ok: true,
      serverId,
      generated: !configured && !persisted,
      status: 'unverified',
      reason: 'no_current_identity_evidence',
      binding,
      evidence: normalizedEvidence,
      conflict: false,
      hostKeyRotated: false,
      updatedAt: now,
    };
  }

  const cmp = compareIdentityEvidence(binding, normalizedEvidence);
  if (!cmp.compatible) {
    return {
      ok: false,
      serverId,
      generated: false,
      status: 'conflict',
      reason: cmp.reason,
      binding,
      evidence: normalizedEvidence,
      conflict: true,
      hostKeyRotated: Boolean(cmp.hostKeyRotated),
      quarantined: true,
      updatedAt: now,
    };
  }
  return {
    ok: true,
    serverId,
    generated: false,
    status: cmp.status === 'confirmed' ? 'confirmed' : 'unverified',
    reason: cmp.reason,
    binding: normalizedEvidence,
    evidence: normalizedEvidence,
    conflict: false,
    hostKeyRotated: Boolean(cmp.hostKeyRotated),
    updatedAt: now,
  };
}

/** 多服务器记录审计：同 id 不同机器、或不同 id 相同强机器标识都要显式报告。 */
export function auditIdentityConflicts(records = []) {
  const list = Array.isArray(records) ? records : [];
  const conflicts = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i] ?? {};
      const b = list[j] ?? {};
      const sidA = normalizeServerId(a.serverId);
      const sidB = normalizeServerId(b.serverId);
      const evA = normalizeIdentityEvidence(a.binding ?? a.evidence);
      const evB = normalizeIdentityEvidence(b.binding ?? b.evidence);
      const strongA = evA.machineId || evA.systemUuid;
      const strongB = evB.machineId || evB.systemUuid;
      const machineA = `${evA.machineId}|${evA.systemUuid}`;
      const machineB = `${evB.machineId}|${evB.systemUuid}`;
      if (sidA && sidA === sidB && strongA && strongB && machineA !== machineB) {
        conflicts.push({ code: 'duplicate_server_id', serverIds: [sidA], detail: '同一 serverId 对应不同机器' });
      }
      if (sidA && sidB && sidA !== sidB && strongA && strongB && machineA === machineB) {
        conflicts.push({ code: 'clone_suspected', serverIds: [sidA, sidB], detail: '不同 serverId 对应相同机器标识，可能克隆或重复登记' });
      }
    }
  }
  // 去重
  const seen = new Set();
  const unique = conflicts.filter((c) => {
    const k = `${c.code}|${c.serverIds.join(',')}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  return { ok: unique.length === 0, conflicts: unique };
}

/**
 * 恢复目标身份校验。同路径绝不等于授权；跨服务器必须显式映射 + 确认。
 */
export function checkRestoreIdentity({
  source,
  target,
  explicitMapping = false,
  allowDifferentServer = false,
} = {}) {
  const srcId = normalizeServerId(source?.serverId);
  const tgtId = normalizeServerId(target?.serverId);
  if (!srcId || !tgtId) {
    return { ok: false, mode: 'blocked', reason: 'server_identity_unknown' };
  }
  const srcEv = normalizeIdentityEvidence(source?.binding ?? source?.evidence);
  const tgtEv = normalizeIdentityEvidence(target?.binding ?? target?.evidence);
  const cmp = compareIdentityEvidence(srcEv, tgtEv);
  if (srcId === tgtId) {
    if (!cmp.compatible) {
      return { ok: false, mode: 'blocked', reason: cmp.reason || 'identity_conflict' };
    }
    if (!cmp.known) {
      return { ok: false, mode: 'blocked', reason: 'same_server_identity_unverified' };
    }
    return { ok: true, mode: 'same-path', sameServer: true, reason: cmp.status };
  }
  if (!explicitMapping) {
    return { ok: false, mode: 'blocked', reason: 'cross_server_requires_explicit_mapping', sameServer: false };
  }
  if (!allowDifferentServer) {
    return { ok: false, mode: 'blocked', reason: 'cross_server_restore_not_allowed', sameServer: false };
  }
  return { ok: true, mode: 'explicit-mapping', sameServer: false, reason: 'explicitly_mapped' };
}
