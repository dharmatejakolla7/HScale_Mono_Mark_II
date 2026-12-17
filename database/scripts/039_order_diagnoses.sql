-- HScale: several diagnosis codes per order (idempotent, add-only).
--   * dbo.OrderDiagnoses maps an order to its diagnosis codes. SortOrder 1 is the primary diagnosis, which
--     dbo.Orders.DiagnosisCodeId keeps mirroring so everything that reads that column still works.
--   * Adding or removing a code writes a "Diagnoses" row to dbo.StudyAuditLog and an UPDATED event to the event queue.
--     Codes given while the order is created (the app names the order in HScaleOrderCreate) are part of its CREATED event.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.OrderDiagnoses', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.OrderDiagnoses
    (
        OrderDiagnosisId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_OrderDiagnoses PRIMARY KEY,
        InternalOrderId  BIGINT NOT NULL,
        HospitalId       INT    NOT NULL,
        DiagnosisCodeId  INT    NOT NULL,
        SortOrder        INT    NOT NULL,
        CreatedAt        DATETIME2(0) NOT NULL CONSTRAINT DF_OrderDiagnoses_CreatedAt DEFAULT SYSUTCDATETIME(),
        CONSTRAINT UQ_OrderDiagnoses_Order_Code UNIQUE (InternalOrderId, DiagnosisCodeId),
        CONSTRAINT FK_OrderDiagnoses_Orders FOREIGN KEY (InternalOrderId) REFERENCES dbo.Orders (InternalOrderId) ON DELETE CASCADE,
        CONSTRAINT FK_OrderDiagnoses_DiagnosisCodes FOREIGN KEY (HospitalId, DiagnosisCodeId) REFERENCES dbo.DiagnosisCodes (HospitalId, DiagnosisCodeId)
    );
    CREATE INDEX IX_OrderDiagnoses_Code ON dbo.OrderDiagnoses (HospitalId, DiagnosisCodeId);
    PRINT 'Created table dbo.OrderDiagnoses';
END
GO

-- Existing single diagnoses become the primary entry.
INSERT INTO dbo.OrderDiagnoses (InternalOrderId, HospitalId, DiagnosisCodeId, SortOrder)
SELECT o.InternalOrderId, o.HospitalId, o.DiagnosisCodeId, 1
FROM dbo.Orders o
WHERE o.DiagnosisCodeId IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM dbo.OrderDiagnoses d WHERE d.InternalOrderId = o.InternalOrderId);
GO

CREATE OR ALTER TRIGGER dbo.TR_OrderDiagnoses_Audit
ON dbo.OrderDiagnoses
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;

    DECLARE @CreatingOrder BIGINT = ISNULL(TRY_CAST(SESSION_CONTEXT(N'HScaleOrderCreate') AS BIGINT), 0);
    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    DECLARE @Changes TABLE (InternalOrderId BIGINT PRIMARY KEY, OldList NVARCHAR(MAX), NewList NVARCHAR(MAX));
    INSERT INTO @Changes (InternalOrderId, OldList, NewList)
    SELECT k.InternalOrderId,
           (SELECT STRING_AGG(CONCAT(c.Code, N' ', NCHAR(183), N' ', c.Description), N'; ') WITHIN GROUP (ORDER BY d.SortOrder)
            FROM deleted d JOIN dbo.DiagnosisCodes c ON c.DiagnosisCodeId = d.DiagnosisCodeId WHERE d.InternalOrderId = k.InternalOrderId),
           (SELECT STRING_AGG(CONCAT(c.Code, N' ', NCHAR(183), N' ', c.Description), N'; ') WITHIN GROUP (ORDER BY d.SortOrder)
            FROM inserted d JOIN dbo.DiagnosisCodes c ON c.DiagnosisCodeId = d.DiagnosisCodeId WHERE d.InternalOrderId = k.InternalOrderId)
    FROM (SELECT InternalOrderId FROM inserted UNION SELECT InternalOrderId FROM deleted) k;

    -- A statement that only changes the order of the codes is not logged; rows removed with their order are covered by the order's DELETED.
    DELETE c FROM @Changes c
    WHERE c.InternalOrderId = @CreatingOrder
       OR NOT EXISTS (SELECT 1 FROM dbo.Orders o WHERE o.InternalOrderId = c.InternalOrderId)
       OR ISNULL(c.OldList, N'') COLLATE Latin1_General_BIN2 = ISNULL(c.NewList, N'') COLLATE Latin1_General_BIN2;
    IF NOT EXISTS (SELECT 1 FROM @Changes) RETURN;

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ORM', 'O01', o.InternalPatientId, o.InternalOrderId, o.InternalVisitId, a.ActorId, (SELECT Username FROM dbo.Users WHERE UserId = a.ActorId), 'UPDATED'
    FROM @Changes c JOIN dbo.Orders o ON o.InternalOrderId = c.InternalOrderId
    CROSS APPLY (SELECT COALESCE(o.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
    ORDER BY o.InternalOrderId;

    INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                   EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT c.InternalOrderId, o.AccessionNumber, o.InternalPatientId, o.PatientId, o.HospitalId, h.HospitalName,
           'UPDATED', N'Diagnoses', c.OldList, c.NewList, a.ActorId, u.DisplayName, u.Username
    FROM @Changes c
    JOIN dbo.Orders o ON o.InternalOrderId = c.InternalOrderId
    LEFT JOIN dbo.Hospitals h ON h.HospitalId = o.HospitalId
    CROSS APPLY (SELECT COALESCE(o.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
    LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
    ORDER BY c.InternalOrderId;
END
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.OrderDiagnoses TO [$(APP_LOGIN)];
GO

PRINT 'Order diagnoses (several codes per order) are in place';
GO
