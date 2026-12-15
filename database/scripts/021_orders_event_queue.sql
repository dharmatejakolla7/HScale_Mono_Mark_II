-- HScale: ORM^O01 events for every order inserted, updated or deleted (idempotent).
--   * INTERNALSTUDYID = Orders.InternalOrderId, INTERNALPATIENTID = the order's patient.
--   * No foreign key on INTERNALSTUDYID: a DELETED event must outlive the order it describes (as for patients).
--   * Actor (LASTUPDATEUSERID): Orders.LASTUPDATEUSERID when the statement sets it, otherwise
--     SESSION_CONTEXT(N'HScaleUserId'). An update that only touches UpdatedAt / LASTUPDATEUSERID writes no event.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

CREATE OR ALTER TRIGGER dbo.TR_Orders_EventQueue
ON dbo.Orders
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF @HasInserted = 1 AND @HasDeleted = 0
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId, COALESCE(i.LASTUPDATEUSERID, i.CreatedBy, @SessionUserId), 'INSERTED'
        FROM inserted i
        ORDER BY i.InternalOrderId;
        RETURN;
    END

    IF @HasInserted = 1 AND @HasDeleted = 1
    BEGIN
        IF NOT EXISTS
        (
            SELECT 1
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(N'dbo.Orders')
              AND c.name NOT IN (N'UpdatedAt', N'LASTUPDATEUSERID')
              AND c.is_computed = 0
              AND TYPE_NAME(c.system_type_id) <> N'timestamp'
              AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                  & POWER(2, (c.column_id - 1) % 8) <> 0
        )
            RETURN;

        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, EVENT_REASON)
        SELECT 'ORM', 'O01', i.InternalPatientId, i.InternalOrderId,
               COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId), 'UPDATED'
        FROM inserted i
        ORDER BY i.InternalOrderId;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, LASTUPDATEUSERID, EVENT_REASON)
    SELECT 'ORM', 'O01', d.InternalPatientId, d.InternalOrderId, @SessionUserId, 'DELETED'
    FROM deleted d
    ORDER BY d.InternalOrderId;
END
GO

/*
  Deletes an order, recording the actor for its ORM^O01 DELETED event.
  Result: OK | NOT_FOUND | STALE.
*/
CREATE OR ALTER PROCEDURE dbo.usp_Orders_Delete
    @InternalOrderId BIGINT,
    @Version         BINARY(8),
    @ActorId         INT
AS
BEGIN
    SET NOCOUNT ON;
    SET XACT_ABORT ON;

    DECLARE @Result VARCHAR(20) = 'OK', @RowVer BINARY(8), @Found BIT = 0;

    BEGIN TRY
        BEGIN TRAN;

        SELECT @RowVer = RowVer, @Found = 1
        FROM dbo.Orders WITH (UPDLOCK, HOLDLOCK)
        WHERE InternalOrderId = @InternalOrderId;

        IF @Found = 0                SET @Result = 'NOT_FOUND';
        ELSE IF @RowVer <> @Version  SET @Result = 'STALE';

        IF @Result = 'OK'
        BEGIN
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = @ActorId;
            DELETE FROM dbo.Orders WHERE InternalOrderId = @InternalOrderId;
            EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
            COMMIT;
        END
        ELSE
            ROLLBACK;
    END TRY
    BEGIN CATCH
        IF @@TRANCOUNT > 0 ROLLBACK;
        -- Pooled connections keep their session context, so never leave the actor set behind.
        EXEC sys.sp_set_session_context @key = N'HScaleUserId', @value = NULL;
        THROW;
    END CATCH

    SELECT @Result AS Result;
END
GO

GRANT EXECUTE ON OBJECT::dbo.usp_Orders_Delete TO [$(APP_LOGIN)];
GO

PRINT 'Orders write ORM^O01 events to EVENT_QUEUE';
GO
