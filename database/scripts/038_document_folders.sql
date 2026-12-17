SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

/* HScale - Patient document folders: the list of folders documents can sit in. New documents go to the active folder;
   the others are "full" (still read from, no longer written to). Add-only and safe to re-run. The list is filled in
   by the application on first use from the folder it was already using. */

IF OBJECT_ID(N'dbo.DocumentFolders', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.DocumentFolders
    (
        FolderId    INT IDENTITY(1,1) NOT NULL CONSTRAINT PK_DocumentFolders PRIMARY KEY,
        FolderPath  NVARCHAR(500) NOT NULL CONSTRAINT UQ_DocumentFolders_Path UNIQUE,
        IsActive    BIT           NOT NULL CONSTRAINT DF_DocumentFolders_IsActive DEFAULT 0,
        AddedAt     DATETIME2(3)  NOT NULL CONSTRAINT DF_DocumentFolders_AddedAt DEFAULT SYSUTCDATETIME(),
        AddedBy     INT           NULL CONSTRAINT FK_DocumentFolders_Users REFERENCES dbo.Users (UserId),
        FullSince   DATETIME2(3)  NULL
    );
    PRINT 'Created table dbo.DocumentFolders';
END
GO

-- At most one active folder: the one new documents are written to.
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'UX_DocumentFolders_Active' AND object_id = OBJECT_ID(N'dbo.DocumentFolders'))
    CREATE UNIQUE INDEX UX_DocumentFolders_Active ON dbo.DocumentFolders (IsActive) WHERE IsActive = 1;
GO

GRANT SELECT, INSERT, UPDATE, DELETE ON dbo.DocumentFolders TO [$(APP_LOGIN)];
GRANT UPDATE ON dbo.PatientDocuments (DocumentPath) TO [$(APP_LOGIN)];
GRANT UPDATE ON dbo.OrderDocuments (DocumentPath) TO [$(APP_LOGIN)];
GO

PRINT 'Document folders are in place';
GO
