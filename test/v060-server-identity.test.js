import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SERVER_ID_RE, normalizeServerId, generateServerId, resolveServerIdentity,
  normalizeIdentityEvidence, compareIdentityEvidence, auditIdentityConflicts,
  checkRestoreIdentity, identityKeyOf,
} from '../lib/server-identity.js';

test('V060-ID-1 generateServerId 是稳定格式 UUID 且 normalize 小写', () => {
  const id = generateServerId();
  assert.match(id, SERVER_ID_RE);
  assert.equal(normalizeServerId(id.toUpperCase()), id);
  assert.equal(normalizeServerId('not-an-id'), '');
});

test('V060-ID-2 首次解析生成并持久化 serverId，证据绑定 machineId', () => {
  const r = resolveServerIdentity({ server: { name: 's1', host: '1.1.1.1' }, evidence: { machineId: 'm1', hostKeyFingerprint: 'SHA256:a', hostname: 'h1' } });
  assert.equal(r.ok, true);
  assert.equal(r.status, 'new');
  assert.match(r.serverId, SERVER_ID_RE);
  assert.equal(r.binding.machineId, 'm1');
});

test('V060-ID-3 IP 与主机名变化但 serverId 与 machine-id 一致 → confirmed', () => {
  const id = generateServerId();
  const server = { name: 's1', host: '9.9.9.9', serverId: id };
  const existing = { serverId: id, binding: { machineId: 'm1', hostKeyFingerprint: 'SHA256:a', hostname: 'old' } };
  const r = resolveServerIdentity({ server, existing, evidence: { machineId: 'm1', hostKeyFingerprint: 'SHA256:a', hostname: 'new' } });
  assert.equal(r.ok, true);
  assert.equal(r.serverId, id);
  assert.equal(r.status, 'confirmed');
  assert.equal(r.conflict, false);
});

test('V060-ID-4 同一 serverId 机器标识冲突 → 隔离冲突不合并', () => {
  const id = generateServerId();
  const existing = { serverId: id, binding: { machineId: 'm1' } };
  const r = resolveServerIdentity({ server: { serverId: id }, existing, evidence: { machineId: 'm2' } });
  assert.equal(r.ok, false);
  assert.equal(r.status, 'conflict');
  assert.equal(r.conflict, true);
  assert.equal(r.quarantined, true);
});

test('V060-ID-5 强机器标识一致但 host key 轮换 → hostKeyRotated，不判全新机器', () => {
  const cmp = compareIdentityEvidence({ machineId: 'm1', hostKeyFingerprint: 'SHA256:a' }, { machineId: 'm1', hostKeyFingerprint: 'SHA256:b' });
  assert.equal(cmp.compatible, true);
  assert.equal(cmp.hostKeyRotated, true);
  assert.equal(cmp.status, 'host_key_rotated');
  const r = resolveServerIdentity({ server: { serverId: generateServerId() }, existing: { binding: { machineId: 'm1', hostKeyFingerprint: 'SHA256:a' } }, evidence: { machineId: 'm1', hostKeyFingerprint: 'SHA256:b' } });
  assert.equal(r.ok, true);
  assert.equal(r.hostKeyRotated, true);
  assert.equal(r.status, 'unverified');
});

test('V060-ID-6 仅有主机名变化不算冲突；无证据标记 unverified', () => {
  const cmp = compareIdentityEvidence({ hostname: 'a' }, { hostname: 'b' });
  assert.equal(cmp.compatible, true);
  assert.equal(cmp.status, 'unverified');
  const r = resolveServerIdentity({ server: { serverId: generateServerId() }, evidence: {} });
  assert.equal(r.status, 'unverified');
});

test('V060-ID-7 克隆/重复 id 审计', () => {
  const id1 = generateServerId(); const id2 = generateServerId();
  const dup = auditIdentityConflicts([{ serverId: id1, binding: { machineId: 'm1' } }, { serverId: id2, binding: { machineId: 'm1' } }]);
  assert.equal(dup.ok, false);
  assert.equal(dup.conflicts[0].code, 'clone_suspected');
  const same = auditIdentityConflicts([{ serverId: id1, binding: { machineId: 'm1' } }, { serverId: id1, binding: { machineId: 'm2' } }]);
  assert.equal(same.ok, false);
  assert.equal(same.conflicts[0].code, 'duplicate_server_id');
});

test('V060-ID-8 恢复身份：同服务器已验证路径可同机，跨服务器/未验证默认阻断', () => {
  const id1 = generateServerId(); const id2 = generateServerId();
  const src = { serverId: id1, binding: { machineId: 'm1' } };
  const tgtSame = { serverId: id1, binding: { machineId: 'm1' } };
  const tgtOther = { serverId: id2, binding: { machineId: 'm2' } };
  assert.equal(checkRestoreIdentity({ source: src, target: tgtSame }).ok, true);
  assert.equal(checkRestoreIdentity({ source: src, target: tgtOther }).ok, false);
  assert.equal(checkRestoreIdentity({ source: src, target: tgtOther, explicitMapping: true }).ok, false);
  assert.equal(checkRestoreIdentity({ source: src, target: tgtOther, explicitMapping: true, allowDifferentServer: true }).ok, true);
  assert.equal(checkRestoreIdentity({ source: {}, target: tgtSame }).ok, false);
  assert.equal(checkRestoreIdentity({ source: { serverId: id1, binding: {} }, target: { serverId: id1, binding: {} } }).ok, false);
});

test('V060-ID-9 隔离键优先 serverId，否则回退旧 serverIdOf', () => {
  const id = generateServerId();
  assert.equal(identityKeyOf({ serverId: id, host: 'a' }), `sid:${id}`);
  const legacy = identityKeyOf({ host: 'a', port: 22, user: 'root' });
  assert.match(legacy, /^legacy:[0-9a-f]{16}$/);
  assert.equal(normalizeIdentityEvidence({ machine_id: ' x ', hostname: 'h' }).machineId, 'x');
});
