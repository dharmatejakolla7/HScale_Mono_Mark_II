'use strict';

const { sql, getPool } = require('../db/pool');

const HISTORY_KEY = 'documentFolders';

const map = (r) => ({
  id: r.FolderId,
  path: r.FolderPath,
  isActive: Boolean(r.IsActive),
  addedAt: r.AddedAt,
  addedBy: r.AddedByName ?? null,
  fullSince: r.FullSince,
});

async function list() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT f.FolderId, f.FolderPath, f.IsActive, f.AddedAt, f.FullSince, u.DisplayName AS AddedByName
    FROM dbo.DocumentFolders f
    LEFT JOIN dbo.Users u ON u.UserId = f.AddedBy
    ORDER BY f.FolderId;`);
  return result.recordset.map(map);
}

const log = (request, text) => request.input('Text', sql.NVarChar(1000), text.slice(0, 1000));

/** Adds a folder. `active` makes it the one new documents go to; the previous active folder becomes full. */
async function add(folderPath, active, actorId) {
  const pool = await getPool();
  const request = pool.request().input('Path', sql.NVarChar(500), folderPath).input('Active', sql.Bit, active).input('ActorId', sql.Int, actorId);
  log(request, `Added ${folderPath}${active ? ' (now active)' : ''}`);
  await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    IF @Active = 1 UPDATE dbo.DocumentFolders SET IsActive = 0, FullSince = SYSDATETIMEOFFSET() WHERE IsActive = 1;
    INSERT INTO dbo.DocumentFolders (FolderPath, IsActive, AddedBy, FullSince)
    VALUES (@Path, @Active, @ActorId, CASE WHEN @Active = 1 THEN NULL ELSE SYSDATETIMEOFFSET() END);
    INSERT INTO dbo.SystemSettingHistory (SettingKey, NewValue, ChangedBy) VALUES ('${HISTORY_KEY}', @Text, @ActorId);
    COMMIT;`);
}

/** Seeds the list on first use; ignores a folder that is already listed. */
async function seed(folders) {
  const pool = await getPool();
  for (const f of folders) {
    await pool
      .request()
      .input('Path', sql.NVarChar(500), f.path)
      .input('Active', sql.Bit, f.active)
      .query(`
        IF NOT EXISTS (SELECT 1 FROM dbo.DocumentFolders WHERE FolderPath = @Path)
          INSERT INTO dbo.DocumentFolders (FolderPath, IsActive, FullSince) VALUES (@Path, @Active, CASE WHEN @Active = 1 THEN NULL ELSE SYSDATETIMEOFFSET() END);`);
  }
}

async function activate(id, folderPath, actorId) {
  const pool = await getPool();
  const request = pool.request().input('Id', sql.Int, id).input('ActorId', sql.Int, actorId);
  log(request, `Made ${folderPath} the active folder`);
  await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    UPDATE dbo.DocumentFolders SET IsActive = 0, FullSince = SYSDATETIMEOFFSET() WHERE IsActive = 1 AND FolderId <> @Id;
    UPDATE dbo.DocumentFolders SET IsActive = 1, FullSince = NULL WHERE FolderId = @Id;
    INSERT INTO dbo.SystemSettingHistory (SettingKey, NewValue, ChangedBy) VALUES ('${HISTORY_KEY}', @Text, @ActorId);
    COMMIT;`);
}

async function remove(id, folderPath, actorId) {
  const pool = await getPool();
  const request = pool.request().input('Id', sql.Int, id).input('ActorId', sql.Int, actorId);
  log(request, `Removed ${folderPath} from the list`);
  await request.query(`
    SET XACT_ABORT ON;
    BEGIN TRAN;
    DELETE FROM dbo.DocumentFolders WHERE FolderId = @Id AND IsActive = 0;
    INSERT INTO dbo.SystemSettingHistory (SettingKey, NewValue, ChangedBy) VALUES ('${HISTORY_KEY}', @Text, @ActorId);
    COMMIT;`);
}

async function logMove(text, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('Text', sql.NVarChar(1000), text.slice(0, 1000))
    .input('ActorId', sql.Int, actorId)
    .query(`INSERT INTO dbo.SystemSettingHistory (SettingKey, NewValue, ChangedBy) VALUES ('${HISTORY_KEY}', @Text, @ActorId);`);
}

const TABLES = { patient: 'dbo.PatientDocuments', order: 'dbo.OrderDocuments' };
const KINDS = Object.keys(TABLES);

/** How many documents point into the folder (a prefix ending in the path separator). */
async function countUnder(prefix) {
  const pool = await getPool();
  let total = 0;
  for (const kind of KINDS) {
    const r = await pool
      .request()
      .input('Prefix', sql.NVarChar(500), prefix)
      .input('Len', sql.Int, prefix.length)
      .query(`SELECT COUNT(*) AS N FROM ${TABLES[kind]} WHERE LEFT(DocumentPath, @Len) = @Prefix;`);
    total += r.recordset[0].N;
  }
  return total;
}

/** The next batch of documents of one kind under the folder, after `afterId`. */
async function documentsUnder(kind, prefix, afterId, batch) {
  const pool = await getPool();
  const r = await pool
    .request()
    .input('Prefix', sql.NVarChar(500), prefix)
    .input('Len', sql.Int, prefix.length)
    .input('After', sql.BigInt, afterId)
    .input('Batch', sql.Int, batch)
    .query(`
      SELECT TOP (@Batch) InternalDocumentId, DocumentPath FROM ${TABLES[kind]}
      WHERE LEFT(DocumentPath, @Len) = @Prefix AND InternalDocumentId > @After
      ORDER BY InternalDocumentId;`);
  return r.recordset.map((row) => ({ id: String(row.InternalDocumentId), path: row.DocumentPath }));
}

/** Points the document at its new location; false when the row changed or went away meanwhile. */
async function updatePath(kind, id, oldPath, newPath) {
  const pool = await getPool();
  const r = await pool
    .request()
    .input('Id', sql.BigInt, id)
    .input('Old', sql.NVarChar(400), oldPath)
    .input('New', sql.NVarChar(400), newPath)
    .query(`UPDATE ${TABLES[kind]} SET DocumentPath = @New WHERE InternalDocumentId = @Id AND DocumentPath = @Old;`);
  return r.rowsAffected[0] === 1;
}

module.exports = { KINDS, list, add, seed, activate, remove, logMove, countUnder, documentsUnder, updatePath };
