// Who sees and keeps what in a shared project: two reporters, each in their own app, share one
// through a file both can reach.

import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  addContact, answerFileDialog, createProject, createVault, expect, openContact, projectInSidebar,
  restart, test, unlock, type Sourcerer,
} from './sourcerer';

const PROJECT = 'Harbour Desk';

/** Syncs the shared project, leaving it on screen. */
async function sync({ page }: Sourcerer): Promise<void> {
  await page.keyboard.press('Escape');
  await projectInSidebar(page, PROJECT).click();
  await page.getByRole('button', { name: '↻ Sync' }).click();
  await expect(page.getByRole('button', { name: '↻ Sync' })).toBeEnabled({ timeout: 30_000 });
  await expect(page.locator('.sync-error-banner')).toHaveCount(0);
}

/** Alex creates the shared project; returns the link and file Sam needs to join it. */
async function createShared({ app, page }: Sourcerer, home: string): Promise<{ link: string; file: string }> {
  const file = join(home, 'Shared Folder', 'harbour-desk.sourcerer');
  mkdirSync(dirname(file));
  await answerFileDialog(app, 'save', file);
  await page.locator('.sidebar').getByRole('button', { name: 'New project' }).click();
  await page.fill('#proj-name', PROJECT);
  const modal = page.locator('.modal-card');
  await modal.getByText('Shared project').click();
  await modal.getByRole('button', { name: 'Create project' }).click();
  const link = await page.locator('.setup-payload-text').inputValue();
  await page.getByRole('button', { name: 'Done' }).click();
  return { link, file };
}

async function joinShared({ app, page }: Sourcerer, { link, file }: { link: string; file: string }): Promise<void> {
  await page.locator('.sidebar-join-project').click();
  const modal = page.locator('.modal-card');
  await modal.locator('#join-payload').fill(link);
  await answerFileDialog(app, 'open', file);
  await modal.getByRole('button', { name: 'Locate shared file…' }).click();
  await modal.getByRole('button', { name: 'Join project' }).click();
  await expect(modal).toBeHidden({ timeout: 30_000 });
}

async function writeNotes({ page }: Sourcerer, text: string): Promise<void> {
  await page.getByRole('button', { name: 'Add notes…' }).click();
  await page.getByRole('textbox', { name: 'Notes', exact: true }).fill(text);
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('.detail-notes')).toHaveText(text);
}

/** The open contact's section in the Project tab for the shared project, by its heading. */
async function sharedSection({ page }: Sourcerer, heading: string) {
  const panel = page.locator('.detail-panel');
  await panel.locator('.detail-tab', { hasText: 'Project' }).click();
  return panel.locator('.detail-section').filter({ has: page.locator('.detail-section-label', { hasText: heading }) });
}

test('shared notes and tags reach the other reporter, who can change them', async ({ launch, home, newHome }) => {
  const alex = await launch();
  await createVault(alex.page);
  await unlock(alex.page);
  const invitation = await createShared(alex, home);
  await addContact(alex.page, 'Cordelia Fenwick', { projects: [PROJECT] });
  let notes = await sharedSection(alex, 'Shared notes');
  await expect(notes).toContainText(`Everyone on ${PROJECT} sees these.`);
  await notes.getByRole('button', { name: 'Add shared notes…' }).click();
  await notes.getByRole('textbox', { name: 'Shared notes' }).fill('Prefers a call after five.');
  await notes.getByRole('button', { name: 'Save' }).click();
  await expect(notes.locator('.detail-notes')).toHaveText('Prefers a call after five.');
  let tags = await sharedSection(alex, 'Shared tags');
  await tags.getByRole('textbox', { name: 'Shared tags' }).fill('ferry');
  await tags.getByRole('textbox', { name: 'Shared tags' }).press('Enter');
  await expect(tags.locator('.tags-chip')).toHaveText(['ferry×']);
  await sync(alex);

  let sam = await launch(newHome());
  await createVault(sam.page, { first: 'Sam', last: 'Okoye', email: 'sam.okoye@newsroom.ca' });
  await unlock(sam.page);
  await joinShared(sam, invitation);
  await openContact(sam.page, 'Cordelia Fenwick');
  notes = await sharedSection(sam, 'Shared notes');
  await expect(notes.locator('.detail-notes')).toHaveText('Prefers a call after five.');
  await expect(notes).toContainText('Last edited by Alex Morgan');

  await notes.getByRole('button', { name: 'Edit shared notes' }).click();
  await notes.getByRole('textbox', { name: 'Shared notes' }).fill('Prefers email.');
  await notes.getByRole('button', { name: 'Save' }).click();
  tags = await sharedSection(sam, 'Shared tags');
  await tags.getByRole('button', { name: 'Remove tag ferry' }).click();
  await expect(tags.locator('.tags-chip')).toHaveCount(0);
  sam = await restart(sam, launch);
  await sync(sam);

  await sync(alex);
  await openContact(alex.page, 'Cordelia Fenwick');
  notes = await sharedSection(alex, 'Shared notes');
  await expect(notes.locator('.detail-notes')).toHaveText('Prefers email.');
  await expect(notes).toContainText('Last edited by Sam Okoye');
  await expect((await sharedSection(alex, 'Shared tags')).locator('.tags-chip')).toHaveCount(0);
  // Sam's and Alex's own notes are separate from these.
  await alex.page.locator('.detail-tab', { hasText: 'Global' }).click();
  await expect(alex.page.getByRole('button', { name: 'Add notes…' })).toBeVisible();
});

test("notes and tags stay private, and a collaborator's deletion only reaches the shared project", async ({ launch, home, newHome }) => {
  const alex = await launch();
  await createVault(alex.page);
  await unlock(alex.page);
  const invitation = await createShared(alex, home);
  await addContact(alex.page, 'Cordelia Fenwick', { projects: [PROJECT], email: 'cordelia@example.com' });
  await writeNotes(alex, 'Only for Alex.');
  await alex.page.locator('.tags-input').fill('only-alex');
  await alex.page.locator('.tags-input').press('Enter');
  await expect(alex.page.locator('.tags-chip', { hasText: 'only-alex' })).toBeVisible();
  await sync(alex);

  // Sam gets the contact and its details, but not Alex's notes or tags.
  const sam = await launch(newHome());
  await createVault(sam.page, { first: 'Sam', last: 'Okoye', email: 'sam.okoye@newsroom.ca' });
  await unlock(sam.page);
  await createProject(sam.page, 'Ferry Fares');
  await joinShared(sam, invitation);
  let panel = await openContact(sam.page, 'Cordelia Fenwick');
  await expect(panel.getByText('cordelia@example.com')).toBeVisible();
  await expect(panel.locator('.detail-notes')).toHaveCount(0);
  await expect(panel.locator('.tags-chip')).toHaveCount(0);

  // Sam also uses the contact in a project of their own.
  await writeNotes(sam, 'Only for Sam.');
  await panel.locator('.detail-project-select').selectOption({ label: 'Ferry Fares' });
  await panel.locator('.detail-add-project').getByRole('button', { name: 'Add' }).click();
  await expect(panel.locator('.detail-project-name', { hasText: 'Ferry Fares' })).toBeVisible();

  panel = await openContact(alex.page, 'Cordelia Fenwick');
  await panel.getByRole('button', { name: 'Delete contact' }).click();
  await expect(panel.getByText('Collaborators on shared projects keep their own record of them.')).toBeVisible();
  await panel.getByRole('button', { name: 'Yes, delete' }).click();
  await expect(panel).toBeHidden();
  await sync(alex);

  await sync(sam);
  await expect(sam.page.locator('tr', { hasText: 'Cordelia Fenwick' })).toHaveCount(0);
  await projectInSidebar(sam.page, 'Ferry Fares').click();
  await expect(sam.page.locator('tr', { hasText: 'Cordelia Fenwick' })).toBeVisible();
  panel = await openContact(sam.page, 'Cordelia Fenwick');
  await expect(panel.locator('.detail-notes')).toHaveText('Only for Sam.');
  await expect(panel.locator('.detail-project-name')).toHaveText(['Ferry Fares']);
});
