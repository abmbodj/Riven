import { describe, expect, it } from 'vitest';

import {
  ensureUniqueJoinCode,
  extractGroupFileStoragePath,
  joinGroupAction,
  leaveGroupAction,
  removeGroupMemberAction,
  removeSharedDeckAction,
} from '../../supabase/functions/_shared/groupActionsCore.mjs';

describe('groupActionsCore', () => {
  it('retries join-code generation until it finds a unique code', async () => {
    const attempts = [];
    const codes = ['RIV-AAA', 'RIV-BBB'];

    const result = await ensureUniqueJoinCode({
      generateCode: () => codes.shift(),
      isCodeTaken: async (code) => {
        attempts.push(code);
        return code === 'RIV-AAA';
      },
    });

    expect(result).toBe('RIV-BBB');
    expect(attempts).toEqual(['RIV-AAA', 'RIV-BBB']);
  });

  it('reports the longest-standing member promoted when the sole admin leaves', async () => {
    const calls = [];
    const result = await leaveGroupAction({
      actorId: 7,
      groupId: 'group-1',
      leaveGroup: async (groupId, userId) => { calls.push([groupId, userId]); return { outcome: 'left', promoted_user_id: 12 }; },
    });
    expect(result).toEqual({ message: 'Left group successfully', promotedUserId: 12 });
    expect(calls).toEqual([['group-1', 7]]);
  });

  it('maps leave outcomes: last member deletes the group, non-member is 404', async () => {
    await expect(leaveGroupAction({ actorId: 7, groupId: 'g', leaveGroup: async () => ({ outcome: 'deleted_group', promoted_user_id: null }) }))
      .resolves.toEqual({ message: 'Group deleted as the last member left' });
    await expect(leaveGroupAction({ actorId: 7, groupId: 'g', leaveGroup: async () => ({ outcome: 'left', promoted_user_id: null }) }))
      .resolves.toEqual({ message: 'Left group successfully' });
    await expect(leaveGroupAction({ actorId: 7, groupId: 'g', leaveGroup: async () => ({ outcome: 'not_member' }) }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('maps join outcomes without raw database errors', async () => {
    const base = { actorId: 4, joinCode: ' riv-abc ', isActorBanned: async () => false };
    const codes = [];
    await expect(joinGroupAction({ ...base, joinByCode: async (code) => { codes.push(code); return { outcome: 'joined', group_id: 'g', group_name: 'Bio' }; } }))
      .resolves.toEqual({ message: 'Successfully joined group', group: { id: 'g', name: 'Bio' } });
    expect(codes).toEqual(['RIV-ABC']);
    await expect(joinGroupAction({ ...base, joinByCode: async () => ({ outcome: 'already_member', group_id: 'g', group_name: 'Bio' }) }))
      .rejects.toMatchObject({ status: 400, group: { id: 'g', name: 'Bio' } });
    await expect(joinGroupAction({ ...base, joinByCode: async () => ({ outcome: 'invalid_code', group_id: null, group_name: null }) }))
      .rejects.toMatchObject({ status: 404 });
    await expect(joinGroupAction({ ...base, isActorBanned: async () => true, joinByCode: async () => { throw new Error('not called'); } }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('maps remove outcomes and refuses self-removal before touching the database', async () => {
    const base = { actorId: 1, groupId: 'g', targetUserId: 2 };
    await expect(removeGroupMemberAction({ ...base, removeMember: async () => 'removed' })).resolves.toEqual({ message: 'User removed successfully' });
    await expect(removeGroupMemberAction({ ...base, removeMember: async () => 'not_admin' })).rejects.toMatchObject({ status: 403 });
    await expect(removeGroupMemberAction({ ...base, removeMember: async () => 'not_member' })).rejects.toMatchObject({ status: 404 });
    await expect(removeGroupMemberAction({ ...base, targetUserId: 1, removeMember: async () => { throw new Error('not called'); } })).rejects.toMatchObject({ status: 400 });
  });

  it('allows the original sharer to remove a shared deck without admin rights', async () => {
    const removedDecks = [];

    const result = await removeSharedDeckAction({
      actorId: 9,
      groupId: 'group-1',
      deckId: 44,
      loadMembership: async () => ({ role: 'member' }),
      loadSharedDeck: async () => ({ shared_by: 9 }),
      deleteSharedDeck: async (groupId, deckId) => {
        removedDecks.push({ groupId, deckId });
      },
    });

    expect(result).toEqual({ message: 'Deck removed from group' });
    expect(removedDecks).toEqual([{ groupId: 'group-1', deckId: 44 }]);
  });

  it('extracts storage paths from public group-file URLs', () => {
    expect(extractGroupFileStoragePath(
      'https://project.supabase.co/storage/v1/object/public/group-files/group-1/notes/file.pdf?download=1',
    )).toBe('group-1/notes/file.pdf');
    expect(extractGroupFileStoragePath('https://example.com/other-bucket/file.pdf')).toBeNull();
  });
});
