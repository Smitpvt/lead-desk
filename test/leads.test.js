import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
