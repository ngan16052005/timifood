const { sql, connectDB } = require('../config/db');

const fail = (status, message) => Object.assign(new Error(message), { status });
const sameId = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function transaction(work) {
    const tx = new sql.Transaction(await connectDB());
    await tx.begin();
    try {
        const result = await work(tx);
        await tx.commit();
        return result;
    } catch (error) {
        try { await tx.rollback(); } catch (_) { /* SQL may already have rolled back. */ }
        throw error;
    }
}

async function getOrder(tx, reference, lock = true) {
    const result = await tx.request().input('reference', sql.NVarChar, reference)
        .query(`SELECT * FROM Orders ${lock ? 'WITH (UPDLOCK, HOLDLOCK)' : ''}
            WHERE id = TRY_CONVERT(uniqueidentifier, @reference) OR orderCode = @reference`);
    if (!result.recordset.length) throw fail(404, 'Không tìm thấy đơn hàng');
    return result.recordset[0];
}

function requireOwner(order, user) {
    if (!sameId(order.userId, user.id)) throw fail(403, 'Bạn không có quyền thao tác đơn hàng này');
}

function shippingFee(body) {
    if (body.hinhthucgiao === 'Tự đến lấy') return 0;
    if (body.lat == null && body.lng == null) return 30000;
    const { lat, lng } = body;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        throw fail(400, 'Tọa độ giao hàng không hợp lệ');
    }
    // Match the existing checkout map; distances are kilometres.
    const rad = value => value * Math.PI / 180;
    const a = Math.sin(rad(lat - 21.116503) / 2) ** 2
        + Math.cos(rad(21.116503)) * Math.cos(rad(lat)) * Math.sin(rad(lng - 106.398687) / 2) ** 2;
    const distance = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    if (distance > 15) throw fail(400, 'Địa chỉ nằm ngoài phạm vi giao hàng 15 km');
    return distance <= 5 ? 0 : distance <= 10 ? 15000 : 30000;
}

async function priceOrder(tx, body, userId) {
    if (!Array.isArray(body.chitiet) || !body.chitiet.length || body.chitiet.length > 100) {
        throw fail(400, 'Danh sách món ăn không hợp lệ');
    }
    const seen = new Set();
    const items = [];
    // Consistent lock ordering prevents two baskets from locking products in reverse order.
    for (const item of [...body.chitiet].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
        const key = String(item.id).toLowerCase();
        if (seen.has(key) || !Number.isInteger(item.soluong) || item.soluong < 1 || item.soluong > 10000) {
            throw fail(400, 'Món ăn bị trùng hoặc số lượng không hợp lệ');
        }
        seen.add(key);
        const result = await tx.request().input('id', sql.UniqueIdentifier, item.id)
            .query('SELECT * FROM Products WITH (UPDLOCK, HOLDLOCK) WHERE id = @id');
        const product = result.recordset[0];
        if (!product || product.status !== 1) throw fail(400, 'Món ăn không còn được bán');
        if (product.stock < item.soluong) throw fail(409, `Món "${product.title}" không đủ số lượng trong kho`);
        if (!Number.isFinite(product.price) || product.price < 0) throw fail(409, 'Giá món ăn chưa hợp lệ');
        items.push({ ...item, price: Math.round(product.price), costPrice: product.movingAverageCost || 0,
            title: product.title, remainingStock: product.stock - item.soluong, minStock: product.minStock ?? 5 });
    }
    const subtotal = items.reduce((sum, item) => sum + item.price * item.soluong, 0);
    const fee = shippingFee(body);
    const codes = (body.voucherCode || '').split(',').map(code => code.trim().toUpperCase()).filter(Boolean).sort();
    if (codes.length > 2 || new Set(codes).size !== codes.length) throw fail(400, 'Mã ưu đãi bị trùng hoặc quá số lượng');
    let discount = 0;
    const groups = new Set();
    for (const code of codes) {
        const result = await tx.request().input('code', sql.NVarChar, code)
            .query('SELECT *, GETUTCDATE() AS now FROM Vouchers WITH (UPDLOCK, HOLDLOCK) WHERE code = @code');
        const voucher = result.recordset[0];
        if (!voucher || voucher.status !== 1 || (voucher.startDate && voucher.startDate > voucher.now)
            || (voucher.endDate && voucher.endDate < voucher.now)
            || (voucher.usageLimit > 0 && (voucher.usedCount || 0) >= voucher.usageLimit)
            || (voucher.userId && !sameId(voucher.userId, userId)) || subtotal < (voucher.minOrderValue || 0)) {
            throw fail(400, `Mã ưu đãi ${code} không còn hợp lệ cho đơn hàng này`);
        }
        const type = Number(voucher.discountType);
        if (![0, 1, 2, 3].includes(type) || voucher.discountValue < 0) throw fail(400, 'Ưu đãi chưa được cấu hình hợp lệ');
        const group = type < 2 ? 'goods' : 'shipping';
        if (groups.has(group)) throw fail(400, 'Chỉ được dùng một ưu đãi món ăn và một ưu đãi vận chuyển');
        groups.add(group);
        let value = type === 0 ? Math.floor(subtotal * voucher.discountValue / 100)
            : type === 3 ? fee : voucher.discountValue;
        if (type === 0 && voucher.maxDiscount > 0) value = Math.min(value, voucher.maxDiscount);
        discount += Math.min(value, type < 2 ? subtotal : fee);
    }
    const totalPrice = subtotal + fee - discount;
    if (!Number.isSafeInteger(totalPrice) || totalPrice < 0 || totalPrice > 2147483647) throw fail(400, 'Tổng tiền vượt giới hạn cho phép');
    return { items, codes, totalPrice, shippingFee: fee, discountAmount: discount };
}

async function reserveItems(tx, id, priced) {
    for (const item of priced.items) {
        const changed = await tx.request().input('id', sql.UniqueIdentifier, item.id).input('quantity', sql.Int, item.soluong)
            .query('UPDATE Products SET stock = stock - @quantity WHERE id = @id AND stock >= @quantity');
        if (changed.rowsAffected[0] !== 1) throw fail(409, 'Tồn kho vừa thay đổi, vui lòng đặt lại đơn');
        await tx.request().input('orderId', sql.UniqueIdentifier, id).input('productId', sql.UniqueIdentifier, item.id)
            .input('price', sql.Float, item.price).input('costPrice', sql.Float, item.costPrice)
            .input('quantity', sql.Int, item.soluong).input('note', sql.NVarChar, item.note || '')
            .query(`INSERT INTO OrderDetails (orderId, productId, price, costPrice, quantity, note)
                VALUES (@orderId, @productId, @price, @costPrice, @quantity, @note)`);
    }
    for (const code of priced.codes) {
        await tx.request().input('code', sql.NVarChar, code)
            .query('UPDATE Vouchers SET usedCount = ISNULL(usedCount, 0) + 1 WHERE code = @code');
    }
}

async function releaseItems(tx, order) {
    const details = await tx.request().input('id', sql.UniqueIdentifier, order.id)
        .query('SELECT productId, SUM(quantity) AS quantity FROM OrderDetails WHERE orderId = @id GROUP BY productId ORDER BY productId');
    for (const item of details.recordset) {
        await tx.request().input('id', sql.UniqueIdentifier, item.productId).input('quantity', sql.Int, item.quantity)
            .query('UPDATE Products SET stock = stock + @quantity WHERE id = @id');
    }
    for (const code of (order.voucherCode || '').split(',').map(s => s.trim()).filter(Boolean).sort()) {
        await tx.request().input('code', sql.NVarChar, code)
            .query('UPDATE Vouchers SET usedCount = CASE WHEN usedCount > 0 THEN usedCount - 1 ELSE 0 END WHERE code = @code');
    }
}

function invalidateProducts() {
    require('../middleware/cache').clearCache('/api/products');
    require('../config/cache').flushAll();
}

module.exports = { fail, sameId, transaction, getOrder, requireOwner, shippingFee, priceOrder, reserveItems, releaseItems, invalidateProducts };
