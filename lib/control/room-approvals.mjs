import { ControlError } from './security.mjs';
import { approvalFingerprint } from './tool-requests.mjs';
import { canRelease } from './room-release.mjs';

export function roomApprovals({ store, approvalBus, registeredProject, inputError }) {
  function approvalFor(roomId, id) {
    store.room(roomId);
    const record = approvalBus.get(id);
    if (record?.roomId !== roomId) throw new ControlError(404, 'approval_not_found', '找不到该房间的审批');
    return record;
  }

  function listApprovals(roomId) {
    store.room(roomId);
    return approvalBus.list({ roomId }).filter(record => ['pending', 'expired'].includes(record.decision));
  }

  function resolveApproval(roomId, id, { decision, tier, ackR6 }) {
    const record = approvalFor(roomId, id);
    if (!['allow', 'deny', 'allow_session'].includes(decision)
      || (tier !== undefined && !['auto', 'full'].includes(tier))
      || (ackR6 !== undefined && typeof ackR6 !== 'boolean')) throw inputError('审批决策无效');
    if (record.rule === 'room_release' && decision !== 'deny'
      && (decision !== 'allow' || (tier ?? record.tier) !== record.tier || store.room(roomId).approvalTier !== record.tier || !canRelease(store.room(roomId), record.memberId))) {
      throw inputError('房间发布只支持当前授权档位下的单次确认');
    }
    if (decision !== 'deny' && record.rule === 'R6'
      && (decision !== 'allow' || ackR6 !== true || (tier ?? record.tier) !== 'full' || store.room(roomId).approvalTier !== 'full')) {
      throw inputError('R6 需要完整权限和本次明确确认');
    }
    if (decision !== 'deny' && record.decision === 'pending' && record.tool.fileFingerprint !== undefined
      && currentApprovalFingerprint(roomId, record) !== record.tool.fileFingerprint) {
      throw new ControlError(409, 'fingerprint_changed', '工作区指纹已变更');
    }
    return approvalBus.resolve(id, { decision, tier });
  }

  function currentApprovalFingerprint(roomId, record) {
    try {
      const target = record.tool.target;
      const targets = target?.startsWith('[') ? JSON.parse(target) : target ? [target] : [];
      return approvalFingerprint(registeredProject(store.room(roomId).project), targets, roomId);
    }
    catch { throw new ControlError(409, 'fingerprint_changed', '无法验证当前工作区指纹'); }
  }

  function replayApproval(roomId, id) {
    const record = approvalFor(roomId, id);
    if (record.rule === 'room_release') throw inputError('发布审批已失效，请重新发送发布请求');
    const currentFingerprint = record.decision === 'expired' && record.tool.fileFingerprint !== undefined
      ? currentApprovalFingerprint(roomId, record) : undefined;
    return approvalBus.replay(id, { currentFingerprint }).record;
  }

  return { listApprovals, resolveApproval, replayApproval };
}
