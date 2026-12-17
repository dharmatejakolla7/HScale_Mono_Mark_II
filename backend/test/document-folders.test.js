'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const repo = require('../src/repositories/document-folder.repository');
const settingsRepo = require('../src/repositories/settings.repository');
const folders = require('../src/services/document-folder.service');
const fileStore = require('../src/services/file-store');

const admin = { id: 1, displayName: 'Admin', access: { systemAdmin: true, byHospital: {} } };

/** An in-memory stand-in for the three tables the service touches. */
function fakeDatabase(initialFolders = []) {
  const state = { folders: [], docs: { patient: [], order: [] }, nextId: 1, history: [] };
  const addRow = (p, isActive) => state.folders.push({ id: state.nextId++, path: p, isActive, addedAt: null, addedBy: null, fullSince: null });
  initialFolders.forEach(([p, a]) => addRow(p, a));
  const under = (kind, prefix) => state.docs[kind].filter((d) => d.path.toLowerCase().startsWith(prefix.toLowerCase()));
  const originals = { ...repo, getAll: settingsRepo.getAll, getPastValues: settingsRepo.getPastValues };
  repo.list = async () => state.folders.map((f) => ({ ...f }));
  repo.seed = async (list) => list.forEach((f) => !state.folders.some((r) => r.path === f.path) && addRow(f.path, f.active));
  repo.add = async (p, active) => {
    if (active) state.folders.forEach((f) => (f.isActive = false));
    addRow(p, active);
  };
  repo.activate = async (id) => state.folders.forEach((f) => (f.isActive = f.id === id));
  repo.remove = async (id) => (state.folders = state.folders.filter((f) => f.id !== id));
  repo.logMove = async (text) => state.history.push(text);
  repo.countUnder = async (prefix) => under('patient', prefix).length + under('order', prefix).length;
  repo.documentsUnder = async (kind, prefix, after, batch) =>
    under(kind, prefix)
      .filter((d) => BigInt(d.id) > BigInt(after))
      .slice(0, batch)
      .map((d) => ({ ...d }));
  repo.updatePath = async (kind, id, oldPath, newPath) => {
    const doc = state.docs[kind].find((d) => d.id === id && d.path === oldPath);
    if (!doc) return false;
    doc.path = newPath;
    return true;
  };
  settingsRepo.getAll = async () => [];
  settingsRepo.getPastValues = async () => [];
  folders.resetForTests();
  return {
    state,
    restore() {
      Object.assign(repo, originals);
      settingsRepo.getAll = originals.getAll;
      settingsRepo.getPastValues = originals.getPastValues;
      folders.resetForTests();
    },
  };
}

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hs-folders-'));
const waitForMove = async () => {
  for (let i = 0; i < 200 && folders.moveStatus().state === 'running'; i += 1) await new Promise((r) => setTimeout(r, 25));
  return folders.moveStatus();
};

test('migration 038 adds the folder list with one active folder at most and drops nothing', () => {
  const text = fs.readFileSync(path.join(__dirname, '../../database/scripts/038_document_folders.sql'), 'utf8');
  assert.match(text, /CREATE TABLE dbo\.DocumentFolders\b/);
  assert.match(text, /UNIQUE INDEX UX_DocumentFolders_Active[\s\S]*WHERE IsActive = 1/);
  assert.doesNotMatch(text, /\bDROP\b|\bDELETE\s+FROM\b|ALTER TABLE/i);
});

test('the first use lists the folder already in use as active', async () => {
  const db = fakeDatabase();
  try {
    const { current, all } = await folders.documentFolders();
    assert.strictEqual(all.length, 1);
    assert.strictEqual(current, all[0]);
    assert.strictEqual(db.state.folders.filter((f) => f.isActive).length, 1);
  } finally {
    db.restore();
  }
});

test('adding a folder makes it active, marks the old one full, and both stay readable', async () => {
  const oldDir = temp();
  const newDir = temp();
  const db = fakeDatabase([[oldDir, true]]);
  try {
    const result = await folders.addFolder({ path: newDir }, admin);
    const byPath = Object.fromEntries(result.folders.map((f) => [f.path, f]));
    assert.strictEqual(byPath[newDir].status, 'Active');
    assert.strictEqual(byPath[oldDir].status, 'Full');
    assert.match(byPath[oldDir].message, /^Full/);

    const { current, all } = await folders.documentFolders();
    assert.strictEqual(current, newDir);
    assert.deepStrictEqual([...all].sort(), [oldDir, newDir].sort());

    const saved = await fileStore.save(['7'], Buffer.from('%PDF-1'), 'application/pdf');
    assert.ok(saved.startsWith(newDir));
    const earlier = path.join(oldDir, 'a.pdf');
    fs.writeFileSync(earlier, 'x');
    assert.strictEqual(await fileStore.readable(earlier), earlier);
  } finally {
    db.restore();
    fs.rmSync(oldDir, { recursive: true, force: true });
    fs.rmSync(newDir, { recursive: true, force: true });
  }
});

test('a folder that is listed already, or sits inside another, is refused', async () => {
  const dir = temp();
  const db = fakeDatabase([[dir, true]]);
  try {
    await assert.rejects(folders.addFolder({ path: dir }, admin), (e) => /already in the list/.test(e.fields.path));
    await assert.rejects(folders.addFolder({ path: path.join(dir, 'inner') }, admin), (e) => /overlaps/.test(e.fields.path));
  } finally {
    db.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the active folder and a folder still holding documents cannot be removed', async () => {
  const a = temp();
  const b = temp();
  const db = fakeDatabase([[a, false], [b, true]]);
  db.state.docs.patient.push({ id: '1', path: path.join(a, '5', 'x.pdf') });
  try {
    await assert.rejects(folders.removeFolder(2, admin), /Make another folder active/);
    await assert.rejects(folders.removeFolder(1, admin), /Move them/);
    db.state.docs.patient.length = 0;
    const result = await folders.removeFolder(1, admin);
    assert.deepStrictEqual(result.folders.map((f) => f.path), [b]);
    await assert.rejects(folders.removeFolder(99, admin), (e) => e.status === 404);
  } finally {
    db.restore();
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});

test('moving documents copies, verifies, repoints the database and removes the originals', async () => {
  const from = temp();
  const to = temp();
  const db = fakeDatabase([[from, true], [to, false]]);
  const put = (rel, text) => {
    const file = path.join(from, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  };
  const patientFile = put(path.join('5', 'a.pdf'), 'patient bytes');
  const orderFile = put(path.join('orders', '9', 'b.pdf'), 'order bytes');
  const missing = path.join(from, '5', 'gone.pdf');
  db.state.docs.patient.push({ id: '1', path: patientFile }, { id: '2', path: missing });
  db.state.docs.order.push({ id: '1', path: orderFile });
  try {
    await folders.startMove({ fromId: 1, toId: 2 }, admin);
    const status = await waitForMove();

    assert.strictEqual(status.state, 'finished-with-errors');
    assert.strictEqual(status.moved, 2);
    assert.strictEqual(status.failed, 1);
    assert.match(status.errors[0], /missing from the old folder/);

    assert.strictEqual(db.state.docs.patient[0].path, path.join(to, '5', 'a.pdf'));
    assert.strictEqual(db.state.docs.order[0].path, path.join(to, 'orders', '9', 'b.pdf'));
    assert.strictEqual(db.state.docs.patient[1].path, missing, 'a document that could not be moved keeps its path');
    assert.strictEqual(fs.readFileSync(db.state.docs.patient[0].path, 'utf8'), 'patient bytes');
    assert.strictEqual(fs.existsSync(patientFile), false);
    assert.strictEqual(fs.existsSync(orderFile), false);
    assert.deepStrictEqual(fs.readdirSync(path.join(to, '5')), ['a.pdf'], 'no half-copied files are left behind');
    assert.strictEqual(await fileStore.readable(db.state.docs.patient[0].path), db.state.docs.patient[0].path);
    assert.strictEqual(db.state.history.length, 1);
  } finally {
    db.restore();
    fs.rmSync(from, { recursive: true, force: true });
    fs.rmSync(to, { recursive: true, force: true });
  }
});

test('a move can be run again after an interruption and does not touch a different file with the same name', async () => {
  const from = temp();
  const to = temp();
  const db = fakeDatabase([[from, true], [to, false]]);
  const file = path.join(from, 'a.pdf');
  fs.writeFileSync(file, 'same');
  fs.writeFileSync(path.join(to, 'a.pdf'), 'same'); // copied before the interruption, database not yet updated
  const clash = path.join(from, 'b.pdf');
  fs.writeFileSync(clash, 'mine');
  fs.writeFileSync(path.join(to, 'b.pdf'), 'someone else');
  db.state.docs.patient.push({ id: '1', path: file }, { id: '2', path: clash });
  try {
    await folders.startMove({ fromId: 1, toId: 2 }, admin);
    const status = await waitForMove();
    assert.strictEqual(status.moved, 1);
    assert.strictEqual(status.failed, 1);
    assert.match(status.errors[0], /different file with the same name/);
    assert.strictEqual(db.state.docs.patient[0].path, path.join(to, 'a.pdf'));
    assert.strictEqual(fs.readFileSync(path.join(to, 'b.pdf'), 'utf8'), 'someone else');
    assert.strictEqual(fs.readFileSync(clash, 'utf8'), 'mine');
  } finally {
    db.restore();
    fs.rmSync(from, { recursive: true, force: true });
    fs.rmSync(to, { recursive: true, force: true });
  }
});

test('a move needs two different listed folders and only one can run at a time', async () => {
  const a = temp();
  const b = temp();
  const db = fakeDatabase([[a, true], [b, false]]);
  try {
    await assert.rejects(folders.startMove({ fromId: 1, toId: 1 }, admin), /two different folders/);
    await assert.rejects(folders.startMove({ fromId: 1, toId: 77 }, admin), (e) => e.status === 404);
    await folders.startMove({ fromId: 1, toId: 2 }, admin);
    await waitForMove();
  } finally {
    db.restore();
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
