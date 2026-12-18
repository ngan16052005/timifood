const express = require('express');
const router = express.Router();
const inventoryController = require('../controllers/inventoryController');
const { authenticateToken, isAdmin, isStaffOrAdmin } = require('../middleware/auth');

router.post('/import', authenticateToken, isAdmin, inventoryController.importStock);
router.get('/history', authenticateToken, isAdmin, inventoryController.getImportHistory);
router.get('/profit-report', authenticateToken, isAdmin, inventoryController.getProfitReport);

// Suppliers
router.get('/suppliers', authenticateToken, isAdmin, inventoryController.getSuppliers);
router.post('/suppliers', authenticateToken, isAdmin, inventoryController.createSupplier);
router.put('/suppliers/:id', authenticateToken, isAdmin, inventoryController.updateSupplier);
router.delete('/suppliers/:id', authenticateToken, isAdmin, inventoryController.deleteSupplier);

// Purchase Orders
router.get('/purchase-orders', authenticateToken, isAdmin, inventoryController.getPurchaseOrders);
router.get('/purchase-orders/:id', authenticateToken, isAdmin, inventoryController.getPurchaseOrderDetails);
router.post('/purchase-orders', authenticateToken, isAdmin, inventoryController.createPurchaseOrder);

module.exports = router;
