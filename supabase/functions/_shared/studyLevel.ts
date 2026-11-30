// study_user_stats.level only ever goes up. XP is credited atomically by award_xp, but the
// level is written afterwards from the total that call saw, so two concurrent awards can
// finish out of order; a plain write would let the older (lower) level land last. Raise-only
// is safe because only the service role writes the table and 20261130150000 recomputed every
// level from xp_total once, so no forged high level is left to correct.
export const raiseStudyLevel = async (admin: any, userId: number | string, level: number) => {
  const { error } = await admin
    .from('study_user_stats')
    .update({ level })
    .eq('user_id', userId)
    .lt('level', level);
  if (error) throw error;
};
