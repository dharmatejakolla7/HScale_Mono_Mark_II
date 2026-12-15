-- HScale: EVENT_QUEUE outbound event table, Users.LASTUPDATEUSERID and the Users -> EVENT_QUEUE trigger (idempotent).
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF COL_LENGTH(N'dbo.Users', N'LASTUPDATEUSERID') IS NULL
BEGIN
    ALTER TABLE dbo.Users ADD LASTUPDATEUSERID INT NULL;
    PRINT 'Added column dbo.Users.LASTUPDATEUSERID';
END
GO

IF OBJECT_ID(N'dbo.FK_Users_LastUpdateUser', N'F') IS NULL
    ALTER TABLE dbo.Users ADD CONSTRAINT FK_Users_LastUpdateUser
        FOREIGN KEY (LASTUPDATEUSERID) REFERENCES dbo.Users (UserId);
GO

-- The id columns have no foreign keys: a DELETED event must outlive the row it describes.
IF OBJECT_ID(N'dbo.EVENT_QUEUE', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.EVENT_QUEUE
    (
        RECORDID          BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_EVENT_QUEUE PRIMARY KEY,
        MESSAGE_TYPE      VARCHAR(10)  NOT NULL,
        MESSAGE_EVENT     VARCHAR(10)  NOT NULL,
        EVENT_TIME        DATETIME2(3) NOT NULL CONSTRAINT DF_EVENT_QUEUE_EVENT_TIME DEFAULT SYSUTCDATETIME(),
        INTERNALPATIENTID BIGINT       NULL,
        INTERNALSTUDYID   BIGINT       NULL,
        INTERNALVISITID   BIGINT       NULL,
        INTERNALUSERID    INT          NULL,
        -- Binary collation so only upper-case Y / N / P pass the check.
        POLLING_STATUS    CHAR(1) COLLATE Latin1_General_BIN2 NOT NULL
                          CONSTRAINT DF_EVENT_QUEUE_POLLING_STATUS DEFAULT 'N'
                          CONSTRAINT CK_EVENT_QUEUE_POLLING_STATUS CHECK (POLLING_STATUS IN ('Y', 'N', 'P')),
        LASTUPDATEUSERID  INT          NULL,
        EVENT_REASON      VARCHAR(10)  NOT NULL
                          CONSTRAINT CK_EVENT_QUEUE_EVENT_REASON CHECK (EVENT_REASON IN ('INSERTED', 'UPDATED', 'DELETED'))
    );

    PRINT 'Created table dbo.EVENT_QUEUE';
END
GO

-- Unfiltered on purpose: a filtered index makes every write fail from sessions with QUOTED_IDENTIFIER OFF.
IF EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_EVENT_QUEUE_Pending'
           AND object_id = OBJECT_ID(N'dbo.EVENT_QUEUE') AND has_filter = 1)
    DROP INDEX IX_EVENT_QUEUE_Pending ON dbo.EVENT_QUEUE;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'IX_EVENT_QUEUE_Pending' AND object_id = OBJECT_ID(N'dbo.EVENT_QUEUE'))
    CREATE INDEX IX_EVENT_QUEUE_Pending ON dbo.EVENT_QUEUE (POLLING_STATUS, RECORDID);
GO

/*
  MFN^M02 (staff master file) event for every user added, updated or deleted.
  Actor (EVENT_QUEUE.LASTUPDATEUSERID):
    INSERT / UPDATE - Users.LASTUPDATEUSERID when the statement sets it, otherwise SESSION_CONTEXT(N'HScaleUserId')
    DELETE          - SESSION_CONTEXT(N'HScaleUserId')   (EXEC sp_set_session_context N'HScaleUserId', <UserId>)
  An update that only touches sign-in bookkeeping or password columns produces no event.
*/
CREATE OR ALTER TRIGGER dbo.TR_Users_EventQueue
ON dbo.Users
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    IF @HasInserted = 1 AND @HasDeleted = 1
       AND NOT EXISTS
       (
           SELECT 1
           FROM sys.columns c
           WHERE c.object_id = OBJECT_ID(N'dbo.Users')
             -- sign-in bookkeeping and credentials are not staff master-file data
             AND c.name NOT IN (N'LastLoginAt', N'PreviousLoginAt', N'FailedLoginCount', N'LockoutUntil',
                                N'UpdatedAt', N'LASTUPDATEUSERID',
                                N'PasswordHash', N'MustChangePassword', N'PasswordChangedAt')
             -- rowversion and computed columns are reported as updated by every UPDATE
             AND c.is_computed = 0
             AND TYPE_NAME(c.system_type_id) <> N'timestamp'
             AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                 & POWER(2, (c.column_id - 1) % 8) <> 0
       )
        RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 1
    BEGIN
        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALUSERID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'MFN', 'M02', i.UserId,
               COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId),
               CASE WHEN @HasDeleted = 1 THEN 'UPDATED' ELSE 'INSERTED' END
        FROM inserted i
        ORDER BY i.UserId;
    END
    ELSE
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALUSERID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'MFN', 'M02', d.UserId, @SessionUserId, 'DELETED'
        FROM deleted d
        ORDER BY d.UserId;
    END
END
GO

PRINT 'Trigger dbo.TR_Users_EventQueue is in place';
GO
