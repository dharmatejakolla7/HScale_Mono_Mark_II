-- HScale: audit and event timestamps are stored in the SQL Server machine's local time with its UTC offset.
--   * Audit/event/created/updated columns change from DATETIME2 to DATETIMEOFFSET (same precision, same nullability).
--     Existing values keep the instant they had and read as +00:00; new rows carry the server's offset (SYSDATETIMEOFFSET()).
--   * The business times (OrderDateTime, StudyDateTime, ResultDateTime, VisitDateTime) and the bookkeeping tables
--     (dbo.SystemVersion, dbo.SchemaMigrations) move too, so every time column is in the server's timezone.
--   * Idempotent: columns that are already DATETIMEOFFSET are skipped. There is no down-migration; restore the pre-update backup.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
    DECLARE @Cols TABLE (T SYSNAME, C SYSNAME);
    INSERT INTO @Cols (T, C) VALUES
        (N'Roles', N'CreatedAt'), (N'Roles', N'UpdatedAt'),
        (N'Users', N'LockoutUntil'), (N'Users', N'LastLoginAt'), (N'Users', N'PreviousLoginAt'),
        (N'Users', N'CreatedAt'), (N'Users', N'UpdatedAt'), (N'Users', N'MembershipsUpdatedAt'), (N'Users', N'PasswordChangedAt'),
        (N'LoginAudit', N'AttemptedAt'),
        (N'EVENT_QUEUE', N'EVENT_TIME'),
        (N'Hospitals', N'CreatedAt'), (N'Hospitals', N'UpdatedAt'),
        (N'UserHospitals', N'CreatedAt'),
        (N'ImagingFacilities', N'CreatedAt'), (N'ImagingFacilities', N'UpdatedAt'),
        (N'RolePrivileges', N'GrantedAt'), (N'UserPrivileges', N'GrantedAt'),
        (N'Patients', N'CreatedAt'), (N'Patients', N'UpdatedAt'),
        (N'PatientHospitals', N'LinkedAt'),
        (N'PatientDocuments', N'UploadedAt'),
        (N'PatientAuditLog', N'EventAt'),
        (N'ProcedureCodes', N'CreatedAt'), (N'ProcedureCodes', N'UpdatedAt'),
        (N'DiagnosisCodes', N'CreatedAt'), (N'DiagnosisCodes', N'UpdatedAt'),
        (N'InsuranceCompanies', N'CreatedAt'), (N'InsuranceCompanies', N'UpdatedAt'),
        (N'OrderStatuses', N'CreatedAt'), (N'OrderStatuses', N'UpdatedAt'),
        (N'OrderPriorities', N'CreatedAt'), (N'OrderPriorities', N'UpdatedAt'),
        (N'Orders', N'CreatedAt'), (N'Orders', N'UpdatedAt'),
        (N'OrderResults', N'ReceivedAt'),
        (N'StudyAuditLog', N'EventAt'),
        (N'OrderDocuments', N'UploadedAt'),
        (N'OrderProviders', N'CreatedAt'), (N'OrderProviders', N'UpdatedAt'),
        (N'Visits', N'CreatedAt'), (N'Visits', N'UpdatedAt'),
        (N'PatientInsurances', N'CreatedAt'), (N'PatientInsurances', N'UpdatedAt'),
        (N'SystemSettings', N'UpdatedAt'), (N'SystemSettingHistory', N'ChangedAt'),
        (N'DocumentFolders', N'AddedAt'), (N'DocumentFolders', N'FullSince'),
        (N'OrderDiagnoses', N'CreatedAt'),
        (N'Orders', N'OrderDateTime'), (N'Orders', N'StudyDateTime'), (N'OrderResults', N'ResultDateTime'), (N'Visits', N'VisitDateTime'),
        (N'SystemVersion', N'LastAppliedAt'), (N'SystemVersion', N'UpdatedAt'), (N'SchemaMigrations', N'AppliedAt');

    -- Indexes that read a column being converted are rebuilt afterwards.
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.LoginAudit') AND name = N'AttemptedAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_LoginAudit_UserId_AttemptedAt' AND object_id = OBJECT_ID(N'dbo.LoginAudit'))
        DROP INDEX IX_LoginAudit_UserId_AttemptedAt ON dbo.LoginAudit;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.PatientDocuments') AND name = N'UploadedAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_PatientDocuments_Patient' AND object_id = OBJECT_ID(N'dbo.PatientDocuments'))
        DROP INDEX IX_PatientDocuments_Patient ON dbo.PatientDocuments;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.PatientAuditLog') AND name = N'EventAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_PatientAuditLog_Patient' AND object_id = OBJECT_ID(N'dbo.PatientAuditLog'))
        DROP INDEX IX_PatientAuditLog_Patient ON dbo.PatientAuditLog;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.StudyAuditLog') AND name = N'EventAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_StudyAuditLog_Order' AND object_id = OBJECT_ID(N'dbo.StudyAuditLog'))
        DROP INDEX IX_StudyAuditLog_Order ON dbo.StudyAuditLog;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.OrderDocuments') AND name = N'UploadedAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_OrderDocuments_Order' AND object_id = OBJECT_ID(N'dbo.OrderDocuments'))
        DROP INDEX IX_OrderDocuments_Order ON dbo.OrderDocuments;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.SystemSettingHistory') AND name = N'ChangedAt' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_SystemSettingHistory_Key' AND object_id = OBJECT_ID(N'dbo.SystemSettingHistory'))
        DROP INDEX IX_SystemSettingHistory_Key ON dbo.SystemSettingHistory;

    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.Orders') AND name = N'OrderDateTime' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Orders_Hospital_OrderDateTime' AND object_id = OBJECT_ID(N'dbo.Orders'))
        DROP INDEX IX_Orders_Hospital_OrderDateTime ON dbo.Orders;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.OrderResults') AND name = N'ResultDateTime' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_OrderResults_Order' AND object_id = OBJECT_ID(N'dbo.OrderResults'))
        DROP INDEX IX_OrderResults_Order ON dbo.OrderResults;
    IF EXISTS (SELECT 1 FROM sys.columns WHERE object_id = OBJECT_ID(N'dbo.Visits') AND name = N'VisitDateTime' AND system_type_id = TYPE_ID(N'datetime2'))
       AND EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Visits_Patient' AND object_id = OBJECT_ID(N'dbo.Visits'))
        DROP INDEX IX_Visits_Patient ON dbo.Visits;

    DECLARE @T SYSNAME, @C SYSNAME, @Obj INT, @Scale INT, @Null BIT, @Df SYSNAME, @Sql NVARCHAR(MAX);
    DECLARE cols CURSOR LOCAL FAST_FORWARD FOR SELECT T, C FROM @Cols;
    OPEN cols;
    FETCH NEXT FROM cols INTO @T, @C;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        SET @Obj = OBJECT_ID(N'dbo.' + QUOTENAME(@T));
        SET @Scale = NULL;
        SELECT @Scale = c.scale, @Null = c.is_nullable
        FROM sys.columns c
        WHERE c.object_id = @Obj AND c.name = @C AND c.system_type_id = TYPE_ID(N'datetime2');

        IF @Scale IS NOT NULL
        BEGIN
            SET @Df = NULL;
            SELECT @Df = d.name
            FROM sys.default_constraints d
            JOIN sys.columns c ON c.object_id = d.parent_object_id AND c.column_id = d.parent_column_id
            WHERE d.parent_object_id = @Obj AND c.name = @C;

            IF @Df IS NOT NULL
            BEGIN
                SET @Sql = N'ALTER TABLE dbo.' + QUOTENAME(@T) + N' DROP CONSTRAINT ' + QUOTENAME(@Df) + N';';
                EXEC (@Sql);
            END

            SET @Sql = N'ALTER TABLE dbo.' + QUOTENAME(@T) + N' ALTER COLUMN ' + QUOTENAME(@C)
                     + N' DATETIMEOFFSET(' + CAST(@Scale AS NVARCHAR(2)) + N') ' + CASE WHEN @Null = 1 THEN N'NULL' ELSE N'NOT NULL' END + N';';
            EXEC (@Sql);

            IF @Df IS NOT NULL
            BEGIN
                SET @Sql = N'ALTER TABLE dbo.' + QUOTENAME(@T) + N' ADD CONSTRAINT ' + QUOTENAME(@Df)
                         + N' DEFAULT SYSDATETIMEOFFSET() FOR ' + QUOTENAME(@C) + N';';
                EXEC (@Sql);
            END
            PRINT 'Converted ' + @T + '.' + @C + ' to DATETIMEOFFSET(' + CAST(@Scale AS VARCHAR(2)) + ')';
        END
        FETCH NEXT FROM cols INTO @T, @C;
    END
    CLOSE cols;
    DEALLOCATE cols;

    IF OBJECT_ID(N'dbo.LoginAudit', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_LoginAudit_UserId_AttemptedAt' AND object_id = OBJECT_ID(N'dbo.LoginAudit'))
        CREATE INDEX IX_LoginAudit_UserId_AttemptedAt ON dbo.LoginAudit (UserId, AttemptedAt DESC);
    IF OBJECT_ID(N'dbo.PatientDocuments', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_PatientDocuments_Patient' AND object_id = OBJECT_ID(N'dbo.PatientDocuments'))
        CREATE INDEX IX_PatientDocuments_Patient ON dbo.PatientDocuments (InternalPatientId, UploadedAt DESC);
    IF OBJECT_ID(N'dbo.PatientAuditLog', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_PatientAuditLog_Patient' AND object_id = OBJECT_ID(N'dbo.PatientAuditLog'))
        CREATE INDEX IX_PatientAuditLog_Patient ON dbo.PatientAuditLog (InternalPatientId, EventAt, AuditId);
    IF OBJECT_ID(N'dbo.StudyAuditLog', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_StudyAuditLog_Order' AND object_id = OBJECT_ID(N'dbo.StudyAuditLog'))
        CREATE INDEX IX_StudyAuditLog_Order ON dbo.StudyAuditLog (InternalOrderId, EventAt, AuditId);
    IF OBJECT_ID(N'dbo.OrderDocuments', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_OrderDocuments_Order' AND object_id = OBJECT_ID(N'dbo.OrderDocuments'))
        CREATE INDEX IX_OrderDocuments_Order ON dbo.OrderDocuments (InternalOrderId, UploadedAt DESC);
    IF OBJECT_ID(N'dbo.SystemSettingHistory', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_SystemSettingHistory_Key' AND object_id = OBJECT_ID(N'dbo.SystemSettingHistory'))
        CREATE INDEX IX_SystemSettingHistory_Key ON dbo.SystemSettingHistory (SettingKey, ChangedAt);
    IF OBJECT_ID(N'dbo.Orders', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Orders_Hospital_OrderDateTime' AND object_id = OBJECT_ID(N'dbo.Orders'))
        CREATE INDEX IX_Orders_Hospital_OrderDateTime ON dbo.Orders (HospitalId, OrderDateTime DESC);
    IF OBJECT_ID(N'dbo.OrderResults', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_OrderResults_Order' AND object_id = OBJECT_ID(N'dbo.OrderResults'))
        CREATE INDEX IX_OrderResults_Order ON dbo.OrderResults (InternalOrderId, ResultDateTime DESC, InternalResultId DESC)
            INCLUDE (ResultStatus, ResultFormat);
    IF OBJECT_ID(N'dbo.Visits', N'U') IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_Visits_Patient' AND object_id = OBJECT_ID(N'dbo.Visits'))
        CREATE INDEX IX_Visits_Patient ON dbo.Visits (InternalPatientId, VisitDateTime DESC);

    COMMIT TRANSACTION;
END TRY
BEGIN CATCH
    IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
    THROW;
END CATCH
GO

-- Stored code that stamps a time now uses the server's offset time, and the result time keeps its instant but is shown
-- with the server's offset. Each module is re-created from its live definition.
DECLARE @Patch TABLE (ObjectName SYSNAME, OldText NVARCHAR(400), NewText NVARCHAR(400));
INSERT INTO @Patch (ObjectName, OldText, NewText) VALUES
    (N'dbo.usp_OrderResults_Receive',      N'UpdatedAt = SYSUTCDATETIME()',                N'UpdatedAt = SYSDATETIMEOFFSET()'),
    (N'dbo.TR_OrderProviders_Fill',        N'SYSUTCDATETIME()',                            N'SYSDATETIMEOFFSET()'),
    (N'dbo.TR_Users_SyncOrderProviders',   N'SYSUTCDATETIME()',                            N'SYSDATETIMEOFFSET()'),
    (N'dbo.usp_OrderResults_Receive',      N'COALESCE(CONVERT(DATETIME2(0), SWITCHOFFSET(@ResultDateTime, ''+00:00'')), CONVERT(DATETIME2(0), SYSUTCDATETIME()))',
                                           N'COALESCE(SWITCHOFFSET(@ResultDateTime, DATENAME(TZOFFSET, SYSDATETIMEOFFSET())), SYSDATETIMEOFFSET())'),
    (N'dbo.usp_Visits_Open',               N'COALESCE(@VisitDateTime, SYSUTCDATETIME())',  N'COALESCE(SWITCHOFFSET(CAST(@VisitDateTime AS DATETIMEOFFSET(0)), DATENAME(TZOFFSET, SYSDATETIMEOFFSET())), SYSDATETIMEOFFSET())'),
    (N'dbo.TR_OrderDocuments_Events',      N'CONVERT(DATETIME2(0), i.UploadedAt)',         N'i.UploadedAt');

DECLARE @Name SYSNAME, @Old NVARCHAR(400), @New NVARCHAR(400), @Def NVARCHAR(MAX), @Patched NVARCHAR(MAX), @Pos INT;
DECLARE patches CURSOR LOCAL FAST_FORWARD FOR SELECT ObjectName, OldText, NewText FROM @Patch;
OPEN patches;
FETCH NEXT FROM patches INTO @Name, @Old, @New;
WHILE @@FETCH_STATUS = 0
BEGIN
    SET @Def = OBJECT_DEFINITION(OBJECT_ID(@Name));
    IF @Def IS NOT NULL AND CHARINDEX(@Old, @Def) > 0
    BEGIN
        SET @Patched = REPLACE(REPLACE(@Def, @Old, @New), N'CREATE OR ALTER', N'CREATE');
        SET @Pos = CASE WHEN CHARINDEX(N'CREATE PROC', @Patched) > 0 THEN CHARINDEX(N'CREATE PROC', @Patched) ELSE CHARINDEX(N'CREATE TRIGGER', @Patched) END;
        IF @Pos = 0 BEGIN PRINT 'Skipped ' + @Name + ' (no CREATE found)'; FETCH NEXT FROM patches INTO @Name, @Old, @New; CONTINUE; END
        SET @Patched = STUFF(@Patched, @Pos, 6, N'ALTER');
        EXEC (@Patched);
        PRINT 'Patched ' + @Name;
    END
    FETCH NEXT FROM patches INTO @Name, @Old, @New;
END
CLOSE patches;
DEALLOCATE patches;
GO
