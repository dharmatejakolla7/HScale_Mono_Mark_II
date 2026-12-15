-- HScale: optional sample staff for trying out Users & Roles (npm run setup -- --demo-users).
-- Every demo username starts with DEMO. and shares a random password nobody knows, so none can sign in.
-- Names, phone numbers (555-01xx) and example.org addresses are fictional.
SET NOCOUNT ON;
USE [$(DB_NAME)];
GO

DECLARE @Demo TABLE
(
    Username NVARCHAR(50), RoleCode NVARCHAR(30), Prefix NVARCHAR(20), FirstName NVARCHAR(100), LastName NVARCHAR(100),
    Gender NVARCHAR(10), DateOfBirth DATE, MaritalStatus NVARCHAR(20), PreferredLanguage NVARCHAR(40),
    Email NVARCHAR(256), MobilePhone NVARCHAR(30), WorkPhone NVARCHAR(30), WorkPhoneExt NVARCHAR(10),
    EmergencyName NVARCHAR(150), EmergencyRelationship NVARCHAR(50), EmergencyPhone NVARCHAR(30),
    AddressLine1 NVARCHAR(200), City NVARCHAR(100), StateProvince NVARCHAR(100), PostalCode NVARCHAR(20),
    IsActive BIT
);

INSERT INTO @Demo VALUES
(N'DEMO.NBENNETT', N'ADMIN',      NULL,  N'Noah',   N'Bennett', N'Male',   '1984-03-12', N'Married', N'English', N'noah.bennett@example.org',   N'(555) 010-1001', N'(555) 010-2000', N'101', N'Emma Bennett',   N'Spouse',  N'(555) 010-3001', N'12 Harbor Lane',      N'Springfield', N'IL', N'62701', 1),
(N'DEMO.AHART',    N'PHYSICIAN',  N'Dr.', N'Amelia', N'Hart',    N'Female', '1979-07-02', N'Married', N'English', N'amelia.hart@example.org',    N'(555) 010-1002', N'(555) 010-2000', N'210', N'James Hart',     N'Spouse',  N'(555) 010-3002', N'48 Maple Avenue',     N'Springfield', N'IL', N'62702', 1),
(N'DEMO.RMEHTA',   N'PHYSICIAN',  N'Dr.', N'Rohan',  N'Mehta',   N'Male',   '1986-11-21', N'Single',  N'Hindi',   N'rohan.mehta@example.org',    N'(555) 010-1003', N'(555) 010-2000', N'211', N'Anita Mehta',    N'Mother',  N'(555) 010-3003', N'7 Cedar Court',       N'Riverton',    N'IL', N'62561', 1),
(N'DEMO.GOKAFOR',  N'PHYSICIAN',  N'Dr.', N'Grace',  N'Okafor',  N'Female', '1990-01-30', N'Single',  N'English', N'grace.okafor@example.org',   N'(555) 010-1004', N'(555) 010-2000', N'212', N'Chidi Okafor',   N'Brother', N'(555) 010-3004', N'301 Elm Street',      N'Chatham',     N'IL', N'62629', 1),
(N'DEMO.DBROOKS',  N'NURSE',      NULL,  N'Daniel', N'Brooks',  N'Male',   '1992-05-17', N'Married', N'English', N'daniel.brooks@example.org',  N'(555) 010-1005', N'(555) 010-2000', N'320', N'Laura Brooks',   N'Spouse',  N'(555) 010-3005', N'22 Birch Road',       N'Springfield', N'IL', N'62704', 1),
(N'DEMO.PNAIR',    N'NURSE',      NULL,  N'Priya',  N'Nair',    N'Female', '1995-09-08', N'Single',  N'English', N'priya.nair@example.org',     N'(555) 010-1006', N'(555) 010-2000', N'321', N'Suresh Nair',    N'Father',  N'(555) 010-3006', N'5 Willow Way',        N'Sherman',     N'IL', N'62684', 1),
(N'DEMO.SALVAREZ', N'NURSE',      NULL,  N'Sofia',  N'Alvarez', N'Female', '1988-12-03', N'Married', N'Spanish', N'sofia.alvarez@example.org',  N'(555) 010-1007', N'(555) 010-2000', N'322', N'Mateo Alvarez',  N'Spouse',  N'(555) 010-3007', N'90 Oak Street',       N'Springfield', N'IL', N'62703', 1),
(N'DEMO.LCARTER',  N'RECEPTION',  NULL,  N'Liam',   N'Carter',  N'Male',   '1998-04-25', N'Single',  N'English', N'liam.carter@example.org',    N'(555) 010-1008', N'(555) 010-2000', N'100', N'Megan Carter',   N'Sister',  N'(555) 010-3008', N'14 Pine Street',      N'Rochester',   N'IL', N'62563', 1),
(N'DEMO.HKIM',     N'RECEPTION',  NULL,  N'Hannah', N'Kim',     N'Female', '1996-06-14', N'Single',  N'Korean',  N'hannah.kim@example.org',     N'(555) 010-1009', N'(555) 010-2000', N'102', N'Joon Kim',       N'Father',  N'(555) 010-3009', N'63 Lakeview Drive',   N'Springfield', N'IL', N'62707', 1),
(N'DEMO.OHADDAD',  N'PHARMACIST', NULL,  N'Omar',   N'Haddad',  N'Male',   '1983-02-19', N'Married', N'Arabic',  N'omar.haddad@example.org',    N'(555) 010-1010', N'(555) 010-2000', N'410', N'Leila Haddad',   N'Spouse',  N'(555) 010-3010', N'18 Garden Terrace',   N'Petersburg',  N'IL', N'62675', 1),
(N'DEMO.MLIN',     N'LAB',        NULL,  N'Mei',    N'Lin',     N'Female', '1991-10-10', N'Married', N'Mandarin',N'mei.lin@example.org',        N'(555) 010-1011', N'(555) 010-2000', N'510', N'Wei Lin',        N'Spouse',  N'(555) 010-3011', N'27 Spruce Avenue',    N'Springfield', N'IL', N'62711', 1),
(N'DEMO.JTURNER',  N'LAB',        NULL,  N'Jacob',  N'Turner',  N'Male',   '1980-08-27', N'Divorced',N'English', N'jacob.turner@example.org',   N'(555) 010-1012', N'(555) 010-2000', N'511', N'Ruth Turner',    N'Mother',  N'(555) 010-3012', N'4 Meadow Lane',       N'Auburn',      N'IL', N'62615', 0),
(N'DEMO.CMARTIN',  N'BILLING',    NULL,  N'Chloe',  N'Martin',  N'Female', '1993-03-05', N'Single',  N'French',  N'chloe.martin@example.org',   N'(555) 010-1013', N'(555) 010-2000', N'610', N'Paul Martin',    N'Father',  N'(555) 010-3013', N'55 Riverside Drive',  N'Springfield', N'IL', N'62712', 1);

INSERT INTO dbo.Users
(
    Username, PasswordHash, DisplayName, RoleId, IsActive,
    Prefix, FirstName, LastName, Gender, DateOfBirth, MaritalStatus, Nationality, PreferredLanguage,
    Email, MobilePhone, WorkPhone, WorkPhoneExt,
    EmergencyContactName, EmergencyContactRelationship, EmergencyContactPhone,
    AddressLine1, City, StateProvince, PostalCode, Country
)
SELECT d.Username, N'$(DEMO_HASH)', CONCAT_WS(N' ', d.Prefix, d.FirstName, d.LastName), r.RoleId, d.IsActive,
       d.Prefix, d.FirstName, d.LastName, d.Gender, d.DateOfBirth, d.MaritalStatus, N'American', d.PreferredLanguage,
       d.Email, d.MobilePhone, d.WorkPhone, d.WorkPhoneExt,
       d.EmergencyName, d.EmergencyRelationship, d.EmergencyPhone,
       d.AddressLine1, d.City, d.StateProvince, d.PostalCode, N'United States'
FROM @Demo d
JOIN dbo.Roles r ON r.RoleCode = d.RoleCode AND r.HospitalId IS NULL
WHERE NOT EXISTS (SELECT 1 FROM dbo.Users u WHERE u.Username = d.Username);

PRINT CONCAT('Added ', @@ROWCOUNT, ' demo users (remove with "npm run setup -- --remove-demo-users")');
GO
