-- HScale: per-hospital procedure codes, diagnosis codes and insurance companies (idempotent).
--   * Each hospital keeps its own lists; codes are unique within a hospital.
--   * dbo.usp_Hospital_SeedCatalogs adds the standard code lists (and, on request, sample insurance
--     companies) to a hospital, skipping anything it already has. New hospitals get the code lists by trigger.
--   * CPT codes are AMA-maintained; the descriptions here are HScale's own plain-language summaries.
--     ICD-10-CM codes and titles are published by CMS/NCHS. Fees and durations are placeholders.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* ---------- Procedure codes ---------- */

IF OBJECT_ID(N'dbo.ProcedureCodes', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.ProcedureCodes
    (
        ProcedureCodeId  INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_ProcedureCodes PRIMARY KEY,
        HospitalId       INT            NOT NULL CONSTRAINT FK_ProcedureCodes_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        Code             NVARCHAR(10)   NOT NULL,
        CodeSystem       VARCHAR(10)    NOT NULL CONSTRAINT CK_ProcedureCodes_CodeSystem CHECK (CodeSystem IN ('CPT', 'HCPCS', 'Local')),
        Description      NVARCHAR(300)  NOT NULL,
        ModalityCode     VARCHAR(16)    NULL CONSTRAINT FK_ProcedureCodes_Modalities REFERENCES dbo.Modalities (ModalityCode),
        BodyPart         NVARCHAR(60)   NULL,
        StandardFee      DECIMAL(10, 2) NULL CONSTRAINT CK_ProcedureCodes_StandardFee CHECK (StandardFee >= 0),
        DurationMinutes  INT            NULL CONSTRAINT CK_ProcedureCodes_Duration CHECK (DurationMinutes BETWEEN 1 AND 1440),
        RequiresContrast BIT            NOT NULL CONSTRAINT DF_ProcedureCodes_RequiresContrast DEFAULT 0,
        IsActive         BIT            NOT NULL CONSTRAINT DF_ProcedureCodes_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)   NOT NULL CONSTRAINT DF_ProcedureCodes_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)   NOT NULL CONSTRAINT DF_ProcedureCodes_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT            NULL,
        RowVer           ROWVERSION     NOT NULL
    );
    CREATE UNIQUE INDEX UX_ProcedureCodes_Hospital_Code ON dbo.ProcedureCodes (HospitalId, Code);
    PRINT 'Created table dbo.ProcedureCodes';
END
GO

/* ---------- Diagnosis codes ---------- */

IF OBJECT_ID(N'dbo.DiagnosisCodes', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DiagnosisCodes
    (
        DiagnosisCodeId  INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DiagnosisCodes PRIMARY KEY,
        HospitalId       INT           NOT NULL CONSTRAINT FK_DiagnosisCodes_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        Code             NVARCHAR(10)  NOT NULL,
        CodeSystem       VARCHAR(10)   NOT NULL CONSTRAINT CK_DiagnosisCodes_CodeSystem CHECK (CodeSystem IN ('ICD-10-CM', 'ICD-10', 'Local')),
        Description      NVARCHAR(300) NOT NULL,
        Category         NVARCHAR(100) NULL,
        IsBillable       BIT           NOT NULL CONSTRAINT DF_DiagnosisCodes_IsBillable DEFAULT 1,
        IsActive         BIT           NOT NULL CONSTRAINT DF_DiagnosisCodes_IsActive DEFAULT 1,
        CreatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_DiagnosisCodes_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt        DATETIME2(3)  NOT NULL CONSTRAINT DF_DiagnosisCodes_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID INT           NULL,
        RowVer           ROWVERSION    NOT NULL
    );
    CREATE UNIQUE INDEX UX_DiagnosisCodes_Hospital_Code ON dbo.DiagnosisCodes (HospitalId, Code);
    PRINT 'Created table dbo.DiagnosisCodes';
END
GO

/* ---------- Insurance companies ---------- */

IF OBJECT_ID(N'dbo.InsuranceCompanies', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.InsuranceCompanies
    (
        InsuranceCompanyId       INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_InsuranceCompanies PRIMARY KEY,
        HospitalId               INT            NOT NULL CONSTRAINT FK_InsuranceCompanies_Hospitals REFERENCES dbo.Hospitals (HospitalId),
        CompanyName              NVARCHAR(200)  NOT NULL,
        -- Electronic (EDI) payer id used on claims.
        PayerId                  NVARCHAR(20)   NULL,
        PayerType                NVARCHAR(40)   NOT NULL
                                 CONSTRAINT CK_InsuranceCompanies_PayerType CHECK (PayerType IN
                                     (N'Commercial', N'HMO', N'PPO', N'Medicare', N'Medicare Advantage', N'Medicaid',
                                      N'Workers Compensation', N'Auto / Liability', N'Government', N'Other')),
        Phone                    NVARCHAR(30)   NULL,
        Fax                      NVARCHAR(30)   NULL,
        Email                    NVARCHAR(256)  NULL,
        Website                  NVARCHAR(200)  NULL,
        AddressLine1             NVARCHAR(200)  NULL,
        AddressLine2             NVARCHAR(200)  NULL,
        City                     NVARCHAR(100)  NULL,
        StateProvince            NVARCHAR(100)  NULL,
        PostalCode               NVARCHAR(20)   NULL,
        Country                  NVARCHAR(100)  NULL,
        ContactName              NVARCHAR(150)  NULL,
        ContactPhone             NVARCHAR(30)   NULL,
        ContactEmail             NVARCHAR(256)  NULL,
        -- Days after the date of service within which a claim must reach the payer.
        ClaimFilingDays          INT            NULL CONSTRAINT CK_InsuranceCompanies_ClaimFilingDays CHECK (ClaimFilingDays BETWEEN 1 AND 3650),
        RequiresPreauthorization BIT            NOT NULL CONSTRAINT DF_InsuranceCompanies_Preauth DEFAULT 0,
        Notes                    NVARCHAR(1000) NULL,
        IsActive                 BIT            NOT NULL CONSTRAINT DF_InsuranceCompanies_IsActive DEFAULT 1,
        CreatedAt                DATETIME2(3)   NOT NULL CONSTRAINT DF_InsuranceCompanies_CreatedAt DEFAULT SYSUTCDATETIME(),
        UpdatedAt                DATETIME2(3)   NOT NULL CONSTRAINT DF_InsuranceCompanies_UpdatedAt DEFAULT SYSUTCDATETIME(),
        LASTUPDATEUSERID         INT            NULL,
        RowVer                   ROWVERSION     NOT NULL
    );
    CREATE UNIQUE INDEX UX_InsuranceCompanies_Hospital_Name ON dbo.InsuranceCompanies (HospitalId, CompanyName);
    PRINT 'Created table dbo.InsuranceCompanies';
END
GO

/* ---------- Standard lists ---------- */

CREATE OR ALTER PROCEDURE dbo.usp_Hospital_SeedCatalogs
    @HospitalId             INT,
    @IncludeSampleInsurance BIT = 0
AS
BEGIN
    SET NOCOUNT ON;

    INSERT INTO dbo.ProcedureCodes (HospitalId, Code, CodeSystem, Description, ModalityCode, BodyPart, StandardFee, DurationMinutes, RequiresContrast)
    SELECT @HospitalId, s.Code, s.CodeSystem, s.Description, s.ModalityCode, s.BodyPart, s.StandardFee, s.DurationMinutes, s.RequiresContrast
    FROM (VALUES
        -- CT
        (N'70450', 'CPT',   N'CT head or brain, without contrast',                                  'CT', N'Head',        250.00, 15, 0),
        (N'70460', 'CPT',   N'CT head or brain, with contrast',                                     'CT', N'Head',        320.00, 20, 1),
        (N'70470', 'CPT',   N'CT head or brain, without and with contrast',                         'CT', N'Head',        380.00, 25, 1),
        (N'70486', 'CPT',   N'CT maxillofacial area (sinuses), without contrast',                   'CT', N'Face',        260.00, 15, 0),
        (N'71250', 'CPT',   N'CT chest (thorax), without contrast',                                 'CT', N'Chest',       300.00, 15, 0),
        (N'71260', 'CPT',   N'CT chest (thorax), with contrast',                                    'CT', N'Chest',       360.00, 20, 1),
        (N'71275', 'CPT',   N'CT angiography of the chest, including post-processing',              'CT', N'Chest',       450.00, 25, 1),
        (N'72125', 'CPT',   N'CT cervical spine, without contrast',                                 'CT', N'Cervical spine', 280.00, 15, 0),
        (N'72131', 'CPT',   N'CT lumbar spine, without contrast',                                   'CT', N'Lumbar spine', 280.00, 15, 0),
        (N'74176', 'CPT',   N'CT abdomen and pelvis, without contrast',                             'CT', N'Abdomen / pelvis', 400.00, 20, 0),
        (N'74177', 'CPT',   N'CT abdomen and pelvis, with contrast',                                'CT', N'Abdomen / pelvis', 480.00, 25, 1),
        (N'74178', 'CPT',   N'CT abdomen and pelvis, without and with contrast',                    'CT', N'Abdomen / pelvis', 560.00, 30, 1),
        -- MRI
        (N'70551', 'CPT',   N'MRI brain, without contrast',                                         'MR', N'Head',        600.00, 40, 0),
        (N'70553', 'CPT',   N'MRI brain, without and with contrast',                                'MR', N'Head',        800.00, 55, 1),
        (N'72141', 'CPT',   N'MRI cervical spine, without contrast',                                'MR', N'Cervical spine', 620.00, 40, 0),
        (N'72148', 'CPT',   N'MRI lumbar spine, without contrast',                                  'MR', N'Lumbar spine', 620.00, 40, 0),
        (N'73721', 'CPT',   N'MRI joint of lower extremity (e.g. knee), without contrast',          'MR', N'Knee',        580.00, 40, 0),
        -- X-ray
        (N'71045', 'CPT',   N'X-ray chest, single view',                                            'DX', N'Chest',        45.00,  5, 0),
        (N'71046', 'CPT',   N'X-ray chest, 2 views',                                                'DX', N'Chest',        60.00, 10, 0),
        (N'72040', 'CPT',   N'X-ray cervical spine, 2 or 3 views',                                  'DX', N'Cervical spine', 70.00, 10, 0),
        (N'72100', 'CPT',   N'X-ray lumbosacral spine, 2 or 3 views',                               'DX', N'Lumbar spine',  70.00, 10, 0),
        (N'73030', 'CPT',   N'X-ray shoulder, minimum of 2 views',                                  'DX', N'Shoulder',      55.00, 10, 0),
        (N'73110', 'CPT',   N'X-ray wrist, minimum of 3 views',                                     'DX', N'Wrist',         55.00, 10, 0),
        (N'73130', 'CPT',   N'X-ray hand, minimum of 3 views',                                      'DX', N'Hand',          55.00, 10, 0),
        (N'73562', 'CPT',   N'X-ray knee, 3 views',                                                 'DX', N'Knee',          60.00, 10, 0),
        (N'73610', 'CPT',   N'X-ray ankle, minimum of 3 views',                                     'DX', N'Ankle',         55.00, 10, 0),
        (N'73630', 'CPT',   N'X-ray foot, minimum of 3 views',                                      'DX', N'Foot',          55.00, 10, 0),
        (N'74018', 'CPT',   N'X-ray abdomen, single view',                                          'DX', N'Abdomen',       50.00,  5, 0),
        -- Ultrasound
        (N'76536', 'CPT',   N'Ultrasound soft tissues of head and neck (e.g. thyroid)',             'US', N'Neck',         180.00, 20, 0),
        (N'76700', 'CPT',   N'Ultrasound abdomen, complete',                                        'US', N'Abdomen',      220.00, 30, 0),
        (N'76705', 'CPT',   N'Ultrasound abdomen, limited',                                         'US', N'Abdomen',      160.00, 20, 0),
        (N'76770', 'CPT',   N'Ultrasound retroperitoneum (kidneys), complete',                      'US', N'Kidneys',      200.00, 30, 0),
        (N'76801', 'CPT',   N'Ultrasound pregnant uterus, first trimester',                         'US', N'Pelvis',       200.00, 30, 0),
        (N'76805', 'CPT',   N'Ultrasound pregnant uterus, after first trimester',                   'US', N'Pelvis',       220.00, 30, 0),
        (N'76830', 'CPT',   N'Ultrasound transvaginal',                                             'US', N'Pelvis',       190.00, 25, 0),
        (N'76856', 'CPT',   N'Ultrasound pelvis (non-obstetric), complete',                         'US', N'Pelvis',       200.00, 30, 0),
        (N'93306', 'CPT',   N'Echocardiogram, transthoracic, complete, with Doppler',               'US', N'Heart',        400.00, 45, 0),
        (N'93880', 'CPT',   N'Duplex scan of extracranial (carotid) arteries, both sides',          'US', N'Neck',         280.00, 40, 0),
        (N'93970', 'CPT',   N'Duplex scan of extremity veins, both sides',                          'US', N'Legs',         260.00, 40, 0),
        -- Mammography, bone density, nuclear medicine, PET
        (N'77065', 'CPT',   N'Diagnostic mammography, one breast, with computer-aided detection',   'MG', N'Breast',       150.00, 20, 0),
        (N'77066', 'CPT',   N'Diagnostic mammography, both breasts, with computer-aided detection', 'MG', N'Breast',       190.00, 25, 0),
        (N'77067', 'CPT',   N'Screening mammography, both breasts, with computer-aided detection',  'MG', N'Breast',       160.00, 20, 0),
        (N'77080', 'CPT',   N'Bone density study (DXA), hips and spine',                            'OT', N'Hips / spine', 120.00, 15, 0),
        (N'78452', 'CPT',   N'Myocardial perfusion imaging (SPECT), rest and stress',               'NM', N'Heart',        900.00, 180, 0),
        (N'78815', 'CPT',   N'PET/CT imaging, skull base to mid-thigh',                             'PT', N'Whole body',  1500.00, 90, 0),
        -- Visits, ECG, laboratory, immunization
        (N'99202', 'CPT',   N'Office visit, new patient, straightforward decision making',          NULL, NULL,            90.00, 20, 0),
        (N'99203', 'CPT',   N'Office visit, new patient, low complexity decision making',           NULL, NULL,           130.00, 30, 0),
        (N'99213', 'CPT',   N'Office visit, established patient, low complexity decision making',   NULL, NULL,            95.00, 20, 0),
        (N'99214', 'CPT',   N'Office visit, established patient, moderate complexity',              NULL, NULL,           135.00, 30, 0),
        (N'99284', 'CPT',   N'Emergency department visit, moderate complexity decision making',     NULL, NULL,           350.00, 45, 0),
        (N'93000', 'CPT',   N'Electrocardiogram (ECG), 12 leads, with interpretation and report',  NULL, N'Heart',         35.00, 10, 0),
        (N'36415', 'CPT',   N'Blood draw by venipuncture',                                          NULL, NULL,            10.00,  5, 0),
        (N'85025', 'CPT',   N'Complete blood count (CBC) with automated differential',              NULL, NULL,            15.00, NULL, 0),
        (N'80053', 'CPT',   N'Comprehensive metabolic panel',                                       NULL, NULL,            20.00, NULL, 0),
        (N'80061', 'CPT',   N'Lipid panel',                                                         NULL, NULL,            25.00, NULL, 0),
        (N'83036', 'CPT',   N'Hemoglobin A1c',                                                      NULL, NULL,            20.00, NULL, 0),
        (N'81002', 'CPT',   N'Urinalysis, non-automated, without microscopy',                       NULL, NULL,             8.00, NULL, 0),
        (N'90471', 'CPT',   N'Immunization administration, first injection',                        NULL, NULL,            25.00,  5, 0),
        -- HCPCS Level II supplies and drugs
        (N'Q9967', 'HCPCS', N'Low osmolar contrast material, 300-399 mg/ml iodine, per ml',         NULL, NULL,             0.50, NULL, 0),
        (N'A9579', 'HCPCS', N'Gadolinium-based MR contrast, not otherwise specified, per ml',       NULL, NULL,             5.00, NULL, 0),
        (N'J1100', 'HCPCS', N'Injection, dexamethasone sodium phosphate, 1 mg',                     NULL, NULL,             1.00, NULL, 0)
    ) AS s (Code, CodeSystem, Description, ModalityCode, BodyPart, StandardFee, DurationMinutes, RequiresContrast)
    WHERE NOT EXISTS (SELECT 1 FROM dbo.ProcedureCodes p WHERE p.HospitalId = @HospitalId AND p.Code = s.Code);

    INSERT INTO dbo.DiagnosisCodes (HospitalId, Code, CodeSystem, Description, Category)
    SELECT @HospitalId, s.Code, 'ICD-10-CM', s.Description, s.Category
    FROM (VALUES
        (N'I10',     N'Essential (primary) hypertension',                                                          N'Circulatory system'),
        (N'I25.10',  N'Atherosclerotic heart disease of native coronary artery without angina pectoris',           N'Circulatory system'),
        (N'I48.91',  N'Unspecified atrial fibrillation',                                                           N'Circulatory system'),
        (N'I50.9',   N'Heart failure, unspecified',                                                                N'Circulatory system'),
        (N'I63.9',   N'Cerebral infarction, unspecified',                                                          N'Circulatory system'),
        (N'I26.99',  N'Other pulmonary embolism without acute cor pulmonale',                                      N'Circulatory system'),
        (N'I82.401', N'Acute embolism and thrombosis of unspecified deep veins of right lower extremity',         N'Circulatory system'),
        (N'E11.9',   N'Type 2 diabetes mellitus without complications',                                            N'Endocrine, nutritional and metabolic'),
        (N'E11.65',  N'Type 2 diabetes mellitus with hyperglycemia',                                               N'Endocrine, nutritional and metabolic'),
        (N'E78.5',   N'Hyperlipidemia, unspecified',                                                               N'Endocrine, nutritional and metabolic'),
        (N'E03.9',   N'Hypothyroidism, unspecified',                                                               N'Endocrine, nutritional and metabolic'),
        (N'E66.9',   N'Obesity, unspecified',                                                                      N'Endocrine, nutritional and metabolic'),
        (N'E55.9',   N'Vitamin D deficiency, unspecified',                                                         N'Endocrine, nutritional and metabolic'),
        (N'J06.9',   N'Acute upper respiratory infection, unspecified',                                            N'Respiratory system'),
        (N'J18.9',   N'Pneumonia, unspecified organism',                                                           N'Respiratory system'),
        (N'J20.9',   N'Acute bronchitis, unspecified',                                                             N'Respiratory system'),
        (N'J44.9',   N'Chronic obstructive pulmonary disease, unspecified',                                        N'Respiratory system'),
        (N'J45.909', N'Unspecified asthma, uncomplicated',                                                         N'Respiratory system'),
        (N'U07.1',   N'COVID-19',                                                                                  N'Codes for special purposes'),
        (N'K21.9',   N'Gastro-esophageal reflux disease without esophagitis',                                      N'Digestive system'),
        (N'K35.80',  N'Unspecified acute appendicitis',                                                            N'Digestive system'),
        (N'K57.30',  N'Diverticulosis of large intestine without perforation or abscess without bleeding',         N'Digestive system'),
        (N'K80.20',  N'Calculus of gallbladder without cholecystitis without obstruction',                         N'Digestive system'),
        (N'N20.0',   N'Calculus of kidney',                                                                        N'Genitourinary system'),
        (N'N39.0',   N'Urinary tract infection, site not specified',                                               N'Genitourinary system'),
        (N'N40.0',   N'Benign prostatic hyperplasia without lower urinary tract symptoms',                         N'Genitourinary system'),
        (N'N63.10',  N'Unspecified lump in the right breast, unspecified quadrant',                                N'Genitourinary system'),
        (N'M54.50',  N'Low back pain, unspecified',                                                                N'Musculoskeletal system'),
        (N'M54.2',   N'Cervicalgia',                                                                               N'Musculoskeletal system'),
        (N'M17.11',  N'Unilateral primary osteoarthritis, right knee',                                             N'Musculoskeletal system'),
        (N'M25.561', N'Pain in right knee',                                                                        N'Musculoskeletal system'),
        (N'M75.101', N'Unspecified rotator cuff tear or rupture of right shoulder, not specified as traumatic',    N'Musculoskeletal system'),
        (N'M81.0',   N'Age-related osteoporosis without current pathological fracture',                            N'Musculoskeletal system'),
        (N'G43.909', N'Migraine, unspecified, not intractable, without status migrainosus',                       N'Nervous system'),
        (N'G40.909', N'Epilepsy, unspecified, not intractable, without status epilepticus',                       N'Nervous system'),
        (N'C34.90',  N'Malignant neoplasm of unspecified part of unspecified bronchus or lung',                     N'Neoplasms'),
        (N'C50.911', N'Malignant neoplasm of unspecified site of right female breast',                             N'Neoplasms'),
        (N'D64.9',   N'Anemia, unspecified',                                                                       N'Blood and immune mechanism'),
        (N'F32.A',   N'Depression, unspecified',                                                                   N'Mental and behavioral'),
        (N'F41.9',   N'Anxiety disorder, unspecified',                                                             N'Mental and behavioral'),
        (N'L03.115', N'Cellulitis of right lower limb',                                                            N'Skin and subcutaneous tissue'),
        (N'S06.0X0A', N'Concussion without loss of consciousness, initial encounter',                              N'Injury and poisoning'),
        (N'S52.501A', N'Unspecified fracture of the lower end of right radius, initial encounter for closed fracture', N'Injury and poisoning'),
        (N'S72.001A', N'Fracture of unspecified part of neck of right femur, initial encounter for closed fracture', N'Injury and poisoning'),
        (N'S93.401A', N'Sprain of unspecified ligament of right ankle, initial encounter',                        N'Injury and poisoning'),
        (N'R05.9',   N'Cough, unspecified',                                                                        N'Symptoms, signs and abnormal findings'),
        (N'R06.02',  N'Shortness of breath',                                                                       N'Symptoms, signs and abnormal findings'),
        (N'R07.9',   N'Chest pain, unspecified',                                                                   N'Symptoms, signs and abnormal findings'),
        (N'R10.9',   N'Unspecified abdominal pain',                                                                N'Symptoms, signs and abnormal findings'),
        (N'R10.31',  N'Right lower quadrant pain',                                                                 N'Symptoms, signs and abnormal findings'),
        (N'R11.2',   N'Nausea with vomiting, unspecified',                                                         N'Symptoms, signs and abnormal findings'),
        (N'R31.9',   N'Hematuria, unspecified',                                                                    N'Symptoms, signs and abnormal findings'),
        (N'R42',     N'Dizziness and giddiness',                                                                   N'Symptoms, signs and abnormal findings'),
        (N'R50.9',   N'Fever, unspecified',                                                                        N'Symptoms, signs and abnormal findings'),
        (N'R51.9',   N'Headache, unspecified',                                                                     N'Symptoms, signs and abnormal findings'),
        (N'R91.1',   N'Solitary pulmonary nodule',                                                                 N'Symptoms, signs and abnormal findings'),
        (N'R92.8',   N'Other abnormal and inconclusive findings on diagnostic imaging of breast',                  N'Symptoms, signs and abnormal findings'),
        (N'Z00.00',  N'Encounter for general adult medical examination without abnormal findings',                 N'Factors influencing health status'),
        (N'Z01.818', N'Encounter for other preprocedural examination',                                             N'Factors influencing health status'),
        (N'Z12.31',  N'Encounter for screening mammogram for malignant neoplasm of breast',                        N'Factors influencing health status'),
        (N'Z23',     N'Encounter for immunization',                                                                N'Factors influencing health status'),
        (N'Z34.90',  N'Encounter for supervision of normal pregnancy, unspecified, unspecified trimester',          N'Factors influencing health status')
    ) AS s (Code, Description, Category)
    WHERE NOT EXISTS (SELECT 1 FROM dbo.DiagnosisCodes d WHERE d.HospitalId = @HospitalId AND d.Code = s.Code);

    IF @IncludeSampleInsurance = 1
        -- Fictitious companies: 555-01xx numbers and example.* domains are reserved for samples.
        INSERT INTO dbo.InsuranceCompanies
            (HospitalId, CompanyName, PayerId, PayerType, Phone, Fax, Email, Website, AddressLine1, City, StateProvince, PostalCode, Country,
             ContactName, ContactPhone, ContactEmail, ClaimFilingDays, RequiresPreauthorization, Notes)
        SELECT @HospitalId, s.CompanyName, s.PayerId, s.PayerType, s.Phone, s.Fax, s.Email, s.Website, s.AddressLine1, s.City, s.StateProvince,
               s.PostalCode, s.Country, s.ContactName, s.ContactPhone, s.ContactEmail, s.ClaimFilingDays, s.RequiresPreauthorization, s.Notes
        FROM (VALUES
            (N'Northwind Health Plan',       N'NWH01', N'PPO',                  N'+1 800 555 0101', N'+1 800 555 0151', N'claims@northwind.example',  N'https://northwind.example',  N'100 Harbor Way',       N'Seattle',    N'WA', N'98101', N'United States', N'Provider Services', N'+1 800 555 0102', N'providers@northwind.example', 90,  1, N'Sample data. Pre-authorization required for CT, MRI and PET.'),
            (N'Contoso Mutual Insurance',    N'CMI22', N'HMO',                  N'+1 800 555 0111', N'+1 800 555 0161', N'claims@contoso.example',    N'https://contoso.example',    N'2200 Lakeside Drive',  N'Chicago',    N'IL', N'60601', N'United States', N'Network Relations', N'+1 800 555 0112', N'network@contoso.example',    90,  1, N'Sample data. Referral from primary care physician required.'),
            (N'Fabrikam Health Assurance',   N'FHA35', N'Commercial',           N'+1 800 555 0121', NULL,               N'claims@fabrikam.example',   N'https://fabrikam.example',   N'35 Market Street',     N'Boston',     N'MA', N'02108', N'United States', N'Claims Department', N'+1 800 555 0122', NULL,                          180, 0, N'Sample data.'),
            (N'Tailspin Medicare Advantage', N'TMA48', N'Medicare Advantage',   N'+1 800 555 0131', N'+1 800 555 0171', N'claims@tailspin.example',   N'https://tailspin.example',   N'48 Capitol Avenue',    N'Phoenix',    N'AZ', N'85001', N'United States', N'Provider Help Desk', N'+1 800 555 0132', N'help@tailspin.example',      365, 1, N'Sample data. Follows Medicare coverage rules.'),
            (N'Wingtip State Medicaid Plan', N'WSM07', N'Medicaid',             N'+1 800 555 0141', NULL,               N'claims@wingtip.example',    N'https://wingtip.example',    N'7 Government Plaza',   N'Sacramento', N'CA', N'95814', N'United States', NULL,                 NULL,               NULL,                          365, 1, N'Sample data. Verify eligibility on every visit.'),
            (N'Adventure Works Comp',        N'AWC19', N'Workers Compensation', N'+1 800 555 0145', N'+1 800 555 0175', N'claims@adventure-works.example', N'https://adventure-works.example', N'19 Industrial Park', N'Denver', N'CO', N'80202', N'United States', N'Case Management', N'+1 800 555 0146', N'cases@adventure-works.example', 90, 1, N'Sample data. Claim number and employer details needed.'),
            (N'Litware Auto & Liability',    N'LAL63', N'Auto / Liability',     N'+1 800 555 0155', NULL,               N'claims@litware.example',    N'https://litware.example',    N'63 Motorway Road',     N'Dallas',     N'TX', N'75201', N'United States', NULL,                 NULL,               NULL,                          365, 0, N'Sample data.'),
            (N'Self-pay',                    NULL,     N'Other',                NULL,               NULL,               NULL,                         NULL,                          NULL,                    NULL,          NULL,  NULL,   NULL,            NULL,                 NULL,               NULL,                          NULL, 0, N'Patient pays directly; no claim is sent.')
        ) AS s (CompanyName, PayerId, PayerType, Phone, Fax, Email, Website, AddressLine1, City, StateProvince, PostalCode, Country,
                ContactName, ContactPhone, ContactEmail, ClaimFilingDays, RequiresPreauthorization, Notes)
        WHERE NOT EXISTS (SELECT 1 FROM dbo.InsuranceCompanies i WHERE i.HospitalId = @HospitalId AND i.CompanyName = s.CompanyName);
END
GO

/* ---------- New hospitals start with the standard code lists ---------- */

CREATE OR ALTER TRIGGER dbo.TR_Hospitals_SeedCatalogs
ON dbo.Hospitals
AFTER INSERT
AS
BEGIN
    SET NOCOUNT ON;
    DECLARE @Id INT;
    DECLARE hospitals CURSOR LOCAL FAST_FORWARD FOR SELECT HospitalId FROM inserted;
    OPEN hospitals;
    FETCH NEXT FROM hospitals INTO @Id;
    WHILE @@FETCH_STATUS = 0
    BEGIN
        EXEC dbo.usp_Hospital_SeedCatalogs @HospitalId = @Id, @IncludeSampleInsurance = 0;
        FETCH NEXT FROM hospitals INTO @Id;
    END
    CLOSE hospitals;
    DEALLOCATE hospitals;
END
GO

/* ---------- Existing hospitals: code lists, and sample insurance companies the first time ---------- */

DECLARE @Id INT, @WithInsurance BIT;
DECLARE existing CURSOR LOCAL FAST_FORWARD FOR
    SELECT h.HospitalId, CASE WHEN EXISTS (SELECT 1 FROM dbo.InsuranceCompanies i WHERE i.HospitalId = h.HospitalId) THEN 0 ELSE 1 END
    FROM dbo.Hospitals h
    -- Only hospitals that have never had code lists, so deleted entries are not added back.
    WHERE NOT EXISTS (SELECT 1 FROM dbo.ProcedureCodes p WHERE p.HospitalId = h.HospitalId)
      AND NOT EXISTS (SELECT 1 FROM dbo.DiagnosisCodes d WHERE d.HospitalId = h.HospitalId);
OPEN existing;
FETCH NEXT FROM existing INTO @Id, @WithInsurance;
WHILE @@FETCH_STATUS = 0
BEGIN
    EXEC dbo.usp_Hospital_SeedCatalogs @HospitalId = @Id, @IncludeSampleInsurance = @WithInsurance;
    PRINT CONCAT('Added standard code lists to hospital ', @Id);
    FETCH NEXT FROM existing INTO @Id, @WithInsurance;
END
CLOSE existing;
DEALLOCATE existing;
GO

/* ---------- Privilege to change the lists ---------- */

-- Split into separate view and edit privileges by 022; not added back once that has run.
IF NOT EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode IN ('CATALOGS_EDIT', 'PROCEDURE_CODES_VIEW'))
    INSERT INTO dbo.Privileges (PrivilegeCode, PrivilegeName, Category, Description, SortOrder)
    VALUES ('CATALOGS_EDIT', N'Can edit codes & insurance', N'Hospitals & imaging',
            N'Add, change and delete a hospital''s procedure codes, diagnosis codes and insurance companies.', 95);
GO

INSERT INTO dbo.RolePrivileges (RoleId, PrivilegeCode)
SELECT r.RoleId, 'CATALOGS_EDIT'
FROM dbo.Roles r
WHERE r.RoleCode = N'ADMIN'
  AND EXISTS (SELECT 1 FROM dbo.Privileges WHERE PrivilegeCode = 'CATALOGS_EDIT')
  AND NOT EXISTS (SELECT 1 FROM dbo.RolePrivileges rp WHERE rp.RoleId = r.RoleId AND rp.PrivilegeCode = 'CATALOGS_EDIT');
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.ProcedureCodes TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.DiagnosisCodes TO [$(APP_LOGIN)];
GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.InsuranceCompanies TO [$(APP_LOGIN)];
GO

PRINT 'Procedure codes, diagnosis codes and insurance companies are in place';
GO
