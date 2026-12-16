'use strict';

const { getPool } = require('../db/pool');

/** The single dbo.SystemVersion row, or null when the table has no row. */
async function getVersion() {
  const pool = await getPool();
  const result = await pool.request().query(`
    SELECT TOP (1) LastAppliedPrNumber, LastAppliedCommitSha, LastAppliedAt FROM dbo.SystemVersion ORDER BY SystemVersionId;`);
  const row = result.recordset[0];
  if (!row) return null;
  return {
    prNumber: row.LastAppliedPrNumber,
    commitSha: row.LastAppliedCommitSha ? row.LastAppliedCommitSha.trim().toLowerCase() : null,
    appliedAt: row.LastAppliedAt,
  };
}

module.exports = { getVersion };
