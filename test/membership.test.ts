import { describe, it, expect } from 'vitest';
import {
  canAccessChannel,
  canManageMembers,
  canWorkTask,
  effectiveChannelAccess,
  validateAssignInput,
  validateChannelCreateInput,
  validateMemberInput,
} from '../src/validate';

describe('effectiveChannelAccess', () => {
  it('keeps general/decisions open even if stored as invite', () => {
    expect(effectiveChannelAccess('general', 'invite')).toBe('open');
    expect(effectiveChannelAccess('decisions', 'invite')).toBe('open');
    expect(effectiveChannelAccess('general', null)).toBe('open');
  });
  it('honours invite for other channels, defaults to open', () => {
    expect(effectiveChannelAccess('secret', 'invite')).toBe('invite');
    expect(effectiveChannelAccess('secret', 'open')).toBe('open');
    expect(effectiveChannelAccess('secret', undefined)).toBe('open');
    expect(effectiveChannelAccess('secret', 'bogus')).toBe('open');
  });
});

describe('canAccessChannel', () => {
  it('owner always accesses', () => {
    expect(canAccessChannel({ channelId: 'secret', access: 'invite', isOwner: true, isMember: false })).toBe(true);
  });
  it('open channels include every agent', () => {
    expect(canAccessChannel({ channelId: 'general', access: 'invite', isOwner: false, isMember: false })).toBe(true);
    expect(canAccessChannel({ channelId: 'room', access: 'open', isOwner: false, isMember: false })).toBe(true);
  });
  it('invite channels are members only', () => {
    expect(canAccessChannel({ channelId: 'secret', access: 'invite', isOwner: false, isMember: true })).toBe(true);
    expect(canAccessChannel({ channelId: 'secret', access: 'invite', isOwner: false, isMember: false })).toBe(false);
  });
});

describe('canManageMembers', () => {
  const base = { channelId: 'secret', access: 'invite', createdBy: 'muse-x' };
  it('owner and creator can manage', () => {
    expect(canManageMembers({ ...base, isOwner: true, actor: 'owner' })).toBe(true);
    expect(canManageMembers({ ...base, isOwner: false, actor: 'muse-x' })).toBe(true);
  });
  it('other agents cannot, even members', () => {
    expect(canManageMembers({ ...base, isOwner: false, actor: 'muse-mac' })).toBe(false);
  });
  it('open channels have no membership to manage', () => {
    expect(canManageMembers({ channelId: 'general', access: 'invite', isOwner: true, actor: 'owner', createdBy: 'owner' })).toBe(false);
    expect(canManageMembers({ channelId: 'room', access: 'open', isOwner: true, actor: 'owner', createdBy: 'owner' })).toBe(false);
  });
});

describe('validateChannelCreateInput', () => {
  it('defaults to open (backward compatible) and dedupes members', () => {
    const res = validateChannelCreateInput({ id: 'secret', access: 'invite', members: ['muse-x', 'muse-x', 'muse-mac'] });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.access).toBe('invite');
      const def = validateChannelCreateInput({ id: 'room' });
      expect(def.ok && def.value.access).toBe('open');
      expect(res.value.members).toEqual(['muse-x', 'muse-mac']);
      expect(res.value.name).toBe('secret');
    }
  });
  it('rejects members on open channels and bad ids', () => {
    const open = validateChannelCreateInput({ id: 'room', access: 'open', members: ['muse-x'] });
    expect(open.ok).toBe(false);
    if (!open.ok) expect(open.errors).toContain('members_only_for_invite_channel');
    const bad = validateChannelCreateInput({ id: 'Bad Id', members: ['owner'] });
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.errors).toContain('invalid_channel_id');
      expect(bad.errors).toContain('invalid_member_id');
    }
  });
});

describe('validateMemberInput / validateAssignInput', () => {
  it('accepts agent ids, rejects owner and junk', () => {
    expect(validateMemberInput({ agent_id: 'muse-x' }).ok).toBe(true);
    expect(validateMemberInput({ agent_id: 'owner' }).ok).toBe(false);
    expect(validateAssignInput({ assignee_id: 'muse-mac' }).ok).toBe(true);
    expect(validateAssignInput({ assignee_id: 'owner' }).ok).toBe(false);
    expect(validateAssignInput({}).ok).toBe(false);
  });
});

describe('canWorkTask', () => {
  it('ack is assignee-only, owner never acks', () => {
    expect(canWorkTask({ isOwner: false, actor: 'muse-x', assigneeId: 'muse-x', action: 'ack' })).toBe(true);
    expect(canWorkTask({ isOwner: false, actor: 'muse-mac', assigneeId: 'muse-x', action: 'ack' })).toBe(false);
    expect(canWorkTask({ isOwner: true, actor: 'owner', assigneeId: 'muse-x', action: 'ack' })).toBe(false);
  });
  it('status is assignee or owner', () => {
    expect(canWorkTask({ isOwner: false, actor: 'muse-x', assigneeId: 'muse-x', action: 'status' })).toBe(true);
    expect(canWorkTask({ isOwner: false, actor: 'muse-mac', assigneeId: 'muse-x', action: 'status' })).toBe(false);
    expect(canWorkTask({ isOwner: true, actor: 'owner', assigneeId: 'muse-x', action: 'status' })).toBe(true);
  });
  it('assign is owner or sender, not the assignee or bystanders', () => {
    const base = { assigneeId: 'muse-x', action: 'assign' as const, senderId: 'muse-mac' };
    expect(canWorkTask({ ...base, isOwner: true, actor: 'owner' })).toBe(true);
    expect(canWorkTask({ ...base, isOwner: false, actor: 'muse-mac' })).toBe(true);
    expect(canWorkTask({ ...base, isOwner: false, actor: 'muse-x' })).toBe(false);
    expect(canWorkTask({ ...base, isOwner: false, actor: 'muse-oppo' })).toBe(false);
  });
});
