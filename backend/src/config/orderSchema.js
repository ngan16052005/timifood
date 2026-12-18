// Additive migration: existing orders and inventory are never rewritten.
module.exports = async function ensureOrderSchema(pool) {
    const { sql } = require('./db');
    const tx = new sql.Transaction(pool);
    await tx.begin();
    try {
        await tx.request().query(`
            DECLARE @lockResult int;
            EXEC @lockResult = sp_getapplock @Resource = 'TiMiFood.OrderSchema',
                @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 10000;
            IF @lockResult < 0 THROW 50001, 'Cannot lock order schema migration', 1;
            IF COL_LENGTH('Orders', 'paymentMethod') IS NULL
                ALTER TABLE Orders ADD paymentMethod nvarchar(20) NOT NULL DEFAULT 'legacy';
            IF COL_LENGTH('Orders', 'paymentStatus') IS NULL
                ALTER TABLE Orders ADD paymentStatus nvarchar(20) NOT NULL DEFAULT 'unpaid';
            IF COL_LENGTH('Orders', 'payosOrderCode') IS NULL
                ALTER TABLE Orders ADD payosOrderCode bigint NULL;
            IF COL_LENGTH('Orders', 'voucherCode') IS NULL ALTER TABLE Orders ADD voucherCode nvarchar(255) NULL;
            IF COL_LENGTH('Orders', 'discountAmount') IS NULL ALTER TABLE Orders ADD discountAmount int DEFAULT 0;
            IF COL_LENGTH('Orders', 'shippingFee') IS NULL ALTER TABLE Orders ADD shippingFee int DEFAULT 0;
            IF COL_LENGTH('Orders', 'lat') IS NULL ALTER TABLE Orders ADD lat float NULL;
            IF COL_LENGTH('Orders', 'lng') IS NULL ALTER TABLE Orders ADD lng float NULL;
            IF COL_LENGTH('OrderDetails', 'costPrice') IS NULL ALTER TABLE OrderDetails ADD costPrice float DEFAULT 0;
            IF COL_LENGTH('Products', 'movingAverageCost') IS NULL ALTER TABLE Products ADD movingAverageCost float DEFAULT 0;
            IF OBJECT_ID('dbo.OrderNumberSequence', 'SO') IS NULL
            BEGIN
                DECLARE @start bigint = (SELECT ISNULL(MAX(TRY_CONVERT(bigint, SUBSTRING(orderCode, 3, 48))), 0) + 1
                    FROM Orders WHERE orderCode LIKE 'DH%');
                EXEC('CREATE SEQUENCE dbo.OrderNumberSequence AS bigint START WITH ' + @start + ' INCREMENT BY 1');
            END;
            IF OBJECT_ID('dbo.PaymentNumberSequence', 'SO') IS NULL
                EXEC('CREATE SEQUENCE dbo.PaymentNumberSequence AS bigint START WITH ${Date.now()} INCREMENT BY 1');
            IF OBJECT_ID('dbo.PasswordResetProofs', 'U') IS NULL
                CREATE TABLE dbo.PasswordResetProofs (tokenHash varchar(64) PRIMARY KEY, expiresAt datetime2 NOT NULL);
        `);
        await tx.request().query(`
            IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'UX_Orders_PayosCode' AND object_id = OBJECT_ID('Orders'))
                CREATE UNIQUE INDEX UX_Orders_PayosCode ON Orders(payosOrderCode) WHERE payosOrderCode IS NOT NULL;
        `);
        await tx.commit();
    } catch (error) {
        try { await tx.rollback(); } catch (_) { /* Already rolled back. */ }
        throw error;
    }
};
