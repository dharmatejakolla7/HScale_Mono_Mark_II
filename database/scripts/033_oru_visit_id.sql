-- HScale: ORU^R01 events carry INTERNALVISITID (idempotent).
--   * 030_visits.sql added EVENT_QUEUE.INTERNALVISITID but only the ORM^O01 triggers wrote it. The result and document
--     triggers from 027_result_events.sql now also write the visit of the order (NULL when the order has no visit).
--   * Existing ORU rows are backfilled from their order.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Results ---------- */

CREATE OR ALTER TRIGGER dbo.TR_OrderResults_Events
ON dbo.OrderResults
AFTER INSERT, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF EXISTS (SELECT 1 FROM inserted)
    BEGIN
        -- HL7 results have no user: the sending application is the actor.
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, INTERNALRESULTID, INTERNALDOCUMENTID,
                                     LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORU', 'R01', i.InternalPatientId, i.InternalOrderId, o.InternalVisitId, i.InternalResultId, i.InternalDocumentId,
               i.LASTUPDATEUSERID,
               LEFT(COALESCE(u.Username, i.LASTUPDATEUSER, CASE WHEN i.ResultSource = 'HL7' THEN COALESCE(i.SendingApplication, N'Interface') END), 100),
               'INSERTED'
        FROM inserted i
        LEFT JOIN dbo.Orders o ON o.InternalOrderId = i.InternalOrderId
        LEFT JOIN dbo.Users u ON u.UserId = i.LASTUPDATEUSERID
        ORDER BY i.InternalResultId;
        RETURN;
    END

    -- Only a result removed on its own (its Report document deleted). One deleted with its order or patient is
    -- covered by that order's ORM^O01 DELETED.
    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, INTERNALRESULTID, INTERNALDOCUMENTID,
                                 LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ORU', 'R01', d.InternalPatientId, d.InternalOrderId, o.InternalVisitId, d.InternalResultId, d.InternalDocumentId,
           @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    LEFT JOIN dbo.Orders o ON o.InternalOrderId = d.InternalOrderId
    WHERE d.InternalDocumentId IS NOT NULL
      AND EXISTS (SELECT 1 FROM dbo.OrderDocuments od WHERE od.InternalDocumentId = d.InternalDocumentId)
    ORDER BY d.InternalResultId;
END
GO

/* ---------- Documents ---------- */

-- Replaces the trigger from 027_result_events.sql.
CREATE OR ALTER TRIGGER dbo.TR_OrderDocuments_Events
ON dbo.OrderDocuments
AFTER INSERT, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);

    IF EXISTS (SELECT 1 FROM inserted)
    BEGIN
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, INTERNALDOCUMENTID,
                                     LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORU', 'R01', i.InternalPatientId, i.InternalOrderId, vo.InternalVisitId, i.InternalDocumentId,
               a.ActorId, COALESCE(u.Username, i.LASTUPDATEUSER), 'INSERTED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        LEFT JOIN dbo.Orders vo ON vo.InternalOrderId = i.InternalOrderId
        WHERE i.DocumentType <> N'Report'
        ORDER BY i.InternalDocumentId;

        -- A Report becomes the order's newest result; that row's trigger writes the ORU^R01 event.
        INSERT INTO dbo.OrderResults (InternalOrderId, HospitalId, InternalPatientId, AccessionNumber, ResultStatus, ResultFormat,
                                      ResultTitle, ResultDateTime, ResultingPhysician, SendingApplication, InternalDocumentId,
                                      ResultSource, LASTUPDATEUSERID, LASTUPDATEUSER)
        SELECT i.InternalOrderId, i.HospitalId, i.InternalPatientId, i.AccessionNumber, 'F', 'PDF',
               i.DocumentTitle, CONVERT(DATETIME2(0), i.UploadedAt), NULL, N'Uploaded', i.InternalDocumentId,
               'MANUAL', a.ActorId, COALESCE(u.Username, i.LASTUPDATEUSER)
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        WHERE i.DocumentType = N'Report';

        INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail, EventAt)
        SELECT i.InternalOrderId, i.AccessionNumber, i.InternalPatientId, o.PatientId, i.HospitalId, h.HospitalName,
               'DOCUMENT_ADDED', a.ActorId, u.DisplayName, COALESCE(u.Username, i.LASTUPDATEUSER),
               LEFT(CONCAT(i.DocumentTitle, N' (', i.DocumentType, N')'), 400), i.UploadedAt
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users u ON u.UserId = a.ActorId
        LEFT JOIN dbo.Orders o ON o.InternalOrderId = i.InternalOrderId
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = i.HospitalId;
    END

    IF EXISTS (SELECT 1 FROM deleted) AND NOT EXISTS (SELECT 1 FROM inserted)
    BEGIN
        -- A deleted Report's DELETED event is written by its result.
        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, INTERNALSTUDYID, INTERNALVISITID, INTERNALDOCUMENTID,
                                     LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ORU', 'R01', d.InternalPatientId, d.InternalOrderId, vo.InternalVisitId, d.InternalDocumentId,
               @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
        FROM deleted d
        LEFT JOIN dbo.Orders vo ON vo.InternalOrderId = d.InternalOrderId
        WHERE d.DocumentType <> N'Report'
        ORDER BY d.InternalDocumentId;

        -- Not for documents removed with their order: the order's own DELETED entry covers them.
        INSERT INTO dbo.StudyAuditLog (InternalOrderId, AccessionNumber, InternalPatientId, PatientId, HospitalId, HospitalName,
                                       EventType, UserId, UserDisplayName, UserName, Detail)
        SELECT d.InternalOrderId, d.AccessionNumber, d.InternalPatientId, o.PatientId, d.HospitalId, h.HospitalName,
               'DOCUMENT_DELETED', @SessionUserId, u.DisplayName, u.Username,
               LEFT(CONCAT(d.DocumentTitle, N' (', d.DocumentType, N')'), 400)
        FROM deleted d
        JOIN dbo.Orders o ON o.InternalOrderId = d.InternalOrderId
        LEFT JOIN dbo.Hospitals h ON h.HospitalId = d.HospitalId
        LEFT JOIN dbo.Users u ON u.UserId = @SessionUserId;
    END
END
GO

/* ---------- Backfill ---------- */

UPDATE eq SET INTERNALVISITID = o.InternalVisitId
FROM dbo.EVENT_QUEUE eq
JOIN dbo.Orders o ON o.InternalOrderId = eq.INTERNALSTUDYID
WHERE eq.MESSAGE_TYPE = 'ORU' AND eq.INTERNALVISITID IS NULL AND o.InternalVisitId IS NOT NULL;
GO

PRINT 'ORU^R01 events carry INTERNALVISITID';
GO
