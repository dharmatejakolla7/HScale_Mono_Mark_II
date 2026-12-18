'use strict';

const { sql, getPool } = require('../db/pool');

async function getAll() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT s.SettingKey, s.SettingValue, s.UpdatedAt, u.DisplayName AS UpdatedByName
    FROM dbo.SystemSettings s
    LEFT JOIN dbo.Users u ON u.UserId = s.UpdatedBy;`);
  return result.recordset.map((r) => ({ key: r.SettingKey, value: r.SettingValue, updatedAt: r.UpdatedAt, updatedBy: r.UpdatedByName }));
}

/** Every value the setting has ever had, so files saved under an earlier value stay reachable. */
async function getPastValues(key) {
  const pool = await getPool();
  const result = await pool
    .request()
    .input('Key', sql.VarChar(60), key)
    .query(`
      SELECT OldValue AS Value FROM dbo.SystemSettingHistory WHERE SettingKey = @Key AND OldValue IS NOT NULL
      UNION
      SELECT NewValue FROM dbo.SystemSettingHistory WHERE SettingKey = @Key AND NewValue IS NOT NULL;`);
  return result.recordset.map((r) => r.Value);
}

/** Stores the value (NULL = default) and records the change, in one transaction. */
async function set(key, value, actorId) {
  const pool = await getPool();
  await pool
    .request()
    .input('Key', sql.VarChar(60), key)
    .input('Value', sql.NVarChar(1000), value)
    .input('ActorId', sql.Int, actorId)
    .query(`
      SET XACT_ABORT ON;
      BEGIN TRAN;
      DECLARE @Old NVARCHAR(1000) = (SELECT SettingValue FROM dbo.SystemSettings WITH (UPDLOCK, HOLDLOCK) WHERE SettingKey = @Key);
      IF EXISTS (SELECT 1 FROM dbo.SystemSettings WHERE SettingKey = @Key)
        UPDATE dbo.SystemSettings SET SettingValue = @Value, UpdatedAt = SYSDATETIMEOFFSET(), UpdatedBy = @ActorId WHERE SettingKey = @Key;
      ELSE
        INSERT INTO dbo.SystemSettings (SettingKey, SettingValue, UpdatedBy) VALUES (@Key, @Value, @ActorId);
      INSERT INTO dbo.SystemSettingHistory (SettingKey, OldValue, NewValue, ChangedBy) VALUES (@Key, @Old, @Value, @ActorId);
      COMMIT;`);
}

module.exports = { getAll, getPastValues, set };
