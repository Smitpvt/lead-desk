import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('notes created before content backfill still have text after remaining migrations', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of ['001_init.sql', '002_notes.sql', '003_notes_content.sql']) {
    db.exec(readFileSync(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db.prepare("INSERT INTO leads (name, email, message) VALUES ('A', 'a@mail.example', 'Hi')").run().lastInsertRowid,
  );
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Old follow-up note');

  migrate(db);

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
      headers: { 'x-user-id': '1' },
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.notes.length, 1);
    assert.equal(body.notes[0].text, 'Old follow-up note');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('access rules scope leads, detail, and notes for admin, manager, and member', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
    addUser(t.db, { id: 3, role: 'member', team: 'sales' });
    addUser(t.db, { id: 4, role: 'member', team: 'sales' });
    addUser(t.db, { id: 5, role: 'manager', team: 'accounts' });

    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const salesUnassigned = Number(insertLead.run('Sales Unassigned', 'u@mail.example', 'Hi', 'sales', null).lastInsertRowid);
    const salesMine = Number(insertLead.run('Sales Mine', 'm@mail.example', 'Hi', 'sales', 3).lastInsertRowid);
    const salesOther = Number(insertLead.run('Sales Other', 'o@mail.example', 'Hi', 'sales', 4).lastInsertRowid);
    const accountsLead = Number(insertLead.run('Accounts Lead', 'a@mail.example', 'Hi', 'accounts', 5).lastInsertRowid);

    // List scoping
    const adminList = await t.request('/api/leads', { userId: 1 });
    assert.equal(adminList.status, 200);
    assert.equal(adminList.body.length, 4);

    const managerList = await t.request('/api/leads', { userId: 2 });
    assert.equal(managerList.status, 200);
    assert.deepEqual(managerList.body.map((l) => l.id).sort(), [salesUnassigned, salesMine, salesOther].sort());

    const memberList = await t.request('/api/leads', { userId: 3 });
    assert.equal(memberList.status, 200);
    assert.deepEqual(memberList.body.map((l) => l.id).sort(), [salesUnassigned, salesMine].sort());

    // Detail & note scoping: admin can access accounts lead
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 1 })).status, 200);
    assert.equal((await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 1, body: { text: 'Admin note' } })).status, 201);

    // Manager can access own team's lead, but gets 404 on accounts lead
    assert.equal((await t.request(`/api/leads/${salesOther}`, { userId: 2 })).status, 200);
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 2 })).status, 404);
    assert.equal((await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 2, body: { text: 'Nope' } })).status, 404);

    // Member can access own/unassigned sales leads, but gets 404 on other member's or accounts leads
    assert.equal((await t.request(`/api/leads/${salesMine}`, { userId: 3 })).status, 200);
    assert.equal((await t.request(`/api/leads/${salesUnassigned}`, { userId: 3 })).status, 200);
    assert.equal((await t.request(`/api/leads/${salesOther}`, { userId: 3 })).status, 404);
    assert.equal((await t.request(`/api/leads/${salesOther}/notes`, { method: 'POST', userId: 3, body: { text: 'Nope' } })).status, 404);
    assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 3 })).status, 404);
    assert.equal((await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 3, body: { text: 'Nope' } })).status, 404);
  } finally {
    await t.close();
  }
});

test('leadsToday is shared across two app instances using the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const app1 = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
  const app2 = createApp({ db, mailer: createMailer(db, { delayMs: 5 }) });
  const s1 = await new Promise((resolve) => {
    const s = app1.listen(0, () => resolve(s));
  });
  const s2 = await new Promise((resolve) => {
    const s = app2.listen(0, () => resolve(s));
  });
  try {
    const postRes = await fetch(`http://127.0.0.1:${s1.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'A', email: 'a@mail.example', message: 'Hi' }),
    });
    assert.equal(postRes.status, 201);

    const statsRes = await fetch(`http://127.0.0.1:${s2.address().port}/api/stats`);
    assert.equal(statsRes.status, 200);
    assert.deepEqual(await statsRes.json(), { leadsToday: 1 });
  } finally {
    await new Promise((r) => s1.close(r));
    await new Promise((r) => s2.close(r));
  }
});

test('leadsToday counts leads using the IST midnight boundary', async () => {
  const db = openDb(':memory:');
  migrate(db);
  // 2026-01-15T18:35:00.000Z is 2026-01-16 00:05:00 IST
  const clock = () => new Date('2026-01-15T18:35:00.000Z');
  const insertLead = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
  // 23:59:00 IST on Jan 15 (before IST midnight)
  insertLead.run('Before', 'b@mail.example', 'Hi', '2026-01-15T18:29:00.000Z');
  // 00:01:00 IST on Jan 16 (after IST midnight)
  insertLead.run('After', 'a@mail.example', 'Hi', '2026-01-15T18:31:00.000Z');

  const app = createApp({ db, mailer: createMailer(db, { delayMs: 5 }), clock });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/stats`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { leadsToday: 1 });
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('GET /api/leads query count does not grow with number of leads and returns owner_name and notes_count', async () => {
  const t = await startTestServer();
  try {
    addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
    const insertLead = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
    );
    const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

    const id1 = Number(insertLead.run('Lead 1', 'l1@mail.example', 'Hi', 'sales', 1).lastInsertRowid);
    insertNote.run(id1, 1, 'Note A', 'Note A');
    insertNote.run(id1, 1, 'Note B', 'Note B');
    insertLead.run('Lead 2', 'l2@mail.example', 'Hi', 'sales', null);

    let queryCount = 0;
    const origPrepare = t.db.prepare.bind(t.db);
    t.db.prepare = (...args) => {
      queryCount += 1;
      return origPrepare(...args);
    };

    queryCount = 0;
    const res2 = await t.request('/api/leads', { userId: 1 });
    const countFor2 = queryCount;
    assert.equal(res2.status, 200);
    assert.equal(res2.body.length, 2);

    const lead1 = res2.body.find((l) => l.id === id1);
    const lead2 = res2.body.find((l) => l.id !== id1);
    assert.equal(lead1.owner_name, 'User 1');
    assert.equal(lead1.notes_count, 2);
    assert.equal(lead2.owner_name, null);
    assert.equal(lead2.notes_count, 0);

    for (let i = 3; i <= 20; i++) {
      const id = Number(origPrepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)').run(`Lead ${i}`, `l${i}@mail.example`, 'Hi', 'sales', 1).lastInsertRowid);
      origPrepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(id, 1, 'Note', 'Note');
    }

    queryCount = 0;
    const res20 = await t.request('/api/leads', { userId: 1 });
    const countFor20 = queryCount;
    assert.equal(res20.status, 200);
    assert.equal(res20.body.length, 20);
    assert.equal(countFor20, countFor2);

    const indexes = origPrepare("PRAGMA index_list('notes')").all();
    assert.ok(indexes.length > 0, 'expected an index on notes');
  } finally {
    await t.close();
  }
});

test('digest includes leads just after IST midnight even when server runs in UTC', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { openDb, migrate } from './server/db.js';
    import { createMailer } from './server/lib/mailer.js';
    import { runDigest } from './server/lib/digest.js';

    const db = openDb(':memory:');
    migrate(db);
    const insert = db.prepare('INSERT INTO leads (name, email, message, created_at) VALUES (?, ?, ?, ?)');
    insert.run('Before Midnight', 'b@mail.example', 'Hi', '2026-01-14T18:29:00.000Z');
    insert.run('Just After Midnight', 'a@mail.example', 'Hi', '2026-01-14T18:31:00.000Z');
    insert.run('End Of Day', 'e@mail.example', 'Hi', '2026-01-15T18:29:00.000Z');
    insert.run('Next Day', 'n@mail.example', 'Hi', '2026-01-15T18:31:00.000Z');

    const res = await runDigest(db, createMailer(db, { delayMs: 1 }), new Date('2026-01-16T03:30:00.000Z'));
    assert.equal(res.date, '2026-01-15');
    assert.deepEqual(res.leads.map((l) => l.name), ['Just After Midnight', 'End Of Day']);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('simultaneous POST /api/leads with same submission_id creates one lead and one email, while null submission_id creates separate leads', async () => {
  const t = await startTestServer();
  try {
    const payload = { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-123' };
    const [r1, r2] = await Promise.all([
      t.request('/api/leads', { method: 'POST', body: payload }),
      t.request('/api/leads', { method: 'POST', body: payload }),
    ]);
    assert.ok([200, 201].includes(r1.status));
    assert.ok([200, 201].includes(r2.status));
    assert.equal(r1.body.id, r2.body.id);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

    const noSub1 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'B', email: 'b@mail.example', message: 'Hi' },
    });
    const noSub2 = await t.request('/api/leads', {
      method: 'POST',
      body: { name: 'C', email: 'c@mail.example', message: 'Hi' },
    });
    assert.equal(noSub1.status, 201);
    assert.equal(noSub2.status, 201);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
    assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 3);
  } finally {
    await t.close();
  }
});

test('migration 006 merges duplicate leads, keeps oldest, preserves owner and notes, and adds unique index', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  for (const file of [
    '001_init.sql',
    '002_notes.sql',
    '003_notes_content.sql',
    '004_backfill_notes_content.sql',
    '005_notes_lead_id_index.sql',
  ]) {
    db.exec(readFileSync(new URL(`../server/migrations/${file}`, import.meta.url), 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  addUser(db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const oldestId = Number(insertLead.run('A', 'a@mail.example', 'Hi', null, 'dup-1', '2026-01-01T10:00:00.000Z').lastInsertRowid);
  const dupId = Number(insertLead.run('A', 'a@mail.example', 'Hi', 2, 'dup-1', '2026-01-01T10:05:00.000Z').lastInsertRowid);
  insertLead.run('NoSub1', 'n1@mail.example', 'Hi', null, null, '2026-01-01T10:10:00.000Z');
  insertLead.run('NoSub2', 'n2@mail.example', 'Hi', null, null, '2026-01-01T10:11:00.000Z');

  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    dupId,
    1,
    'Note on dup',
    'Note on dup',
  );

  migrate(db);

  const dupRows = db.prepare("SELECT * FROM leads WHERE submission_id = 'dup-1'").all();
  assert.equal(dupRows.length, 1);
  assert.equal(dupRows[0].id, oldestId);
  assert.equal(dupRows[0].owner_id, 2);

  const notes = db.prepare('SELECT lead_id FROM notes').all();
  assert.equal(notes.length, 1);
  assert.equal(notes[0].lead_id, oldestId);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 3);
  assert.throws(
    () => insertLead.run('A', 'a@mail.example', 'Hi', null, 'dup-1', '2026-01-01T10:20:00.000Z'),
    /UNIQUE constraint failed/,
  );
});
