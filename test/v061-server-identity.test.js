import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateServerId, checkRestoreIdentity, auditIdentityConflicts,
} from '../lib/server-identity.js';

const idA = '11111111-1111-4111-8111-111111111111';
const idB = '22222222-2222-4222-8222-222222222222';
const strongA = {
  machineId: 'machine-a', systemUuid: 'uuid-a',
  hostKeyFingerprint: 'SHA256:a', hostname: 'old-name',
};
const strongB = {
  machineId: 'machine-b', systemUuid: 'uuid-b',
  hostKeyFingerprint: 'SHA256:b', hostname: 'name-b',
};

test('V061-ID-1 同 UUID 缺任一侧证据/证据不重叠/仅 host key 均拒绝', () => {
  const src = { serverId: idA, binding: strongA };
  assert.equal(checkRestoreIdentity({ source: src, target: { serverId: idA } }).ok, false);
  assert.equal(checkRestoreIdentity({ source: { serverId: idA }, target: { serverId: idA, evidence: strongA } }).ok, false);
  assert.equal(checkRestoreIdentity({ source: src, target: { serverId: idA, evidence: {} } }).ok, false);
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { machineId: 'machine-a' } },
    target: { serverId: idA, evidence: { systemUuid: 'uuid-a' } },
  }).ok, false);
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { hostKeyFingerprint: 'SHA256:a' } },
    target: { serverId: idA, evidence: { hostKeyFingerprint: 'SHA256:a' } },
  }).ok, false);
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { hostname: 'same' } },
    target: { serverId: idA, evidence: { hostname: 'same' } },
  }).ok, false);
});

test('V061-ID-2 target.binding 不得掩盖当次 evidence 冲突/缺失/轮换', () => {
  const src = { serverId: idA, binding: strongA };
  const conflict = checkRestoreIdentity({
    source: src,
    target: {
      serverId: idA, binding: strongA,
      evidence: { ...strongA, machineId: 'machine-cloned' },
    },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'machine_id_mismatch');
  const missingCurrent = checkRestoreIdentity({
    source: src,
    target: { serverId: idA, binding: strongA, evidence: { hostname: 'only-name' } },
  });
  assert.equal(missingCurrent.ok, false);
  const rotated = checkRestoreIdentity({
    source: src,
    target: { serverId: idA, binding: strongA, evidence: { ...strongA, hostKeyFingerprint: 'SHA256:new' } },
  });
  assert.equal(rotated.ok, false);
});

test('V061-ID-3 同 UUID 强证据重叠且无冲突/未轮换才通过（IP/hostname 变化不影响）', () => {
  const src = { serverId: idA, binding: strongA };
  const target = {
    serverId: idA,
    evidence: { ...strongA, hostname: 'new-name', ip: '203.0.113.9' },
  };
  const ok = checkRestoreIdentity({ source: src, target });
  assert.equal(ok.ok, true);
  assert.equal(ok.sameServer, true);
  assert.equal(ok.reason, 'confirmed');
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { machineId: 'machine-a' } },
    target: { serverId: idA, evidence: { machineId: 'machine-a', systemUuid: 'uuid-a' } },
  }).ok, true);
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { machineId: 'machine-a' } },
    target: { serverId: idA, evidence: { machineId: 'machine-a', systemUuid: 'uuid-different' } },
  }).ok, true);
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: { machineId: 'machine-a', systemUuid: 'uuid-a' } },
    target: { serverId: idA, evidence: { machineId: 'machine-a', systemUuid: 'uuid-different' } },
  }).ok, false);
});

test('V061-ID-4 跨 UUID 必须双方已验证、显式双授权，且同强标识疑克隆时仍拒绝', () => {
  const src = { serverId: idA, binding: strongA };
  const target = { serverId: idB, evidence: strongB };
  const blocked = (a, b, extra = {}) => checkRestoreIdentity({ source: a, target: b, ...extra });
  assert.equal(blocked(src, target).ok, false);
  assert.equal(blocked(src, target, { explicitMapping: true }).ok, false);
  assert.equal(blocked(src, target, { allowDifferentServer: true }).ok, false);
  assert.equal(blocked({ serverId: idA }, target, {
    explicitMapping: true, allowDifferentServer: true,
  }).ok, false);
  assert.equal(blocked(src, { serverId: idB, evidence: { hostKeyFingerprint: 'SHA256:b' } }, {
    explicitMapping: true, allowDifferentServer: true,
  }).ok, false);
  assert.equal(blocked({ serverId: idA, binding: strongA }, {
    serverId: idB, evidence: { ...strongB, machineId: 'machine-a' },
  }, { explicitMapping: true, allowDifferentServer: true }).ok, false);
  assert.equal(blocked({ serverId: idA, binding: strongA }, {
    serverId: idB, evidence: { ...strongB, systemUuid: 'uuid-a' },
  }, { explicitMapping: true, allowDifferentServer: true }).ok, false);
  const allowed = blocked(src, target, { explicitMapping: true, allowDifferentServer: true });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.sameServer, false);
});

test('V061-ID-5 冲突/隔离/轮换未确认的源记录不能作为可信绑定', () => {
  const target = { serverId: idA, evidence: strongA };
  for (const source of [
    { serverId: idA, binding: strongA, quarantined: true },
    { serverId: idA, binding: strongA, status: 'conflict' },
    { serverId: idA, binding: strongA, status: 'unverified', hostKeyRotated: true },
  ]) {
    assert.equal(checkRestoreIdentity({ source, target }).ok, false);
  }
});

test('V061-ID-6 冲突审计识别部分强证据重叠，不把兼容的更完整证据误报为冲突', () => {
  const id1 = generateServerId();
  const id2 = generateServerId();
  const clone = auditIdentityConflicts([
    { serverId: id1, binding: { machineId: 'm1' } },
    { serverId: id2, binding: { machineId: 'm1', systemUuid: 'u1' } },
  ]);
  assert.equal(clone.ok, false);
  assert.equal(clone.conflicts[0].code, 'clone_suspected');
  const compatible = auditIdentityConflicts([
    { serverId: id1, binding: { machineId: 'm1' } },
    { serverId: id1, binding: { machineId: 'm1', systemUuid: 'u1' } },
  ]);
  assert.equal(compatible.ok, true);
  const disjoint = auditIdentityConflicts([
    { serverId: id1, binding: { machineId: 'm1' } },
    { serverId: id1, binding: { systemUuid: 'u1' } },
  ]);
  assert.equal(disjoint.ok, false);
  assert.equal(disjoint.conflicts[0].code, 'duplicate_server_id');
});

test('V061-ID-7 目标未确认的主机密钥轮换不得因缺少 binding 或当次证据重合而通过', () => {
  const source = { serverId: idA, binding: strongA };
  for (const target of [
    { serverId: idA, evidence: strongA, hostKeyRotated: true },
    { serverId: idA, evidence: strongA, status: 'host_key_rotated' },
    { serverId: idA, binding: strongA, status: 'unverified', hostKeyRotated: true },
  ]) {
    const result = checkRestoreIdentity({ source, target });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'host_key_rotated_requires_trust_confirmation');
  }
  assert.equal(checkRestoreIdentity({
    source: { serverId: idA, binding: strongA, status: 'host_key_rotated' },
    target: { serverId: idA, evidence: strongA },
  }).ok, false);
});
