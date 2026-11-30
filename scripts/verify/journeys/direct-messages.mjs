// Direct messages through the real UI (client/src/api/messagesApi.ts): the conversation list
// (list_dm_conversations), opening a thread (messages query + mark delivered/read RPCs) and
// sending a reply (messages insert with client_message_id).
export const meta = {
  feature: 'messages',
  covers: 'Conversation list shows a received message; opening the thread marks it read; a reply is stored with the sender and a client message id',
  doc: 'docs/features/README.md',
};

export default async function ({ page, step, expect, signIn, sql }) {
  const [{ id: studentId }] = await sql("select id from public.users where email = 'student@riven.test'");
  const [{ id: proId }] = await sql("select id from public.users where email = 'pro@riven.test'");

  await step('the student has sent the pro a message', async () => {
    await sql("insert into public.messages (sender_id, receiver_id, content, message_type, is_read) values ($1, $2, 'Hey, want to cram for the bio exam?', 'text', 0)", [studentId, proId]);
  });

  await step('the pro sees the conversation in the list', async () => {
    await signIn('pro');
    await page.goto('/messages');
    await expect(page.getByText('Hey, want to cram for the bio exam?').filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
  });

  await step('opening the thread marks the message read', async () => {
    await page.goto(`/messages/${studentId}`);
    await expect(page.getByRole('textbox', { name: 'Message input' }).filter({ visible: true }).first()).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await sql('select is_read from public.messages where sender_id = $1 and receiver_id = $2', [studentId, proId]))[0].is_read, { timeout: 15_000 }).toBe(1);
  });

  await step('a reply is stored from the pro with a client message id', async () => {
    const box = page.getByRole('textbox', { name: 'Message input' }).filter({ visible: true }).first();
    await box.fill('Yes! 7pm in the library?');
    await page.getByRole('button', { name: 'Send message' }).filter({ visible: true }).first().click();
    await expect.poll(async () => (await sql("select count(*)::int as n from public.messages where sender_id = $1 and receiver_id = $2 and content = 'Yes! 7pm in the library?' and client_message_id is not null", [proId, studentId]))[0].n, { timeout: 15_000 }).toBe(1);
    await expect(page.getByText('Yes! 7pm in the library?').filter({ visible: true }).first()).toBeVisible();
  });
}
