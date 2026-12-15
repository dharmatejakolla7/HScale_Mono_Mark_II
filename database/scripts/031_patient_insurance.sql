/*
  031_patient_insurance.sql
  Patient insurance: any number of policies per patient, each at a level (Primary / Secondary / Tertiary / Other)
  and either active or inactive, in their own table dbo.PatientInsurances:
    InternalPatientId   -> dbo.Patients (InternalPatientId)            (ON DELETE CASCADE, like the documents)
    InsuranceCompanyId  -> dbo.InsuranceCompanies (InsuranceCompanyId)

  Events and audit:
    - Registering a patient together with insurance writes ONE ADT^A04 (the one the Patients trigger writes);
      the policies inserted in the same transaction add no event.
    - Adding / changing / deactivating a policy later writes ADT^A08 (patient updated). Several policy changes in
      one transaction, or a policy change in the same transaction as a patient change, still write one event.
    - Every policy change is recorded in dbo.PatientAuditLog under the patient.
  A transaction is told apart from another by CURRENT_TRANSACTION_ID(), kept in SESSION_CONTEXT per patient range,
  so nothing needs resetting and a later transaction on the same connection is never affected.

  Re-runnable. Run with sqlcmd -I (QUOTED_IDENTIFIER ON) as database/setup.js does.
*/
USE [$(DB_NAME)];
GO

IF OBJECT_ID(N'dbo.PatientInsurances', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.PatientInsurances
    (
        InternalPatientInsuranceId BIGINT IDENTITY(1,1) NOT NULL CONSTRAINT PK_PatientInsurances PRIMARY KEY,
        InternalPatientId   BIGINT        NOT NULL
                            CONSTRAINT FK_PatientInsurances_Patients REFERENCES dbo.Patients (InternalPatientId) ON DELETE CASCADE,
        InsuranceCompanyId  INT           NOT NULL
                            CONSTRAINT FK_PatientInsurances_InsuranceCompanies REFERENCES dbo.InsuranceCompanies (InsuranceCompanyId),
        InsuranceLevel      NVARCHAR(10)  NOT NULL
                            CONSTRAINT CK_PatientInsurances_Level CHECK (InsuranceLevel IN (N'Primary', N'Secondary', N'Tertiary', N'Other')),
        PolicyNumber        NVARCHAR(50)  NOT NULL,
        GroupNumber         NVARCHAR(50)  NULL,
        PlanName            NVARCHAR(100) NULL,
        SubscriberRelationship NVARCHAR(20) NOT NULL
                            CONSTRAINT DF_PatientInsurances_Relationship DEFAULT N'Self'
                            CONSTRAINT CK_PatientInsurances_Relationship CHECK (SubscriberRelationship IN (N'Self', N'Spouse', N'Child', N'Parent', N'Other')),
        SubscriberName      NVARCHAR(150) NULL,
        SubscriberBirthDate DATE          NULL,
        EffectiveDate       DATE          NULL,
        ExpirationDate      DATE          NULL,
        IsActive            BIT           NOT NULL CONSTRAINT DF_PatientInsurances_IsActive DEFAULT 1,
        Notes               NVARCHAR(500) NULL,
        RowVer              ROWVERSION    NOT NULL,
        CreatedAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_PatientInsurances_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt           DATETIME2(3)  NOT NULL CONSTRAINT DF_PatientInsurances_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID    INT           NULL,
        LASTUPDATEUSER      NVARCHAR(100) NULL,
        CONSTRAINT CK_PatientInsurances_Dates CHECK (EffectiveDate IS NULL OR ExpirationDate IS NULL OR ExpirationDate >= EffectiveDate)
    );
    CREATE INDEX IX_PatientInsurances_Patient ON dbo.PatientInsurances (InternalPatientId, IsActive, InsuranceLevel);
    CREATE INDEX IX_PatientInsurances_Company ON dbo.PatientInsurances (InsuranceCompanyId);
    PRINT 'Created table dbo.PatientInsurances';
END
GO

/* ---------- Telling the triggers what this transaction already wrote ---------- */

-- Remembers, for the current transaction, the patients (an id range) that @Name has been recorded for.
CREATE OR ALTER PROCEDURE dbo.usp_Tx_MarkPatients
    @Name NVARCHAR(40),
    @From BIGINT,
    @To   BIGINT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Tx BIGINT = CURRENT_TRANSACTION_ID();
    DECLARE @KeyTx NVARCHAR(128) = CONCAT(@Name, N'Tx');
    DECLARE @KeyLo NVARCHAR(128) = CONCAT(@Name, N'Lo');
    DECLARE @KeyHi NVARCHAR(128) = CONCAT(@Name, N'Hi');
    DECLARE @Lo BIGINT = @From, @Hi BIGINT = @To;

    -- The same transaction marking again widens the range.
    IF TRY_CAST(SESSION_CONTEXT(@KeyTx) AS BIGINT) = @Tx
    BEGIN
        SET @Lo = (SELECT MIN(v) FROM (VALUES (TRY_CAST(SESSION_CONTEXT(@KeyLo) AS BIGINT)), (@From)) x (v));
        SET @Hi = (SELECT MAX(v) FROM (VALUES (TRY_CAST(SESSION_CONTEXT(@KeyHi) AS BIGINT)), (@To))   x (v));
    END

    EXEC sys.sp_set_session_context @KeyTx, @Tx;
    EXEC sys.sp_set_session_context @KeyLo, @Lo;
    EXEC sys.sp_set_session_context @KeyHi, @Hi;
END
GO

-- 1 when @Name was recorded for this patient earlier in the current transaction.
CREATE OR ALTER FUNCTION dbo.fn_Tx_PatientMarked (@Name NVARCHAR(40), @PatientId BIGINT)
RETURNS BIT
AS
BEGIN
    DECLARE @KeyTx NVARCHAR(128) = CONCAT(@Name, N'Tx');
    DECLARE @KeyLo NVARCHAR(128) = CONCAT(@Name, N'Lo');
    DECLARE @KeyHi NVARCHAR(128) = CONCAT(@Name, N'Hi');
    RETURN CASE WHEN TRY_CAST(SESSION_CONTEXT(@KeyTx) AS BIGINT) = CURRENT_TRANSACTION_ID()
                 AND @PatientId BETWEEN TRY_CAST(SESSION_CONTEXT(@KeyLo) AS BIGINT) AND TRY_CAST(SESSION_CONTEXT(@KeyHi) AS BIGINT)
                THEN 1 ELSE 0 END;
END
GO

/* ---------- Patients: the A04 / A08 it writes is remembered for the transaction ---------- */

-- Replaces the trigger from 024_last_update_user.sql: unchanged except the two marks (HScaleAdt, HScaleNewPatient).
CREATE OR ALTER TRIGGER dbo.TR_Patients_EventQueue
ON dbo.Patients
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- The PatientId fill-in below updates dbo.Patients; never treat that as a second event.
    IF TRIGGER_NESTLEVEL(@@PROCID) > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);
    DECLARE @Lo BIGINT, @Hi BIGINT;

    IF @HasInserted = 1 AND @HasDeleted = 0
    BEGIN
        UPDATE p
        SET PatientId = CONCAT(p.IssuerOfPatientId, p.InternalPatientId)
        FROM dbo.Patients p
        JOIN inserted i ON i.InternalPatientId = p.InternalPatientId
        WHERE p.PatientId LIKE N'~AUTO~%';

        INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
        SELECT i.InternalPatientId, h.HospitalId, COALESCE(i.LASTUPDATEUSERID, @SessionUserId)
        FROM inserted i
        JOIN dbo.Hospitals h ON h.IssuerOfPatientId = i.IssuerOfPatientId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = h.HospitalId);

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ADT', 'A04', i.InternalPatientId, a.ActorId, COALESCE(au.Username, CASE WHEN a.ActorId IS NULL THEN i.LASTUPDATEUSER END), 'INSERTED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(i.LASTUPDATEUSERID, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalPatientId;

        SELECT @Lo = MIN(InternalPatientId), @Hi = MAX(InternalPatientId) FROM inserted;
        EXEC dbo.usp_Tx_MarkPatients N'HScaleAdt', @Lo, @Hi;
        EXEC dbo.usp_Tx_MarkPatients N'HScaleNewPatient', @Lo, @Hi;
        RETURN;
    END

    IF @HasInserted = 1 AND @HasDeleted = 1
    BEGIN
        IF NOT EXISTS
        (
            SELECT 1
            FROM sys.columns c
            WHERE c.object_id = OBJECT_ID(N'dbo.Patients')
              AND c.name NOT IN (N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
              AND c.is_computed = 0
              AND TYPE_NAME(c.system_type_id) <> N'timestamp'
              AND CAST(SUBSTRING(COLUMNS_UPDATED(), (c.column_id - 1) / 8 + 1, 1) AS INT)
                  & POWER(2, (c.column_id - 1) % 8) <> 0
        )
            RETURN;

        DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
        DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;

        -- A changed issuer also makes the patient visible at that issuer's hospital.
        INSERT INTO dbo.PatientHospitals (InternalPatientId, HospitalId, LinkedBy)
        SELECT i.InternalPatientId, h.HospitalId, @SessionUserId
        FROM inserted i
        JOIN dbo.Hospitals h ON h.IssuerOfPatientId = i.IssuerOfPatientId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = h.HospitalId);

        INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
        SELECT 'ADT', 'A08', i.InternalPatientId, a.ActorId,
               COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END), 'UPDATED'
        FROM inserted i
        CROSS APPLY (SELECT COALESCE(CASE WHEN @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END, @SessionUserId) AS ActorId) a
        LEFT JOIN dbo.Users au ON au.UserId = a.ActorId
        ORDER BY i.InternalPatientId;

        SELECT @Lo = MIN(InternalPatientId), @Hi = MAX(InternalPatientId) FROM inserted;
        EXEC dbo.usp_Tx_MarkPatients N'HScaleAdt', @Lo, @Hi;
        RETURN;
    END

    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ADT', 'A23', d.InternalPatientId, @SessionUserId, (SELECT Username FROM dbo.Users WHERE UserId = @SessionUserId), 'DELETED'
    FROM deleted d
    ORDER BY d.InternalPatientId;
END
GO

/* ---------- PatientInsurances: at most one ACTIVE policy per patient at Primary, Secondary and Tertiary ---------- */

CREATE OR ALTER TRIGGER dbo.TR_PatientInsurances_Rules
ON dbo.PatientInsurances
AFTER INSERT, UPDATE
AS
BEGIN
    SET NOCOUNT ON;
    IF EXISTS
    (
        SELECT 1
        FROM inserted i
        JOIN dbo.PatientInsurances x
          ON x.InternalPatientId = i.InternalPatientId
         AND x.InsuranceLevel = i.InsuranceLevel
         AND x.InternalPatientInsuranceId <> i.InternalPatientInsuranceId
        WHERE i.IsActive = 1 AND x.IsActive = 1 AND i.InsuranceLevel <> N'Other'
    )
        THROW 51002, 'A patient can have only one active policy at each of the Primary, Secondary and Tertiary levels.', 1;

    -- A policy belongs to a hospital's insurance company; that hospital must be one the patient is linked to.
    IF EXISTS
    (
        SELECT 1
        FROM inserted i
        JOIN dbo.InsuranceCompanies ic ON ic.InsuranceCompanyId = i.InsuranceCompanyId
        WHERE NOT EXISTS (SELECT 1 FROM dbo.PatientHospitals ph WHERE ph.InternalPatientId = i.InternalPatientId AND ph.HospitalId = ic.HospitalId)
    )
        THROW 51003, 'The insurance company belongs to a hospital the patient is not registered at.', 1;
END
GO

/* ---------- PatientInsurances: ADT^A08 and the patient audit log ---------- */

CREATE OR ALTER TRIGGER dbo.TR_PatientInsurances_Changes
ON dbo.PatientInsurances
AFTER INSERT, UPDATE, DELETE
AS
BEGIN
    SET NOCOUNT ON;
    -- Skips the LASTUPDATEUSER fill-in, which updates this table again.
    IF TRIGGER_NESTLEVEL() > 1 RETURN;

    DECLARE @HasInserted BIT = CASE WHEN EXISTS (SELECT 1 FROM inserted) THEN 1 ELSE 0 END;
    DECLARE @HasDeleted  BIT = CASE WHEN EXISTS (SELECT 1 FROM deleted)  THEN 1 ELSE 0 END;
    IF @HasInserted = 0 AND @HasDeleted = 0 RETURN;

    DECLARE @SessionUserId INT = TRY_CAST(SESSION_CONTEXT(N'HScaleUserId') AS INT);
    DECLARE @ActorColumnSet BIT = CASE WHEN UPDATE(LASTUPDATEUSERID) THEN 1 ELSE 0 END;
    DECLARE @NameColumnSet  BIT = CASE WHEN UPDATE(LASTUPDATEUSER) THEN 1 ELSE 0 END;
    DECLARE @Minute VARCHAR(16) = CONVERT(VARCHAR(16), SYSUTCDATETIME(), 120);

    -- One row per policy touched: I(nserted), U(pdated) or D(eleted). Rows of patients that no longer exist
    -- (a cascade from deleting the patient) are left out.
    DECLARE @C TABLE
    (
        Seq        INT IDENTITY(1,1) PRIMARY KEY,
        PolicyId   BIGINT NOT NULL,
        PatientId  BIGINT NOT NULL,
        PatientKey NVARCHAR(64),
        Kind       CHAR(1) NOT NULL,
        ActorId    INT,
        ActorName  NVARCHAR(100),
        Prefix     NVARCHAR(200),
        Summary    NVARCHAR(400),
        NewJson    NVARCHAR(MAX),
        OldJson    NVARCHAR(MAX)
    );

    INSERT INTO @C (PolicyId, PatientId, PatientKey, Kind, ActorId, ActorName, Prefix, Summary, NewJson, OldJson)
    SELECT x.InternalPatientInsuranceId, x.InternalPatientId, p.PatientId,
           CASE WHEN d.InternalPatientInsuranceId IS NULL THEN 'I' WHEN i.InternalPatientInsuranceId IS NULL THEN 'D' ELSE 'U' END,
           a.ActorId,
           COALESCE(au.Username, CASE WHEN a.ActorId IS NULL AND @NameColumnSet = 1 THEN i.LASTUPDATEUSER END),
           CASE WHEN x.InsuranceLevel = N'Other' THEN CONCAT(N'Other insurance (', ic.CompanyName, N')') ELSE CONCAT(x.InsuranceLevel, N' insurance') END,
           LEFT(CONCAT(ic.CompanyName, N' - policy ', x.PolicyNumber,
                       CASE WHEN x.GroupNumber IS NOT NULL THEN CONCAT(N' - group ', x.GroupNumber) END,
                       CASE WHEN x.IsActive = 0 THEN N' - inactive' END), 400),
           CASE WHEN i.InternalPatientInsuranceId IS NOT NULL AND d.InternalPatientInsuranceId IS NOT NULL THEN
                (SELECT * FROM inserted n WHERE n.InternalPatientInsuranceId = x.InternalPatientInsuranceId
                 FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) END,
           CASE WHEN i.InternalPatientInsuranceId IS NOT NULL AND d.InternalPatientInsuranceId IS NOT NULL THEN
                (SELECT * FROM deleted o WHERE o.InternalPatientInsuranceId = x.InternalPatientInsuranceId
                 FOR JSON PATH, WITHOUT_ARRAY_WRAPPER, INCLUDE_NULL_VALUES) END
    FROM (SELECT InternalPatientInsuranceId, InternalPatientId, InsuranceCompanyId, InsuranceLevel, PolicyNumber, GroupNumber, IsActive FROM inserted
          UNION
          SELECT InternalPatientInsuranceId, InternalPatientId, InsuranceCompanyId, InsuranceLevel, PolicyNumber, GroupNumber, IsActive FROM deleted
          WHERE InternalPatientInsuranceId NOT IN (SELECT InternalPatientInsuranceId FROM inserted)) x
    JOIN dbo.Patients p ON p.InternalPatientId = x.InternalPatientId
    JOIN dbo.InsuranceCompanies ic ON ic.InsuranceCompanyId = x.InsuranceCompanyId
    LEFT JOIN inserted i ON i.InternalPatientInsuranceId = x.InternalPatientInsuranceId
    LEFT JOIN deleted  d ON d.InternalPatientInsuranceId = x.InternalPatientInsuranceId
    CROSS APPLY (SELECT COALESCE(CASE WHEN i.InternalPatientInsuranceId IS NOT NULL AND @ActorColumnSet = 1 THEN i.LASTUPDATEUSERID END,
                                 @SessionUserId) AS ActorId) a
    LEFT JOIN dbo.Users au ON au.UserId = a.ActorId;

    -- Field by field for an update (every column is compared, so none needs listing twice).
    DECLARE @F TABLE (Seq INT NOT NULL, Label NVARCHAR(128) NOT NULL, OldValue NVARCHAR(MAX), NewValue NVARCHAR(MAX));
    INSERT INTO @F (Seq, Label, OldValue, NewValue)
    SELECT c.Seq,
           CASE n.[key] WHEN N'InsuranceLevel' THEN N'Level' WHEN N'InsuranceCompanyId' THEN N'Insurance company'
                        WHEN N'PolicyNumber' THEN N'Policy number' WHEN N'GroupNumber' THEN N'Group number'
                        WHEN N'PlanName' THEN N'Plan name' WHEN N'SubscriberRelationship' THEN N'Subscriber relationship'
                        WHEN N'SubscriberName' THEN N'Subscriber name' WHEN N'SubscriberBirthDate' THEN N'Subscriber date of birth'
                        WHEN N'EffectiveDate' THEN N'Effective date' WHEN N'ExpirationDate' THEN N'Expiration date'
                        WHEN N'IsActive' THEN N'Status' ELSE n.[key] END,
           CASE n.[key] WHEN N'InsuranceCompanyId' THEN (SELECT CompanyName FROM dbo.InsuranceCompanies WHERE InsuranceCompanyId = TRY_CAST(o.value AS INT))
                        WHEN N'IsActive' THEN CASE o.value WHEN N'true' THEN N'Active' WHEN N'false' THEN N'Inactive' END
                        ELSE o.value END,
           CASE n.[key] WHEN N'InsuranceCompanyId' THEN (SELECT CompanyName FROM dbo.InsuranceCompanies WHERE InsuranceCompanyId = TRY_CAST(n.value AS INT))
                        WHEN N'IsActive' THEN CASE n.value WHEN N'true' THEN N'Active' WHEN N'false' THEN N'Inactive' END
                        ELSE n.value END
    FROM @C c
    CROSS APPLY OPENJSON(c.NewJson) n
    OUTER APPLY (SELECT TOP (1) value FROM OPENJSON(c.OldJson) WHERE [key] = n.[key]) o
    WHERE c.Kind = 'U'
      AND n.[key] NOT IN (N'InternalPatientInsuranceId', N'InternalPatientId', N'RowVer', N'CreatedAt', N'UpdatedAt', N'LASTUPDATEUSERID', N'LASTUPDATEUSER')
      -- Binary comparison: a change of letter case is a change.
      AND EXISTS (SELECT n.value COLLATE Latin1_General_BIN2 EXCEPT SELECT o.value COLLATE Latin1_General_BIN2);

    -- An update that changed nothing that matters (only UpdatedAt / the user) is not a change.
    DELETE c FROM @C c WHERE c.Kind = 'U' AND NOT EXISTS (SELECT 1 FROM @F f WHERE f.Seq = c.Seq);
    IF NOT EXISTS (SELECT 1 FROM @C) RETURN;

    /* Audit: a policy added while registering joins the registration entry; the rest of one transaction is one entry. */
    INSERT INTO dbo.PatientAuditLog (ChangeSetId, InternalPatientId, PatientId, EventType, FieldName, OldValue, NewValue, UserId, UserDisplayName, UserName)
    SELECT COALESCE(CASE WHEN reg.IsNew = 1 THEN (SELECT TOP (1) l.ChangeSetId FROM dbo.PatientAuditLog l
                                                  WHERE l.InternalPatientId = r.PatientId AND l.EventType = 'REGISTERED'
                                                  ORDER BY l.AuditId DESC) END,
                    CONVERT(UNIQUEIDENTIFIER, HASHBYTES('MD5', CONCAT(N'insurance:', CURRENT_TRANSACTION_ID(), N':', r.PatientId, N':', @Minute)))),
           r.PatientId, r.PatientKey,
           CASE WHEN reg.IsNew = 1 THEN 'REGISTERED' ELSE 'UPDATED' END,
           LEFT(r.FieldName, 128), r.OldValue, r.NewValue, r.ActorId, u.DisplayName, COALESCE(u.Username, r.ActorName)
    FROM (SELECT c.Seq, c.PatientId, c.PatientKey, c.ActorId, c.ActorName,
                 CASE WHEN c.Kind = 'U' THEN CONCAT(c.Prefix, N' - ', f.Label) ELSE c.Prefix END AS FieldName,
                 CASE WHEN c.Kind = 'D' THEN c.Summary WHEN c.Kind = 'U' THEN f.OldValue END AS OldValue,
                 CASE WHEN c.Kind = 'I' THEN c.Summary WHEN c.Kind = 'U' THEN f.NewValue END AS NewValue,
                 f.OldValue AS FOld
          FROM @C c LEFT JOIN @F f ON f.Seq = c.Seq) r
    CROSS APPLY (SELECT dbo.fn_Tx_PatientMarked(N'HScaleNewPatient', r.PatientId) AS IsNew) reg
    LEFT JOIN dbo.Users u ON u.UserId = r.ActorId
    ORDER BY r.Seq;

    /* ADT^A08: one per patient, unless this transaction already wrote that patient's ADT event. */
    INSERT INTO dbo.EVENT_QUEUE (MESSAGE_TYPE, MESSAGE_EVENT, INTERNALPATIENTID, LASTUPDATEUSERID, LASTUPDATEUSER, EVENT_REASON)
    SELECT 'ADT', 'A08', g.PatientId, g.ActorId, COALESCE(au.Username, g.ActorName), 'UPDATED'
    FROM (SELECT c.PatientId,
                 (SELECT TOP (1) x.ActorId FROM @C x WHERE x.PatientId = c.PatientId ORDER BY x.Seq) AS ActorId,
                 (SELECT TOP (1) x.ActorName FROM @C x WHERE x.PatientId = c.PatientId ORDER BY x.Seq) AS ActorName
          FROM @C c GROUP BY c.PatientId) g
    LEFT JOIN dbo.Users au ON au.UserId = g.ActorId
    WHERE dbo.fn_Tx_PatientMarked(N'HScaleAdt', g.PatientId) = 0
    ORDER BY g.PatientId;

    DECLARE @Lo BIGINT, @Hi BIGINT;
    SELECT @Lo = MIN(PatientId), @Hi = MAX(PatientId) FROM @C;
    EXEC dbo.usp_Tx_MarkPatients N'HScaleAdt', @Lo, @Hi;
END
GO

EXEC dbo.usp_Schema_TrackLastUpdateUser @Table = N'PatientInsurances';
GO

GRANT SELECT, INSERT, UPDATE ON dbo.PatientInsurances TO [$(APP_LOGIN)];
GO

PRINT 'Patient insurance is in place';
GO
