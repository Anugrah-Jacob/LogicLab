import { test, eq, ok, summary, chromium } from './harness.mjs';
import { startApp } from './app-server.mjs';

const app = await startApp();
const call = (path, method = 'GET', body, cookie) =>
  fetch(app.url + 'api' + path, {
    method,
    headers: {
      ...(cookie ? { cookie } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
const user = await call('/auth/signup', 'POST', {
  name: 'Trash Tester',
  email: 'trash' + Date.now() + '@example.com',
  password: 'correct horse 9'
});
const cookie = user.headers.getSetCookie()[0].split(';')[0];
const put = (id) =>
  call(
    '/projects/' + id,
    'PUT',
    {
      name: 'Project ' + id,
      type: 'Combinational',
      count: 1,
      created: Date.now(),
      updated: Date.now(),
      doc: { nodes: [{ id: 1 }], wires: [] }
    },
    cookie
  );

await test('projects can be restored from Trash or permanently deleted', async () => {
  eq(user.status, 200);
  eq((await put('trash01')).status, 200);
  eq((await call('/collab/share', 'POST', { action: 'create', pid: 'trash01' }, cookie)).status, 200);
  eq((await call('/projects/trash01', 'DELETE', undefined, cookie)).status, 200);
  const trash = await (await call('/projects/trash', 'GET', undefined, cookie)).json();
  eq(
    trash.projects.map((project) => [project.id, project.name]),
    [['trash01', 'Project trash01']]
  );
  eq((await call('/projects/trash01', 'GET', undefined, cookie)).status, 404);
  eq((await put('trash01')).status, 410, 'sync cannot silently restore a trashed project');
  eq(
    (await (await call('/collab/share?pid=trash01', 'GET', undefined, cookie)).json()).share,
    null,
    'moving to Trash revokes collaboration links'
  );
  const ownerId = (await (await call('/me', 'GET', undefined, cookie)).json()).user.id;
  ok(
    (
      await app.env.DB.prepare('SELECT COUNT(*) AS n FROM history WHERE uid=? AND pid=?')
        .bind(ownerId, 'trash01')
        .first()
    ).n > 0,
    'history remains available for a restored project'
  );

  eq((await call('/projects/trash01/restore', 'POST', {}, cookie)).status, 200);
  const restored = await call('/projects/trash01', 'GET', undefined, cookie);
  eq(restored.status, 200);
  eq((await restored.json()).doc.nodes, [{ id: 1 }]);

  eq((await call('/projects/trash01', 'DELETE', undefined, cookie)).status, 200);
  eq((await call('/projects/trash01/permanent', 'DELETE', undefined, cookie)).status, 200);
  eq((await call('/projects/trash', 'GET', undefined, cookie)).status, 200);
  eq(
    (
      await app.env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE uid=? AND id=?')
        .bind(ownerId, 'trash01')
        .first()
    ).n,
    0
  );
  eq(
    (
      await app.env.DB.prepare('SELECT COUNT(*) AS n FROM history WHERE uid=? AND pid=?')
        .bind(ownerId, 'trash01')
        .first()
    ).n,
    0
  );
  ok((await call('/projects/trash01/restore', 'POST', {}, cookie)).status === 404);
});

await test('Trash automatically purges projects after 30 days', async () => {
  eq((await put('expired1')).status, 200);
  eq((await call('/projects/expired1', 'DELETE', undefined, cookie)).status, 200);
  await app.env.DB.prepare('UPDATE projects SET deleted_at=? WHERE id=?')
    .bind(Date.now() - 30 * 24 * 60 * 60 * 1000 - 1, 'expired1')
    .run();
  const list = await (await call('/projects/trash', 'GET', undefined, cookie)).json();
  ok(!list.projects.some((project) => project.id === 'expired1'));
  const owner = (await (await call('/me', 'GET', undefined, cookie)).json()).user;
  eq(
    (
      await app.env.DB.prepare('SELECT COUNT(*) AS n FROM projects WHERE uid=? AND id=?')
        .bind(owner.id, 'expired1')
        .first()
    ).n,
    0
  );
});

await test('Trash page offers restore and permanent-delete actions', async () => {
  eq((await put('uires01')).status, 200);
  eq((await call('/projects/uires01', 'DELETE', undefined, cookie)).status, 200);

  const browser = await chromium.launch();
  const context = await browser.newContext();
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name, value, url: app.url }]);
  const page = await context.newPage();
  try {
    await page.goto(app.url);
    await page.waitForFunction(
      () => window.LogicLab && document.querySelector('#av')?.textContent.trim() !== 'Sign in'
    );
    await page.click('#wl [data-s="wtrash"]');
    await page.waitForSelector('#trash-list [data-trash-restore="uires01"]');
    await page.click('#trash-list [data-trash-restore="uires01"]');
    await page.waitForSelector('#rl [data-id="uires01"]');

    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#rl [data-id="uires01"] [data-del="uires01"]');
    await page.waitForFunction(async () => {
      const { projects } = await (await fetch('/api/projects/trash')).json();
      return projects.some((project) => project.id === 'uires01');
    });
    await page.click('#wl [data-s="wtrash"]');
    await page.waitForSelector('#trash-list [data-trash-delete="uires01"]');
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#trash-list [data-trash-delete="uires01"]');
    await page.waitForSelector('#trash-list [data-trash-delete="uires01"]', { state: 'detached' });
    eq((await call('/projects/uires01', 'GET', undefined, cookie)).status, 404);
  } finally {
    await browser.close();
  }
});

await test('device-only projects also move to Trash and can be restored without signing in', async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  try {
    await page.goto(app.url);
    await page.waitForFunction(() => window.LogicLab);
    await page.evaluate(() => {
      localStorage.setItem(
        'gf:guest:p:local1',
        JSON.stringify({ name: 'Local Circuit', nodes: [], wires: [], notes: [], groups: [], layers: [] })
      );
      localStorage.setItem(
        'gf:guest:idx',
        JSON.stringify([
          {
            id: 'local1',
            name: 'Local Circuit',
            type: 'Combinational',
            count: 0,
            created: Date.now(),
            updated: Date.now()
          }
        ])
      );
    });
    await page.reload();
    await page.click('#wl [data-s="wrc"]');
    await page.waitForSelector('#rl [data-id="local1"]');
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#rl [data-id="local1"] [data-del="local1"]');
    await page.click('#wl [data-s="wtrash"]');
    await page.waitForSelector('#trash-list [data-trash-source="device"][data-trash-restore="local1"]');
    await page.click('#trash-list [data-trash-source="device"][data-trash-restore="local1"]');
    await page.waitForSelector('#rl [data-id="local1"]');
  } finally {
    await browser.close();
  }
});

app.close();
summary();
