// Moderation: block a user from their profile, see them under Settings → Safety
// controls, unblock them. Exercises block_user / list_blocked_users / unblock_user
// through moderationApi (split out of authApi.js, RIV-025).
export const meta = {
  feature: 'moderation',
  covers: 'Profile -> Block User -> Settings Safety lists them -> Unblock',
};

export default async function ({ page, step, expect, signIn, sql }) {
  const [{ id: proId }] = await sql("select id from public.users where email = 'pro@riven.test'");
  const blocks = async () => (await sql(
    "select count(*)::int as n from public.user_blocks b join public.users u on u.id = b.blocker_id where u.email = 'student@riven.test'",
  ))[0].n;

  await step('sign in as the free student', () => signIn('student'));

  await step('block pat_pro from their profile', async () => {
    await page.goto(`/profile/${proId}`);
    await page.getByText('Block User', { exact: true }).filter({ visible: true }).first().click();
    await page.getByRole('button', { name: 'Block', exact: true }).filter({ visible: true }).last().click();
    await expect.poll(blocks, { timeout: 15_000 }).toBe(1);
  });

  await step('Settings → Safety controls lists the blocked user', async () => {
    await page.goto('/settings');
    await page.getByText('Safety controls', { exact: true }).filter({ visible: true }).first().click();
    await page.getByText(/Blocked users/i).filter({ visible: true }).first().click();
    await expect(page.getByText('pat_pro').filter({ visible: true }).first()).toBeVisible({ timeout: 15_000 });
    await page.waitForTimeout(800); // expand animation, so the screenshot shows the settled list
  });

  await step('unblock them', async () => {
    await page.getByRole('button', { name: /unblock/i }).filter({ visible: true }).first().click();
    await expect.poll(blocks, { timeout: 15_000 }).toBe(0);
  });
}
