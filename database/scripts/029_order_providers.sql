-- HScale: people linked to an order (study), starting with the referring/ordering physician (idempotent).
--   * dbo.OrderProviders: one row per order per PlayerType. PlayerType 0 = referring/ordering physician; other
--     numbers are free for later (e.g. reading radiologist, technologist).
--   * The physician is either an HScale user (UserId set: NPI and names are copied from dbo.Users) or free text
--     (UserId NULL: the names and NPI as given). A statement may also give only an NPI or a name and let the trigger
--     match it to a user: an NPI that a user has, or a full name that exactly one active user has.
--   * InternalPatientId, IssuerOfPatientId, PatientId and AccessionNumber are copied from the order and kept in
--     step with it; deleting the order deletes its providers.
--   * Adding, changing or removing the ordering physician writes ORM^O01 UPDATED (the order changed) and a
--     field change in the study audit log.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.OrderProviders', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderProviders
    (
        OrderProviderId   BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderProviders PRIMARY KEY,
        InternalOrderId   BIGINT        NOT NULL
                          CONSTRAINT FK_OrderProviders_Orders REFERENCES dbo.Orders (InternalOrderId) ON DELETE CASCADE,
        InternalPatientId BIGINT        NULL,
        IssuerOfPatientId NVARCHAR(64)  NULL,
        PatientId         NVARCHAR(64)  NULL,
        AccessionNumber   NVARCHAR(16)  NULL,
        -- 0 = referring / ordering physician.
        PlayerType        TINYINT       NOT NULL CONSTRAINT DF_OrderProviders_PlayerType DEFAULT 0,
        -- No foreign key: the name is kept on the order even after that user account is deleted.
        UserId            INT           NULL,
        NPI               VARCHAR(10)   NULL CONSTRAINT CK_OrderProviders_NPI CHECK (NPI IS NULL OR NPI NOT LIKE '%[^0-9]%'),
        FirstName         NVARCHAR(100) NULL,
        LastName          NVARCHAR(100) NULL,
        MiddleName        NVARCHAR(100) NULL,
        CreatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderProviders_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt         DATETIME2(3)  NOT NULL CONSTRAINT DF_OrderProviders_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID  INT           NULL,
        LASTUPDATEUSER    NVARCHAR(100) NULL,
        -- A provider needs at least a last name or an NPI (free text "Dr. Smith" goes in LastName).
        CONSTRAINT CK_OrderProviders_Named CHECK (UserId IS NOT NULL OR NULLIF(LTRIM(RTRIM(LastName)), N'') IS NOT NULL
                                                  OR NULLIF(LTRIM(RTRIM(FirstName)), N'') IS NOT NULL OR NPI IS NOT NULL)
    );
    CREATE UNIQUE INDEX UX_OrderProviders_Order_Type ON dbo.OrderProviders (InternalOrderId, PlayerType);
    CREATE INDEX IX_OrderProviders_User ON dbo.OrderProviders (UserId);
    PRINT 'Created table dbo.OrderProviders';
END
GO

EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = N'OrderProviders';
GO

/* "Last, First Middle (NPI n)", or NULL when there is nothing to show. */
CREATE OR ALTER FUNCTION dbo.fn_OrderProviderLabel (@LastName NVARCHAR(100), @FirstName NVARCHAR(100), @MiddleName NVARCHAR(100), @NPI VARCHAR(10))
RETURNS NVARCHAR(400)
WITH SCHEMABINDING
AS
BEGIN
    RETURN NULLIF(LTRIM(CONCAT(@LastName,
        CASE WHEN @FirstName IS NOT NULL THEN CASE WHEN @LastName IS NOT NULL THEN N', ' ELSE N'' END + @FirstName END,
        CASE WHEN @MiddleName IS NOT NULL THEN N' ' + @MiddleName END,
        CASE WHEN @NPI IS NOT NULL THEN N' (NPI ' + @NPI + N')' END)), N'');
END
GO

/*
  Fills in a written row: the order's patient and accession; for a user, their NPI and names; for a row with no
  user, a match to a user by NPI or by unique full name. Then writes the order event and the audit entries.
*/
CREATE OR ALTER TRIGGER dbo.TR_OrderProviders_Fill
ON dbo.OrderProviders
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Its own fill-in below updates this table again.
    IF TRIGGER_NESTLEVEL(@@PROCID) > 1 RETURN;
    -- Copies kept in step with dbo.Users / dbo.Orders are housekeeping, not a change to who ordered the study.
    IF TRIGGER_NESTLEVEL(OBJECT_ID(N'dbo.TR_Users_SyncOrderProviders')) > 0
       OR TRIGGER_NESTLEVEL(OBJECT_ID(N'dbo.TR_Orders_SyncProviders')) > 0 RETURN;
    -- An update of bookkeeping only (e.g. the LASTUPDATEUSER fill-in) changes nobody.
    IF EXISTS (SELECT 1 FROM inserted) AND EXISTS (SELECT 1 FROM deleted)
       AND NOT (UPDATE(UserId) OR UPDATE(NPI) OR UPDATE(FirstName) OR UPDATE(LastName) OR UPDATE(MiddleName)
                OR UPDATE(InternalOrderId) OR UPDATE(PlayerType)) RETURN;
    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF EXISTS (SELECT 1 FROM inserted)
    BEGIN
        -- Match free text to a user: by NPI first, then by first + last name held by exactly one active user.
        UPDATE p SET UserId = m.UserId
        FROM dbo.OrderProviders p
        JOIN inserted i ON i.OrderProviderId = p.OrderProviderId
        CROSS APPLY (
            SELECT TOP (1) u.UserId FROM dbo.Users u
            WHERE (p.NPI IS NOT NULL AND u.NPI = p.NPI)
               OR (p.NPI IS NULL AND u.IsActive = 1 AND p.FirstName IS NOT NULL AND p.LastName IS NOT NULL
                   AND u.FirstName = LTRIM(RTRIM(p.FirstName)) AND u.LastName = LTRIM(RTRIM(p.LastName))
                   AND (SELECT COUNT(*) FROM dbo.Users x WHERE x.IsActive = 1 AND x.FirstName = u.FirstName AND x.LastName = u.LastName) = 1)
            ORDER BY CASE WHEN u.NPI = p.NPI THEN 0 ELSE 1 END
        ) m
        WHERE p.UserId IS NULL;

        UPDATE p
        SET InternalPatientId = o.InternalPatientId,
            IssuerOfPatientId = o.IssuerOfPatientId,
            PatientId         = o.PatientId,
            AccessionNumber   = o.AccessionNumber,
            NPI               = CASE WHEN u.UserId IS NOT NULL THEN u.NPI ELSE NULLIF(LTRIM(RTRIM(p.NPI)), '') END,
            FirstName         = CASE WHEN u.UserId IS NOT NULL THEN u.FirstName ELSE NULLIF(LTRIM(RTRIM(p.FirstName)), N'') END,
            LastName          = CASE WHEN u.UserId IS NOT NULL THEN u.LastName ELSE NULLIF(LTRIM(RTRIM(p.LastName)), N'') END,
            MiddleName        = CASE WHEN u.UserId IS NOT NULL THEN u.MiddleName ELSE NULLIF(LTRIM(RTRIM(p.MiddleName)), N'') END,
            UpdatedAt         = SYSUTCDATETIME()
        FROM dbo.OrderProviders p
        JOIN inserted i ON i.OrderProviderId = p.OrderProviderId
        JOIN dbo.Orders o ON o.InternalOrderId = p.InternalOrderId
        LEFT JOIN dbo.Users u ON u.UserId = p.UserId;
    END

    /* ---------- Ordering physician changes: event + audit ---------- */

    DECLARE @Changes TABLE (InternalOrderId BIGINT PRIMARY KEY, OldName NVARCHAR(400), NewName NVARCHAR(400), ActorId INT, ActorName NVARCHAR(100));
    INSERT INTO @Changes (InternalOrderId, OldName, NewName, ActorId, ActorName)
    SELECT k.InternalOrderId, oldv.Name, newv.Name, a.ActorId, COALESCE(au.Username, newp.LASTUPDATEUSER)
    FROM (SELECT InternalOrderId FROM inserted WHERE PlayerType = 0 UNION SELECT InternalOrderId FROM deleted WHERE PlayerType = 0) k
    LEFT JOIN dbo.OrderProviders newp ON newp.InternalOrderId = k.InternalOrderId AND newp.PlayerType = 0
    OUTER APPLY (SELECT TOP (1) dbo.fn_OrderProviderLabel(d.LastName, d.FirstName, d.MiddleName, d.NPI) AS Name
                 FROM deleted d WHERE d.InternalOrderId = k.InternalOrderId AND d.PlayerType = 0) oldv
    OUTER APPLY (SELECT dbo.fn_OrderProviderLabel(newp.LastName, newp.FirstName, newp.MiddleName, newp.NPI) AS Name
                 WHERE newp.OrderProviderId IS NOT NULL) newv
    CROSS APPLY (SELECT COALESCE(newp.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
    LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
    WHERE EXISTS (SELECT oldv.Name COLLATE Latin1_General_BIN2 EXCEPT SELECT newv.Name COLLATE Latin1_General_BIN2)
      -- Rows removed together with their order: the order's own DELETED covers them.
      AND EXISTS (SELECT 1 FROM dbo.Orders o WHERE o.InternalOrderId = k.InternalOrderId);

    IF NOT EXISTS (SELECT 1 FROM @Changes) RETURN;

    -- The physician given while the order is being created is part of its INSERTED event (the app names the order in HScaleOrderCreate).
    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    -- Orders.InternalVisitId does not exist yet at this script; 032 recreates this trigger with it.
    SELECT 'ORM', 'O01', o.InternalPatientId, c.InternalOrderId, NULL, c.ActorId, c.ActorName, 'UPDATED'
    FROM @Changes c JOIN dbo.Orders o ON o.InternalOrderId = c.InternalOrderId
    WHERE c.OldName IS NOT NULL OR ISNULL(TRY_CAST(SESSION_CONTEXT(N'HScaleOrderCreate') AS BIGINT), 0) <> c.InternalOrderId
    ORDER BY c.InternalOrderId;

    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT c.InternalOrderId, o.AccessionNumber, o.InternalPatientId, o.PatientId, o.HospitalId, h.HospitalName,
           'UPDATED', N'Ordering physician', c.OldName, c.NewName, c.ActorId, u.DisplayName, c.ActorName
    FROM @Changes c
    JOIN dbo.Orders o ON o.InternalOrderId = c.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = c.ActorId;
END
GO

-- The order's patient id, issuer or accession may change; its provider rows follow.
CREATE OR ALTER TRIGGER dbo.TR_Orders_SyncProviders
ON dbo.Orders
AFTER UPDATE
AS
BEGIN
    SET NOCOUNT ON;
    IF NOT (UPDATE(PatientId) OR UPDATE(IssuerOfPatientId) OR UPDATE(AccessionNumber) OR UPDATE(InternalPatientId)) RETURN;
    UPDATE p
    SET InternalPatientId = i.InternalPatientId, IssuerOfPatientId = i.IssuerOfPatientId, PatientId = i.PatientId, AccessionNumber = i.AccessionNumber
    FROM dbo.OrderProviders p
    JOIN inserted i ON i.InternalOrderId = p.InternalOrderId
    WHERE EXISTS (SELECT p.InternalPatientId, p.IssuerOfPatientId, p.PatientId, p.AccessionNumber
                  EXCEPT SELECT i.InternalPatientId, i.IssuerOfPatientId, i.PatientId, i.AccessionNumber);
END
GO

-- A user's name or NPI change is carried to the orders that point at them.
CREATE OR ALTER TRIGGER dbo.TR_Users_SyncOrderProviders
ON dbo.Users
AFTER UPDATE
AS
BEGIN
    SET NOCOUNT ON;
    IF NOT (UPDATE(FirstName) OR UPDATE(LastName) OR UPDATE(MiddleName) OR UPDATE(NPI)) RETURN;
    UPDATE p
    SET FirstName = i.FirstName, LastName = i.LastName, MiddleName = i.MiddleName, NPI = i.NPI, UpdatedAt = SYSUTCDATETIME()
    FROM dbo.OrderProviders p
    JOIN inserted i ON i.UserId = p.UserId
    WHERE EXISTS (SELECT p.FirstName, p.LastName, p.MiddleName, p.NPI EXCEPT SELECT i.FirstName, i.LastName, i.MiddleName, i.NPI);
END
GO

/*
  Sets (or with every name parameter NULL, removes) the order's provider of @PlayerType. Give @UserId for an HScale
  user, or the names / NPI as free text. For interfaces and SQL scripts; the app writes the table directly.
  Result: OK | ORDER_NOT_FOUND.
*/
CREATE OR ALTER PROCEDURE dbo.usp_OrderProviders_Set
    @InternalOrderId BIGINT,
    @PlayerType      TINYINT       = 0,
    @UserId          INT           = NULL,
    @NPI             VARCHAR(10)   = NULL,
    @FirstName       NVARCHAR(100) = NULL,
    @LastName        NVARCHAR(100) = NULL,
    @MiddleName      NVARCHAR(100) = NULL,
    @LastUpdateUser  NVARCHAR(100) = NULL
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;
    IF NOT EXISTS (SELECT 1 FROM dbo.Orders WHERE InternalOrderId = @InternalOrderId)
    BEGIN
        SELECT 'ORDER_NOT_FOUND' AS Result;
        RETURN;
    END

    SELECT @NPI = NULLIF(LTRIM(RTRIM(@NPI)), ''), @FirstName = NULLIF(LTRIM(RTRIM(@FirstName)), N''),
           @LastName = NULLIF(LTRIM(RTRIM(@LastName)), N''), @MiddleName = NULLIF(LTRIM(RTRIM(@MiddleName)), N'');

    BEGIN TRAN;
    IF @UserId IS NULL AND @NPI IS NULL AND @FirstName IS NULL AND @LastName IS NULL
        DELETE FROM dbo.OrderProviders WHERE InternalOrderId = @InternalOrderId AND PlayerType = @PlayerType;
    ELSE IF EXISTS (SELECT 1 FROM dbo.OrderProviders WITH (UPDLOCK, HOLDLOCK) WHERE InternalOrderId = @InternalOrderId AND PlayerType = @PlayerType)
        UPDATE dbo.OrderProviders
        SET UserId = @UserId, NPI = @NPI, FirstName = @FirstName, LastName = @LastName, MiddleName = @MiddleName,
            LASTUPDATEUSER = COALESCE(@LastUpdateUser, LASTUPDATEUSER)
        WHERE InternalOrderId = @InternalOrderId AND PlayerType = @PlayerType;
    ELSE
        INSERT INTO dbo.OrderProviders (InternalOrderId, PlayerType, UserId, NPI, FirstName, LastName, MiddleName, LASTUPDATEUSER)
        VALUES (@InternalOrderId, @PlayerType, @UserId, @NPI, @FirstName, @LastName, @MiddleName, @LastUpdateUser);
    COMMIT;
    SELECT 'OK' AS Result;
END
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.OrderProviders TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.usp_OrderProviders_Set TO [$(APP_LOGIN)];
GRANT EXECUTE ON OBJECT::dbo.fn_OrderProviderLabel TO [$(APP_LOGIN)];
GO

PRINT 'Order providers are in place';
GO
