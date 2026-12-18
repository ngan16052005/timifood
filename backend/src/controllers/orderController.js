const { sql, connectDB } = require('../config/db');

const crypto = require('crypto');
const webpush = require('web-push');
const { sendOrderEmail } = require('../helpers/email');
const { startSimulation, stopSimulation } = require('../helpers/shipperSimulation');
async function resolveOrderId(paramId) {
    const isUUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/i.test(paramId);
    if (isUUID) return paramId;
    const result = await pool.request()
        .input('orderCode', sql.NVarChar, paramId)
        .query('SELECT id FROM Orders WHERE orderCode = @orderCode');
    if (result.recordset.length > 0) return result.recordset[0].id;
    throw fail(404, 'Không tìm thấy đơn hàng');
}


let pool;
connectDB().then(p => pool = p).catch(console.error);


const { fail, transaction, getOrder, requireOwner, priceOrder, reserveItems, releaseItems, invalidateProducts } = require('../helpers/orderTransaction');

function orderError(res, error) {
    if (!error.status) console.error('Order operation failed:', error);
    return res.status(error.status || 500).json({ success: false, message: error.status ? error.message : 'Không thể xử lý đơn hàng, vui lòng thử lại' });
}

// Notifications run only after commit and cannot turn a successful order into a failure.
async function notify(req, ...args) {
    try { await req.app.locals.createNotification?.(...args); }
    catch (error) { console.error('Order notification failed:', error.message); }
}

exports.deleteOrder = async (req, res) => {
    try {
        await transaction(async tx => {
            const order = await getOrder(tx, req.params.id);
            if (req.user.userType !== 1) requireOwner(order, req.user);
            if (![2, 3].includes(order.status)) throw fail(409, 'Chỉ được xóa đơn đã hoàn thành hoặc đã hủy');
            if (order.payosOrderCode || order.paymentStatus === 'paid') throw fail(409, 'Cần giữ đơn thanh toán trực tuyến để đối soát');
            await tx.request().input('id', sql.UniqueIdentifier, order.id).query('DELETE FROM OrderDetails WHERE orderId = @id; DELETE FROM Orders WHERE id = @id');
        });
        res.json({ success: true, message: 'Đã xóa đơn hàng' });
    } catch (error) { orderError(res, error); }
};

async function saveOrder(tx, body, userId, existing) {
    const priced = await priceOrder(tx, body, userId);
    const id = existing?.id || crypto.randomUUID();
    const orderCode = existing?.orderCode || 'DH' + String((await tx.request()
        .query('SELECT NEXT VALUE FOR dbo.OrderNumberSequence AS value')).recordset[0].value).padStart(3, '0');
    const request = tx.request().input('id', sql.UniqueIdentifier, id).input('orderCode', sql.NVarChar, orderCode)
        .input('userId', sql.UniqueIdentifier, userId).input('totalPrice', sql.Float, priced.totalPrice)
        .input('deliveryType', sql.NVarChar, body.hinhthucgiao).input('deliveryTime', sql.NVarChar, body.thoigiangiao || '')
        .input('deliveryDate', sql.DateTime, body.ngaygiaohang ? new Date(body.ngaygiaohang) : null)
        .input('receiverName', sql.NVarChar, body.tenguoinhan).input('receiverPhone', sql.NVarChar, body.sdtnhan)
        .input('receiverAddress', sql.NVarChar, body.diachinhan).input('lat', sql.Float, body.lat ?? null)
        .input('lng', sql.Float, body.lng ?? null).input('note', sql.NVarChar, body.ghichu || body.note || '')
        .input('voucherCode', sql.NVarChar, priced.codes.join(',') || null)
        .input('discountAmount', sql.Int, priced.discountAmount).input('shippingFee', sql.Int, priced.shippingFee)
        .input('paymentMethod', sql.NVarChar, body.paymentMethod);
    if (existing) {
        await request.query('UPDATE Orders SET totalPrice=@totalPrice, deliveryType=@deliveryType, deliveryTime=@deliveryTime, deliveryDate=@deliveryDate, receiverName=@receiverName, receiverPhone=@receiverPhone, receiverAddress=@receiverAddress, lat=@lat, lng=@lng, note=@note, voucherCode=@voucherCode, discountAmount=@discountAmount, shippingFee=@shippingFee, paymentMethod=@paymentMethod WHERE id=@id');
    } else {
        await request.query('INSERT INTO Orders (id, orderCode, userId, totalPrice, deliveryType, deliveryTime, deliveryDate, receiverName, receiverPhone, receiverAddress, lat, lng, note, voucherCode, discountAmount, shippingFee, orderDate, status, paymentMethod) VALUES (@id, @orderCode, @userId, @totalPrice, @deliveryType, @deliveryTime, @deliveryDate, @receiverName, @receiverPhone, @receiverAddress, @lat, @lng, @note, @voucherCode, @discountAmount, @shippingFee, GETUTCDATE(), 0, @paymentMethod)');
    }
    await reserveItems(tx, id, priced);
    return { ...priced, id, orderCode };
}

exports.createOrder = async (req, res) => {
    try {
        const order = await transaction(tx => saveOrder(tx, req.body, req.user.id));
        invalidateProducts();
        await notify(req, req.user.id, 'Đơn hàng mới', 'Đơn hàng #' + order.orderCode + ' đã được đặt thành công!', 'order');
        await notify(req, 'ADMIN', 'Đơn hàng mới', 'Có đơn hàng mới #' + order.orderCode, 'order');
        for (const item of order.items.filter(item => item.remainingStock <= item.minStock)) {
            await notify(req, 'ADMIN', 'Cảnh báo tồn kho', 'Món ' + item.title + ' còn ' + item.remainingStock + ' phần', 'warning');
        }
        try {
            const user = await pool.request().input('id', sql.UniqueIdentifier, req.user.id).query('SELECT email FROM Users WHERE id=@id');
            if (user.recordset[0]?.email) await sendOrderEmail(order.orderCode, user.recordset[0].email, 'Chờ xử lý', {
                totalPrice: order.totalPrice, receiverAddress: req.body.diachinhan, receiverPhone: req.body.sdtnhan
            });
        } catch (error) { console.error('Order email failed:', error.message); }
        res.status(201).json({ success: true, orderId: order.orderCode, totalPrice: order.totalPrice,
            shippingFee: order.shippingFee, discountAmount: order.discountAmount });
    } catch (error) { orderError(res, error); }
};

exports.getOrdersPaginated = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const status = parseInt(req.query.status);
        const search = req.query.search || '';
        const startDate = req.query.startDate || '';
        const endDate = req.query.endDate || '';
        
        const offset = (page - 1) * limit;

        let baseQuery = 'FROM Orders o LEFT JOIN Users u ON o.userId = u.id WHERE 1=1';
        const request = pool.request();

        // If not staff/admin, filter by user's phone
        if (req.user.userType === 0) {
            baseQuery += ' AND o.userId = @userId';
            request.input('userId', sql.NVarChar, req.user.id);
        }

        // Apply filters
        if (!isNaN(status) && status !== 3) {
            baseQuery += ' AND o.status = @status';
            request.input('status', sql.Int, status);
        }

        if (search) {
            baseQuery += ' AND (u.fullname LIKE @search OR o.orderCode LIKE @search OR o.receiverPhone LIKE @search OR o.id LIKE @search)';
            request.input('search', sql.NVarChar, `%${search}%`);
        }

        if (startDate) {
            baseQuery += ' AND o.orderDate >= @startDate';
            request.input('startDate', sql.DateTime, new Date(startDate));
        }

        if (endDate) {
            let end = new Date(endDate);
            end.setHours(23, 59, 59, 999);
            baseQuery += ' AND o.orderDate <= @endDate';
            request.input('endDate', sql.DateTime, end);
        }

        // Get total count
        const countResult = await request.query(`SELECT COUNT(*) as total ${baseQuery}`);
        const total = countResult.recordset[0].total;

        // Get paginated data
        const query = `
            SELECT o.*, u.fullname as customerName ${baseQuery}
            ORDER BY o.orderDate DESC
            OFFSET @offset ROWS
            FETCH NEXT @limit ROWS ONLY
        `;
        
        request.input('offset', sql.Int, offset);
        request.input('limit', sql.Int, limit);
        
        const result = await request.query(query);
        const orders = result.recordset || [];

        // Fetch details for each order
        for (let order of orders) {
            const detailsResult = await pool.request()
                .input('orderId', sql.UniqueIdentifier, order.id)
                .query('SELECT od.*, p.title, p.img FROM OrderDetails od JOIN Products p ON od.productId = p.id WHERE od.orderId = @orderId');
            order.chitiet = JSON.stringify(detailsResult.recordset.map(d => ({
                ...d,
                soluong: d.quantity,
                price: d.price
            })));
        }

        res.json({
            data: orders.map(o => ({
                ...o,
                id: o.orderCode || o.id, // Map orderCode to id for frontend
                uuid: o.id,
                thoigiandat: o.orderDate,
                khachhang: o.customerName || o.receiverName || o.userId,
                tongtien: o.totalPrice,
                trangthai: o.status,
                hinhthucgiao: o.deliveryType,
                thoigiangiao: o.deliveryTime,
                ngaygiaohang: o.deliveryDate,
                tenguoinhan: o.receiverName,
                sdtnhan: o.receiverPhone,
                diachinhan: o.receiverAddress,
                ghichu: o.note,
                voucherCode: o.voucherCode,
                discountAmount: o.discountAmount,
                shippingFee: o.shippingFee,
                chitiet: o.chitiet
            })),
            total,
            page,
            limit,
            totalPages: Math.ceil(total / limit)
        });

    } catch (err) {
        console.error("Fetch paginated orders error:", err);
        res.status(500).json({ message: 'Error fetching orders' });
    }
};

exports.getOrders = async (req, res) => {
    try {
        let query = 'SELECT o.*, u.fullname as customerName FROM Orders o LEFT JOIN Users u ON o.userId = u.id WHERE 1=1';
        const request = pool.request();

        // If not staff/admin, filter by user's phone
        if (req.user.userType === 0) {
            query += ' AND o.userId = @userId';
            request.input('userId', sql.NVarChar, req.user.id);
        }

        const result = await request.query(query);
        const orders = result.recordset || [];

        // Fetch details for each order to include in the response
        for (let order of orders) {
            const detailsResult = await pool.request()
                .input('orderId', sql.UniqueIdentifier, order.id)
                .query('SELECT od.*, p.title, p.img FROM OrderDetails od JOIN Products p ON od.productId = p.id WHERE od.orderId = @orderId');
            order.chitiet = JSON.stringify(detailsResult.recordset.map(d => ({
                ...d,
                soluong: d.quantity,
                price: d.price
            })));
        }

        res.json(orders.map(o => ({
            ...o,
            id: o.orderCode || o.id, // Map orderCode to id for frontend
            uuid: o.id,
            thoigiandat: o.orderDate,
            khachhang: o.customerName || o.receiverName || o.userId,
            tongtien: o.totalPrice,
            trangthai: o.status,
            hinhthucgiao: o.deliveryType,
            thoigiangiao: o.deliveryTime,
            ngaygiaohang: o.deliveryDate,
            tenguoinhan: o.receiverName,
            sdtnhan: o.receiverPhone,
            diachinhan: o.receiverAddress,
            ghichu: o.note,
            voucherCode: o.voucherCode,
            discountAmount: o.discountAmount,
            shippingFee: o.shippingFee,
            chitiet: o.chitiet
        })));


    } catch (err) {
        console.error("Fetch orders error:", err);
        res.status(500).json({ message: 'Error fetching orders' });
    }
};

exports.getOrderDetails = async (req, res) => {
    try {
        const order = await getOrder(pool, req.params.id, false);
        if (![1, 2, 3].includes(req.user.userType)) requireOwner(order, req.user);
        const id = order.id;
        const result = await pool.request()
            .input('orderId', sql.NVarChar, id)
            .query('SELECT od.*, p.title, p.img FROM OrderDetails od JOIN Products p ON od.productId = p.id WHERE od.orderId = @orderId');
        res.json(result.recordset.map(d => ({
            ...d,
            id: d.productId,
            soluong: d.quantity
        })));
    } catch (err) {
        orderError(res, err);
    }
};

exports.cancelOrder = async (req, res) => {
    try {
        const order = await transaction(async tx => {
            const order = await getOrder(tx, req.params.id);
            requireOwner(order, req.user);
            if (order.status === 3) return order;
            if (order.status !== 0) throw fail(409, 'Chỉ có thể hủy đơn hàng đang chờ xử lý');
            if (order.paymentStatus === 'paid') throw fail(409, 'Đơn đã thanh toán cần liên hệ cửa hàng để hoàn tiền');
            await releaseItems(tx, order);
            await tx.request().input('id', sql.UniqueIdentifier, order.id).query('UPDATE Orders SET status=3 WHERE id=@id');
            return order;
        });
        invalidateProducts();
        if (order.status !== 3) await notify(req, 'ADMIN', 'Đơn hàng hủy', 'Đơn hàng #' + order.orderCode + ' đã bị khách hàng hủy', 'cancel');
        res.json({ success: true, message: 'Đã hủy đơn hàng' });
    } catch (error) { orderError(res, error); }
};

exports.updateOrder = async (req, res) => {
    try {
        const order = await transaction(async tx => {
            const existing = await getOrder(tx, req.params.id);
            requireOwner(existing, req.user);
            if (existing.status !== 0 || existing.payosOrderCode || existing.paymentStatus === 'paid') {
                throw fail(409, 'Chỉ được sửa đơn chờ xử lý chưa tạo liên kết thanh toán');
            }
            await releaseItems(tx, existing);
            await tx.request().input('id', sql.UniqueIdentifier, existing.id).query('DELETE FROM OrderDetails WHERE orderId=@id');
            return saveOrder(tx, req.body, req.user.id, existing);
        });
        invalidateProducts();
        res.json({ success: true, message: 'Cập nhật đơn hàng thành công', orderId: order.orderCode,
            totalPrice: order.totalPrice, newTotalPrice: order.totalPrice, shippingFee: order.shippingFee, discountAmount: order.discountAmount });
    } catch (error) { orderError(res, error); }
};

exports.updateOrderStatus = async (req, res) => {
    try {
        const { status } = req.body;
        if (!Number.isInteger(status) || ![0, 1, 2, 3].includes(status)) throw fail(400, 'Trạng thái không hợp lệ');
        const change = await transaction(async tx => {
            const order = await getOrder(tx, req.params.id);
            if (order.status === status) return { order, changed: false };
            const transitions = { 0: [1, 3], 1: [2, 3], 2: [], 3: [] };
            if (!transitions[order.status]?.includes(status)) throw fail(409, 'Không thể chuyển trạng thái đơn hàng như yêu cầu');
            if (req.user.userType === 3 && !(order.status === 1 && status === 2)) throw fail(403, 'Shipper chỉ được xác nhận giao đơn đang vận chuyển');
            if ([1, 2].includes(status) && ['momo', 'vnpay'].includes(order.paymentMethod) && order.paymentStatus !== 'paid') {
                throw fail(409, 'Đơn thanh toán trực tuyến chưa được xác nhận thanh toán');
            }
            if (status === 3) {
                if (order.paymentStatus === 'paid') throw fail(409, 'Đơn đã thanh toán cần đối soát và hoàn tiền trước khi hủy');
                await releaseItems(tx, order);
            }
            await tx.request().input('id', sql.UniqueIdentifier, order.id).input('status', sql.Int, status)
                .query('UPDATE Orders SET status=@status WHERE id=@id');
            if (status === 2) {
                await tx.request().input('userId', sql.UniqueIdentifier, order.userId)
                    .input('points', sql.Int, Math.floor(order.totalPrice / 1000)).input('spent', sql.Int, order.totalPrice)
                    .query('UPDATE Users SET points=ISNULL(points,0)+@points, totalSpent=ISNULL(totalSpent,0)+@spent WHERE id=@userId');
            }
            return { order, changed: true };
        });
        if (!change.changed) return res.json({ success: true, message: 'Trạng thái đã được cập nhật trước đó' });
        invalidateProducts();
        const id = change.order.id;
        const orderInfo = change.order;
        const statusName = ['Chờ xử lý', 'Đang giao', 'Hoàn thành', 'Đã hủy'][status];
        try {
            const user = await pool.request().input('id', sql.UniqueIdentifier, orderInfo.userId).query('SELECT email FROM Users WHERE id=@id');
            orderInfo.email = user.recordset[0]?.email;
            if (status === 2) await notify(req, orderInfo.userId, 'Tích điểm TiMi Points',
                'Bạn được cộng ' + Math.floor(orderInfo.totalPrice / 1000) + ' điểm từ đơn #' + orderInfo.orderCode, 'loyalty');
            await req.app.locals.createLog(req.user.id, 'UPDATE_ORDER_STATUS', `Cập nhật đơn hàng #${id} sang: ${statusName}`);

            // System Notification
            await req.app.locals.createNotification(orderInfo.userId, "Cập nhật đơn hàng", `Đơn hàng #${id} của bạn đã chuyển sang trạng thái: ${statusName}`, "order");
            
            // Web Push Notification
            try {
                const subsResult = await pool.request()
                    .input('userId', sql.UniqueIdentifier, orderInfo.userId)
                    .query('SELECT * FROM PushSubscriptions WHERE userId = @userId');
                    
                const payload = JSON.stringify({
                    title: 'Cập nhật đơn hàng',
                    body: `Đơn hàng #${id} của bạn đã chuyển sang trạng thái: ${statusName}`,
                    icon: '/assets/img/logos/timifood.png',
                    url: '/components/account.html'
                });
                
                for (const sub of subsResult.recordset) {
                    const pushSubscription = {
                        endpoint: sub.endpoint,
                        keys: {
                            p256dh: sub.p256dh,
                            auth: sub.auth
                        }
                    };
                    webpush.sendNotification(pushSubscription, payload).catch(async err => {
                        if (err.statusCode === 410 || err.statusCode === 404) {
                            console.log('Xóa subscription đã hết hạn cho user:', orderInfo.userId);
                            await pool.request()
                                .input('endpoint', sql.NVarChar, sub.endpoint)
                                .query('DELETE FROM PushSubscriptions WHERE endpoint = @endpoint');
                        } else {
                            console.error('Lỗi gửi push notification (có thể bỏ qua):', err.message);
                        }
                    });
                }
            } catch (err) {
                console.error('Lỗi lấy push subscriptions:', err);
            }

            // Email Notification
            if (orderInfo.email) {
                sendOrderEmail(id, orderInfo.email, statusName, {
                    totalPrice: orderInfo.totalPrice,
                    receiverAddress: orderInfo.receiverAddress,
                    receiverPhone: orderInfo.receiverPhone
                });
            }
        }

        catch (error) { console.error("Order side effect failed:", error.message); }

        // Start or stop simulation based on status
        if (status === 1) { // Đang giao
            // startSimulation(req.app.locals.io, id, orderInfo.userId); // Disabled to allow real Shipper App tracking
        } else {
            stopSimulation(id);
        }

        res.json({ success: true, message: 'Order status updated' });
    } catch (err) {
        console.error("Update status error:", err);
        orderError(res, err);
    }
};

