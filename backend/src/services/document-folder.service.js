'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const repo = require('../repositories/document-folder.repository');
const settingsRepo = require('../repositories/settings.repository');
const logger = require('../utils/logger');
const { ValidationError, HttpError } = require('../utils/http-errors');

const MAX_PATH = 240;
const MAX_STORED_PATH = 400; // DocumentPath column size
const BATCH = 200;
const MAX_REPORTED_ERRORS = 10;
// Characters Windows does not allow in a folder name (the drive colon is checked separately).
const BAD_PATH_CHARS = /[<>"|?*\u0000-\u001f]/;
const LEGACY_SETTING_KEY = 'documentsFolder';
const FULL_MESSAGE = 'Full - no new documents are saved here. Existing documents still open.';

const defaultFolder = () => path.resolve(config.paths.documentsDir);
const norm = (p) => path.resolve(p).toLowerCase();
const withSep = (p) => (p.endsWith(path.sep) ? p : p + path.sep);
const isInside = (child, parent) => norm(child).startsWith(withSep(norm(parent)));
const same = (a, b) => norm(a) === norm(b);

/** Returns the absolute folder to store, after proving the service can create it and write to it. */
async function checkFolder(raw, field = 'path') {
  const text = String(raw ?? '').trim();
  const fail = (message) => {
    throw new ValidationError({ [field]: message });
  };
  if (!text) fail('Enter the folder path.');
  if (text.length > MAX_PATH) fail(`Use a path of at most ${MAX_PATH} characters.`);
  if (BAD_PATH_CHARS.test(text.replace(/^[A-Za-z]:/, ''))) fail('The folder path contains characters Windows does not allow.');
  if (!path.win32.isAbsolute(text) && !path.isAbsolute(text)) fail('Enter the full path, for example D:\\HScaleDocuments.');
  const full = path.resolve(text);
  if (/^[A-Za-z]:\\?$/.test(full) || full === path.parse(full).root) fail('Choose a folder, not the root of a drive.');
  const probe = path.join(full, `.hscale-write-test-${crypto.randomBytes(6).toString('hex')}`);
  try {
    await fs.promises.mkdir(full, { recursive: true });
    await fs.promises.writeFile(probe, 'ok', { flag: 'wx' });
    await fs.promises.unlink(probe);
  } catch (err) {
    fail(`HScale cannot write to this folder (${err.code || 'error'}). Check that it exists, that the drive or share is reachable, and that the HScaleExpress service account may write there.`);
  }
  return full;
}

/* ---------- Cache: file reads must not wait on the database every time ---------- */

let cache = null; // [{ id, path, isActive, ... }]
let loading = null;

/** First use: list the folder the application was already using, plus any it used before. */
async function seedIfEmpty(rows) {
  if (rows.length) return rows;
  const [settingRows, past] = await Promise.all([settingsRepo.getAll(), settingsRepo.getPastValues(LEGACY_SETTING_KEY)]);
  const chosen = settingRows.find((r) => r.key === LEGACY_SETTING_KEY)?.value;
  const active = path.resolve(chosen || defaultFolder());
  const seen = new Set();
  const folders = [];
  for (const p of [active, defaultFolder(), ...past]) {
    if (!path.win32.isAbsolute(p) && !path.isAbsolute(p)) continue;
    const full = path.resolve(p);
    if (seen.has(norm(full))) continue;
    seen.add(norm(full));
    folders.push({ path: full, active: same(full, active) });
  }
  await repo.seed(folders);
  return repo.list();
}

async function load() {
  cache = await seedIfEmpty(await repo.list());
  return cache;
}

async function ensureLoaded() {
  if (cache) return cache;
  loading ||= load().finally(() => {
    loading = null;
  });
  return loading;
}

/** { current, all }: where new documents go, and every folder documents may be in. */
async function documentFolders() {
  const rows = await ensureLoaded();
  const current = rows.find((r) => r.isActive)?.path ?? defaultFolder();
  return { current, all: [...new Set([current, ...rows.map((r) => r.path)])] };
}

/* ---------- Screen ---------- */

/** 'ok', 'missing' (not created yet) or 'blocked' (exists but cannot be read and written). */
async function folderAccess(folder) {
  try {
    await fs.promises.access(folder, fs.constants.R_OK | fs.constants.W_OK);
    return 'ok';
  } catch (err) {
    return err.code === 'ENOENT' ? 'missing' : 'blocked';
  }
}

async function list() {
  const rows = await load();
  const folders = await Promise.all(
    rows.map(async (r) => ({
      id: r.id,
      path: r.path,
      isActive: r.isActive,
      status: r.isActive ? 'Active' : 'Full',
      message: r.isActive ? 'New documents are saved here.' : FULL_MESSAGE,
      documentCount: await repo.countUnder(withSep(r.path)),
      access: await folderAccess(r.path),
      addedAt: r.addedAt,
      addedBy: r.addedBy,
      fullSince: r.fullSince,
    }))
  );
  return { folders, move: moveStatus() };
}

const notFound = () => new HttpError(404, 'NOT_FOUND', 'That folder is not in the list.');

function findFolder(rows, id) {
  const folder = rows.find((r) => r.id === Number(id));
  if (!folder) throw notFound();
  return folder;
}

/** Adds a folder; it becomes the one new documents go to and the previous one is marked full. */
async function addFolder(body, user) {
  const full = await checkFolder(body?.path);
  const rows = await load();
  for (const r of rows) {
    if (same(r.path, full)) throw new ValidationError({ path: 'This folder is already in the list.' });
    if (isInside(full, r.path) || isInside(r.path, full)) throw new ValidationError({ path: `This folder overlaps ${r.path}. Choose a folder that is not inside another listed folder.` });
  }
  await repo.add(full, true, user.id);
  await load();
  return list();
}

async function activateFolder(id, user) {
  const rows = await load();
  const folder = findFolder(rows, id);
  if (folder.isActive) return list();
  await checkFolder(folder.path);
  await repo.activate(folder.id, folder.path, user.id);
  await load();
  return list();
}

async function removeFolder(id, user) {
  const rows = await load();
  const folder = findFolder(rows, id);
  if (folder.isActive) throw new ValidationError({}, 'New documents are saved in this folder. Make another folder active first.');
  if (await repo.countUnder(withSep(folder.path))) throw new ValidationError({}, 'Documents are still saved in this folder. Move them to another folder first.');
  await repo.remove(folder.id, folder.path, user.id);
  await load();
  return list();
}

/* ---------- Moving documents between folders ---------- */

let job = { state: 'idle' };

const moveStatus = () => ({ ...job, errors: job.errors ? [...job.errors] : [] });

async function sha256(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const exists = (file) =>
  fs.promises.access(file).then(
    () => true,
    () => false
  );

async function sameContent(a, b) {
  const [sa, sb] = await Promise.all([fs.promises.stat(a), fs.promises.stat(b)]);
  return sa.size === sb.size && (await sha256(a)) === (await sha256(b));
}

/** Copies, verifies, repoints the database, then removes the original. Returns 'moved' | 'skipped'; throws a message on failure. */
async function moveOne(kind, doc, from, to) {
  const source = path.resolve(doc.path);
  const target = path.join(to, path.relative(from, source));
  if (target.length > MAX_STORED_PATH) throw new Error(`the new path would be longer than ${MAX_STORED_PATH} characters`);

  const sourceThere = await exists(source);
  const targetThere = await exists(target);
  let createdCopy = false;

  if (!sourceThere) {
    if (!targetThere) throw new Error('the file is missing from the old folder');
  } else if (targetThere) {
    if (!(await sameContent(source, target))) throw new Error('a different file with the same name is already in the new folder');
  } else {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    const partial = `${target}.moving-${crypto.randomBytes(4).toString('hex')}`;
    try {
      await fs.promises.copyFile(source, partial, fs.constants.COPYFILE_EXCL);
      if (!(await sameContent(source, partial))) throw new Error('the copy did not match the original');
      await fs.promises.rename(partial, target);
      createdCopy = true;
    } catch (err) {
      await fs.promises.unlink(partial).catch(() => {});
      throw err;
    }
  }

  let updated;
  try {
    updated = await repo.updatePath(kind, doc.id, doc.path, target);
  } catch (err) {
    if (createdCopy) await fs.promises.unlink(target).catch(() => {});
    throw err;
  }
  if (!updated) {
    if (createdCopy) await fs.promises.unlink(target).catch(() => {});
    return 'skipped'; // deleted or changed while moving
  }

  if (sourceThere) {
    await fs.promises.unlink(source).catch((err) => logger.error(`Moved ${source} but could not remove the original`, err));
    await fs.promises.rmdir(path.dirname(source)).catch(() => {}); // only succeeds when empty
  }
  return 'moved';
}

async function runMove(from, to, actorId) {
  try {
    const prefix = withSep(from);
    for (const kind of repo.KINDS) {
      let after = '0';
      for (;;) {
        const batch = await repo.documentsUnder(kind, prefix, after, BATCH);
        if (!batch.length) break;
        for (const doc of batch) {
          after = doc.id;
          try {
            if ((await moveOne(kind, doc, from, to)) === 'moved') job.moved += 1;
            else job.skipped += 1;
          } catch (err) {
            job.failed += 1;
            if (job.errors.length < MAX_REPORTED_ERRORS) job.errors.push(`${doc.path}: ${err.message}`);
            logger.error(`Could not move document ${doc.path}`, err);
          }
          job.done += 1;
        }
      }
    }
    job.state = job.failed ? 'finished-with-errors' : 'finished';
  } catch (err) {
    logger.error('Moving documents stopped', err);
    job.state = 'stopped';
    job.errors.push(err.message);
  }
  job.finishedAt = new Date().toISOString();
  await repo.logMove(`Moved documents from ${from} to ${to}: ${job.moved} moved, ${job.skipped} skipped, ${job.failed} failed`, actorId).catch(() => {});
}

/** Starts moving every document saved in one listed folder into another. Runs in the background; poll moveStatus. */
async function startMove(body, user) {
  if (job.state === 'running') throw new ValidationError({}, 'Documents are already being moved. Wait for that to finish.');
  const rows = await load();
  const from = findFolder(rows, body?.fromId);
  const to = findFolder(rows, body?.toId);
  if (from.id === to.id) throw new ValidationError({}, 'Choose two different folders.');
  await checkFolder(to.path);
  const total = await repo.countUnder(withSep(from.path));
  job = {
    state: 'running',
    from: from.path,
    to: to.path,
    total,
    done: 0,
    moved: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    startedAt: new Date().toISOString(),
    startedBy: user.displayName || user.username || null,
    finishedAt: null,
  };
  runMove(from.path, to.path, user.id);
  return moveStatus();
}

/** Hides the result of a finished move. */
function clearMoveStatus() {
  if (job.state !== 'running') job = { state: 'idle' };
  return moveStatus();
}

/** For tests. */
function resetForTests() {
  cache = null;
  loading = null;
  job = { state: 'idle' };
}

module.exports = {
  FULL_MESSAGE,
  checkFolder,
  documentFolders,
  list,
  addFolder,
  activateFolder,
  removeFolder,
  startMove,
  moveStatus,
  clearMoveStatus,
  resetForTests,
};
