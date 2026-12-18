-- HScale: re-applies the stored-code part of 040_local_time_offset.sql.
--   040's module patch could not find the CREATE keyword in some stored definitions (SQL Server stores
--   "CREATE OR ALTER TRIGGER" as "CREATE   TRIGGER", and a comment can contain the word "create"), so on some databases
--   the procedures and triggers still stamped UTC. This script patches whichever of them still do.
--   Idempotent: a module whose old text is already gone is left alone.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

DECLARE @Patch TABLE (ObjectName SYSNAME, OldText NVARCHAR(400), NewText NVARCHAR(400));
INSERT INTO @Patch (ObjectName, OldText, NewText) VALUES
    (N'dbo.usp_OrderResults_Receive',      N'UpdatedAt = SYSUTCDATETIME()',                N'UpdatedAt = SYSDATETIMEOFFSET()'),
    (N'dbo.TR_OrderProviders_Fill',        N'SYSUTCDATETIME()',                            N'SYSDATETIMEOFFSET()'),
    (N'dbo.TR_Users_SyncOrderProviders',   N'SYSUTCDATETIME()',                            N'SYSDATETIMEOFFSET()'),
    (N'dbo.usp_OrderResults_Receive',      N'COALESCE(CONVERT(DATETIME2(0), SWITCHOFFSET(@ResultDateTime, ''+00:00'')), CONVERT(DATETIME2(0), SYSUTCDATETIME()))',
                                           N'COALESCE(SWITCHOFFSET(@ResultDateTime, DATENAME(TZOFFSET, SYSDATETIMEOFFSET())), SYSDATETIMEOFFSET())'),
    (N'dbo.usp_Visits_Open',               N'COALESCE(@VisitDateTime, SYSUTCDATETIME())',  N'COALESCE(SWITCHOFFSET(CAST(@VisitDateTime AS DATETIMEOFFSET(0)), DATENAME(TZOFFSET, SYSDATETIMEOFFSET())), SYSDATETIMEOFFSET())'),
    (N'dbo.TR_OrderDocuments_Events',      N'CONVERT(DATETIME2(0), i.UploadedAt)',         N'i.UploadedAt');

DECLARE @Name SYSNAME, @Old NVARCHAR(400), @New NVARCHAR(400), @Def NVARCHAR(MAX), @Patched NVARCHAR(MAX), @Pos INT, @Rest NVARCHAR(30);
DECLARE patches CURSOR LOCAL FAST_FORWARD FOR SELECT ObjectName, OldText, NewText FROM @Patch;
OPEN patches;
FETCH NEXT FROM patches INTO @Name, @Old, @New;
WHILE @@FETCH_STATUS = 0
BEGIN
    SET @Def = OBJECT_DEFINITION(OBJECT_ID(@Name));
    IF @Def IS NOT NULL AND CHARINDEX(@Old, @Def) > 0
    BEGIN
        SET @Patched = REPLACE(@Def, @Old, @New);

        -- The statement keyword is the first CREATE that is followed by PROC or TRIGGER, whatever whitespace sits between.
        SET @Pos = 0;
        WHILE 1 = 1
        BEGIN
            SET @Pos = CHARINDEX(N'CREATE', @Patched, @Pos + 1);
            IF @Pos = 0 BREAK;
            SET @Rest = LTRIM(REPLACE(REPLACE(REPLACE(SUBSTRING(@Patched, @Pos + 6, 30), CHAR(9), N' '), CHAR(13), N' '), CHAR(10), N' '));
            IF @Rest LIKE N'PROC%' OR @Rest LIKE N'TRIGGER%' BREAK;
        END

        IF @Pos = 0
            RAISERROR('Could not find the CREATE statement of %s', 16, 1, @Name);
        ELSE
        BEGIN
            SET @Patched = STUFF(@Patched, @Pos, 6, N'ALTER');
            EXEC (@Patched);
            PRINT 'Patched ' + @Name;
        END
    END
    FETCH NEXT FROM patches INTO @Name, @Old, @New;
END
CLOSE patches;
DEALLOCATE patches;
GO
