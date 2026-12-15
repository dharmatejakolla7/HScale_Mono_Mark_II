-- HScale: more people on an order (idempotent). Builds on 029_order_providers.sql.
--   PlayerType: 0 = ordering physician, 1 = reading physician, 2 = lab technician, 3 = imaging technologist.
--   * Adding, changing or removing any of them writes ORM^O01 UPDATED and a field change in the study audit log.
--   * One ORM event per order per transaction, however many players or statements the transaction holds.
--   * Players given while the order is created (the app names the order in HScaleOrderCreate) write no event of
--     their own: the order's INSERTED event covers them, so creation gives exactly one ORM event.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF NOT EXISTS (SELECT 1 FROM sys.check_constraints WHERE name = N'CK_OrderProviders_PlayerType' AND parent_object_id = OBJECT_ID(N'dbo.OrderProviders'))
BEGIN
    ALTER TABLE dbo.OrderProviders WITH CHECK ADD CONSTRAINT CK_OrderProviders_PlayerType CHECK (PlayerType BETWEEN 0 AND 3);
    PRINT 'Added CK_OrderProviders_PlayerType';
END
GO

/* Display name of a PlayerType, used as the audit log field name. NULL for an unknown type. */
CREATE OR ALTER FUNCTION dbo.fn_OrderPlayerTypeName (@PlayerType TINYINT)
RETURNS NVARCHAR(50)
WITH SCHEMABINDING
AS
BEGIN
    RETURN CASE @PlayerType
        WHEN 0 THEN N'Ordering physician'
        WHEN 1 THEN N'Reading physician'
        WHEN 2 THEN N'Lab technician'
        WHEN 3 THEN N'Imaging technologist'
    END;
END
GO

CREATE OR ALTER TRIGGER dbo.TR_OrderProviders_Fill
ON dbo.OrderProviders
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Its own fill-in below updates this table again.
    IF TRIGGER_NESTLEVEL(@@PROCID) > 1 RETURN;
    -- Copies kept in step with dbo.Users / dbo.Orders are housekeeping, not a change to who is on the order.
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

    /* ---------- Player changes (every PlayerType): event + audit ---------- */

    DECLARE @Changes TABLE (InternalOrderId BIGINT, PlayerType TINYINT, OldName NVARCHAR(400), NewName NVARCHAR(400), ActorId INT, ActorName NVARCHAR(100),
                            PRIMARY KEY (InternalOrderId, PlayerType));
    INSERT INTO @Changes (InternalOrderId, PlayerType, OldName, NewName, ActorId, ActorName)
    SELECT k.InternalOrderId, k.PlayerType, oldv.Name, newv.Name, a.ActorId, COALESCE(au.Username, newp.LASTUPDATEUSER)
    FROM (SELECT InternalOrderId, PlayerType FROM inserted UNION SELECT InternalOrderId, PlayerType FROM deleted) k
    LEFT JOIN dbo.OrderProviders newp ON newp.InternalOrderId = k.InternalOrderId AND newp.PlayerType = k.PlayerType
    OUTER APPLY (SELECT TOP (1) dbo.fn_OrderProviderLabel(d.LastName, d.FirstName, d.MiddleName, d.NPI) AS Name
                 FROM deleted d WHERE d.InternalOrderId = k.InternalOrderId AND d.PlayerType = k.PlayerType) oldv
    OUTER APPLY (SELECT dbo.fn_OrderProviderLabel(newp.LastName, newp.FirstName, newp.MiddleName, newp.NPI) AS Name
                 WHERE newp.OrderProviderId IS NOT NULL) newv
    CROSS APPLY (SELECT COALESCE(newp.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
    LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
    WHERE EXISTS (SELECT oldv.Name COLLATE Latin1_General_BIN2 EXCEPT SELECT newv.Name COLLATE Latin1_General_BIN2)
      -- Rows removed together with their order: the order's own DELETED covers them.
      AND EXISTS (SELECT 1 FROM dbo.Orders o WHERE o.InternalOrderId = k.InternalOrderId);

    IF NOT EXISTS (SELECT 1 FROM @Changes) RETURN;

    -- One event per order. Players given while the order is being created are part of its INSERTED event.
    -- Once an order has its event in this transaction, further player changes in it write none (the session
    -- value names the order and the transaction, so a value left on a pooled connection never matches).
    DECLARE @CreatingOrder BIGINT = ISNULL(TRY_CAST(SESSION_CONTEXT(N'HScaleOrderCreate') AS BIGINT), 0);
    DECLARE @TxnId NVARCHAR(40) = CONVERT(NVARCHAR(40), CURRENT_TRANSACTION_ID());
    DECLARE @Logged NVARCHAR(4000) = ISNULL(TRY_CAST(SESSION_CONTEXT(N'HScalePlayerEventLogged') AS NVARCHAR(4000)), N'');
    DECLARE @ToLog TABLE (InternalOrderId BIGINT PRIMARY KEY, ActorId INT, ActorName NVARCHAR(100));
    INSERT INTO @ToLog (InternalOrderId, ActorId, ActorName)
    SELECT c.InternalOrderId, MAX(c.ActorId), MAX(c.ActorName)
    FROM @Changes c
    WHERE CHARINDEX(N'|' + @TxnId + N':' + CONVERT(NVARCHAR(20), c.InternalOrderId) + N'|', @Logged) = 0
    GROUP BY c.InternalOrderId
    HAVING MAX(CASE WHEN c.OldName IS NOT NULL THEN 1 ELSE 0 END) = 1 OR c.InternalOrderId <> @CreatingOrder;

    IF EXISTS (SELECT 1 FROM @ToLog)
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORM', 'O01', o.InternalPatientId, t.InternalOrderId, o.InternalVisitId, t.ActorId, t.ActorName, 'UPDATED'
        FROM @ToLog t JOIN dbo.Orders o ON o.InternalOrderId = t.InternalOrderId
        ORDER BY t.InternalOrderId;

        -- Keep only this transaction's entries so the value stays short.
        DECLARE @Keep NVARCHAR(4000) = CASE WHEN @Logged LIKE N'|' + @TxnId + N':%' THEN @Logged ELSE N'' END;
        SELECT @Keep = @Keep + CASE WHEN @Keep = N'' THEN N'|' ELSE N'' END + @TxnId + N':' + CONVERT(NVARCHAR(20), InternalOrderId) + N'|'
        FROM @ToLog;
        EXEC sys.sp_set_session_context @key = N'HScalePlayerEventLogged', @value = @Keep;
    END

    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT c.InternalOrderId, o.AccessionNumber, o.InternalPatientId, o.PatientId, o.HospitalId, h.HospitalName,
           'UPDATED', dbo.fn_OrderPlayerTypeName(c.PlayerType), c.OldName, c.NewName, c.ActorId, u.DisplayName, c.ActorName
    FROM @Changes c
    JOIN dbo.Orders o ON o.InternalOrderId = c.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
    LEFT JOIN dbo.Users u ON u.UserId = c.ActorId
    ORDER BY c.InternalOrderId, c.PlayerType;
END
GO

GRANT EXECUTE ON OBJECT::dbo.fn_OrderPlayerTypeName TO [$(APP_LOGIN)];
GO

PRINT 'Order players (ordering/reading physician, lab technician, imaging technologist) are in place';
GO
