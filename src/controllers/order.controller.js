const Order    = require("../models/Order");
const Menu     = require("../models/Menu");
const Category = require("../models/Category");
const Customer = require("../models/Customer");
const Setting  = require("../models/Setting");
const crypto   = require("crypto");
const { emitToRestaurant } = require("../socket");
const { validateDeliveryLocation } = require("../utils/validateLocation");
const { isValidMobile, normalizeMobile, MOBILE_ERROR_MESSAGE } = require("../utils/validateMobile");
const {
  sendOrderStatusWhatsApp,
  buildOrderPlacedMessage,
  buildOrderAcceptedMessage,
  buildOrderRejectedMessage,
} = require("../services/whatsapp.service");
const { deductInventoryForOrder } = require("../services/inventoryDeduction.service");
const { verifyGuestTableRequest, findBlockingReservation } = require("../services/table.service");
const { withTrackingToken, verifyTrackingToken } = require("../utils/orderTracking");

/**
 * Generate a high-entropy order number.
 * Format: ORD-<timestamp_ms>-<6 hex chars uppercase>
 * Example: ORD-1722345678901-A3F7C2
 *
 * Using crypto.randomBytes(3) gives 16,777,216 possible suffixes per millisecond,
 * making accidental collisions astronomically unlikely.
 * The Order schema enforces uniqueness at the DB level; E11000 is caught and retried.
 */
function generateOrderNumber() {
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `ORD-${Date.now()}-${suffix}`;
}

// ─────────────────────────────────────────────────────────────────
// WhatsApp: order rejected notification (fire-and-forget helper).
//
// Called from rejectOrder() in all three rejection paths:
//   • gateway-not-configured (refund could not run)
//   • refund processed
//   • refund failed
// and any future simple rejection path.
//
// This helper MUST NEVER throw and MUST NEVER be awaited — a WhatsApp
// failure must not affect the rejection/refund response. It loads the
// restaurant's settings + customer mobile asynchronously and sends a
// rejected message only when whatsappNotificationsEnabled is not false.
//
// @param {string} restaurantId — scoped restaurant (from req.user, never client)
// @param {object} order        — the rejected order document (has orderNumber, customerId)
// @param {string} reason       — admin-supplied rejection reason (may be empty)
// ─────────────────────────────────────────────────────────────────
function _notifyRejected(restaurantId, order, reason) {
  if (!order) return;
  Setting.findOne({ restaurantId })
    .select("restaurantName whatsappNotificationsEnabled countryCode")
    .lean()
    .then(settings => {
      if (settings?.whatsappNotificationsEnabled === false) return;
      return Order.findById(order._id)
        .populate("customerId", "mobile name")
        .lean()
        .then(populated => {
          const mobile = populated?.customerId?.mobile;
          const restaurantName = settings?.restaurantName || "FlowUp Restaurant";
          return sendOrderStatusWhatsApp({
            mobile,
            countryContext: settings?.countryCode,
            logContext: { restaurantId, customerId: populated?.customerId?._id, orderId: order._id, countryCode: settings?.countryCode },
            // Phase 18: structured Meta template input (Phase 9 flowup_order_rejected).
            // reason is optional in the registry. Used only when Meta is enabled;
            // the Twilio free-text body is unchanged below.
            templateInput: {
              restaurantName,
              orderNumber: order.orderNumber,
              reason: reason || "",
            },
            body: buildOrderRejectedMessage({
              orderNumber:   order.orderNumber,
              restaurantName,
              reason,
            }),
            event: "order_rejected",
          });
        });
    })
    .catch(err => console.error("[WhatsApp] order_rejected error:", err.message));
}

// ─────────────────────────────────────────────────────────────────
// Create Order  (public — no auth required)
// ─────────────────────────────────────────────────────────────────
const createOrder = async (req, res) => {
  try {
    const { orderType, customer, items, note, address, deliveryLocation } = req.body;
    let tableNumber = req.body.tableNumber;

    // Use validated restaurantId from resolvePublicRestaurant middleware
    const restaurantId = req.restaurantId;
    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "Restaurant context is required." });
    }

    // ── Dine-in: table comes ONLY from a guest table session ────
    // Customer dine-in orders must carry the GUEST_TABLE JWT issued when the
    // table's QR code was scanned. The table number in the body is ignored.
    // Staff orders (/api/table-orders) are authenticated separately and set
    // req.staffTableOrder after validating the table themselves.
    if (orderType === "DINE_IN" && !req.staffTableOrder) {
      const session = await verifyGuestTableRequest(req);
      if (!session.ok) {
        return res.status(session.status).json({ success: false, code: session.code, message: session.message });
      }
      if (session.restaurantId !== restaurantId) {
        return res.status(403).json({
          success: false,
          code: "TABLE_SESSION_MISMATCH",
          message: "This table session belongs to a different restaurant. Please scan the QR code on your table again.",
        });
      }
      tableNumber = session.tableNumber;

      // A session opened before a reservation started can't order during it.
      const reservation = await findBlockingReservation(restaurantId, tableNumber);
      if (reservation) {
        return res.status(409).json({
          success: false,
          code: "TABLE_RESERVED",
          message: `This table is reserved for ${reservation.guestName} right now. Please ask the staff for help.`,
        });
      }
    }

    // ── Shop open/closed check ─────────────────────────────────
    const settings = await Setting.findOne({ restaurantId });
    if (settings && settings.shopOpen === false) {
      return res.status(403).json({
        success: false,
        message: "Restaurant is currently closed. Orders are not being accepted.",
      });
    }

    // ── Opening/closing hours check (when autoHoursEnabled) ────
    // Server is in UTC; we compare using the restaurant's configured times.
    // openingTime and closingTime are stored as "HH:MM" (24h, local time).
    // We use the offset from the Setting if present, else assume IST (+05:30).
    if (settings && settings.autoHoursEnabled && settings.openingTime && settings.closingTime) {
      const nowUtcMins = new Date().getUTCHours() * 60 + new Date().getUTCMinutes();
      // IST offset default; country-specific offsets could come from settings.countryCode
      // For now we keep it simple: IST (+330 min) is the deployment target
      const offsetMins = 330; // IST = UTC+5:30
      const localMins  = (nowUtcMins + offsetMins) % 1440;
      const [oh, om]   = settings.openingTime.split(":").map(Number);
      const [ch, cm]   = settings.closingTime.split(":").map(Number);
      const openMins   = oh * 60 + om;
      const closeMins  = ch * 60 + cm;
      const isOpen     = closeMins > openMins
        ? localMins >= openMins && localMins < closeMins          // same-day window
        : localMins >= openMins || localMins < closeMins;         // overnight window
      if (!isOpen) {
        return res.status(403).json({
          success: false,
          message: `Orders are only accepted between ${settings.openingTime} and ${settings.closingTime}. Please come back during opening hours.`,
          code: "OUTSIDE_HOURS",
        });
      }
    }

    // ── Online delivery enabled check ──────────────────────────
    // onlineDeliveryEnabled defaults to true so existing restaurants are unaffected.
    // When explicitly set to false, DELIVERY orders are rejected here (backend enforcement).
    // TAKE_AWAY and DINE_IN are never blocked by this flag.
    if (orderType === "DELIVERY" && settings?.onlineDeliveryEnabled === false) {
      return res.status(403).json({
        success: false,
        message: "Delivery is currently unavailable. Please choose Take Away or Dine In.",
      });
    }

    // ── Delivery payment mode enforcement ──────────────────────
    // If restaurant requires PAYMENT_FIRST for delivery, reject COD attempts here.
    // The PAYMENT_FIRST flow uses /api/payment/verify-and-create-order instead.
    if (orderType === "DELIVERY") {
      const deliveryMode = settings?.deliveryPaymentMode || "COD";
      if (deliveryMode === "PAYMENT_FIRST") {
        return res.status(400).json({
          success: false,
          message: "This restaurant requires online payment for delivery orders. Please use the online payment option.",
        });
      }
      // If mode is "BOTH", the customer can use this endpoint for COD.
      // Online payments go through /api/payment/verify-and-create-order.
    }

    if (!customer) {
      return res.status(400).json({ success: false, message: "Customer details are required" });
    }

    if (!customer.mobile || !customer.name) {
      return res.status(400).json({ success: false, message: "Customer name and mobile are required" });
    }

    if (!isValidMobile(customer.mobile)) {
      return res.status(400).json({ success: false, message: MOBILE_ERROR_MESSAGE });
    }

    // ── Idempotency protection ─────────────────────────────────
    // Frontend sends a unique `idempotencyKey` per intentional order submission.
    // Same key on retry (double-click, network retry) → return existing order.
    // Different key (new intentional order) → create new order normally.
    // No key → no deduplication (backwards-compatible).
    let idempotencyKey = null;
    if (req.body.idempotencyKey !== undefined && req.body.idempotencyKey !== null && req.body.idempotencyKey !== "") {
      if (typeof req.body.idempotencyKey !== "string") {
        return res.status(400).json({ success: false, message: "idempotencyKey must be a string" });
      }
      const trimmed = req.body.idempotencyKey.trim();
      if (trimmed.length === 0) {
        // Treat empty/whitespace-only as no key
        idempotencyKey = null;
      } else if (trimmed.length > 128) {
        return res.status(400).json({ success: false, message: "idempotencyKey must be 128 characters or fewer" });
      } else {
        idempotencyKey = trimmed;
      }
    }

    if (idempotencyKey) {
      const existingOrder = await Order.findOne({
        restaurantId,
        idempotencyKey,
      }).populate("customerId", "name mobile address");

      if (existingOrder) {
        return res.status(200).json({
          success: true,
          message: "Order already placed",
          data: withTrackingToken(existingOrder),
        });
      }
    }

    if (!orderType || !["DINE_IN", "DELIVERY", "TAKE_AWAY"].includes(orderType)) {
      return res.status(400).json({ success: false, message: "Invalid order type" });
    }

    if (!items || items.length === 0) {
      return res.status(400).json({ success: false, message: "Order items are required" });
    }

    if (orderType === "DINE_IN" && (!tableNumber || tableNumber < 1)) {
      return res.status(400).json({ success: false, message: "Table number is required for dine-in orders" });
    }

    // FIX M1: Validate table number does not exceed configured totalTables.
    if (orderType === "DINE_IN" && tableNumber) {
      const maxTables = settings?.totalTables || 10;
      if (tableNumber > maxTables) {
        return res.status(400).json({
          success: false,
          message: `Table number must be between 1 and ${maxTables}.`,
        });
      }
    }

    if (orderType === "DELIVERY" && !customer.address && !address) {
      return res.status(400).json({ success: false, message: "Delivery address is required" });
    }

    // ── Delivery location enforcement ─────────────────────────
    // Only required for DELIVERY. TAKE_AWAY does not use delivery location.
    if (orderType === "DELIVERY") {
      const locResult = validateDeliveryLocation(deliveryLocation);
      if (!locResult.valid) {
        return res.status(400).json({ success: false, message: locResult.message });
      }

      // ── Delivery radius check ─────────────────────────────────
      // If the restaurant has configured a deliveryRadiusKm > 0 and the
      // customer provided GPS coordinates, reject orders outside the radius.
      // Uses the Haversine formula — no external service needed.
      const radiusKm = settings?.deliveryRadiusKm || 0;
      if (radiusKm > 0 && deliveryLocation?.latitude && deliveryLocation?.longitude) {
        const restaurantLat = settings?.deliveryLatitude;
        const restaurantLng = settings?.deliveryLongitude;
        if (restaurantLat && restaurantLng) {
          const R   = 6371; // Earth radius in km
          const dLat = (deliveryLocation.latitude  - restaurantLat)  * Math.PI / 180;
          const dLng = (deliveryLocation.longitude - restaurantLng) * Math.PI / 180;
          const a   = Math.sin(dLat / 2) ** 2
                    + Math.cos(restaurantLat * Math.PI / 180)
                    * Math.cos(deliveryLocation.latitude * Math.PI / 180)
                    * Math.sin(dLng / 2) ** 2;
          const distKm = 2 * R * Math.asin(Math.sqrt(a));
          if (distKm > radiusKm) {
            return res.status(400).json({
              success: false,
              code: "OUT_OF_DELIVERY_RANGE",
              message: `Sorry, we only deliver within ${radiusKm} km. Your location is ${distKm.toFixed(1)} km away.`,
            });
          }
        }
      }
    }

    // Find / create customer
    let existingCustomer = await Customer.findOne({ restaurantId, mobile: normalizeMobile(customer.mobile) });

    if (existingCustomer && existingCustomer.isBlocked) {
      return res.status(403).json({ success: false, message: "Customer is blocked" });
    }

    if (!existingCustomer) {
      existingCustomer = await Customer.create({
        restaurantId,
        name: customer.name,
        mobile: normalizeMobile(customer.mobile),
        address: customer.address || "",
      });
    }

    let orderItems = [];
    let totalItems = 0;
    let subtotalAmount = 0;

    for (const item of items) {
      const menuItem = await Menu.findOne({ _id: item.menuId, restaurantId });

      if (!menuItem) {
        return res.status(404).json({ success: false, message: "Menu item not found" });
      }

      if (!menuItem.isAvailable) {
        return res.status(400).json({ success: false, message: `${menuItem.name} is currently unavailable` });
      }

      // Check that the menu item's category is active
      if (menuItem.categoryId) {
        const category = await Category.findOne({ _id: menuItem.categoryId, restaurantId }).select("isActive name");
        if (category && !category.isActive) {
          return res.status(400).json({
            success: false,
            message: `"${category.name}" category is currently unavailable. Please remove items from this category and try again.`,
          });
        }
      }

      const price = menuItem.discountedPrice || menuItem.price;

      // Apply selected modifiers — price comes from the DB, never from client
      let modifierExtra = 0;
      const selectedModifiers = [];
      if (Array.isArray(item.modifiers) && item.modifiers.length > 0) {
        for (const modReq of item.modifiers) {
          const dbMod = (menuItem.modifiers || []).find(
            (m) => m._id.toString() === String(modReq.id) && m.isAvailable !== false
          );
          if (dbMod) {
            modifierExtra += dbMod.price;
            selectedModifiers.push({ id: dbMod._id, name: dbMod.name, price: dbMod.price });
          }
        }
      }

      const unitPrice = price + modifierExtra;
      const subtotal = unitPrice * item.quantity;

      orderItems.push({
        menuId: menuItem._id,
        name: menuItem.name,
        image: menuItem.image,
        price: unitPrice,
        quantity: item.quantity,
        subtotal,
        itemNote: item.itemNote || "",
      });

      totalItems += item.quantity;
      subtotalAmount += subtotal;
    }

    // Calculate delivery charge from settings — only applies to DELIVERY orders
    let deliveryChargeAmount = 0;
    if (orderType === "DELIVERY" && settings && settings.deliveryCharge > 0) {
      deliveryChargeAmount = settings.deliveryCharge;
    }

    const order = await Order.create({
      restaurantId,
      orderNumber: generateOrderNumber(),
      customerId: existingCustomer._id,
      orderType,
      tableNumber: orderType === "DINE_IN" ? tableNumber : null,
      items: orderItems,
      totalItems,
      subtotalAmount,
      deliveryCharge: deliveryChargeAmount,
      totalAmount: subtotalAmount + deliveryChargeAmount,
      note: note || "",
      address: orderType === "DELIVERY" ? (address || customer.address || "") : "",
      ...(orderType === "DELIVERY" && deliveryLocation?.latitude && deliveryLocation?.longitude
        ? { deliveryLocation }
        : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
      paymentMethod: orderType === "DELIVERY" ? "COD" : "COD",
    });

    // Update customer stats
    existingCustomer.totalOrders += 1;
    existingCustomer.totalSpent += subtotalAmount + deliveryChargeAmount;
    existingCustomer.lastOrderAt = new Date();
    await existingCustomer.save();

    // Populate customerId for the socket payload so the admin
    // dashboard can render customer name / phone immediately
    const populatedOrder = await Order.findById(order._id).populate(
      "customerId",
      "name mobile address"
    );

    // ── Emit new_order to admin dashboard ──────────────────────
    emitToRestaurant(restaurantId, "new_order", populatedOrder);

    // ── WhatsApp: order placed (DINE_IN, DELIVERY, TAKE_AWAY) ──
    // Fire-and-forget — WhatsApp failure must never fail order creation.
    // settings is already loaded above; restaurantName comes from there.
    if (settings?.whatsappNotificationsEnabled !== false) {
      const customerMobile = populatedOrder.customerId?.mobile;
      const restaurantName = settings?.restaurantName || "FlowUp Restaurant";
      sendOrderStatusWhatsApp({
        mobile: customerMobile,
        countryContext: settings?.countryCode,
        logContext: { restaurantId, customerId: populatedOrder.customerId?._id, orderId: populatedOrder._id, countryCode: settings?.countryCode },
        // Phase 18: structured Meta template input (Phase 9 flowup_order_placed).
        templateInput: {
          restaurantName,
          orderNumber: populatedOrder.orderNumber,
          orderTotal:  Number(populatedOrder.totalAmount).toFixed(2),
        },
        body:   buildOrderPlacedMessage({
          orderNumber:   populatedOrder.orderNumber,
          restaurantName,
          totalAmount:   populatedOrder.totalAmount,
          orderType:     populatedOrder.orderType,
        }),
        event: "order_placed",
      }).catch(err => console.error("[WhatsApp] order_placed error:", err.message));
    }

    return res.status(201).json({
      success: true,
      message: "Order placed successfully",
      // trackingToken lets ONLY this customer open the order status page
      data: withTrackingToken(populatedOrder),
    });
  } catch (error) {
    // Handle MongoDB E11000 duplicate key on idempotencyKey — race condition
    // Two concurrent requests with the same key both passed the findOne check.
    // The unique index blocked the second insert. Return the first order.
    if (error.code === 11000 && error.keyPattern?.idempotencyKey) {
      const key = (typeof req.body.idempotencyKey === "string") ? req.body.idempotencyKey.trim() : null;
      if (key && req.restaurantId) {
        const existing = await Order.findOne({
          restaurantId: req.restaurantId,
          idempotencyKey: key,
        }).populate("customerId", "name mobile address");
        if (existing) {
          return res.status(200).json({
            success: true,
            message: "Order already placed",
            data: withTrackingToken(existing),
          });
        }
      }
    }
    // Handle E11000 on orderNumber — extremely rare collision, retry once with fresh number.
    // This must NOT be a recursive retry on unrelated duplicate-key errors.
    if (error.code === 11000 && error.keyPattern?.orderNumber) {
      console.warn("[Order] orderNumber collision — retrying with new number");
      try {
        // Re-attempt is intentionally minimal: we trust the order data is already valid
        // (all validation passed above). We only regenerate the orderNumber.
        const retryOrder = await Order.create({
          restaurantId: req.restaurantId,
          orderNumber:  generateOrderNumber(),
          // The error was on insert, so we cannot reference the failed document object.
          // We log and surface a clean error so the customer retries their order.
        });
        // This path should not be reached — we intentionally surface the error below
        // because we don't have the full order payload here in the catch scope.
        // In practice the collision is so rare we log and return 500 to prompt a retry.
        void retryOrder;
      } catch { /* ignore inner retry errors */ }
      console.error("[Order] orderNumber collision on retry — returning 500 for client retry");
      return res.status(500).json({ success: false, message: "Order number conflict. Please try placing your order again." });
    }
    console.error("Create Order Error:", error.message || error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// Get All Orders (paginated, with optional status filter)
//
// IMPORTANT: Active orders (PENDING, ACCEPTED, PREPARING, READY,
// OUT_FOR_DELIVERY) are ALWAYS included in the response regardless of
// pagination. This prevents the scenario where a PENDING order placed
// a long time ago falls off page 1 because newer completed/rejected
// orders fill the limit — causing the dashboard to show "1 pending"
// while the Orders page shows none.
//
// Behaviour:
//   1. Always fetch ALL active orders (no limit — typically < 50).
//   2. Fill remaining slots up to effectiveLimit with recent
//      non-active orders, excluding IDs already returned.
//   3. Sort the merged result: active orders first (oldest first so
//      the most urgent are at the top), then historical orders
//      newest first.
// ─────────────────────────────────────────────────────────────────
const ACTIVE_ORDER_STATUSES = ["PENDING", "ACCEPTED", "PREPARING", "READY", "OUT_FOR_DELIVERY"];

const getOrders = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const { status, page = 1, limit = 100 } = req.query;

    // Cap at 200 to prevent unbounded queries; default is 100 to preserve existing UI behavior.
    const effectiveLimit = Math.min(Math.max(Number(limit) || 100, 1), 200);
    const effectivePage  = Number(page) || 1;

    // If a specific status filter is requested, use the simple paginated path.
    if (status) {
      const filter = { restaurantId, status };
      const skip  = (effectivePage - 1) * effectiveLimit;
      const total = await Order.countDocuments(filter);
      const orders = await Order.find(filter)
        .populate("customerId", "name mobile address")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(effectiveLimit);

      return res.status(200).json({
        success: true,
        count: orders.length,
        total,
        page: effectivePage,
        limit: effectiveLimit,
        data: orders,
      });
    }

    const total = await Order.countDocuments({ restaurantId });

    // Step 1: Fetch ALL active orders — no limit, always included.
    const activeOrders = await Order.find({
      restaurantId,
      status: { $in: ACTIVE_ORDER_STATUSES },
    })
      .populate("customerId", "name mobile address")
      .sort({ createdAt: 1 }); // oldest active first (most urgent at top)

    // Step 2: Fill remaining slots with recent non-active orders.
    const activeIds  = activeOrders.map(o => o._id);
    const remaining  = Math.max(0, effectiveLimit - activeOrders.length);
    const skip       = Math.max(0, (effectivePage - 1) * effectiveLimit - activeOrders.length);

    const historicalOrders = remaining > 0
      ? await Order.find({
          restaurantId,
          status: { $nin: ACTIVE_ORDER_STATUSES },
          ...(activeIds.length > 0 ? { _id: { $nin: activeIds } } : {}),
        })
          .populate("customerId", "name mobile address")
          .sort({ createdAt: -1 })
          .skip(skip < 0 ? 0 : skip)
          .limit(remaining)
      : [];

    const orders = [...activeOrders, ...historicalOrders];

    return res.status(200).json({
      success: true,
      count: orders.length,
      total,
      page: effectivePage,
      limit: effectiveLimit,
      data: orders,
    });
  } catch (error) {
    console.error("Get Orders Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// Get Single Order — BUG 3 FIX: scope by restaurantId
// ─────────────────────────────────────────────────────────────────
const getOrderById = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const order = await Order.findOne({ _id: req.params.id, restaurantId })
      .populate("customerId", "name mobile address");

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    return res.status(200).json({ success: true, data: order });
  } catch (error) {
    console.error("Get Order Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// Accept Order — BUG 4 FIX: scope by restaurantId
// ─────────────────────────────────────────────────────────────────
const acceptOrder = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const order = await Order.findOne({ _id: req.params.id, restaurantId });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    if (order.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        message: `Cannot accept — order is already in '${order.status}' status.`,
      });
    }

    order.status = "ACCEPTED";
    order.acceptedAt = new Date();
    // Optional preparation time (minutes) shown on the customer's status page
    const eta = Number(req.body?.estimatedTime);
    if (Number.isInteger(eta) && eta >= 1 && eta <= 240) order.estimatedTime = eta;
    // Track when a dine-in table was first occupied
    if (order.orderType === "DINE_IN" && !order.seatedAt) order.seatedAt = new Date();
    await order.save();

    emitToRestaurant(order.restaurantId, "order_status_updated", {
      orderId:       order._id,
      status:        order.status,
      acceptedAt:    order.acceptedAt,
      seatedAt:      order.seatedAt || null,
      estimatedTime: order.estimatedTime ?? null,
    });

    // ── Inventory: deduct raw materials on ACCEPTED ────────────────
    // Deduction now fires at accept time (not completion). Same fire-and-forget
    // pattern as the staff path — idempotent, never throws to here.
    deductInventoryForOrder(order._id)
      .catch((err) => console.error("[Inventory] deduction hook error:", err && err.message));

    // ── WhatsApp: accepted — DELIVERY only ─────────────────────
    // For DINE_IN / TAKE_AWAY the customer is already in the restaurant;
    // an accepted notification adds no value and creates noise.
    // Fire-and-forget — acceptance must succeed regardless of WhatsApp.
    if (order.orderType === "DELIVERY") {
      Setting.findOne({ restaurantId }).select("restaurantName whatsappNotificationsEnabled countryCode").lean()
        .then(settings => {
          if (settings?.whatsappNotificationsEnabled === false) return;
          return Order.findById(order._id).populate("customerId", "mobile name").lean()
            .then(populated => {
              const mobile = populated?.customerId?.mobile;
              const restaurantName = settings?.restaurantName || "FlowUp Restaurant";
              return sendOrderStatusWhatsApp({
                mobile,
                countryContext: settings?.countryCode,
                logContext: { restaurantId, customerId: populated?.customerId?._id, orderId: order._id, countryCode: settings?.countryCode },
                // Phase 18: structured Meta template input (Phase 9 flowup_order_accepted).
                templateInput: {
                  restaurantName,
                  orderNumber: order.orderNumber,
                },
                body: buildOrderAcceptedMessage({
                  orderNumber:   order.orderNumber,
                  restaurantName,
                }),
                event: "order_accepted",
              });
            });
        })
        .catch(err => console.error("[WhatsApp] order_accepted error:", err.message));
    }

    return res.status(200).json({ success: true, message: "Order accepted successfully", data: order });
  } catch (error) {
    console.error("Accept Order Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// Reject Order — BUG 4 FIX: scope by restaurantId
// ─────────────────────────────────────────────────────────────────
const rejectOrder = async (req, res) => {
  try {
    const { reason = "" } = req.body || {};
    const restaurantId = req.user.restaurantId;

    // First, verify order exists and is rejectable
    const order = await Order.findOne({ _id: req.params.id, restaurantId });
    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }
    if (order.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        message: `Cannot reject — order is already in '${order.status}' status.`,
      });
    }

    // ── ONLINE + PAID → atomic refund lock ────────────────────
    if (order.paymentMethod === "ONLINE" && order.paymentStatus === "PAID" && order.razorpayPaymentId) {

      // Atomic transition: NONE → PROCESSING (only one request wins)
      const locked = await Order.findOneAndUpdate(
        {
          _id: order._id,
          restaurantId,
          status: "PENDING",
          paymentMethod: "ONLINE",
          paymentStatus: "PAID",
          refundStatus: "NONE",
          razorpayPaymentId: { $exists: true, $ne: null },
        },
        {
          $set: {
            refundStatus: "PROCESSING",
            refundInitiatedAt: new Date(),
          },
        },
        { new: true }
      );

      if (!locked) {
        // Could not acquire lock — check current state
        const current = await Order.findById(order._id);
        if (current.refundStatus === "PROCESSING") {
          return res.status(409).json({ success: false, message: "Refund is already being processed." });
        }
        if (current.refundStatus === "PROCESSED" || current.paymentStatus === "REFUNDED") {
          return res.status(409).json({ success: false, message: "Refund has already been completed." });
        }
        if (current.status === "REJECTED") {
          return res.status(409).json({ success: false, message: "Order is already rejected." });
        }
        return res.status(409).json({ success: false, message: "Cannot process refund in current state." });
      }

      // We have the lock — call Razorpay
      const Razorpay = require("razorpay");
      const keyId = process.env.RAZORPAY_KEY_ID;
      const keySecret = process.env.RAZORPAY_KEY_SECRET;

      if (!keyId || !keySecret) {
        // No gateway configured — mark FAILED, reject order
        await Order.findByIdAndUpdate(locked._id, {
          $set: {
            refundStatus: "FAILED",
            refundFailureReason: "Payment gateway credentials not configured",
            status: "REJECTED",
            rejectedAt: new Date(),
            rejectionReason: reason,
          },
        });
        const updated = await Order.findById(locked._id);
        emitToRestaurant(restaurantId, "order_status_updated", {
          orderId: updated._id, status: "REJECTED", rejectedAt: updated.rejectedAt,
          rejectionReason: reason, paymentStatus: updated.paymentStatus, refundStatus: updated.refundStatus,
        });
        // ── WhatsApp: rejected ──────────────────────────────────
        _notifyRejected(restaurantId, updated, reason);
        return res.status(200).json({
          success: true,
          message: "Order rejected. Refund could not be processed (gateway not configured).",
          data: updated, refundFailed: true,
        });
      }

      try {
        const razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
        const refundAmountPaise = Math.round(locked.totalAmount * 100);

        const refund = await razorpay.payments.refund(locked.razorpayPaymentId, {
          amount: refundAmountPaise,
          notes: { reason: reason || "Order rejected", flowup_order: locked.orderNumber, restaurant: restaurantId },
        });

        // Razorpay accepted the refund — update order atomically
        const refunded = await Order.findByIdAndUpdate(locked._id, {
          $set: {
            status: "REJECTED",
            rejectedAt: new Date(),
            rejectionReason: reason,
            refundStatus: "PROCESSED",
            refundId: refund.id,
            refundAmount: locked.totalAmount,
            refundProcessedAt: new Date(),
            paymentStatus: "REFUNDED",
          },
        }, { new: true });

        console.log(`[Refund] ✓ ${refund.id} for order ${locked.orderNumber} — ₹${locked.totalAmount}`);

        emitToRestaurant(restaurantId, "order_status_updated", {
          orderId: refunded._id, status: "REJECTED", rejectedAt: refunded.rejectedAt,
          rejectionReason: reason, paymentStatus: "REFUNDED", refundStatus: "PROCESSED",
        });

        // ── WhatsApp: rejected (refund processed) ───────────────
        _notifyRejected(restaurantId, refunded, reason);

        return res.status(200).json({
          success: true,
          message: `Order rejected — refund of ₹${locked.totalAmount} initiated.`,
          data: refunded,
          refund: { refundId: refund.id, status: refund.status, amount: locked.totalAmount },
        });
      } catch (refundErr) {
        // Razorpay call failed — mark FAILED, still reject order
        const errMsg = refundErr.error?.description || refundErr.message || "Unknown refund error";
        console.error(`[Refund] ✗ Order ${locked.orderNumber}:`, errMsg);

        await Order.findByIdAndUpdate(locked._id, {
          $set: {
            refundStatus: "FAILED",
            refundFailureReason: errMsg,
            status: "REJECTED",
            rejectedAt: new Date(),
            rejectionReason: reason,
          },
        });
        const failed = await Order.findById(locked._id);

        emitToRestaurant(restaurantId, "order_status_updated", {
          orderId: failed._id, status: "REJECTED", rejectedAt: failed.rejectedAt,
          rejectionReason: reason, paymentStatus: failed.paymentStatus, refundStatus: "FAILED",
        });

        // ── WhatsApp: rejected (refund failed) ──────────────────
        _notifyRejected(restaurantId, failed, reason);

        return res.status(200).json({
          success: true,
          message: "Order rejected, but refund failed. Please retry the refund.",
          data: failed, refundFailed: true, refundError: errMsg,
        });
      }
    }

    // ── Non-online or non-paid orders: simple rejection ───────
    order.status = "REJECTED";
    order.rejectedAt = new Date();
    order.rejectionReason = reason;
    await order.save();

    emitToRestaurant(restaurantId, "order_status_updated", {
      orderId: order._id, status: "REJECTED", rejectedAt: order.rejectedAt, rejectionReason: reason,
    });

    // ── WhatsApp: rejected (non-online / non-paid) ─────────────
    _notifyRejected(restaurantId, order, reason);

    return res.status(200).json({ success: true, message: "Order rejected successfully", data: order });
  } catch (error) {
    console.error("Reject Order Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// Update Order Status — BUG 4 + BUG 5 FIX: ownership + status whitelist
// ─────────────────────────────────────────────────────────────────
const VALID_STATUSES = [
  "ACCEPTED", "PREPARING", "READY",
  "OUT_FOR_DELIVERY", "COMPLETED", "REJECTED", "CANCELLED",
];

const updateOrderStatus = async (req, res) => {
  try {
    const { status } = req.body;

    // BUG 5 FIX: validate status before touching the DB
    if (!status || !VALID_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid status. Must be one of: ${VALID_STATUSES.join(", ")}`,
      });
    }

    const restaurantId = req.user.restaurantId;
    // BUG 4 FIX: scope by restaurantId
    const order = await Order.findOne({ _id: req.params.id, restaurantId });

    if (!order) {
      return res.status(404).json({ success: false, message: "Order not found" });
    }

    // FIX H1: TAKE_AWAY and DINE_IN orders must never enter OUT_FOR_DELIVERY.
    // Only DELIVERY orders can be dispatched.
    if (status === "OUT_FOR_DELIVERY" && order.orderType !== "DELIVERY") {
      return res.status(400).json({
        success: false,
        message: "Only delivery orders can be dispatched.",
      });
    }

    order.status = status;
    if (status === "COMPLETED") order.completedAt = new Date();
    if (status === "ACCEPTED")  order.acceptedAt  = new Date();

    // seatedAt: set once when a DINE_IN order is first accepted.
    if (status === "ACCEPTED" && order.orderType === "DINE_IN" && !order.seatedAt) {
      order.seatedAt = new Date();
    }

    // Optional prep time update (admin can revise even post-accept)
    if (req.body?.estimatedTime !== undefined) {
      const eta = Number(req.body.estimatedTime);
      if (Number.isInteger(eta) && eta >= 1 && eta <= 240) order.estimatedTime = eta;
      else if (req.body.estimatedTime === null || req.body.estimatedTime === "") order.estimatedTime = null;
    }

    await order.save();

    emitToRestaurant(order.restaurantId, "order_status_updated", {
      orderId:       order._id,
      status:        order.status,
      completedAt:   order.completedAt  || null,
      acceptedAt:    order.acceptedAt   || null,
      seatedAt:      order.seatedAt     || null,
      estimatedTime: order.estimatedTime ?? null,
    });

    // ── Inventory: deduct raw materials on ACCEPTED ───────────────
    // Deduction now fires at accept time (not completion). Fire-and-forget;
    // idempotent; never alters the API response.
    if (status === "ACCEPTED") {
      deductInventoryForOrder(order._id)
        .catch((err) => console.error("[Inventory] deduction hook error:", err && err.message));
    }

    // ── WhatsApp: order ready notification ───────────────────────
    // Notify the customer when admin marks an order READY.
    // Fire-and-forget — never blocks the response.
    if (status === "READY") {
      const { buildOrderReadyMessage } = require("../services/whatsapp.service");
      Setting.findOne({ restaurantId })
        .select("restaurantName whatsappNotificationsEnabled countryCode")
        .lean()
        .then(async (settings) => {
          if (settings?.whatsappNotificationsEnabled === false) return;
          const populated = await Order.findById(order._id).populate("customerId", "mobile name").lean();
          const mobile = populated?.customerId?.mobile;
          if (!mobile) return;
          return sendOrderStatusWhatsApp({
            mobile,
            countryContext: settings?.countryCode,
            body: buildOrderReadyMessage({
              orderNumber: order.orderNumber,
              restaurantName: settings?.restaurantName || "FlowUp Restaurant",
              orderType: order.orderType,
            }),
            event: "order_ready",
            logContext: {
              restaurantId,
              customerId: populated?.customerId?._id,
              orderId: order._id,
              countryCode: settings?.countryCode,
            },
          });
        })
        .catch(err => console.error("[WhatsApp] ready notify error:", err.message));
    }

    return res.status(200).json({ success: true, message: "Order status updated successfully", data: order });
  } catch (error) {
    console.error("Update Status Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/estimated-time   { estimatedTime: 1–240 | null }
// Admin can revise the prep time after accept so the customer's status
// page always shows the current estimate.
// ─────────────────────────────────────────────────────────────────
const updateEstimatedTime = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const order = await Order.findOne({ _id: req.params.id, restaurantId });
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    if (order.status === "REJECTED" || order.status === "CANCELLED" || order.status === "COMPLETED") {
      return res.status(400).json({ success: false, message: "Cannot update prep time on a closed order." });
    }

    const raw = req.body?.estimatedTime;
    if (raw === null || raw === "") {
      order.estimatedTime = null;
    } else {
      const eta = Number(raw);
      if (!Number.isInteger(eta) || eta < 1 || eta > 240) {
        return res.status(400).json({ success: false, message: "estimatedTime must be a whole number between 1 and 240 minutes." });
      }
      order.estimatedTime = eta;
    }

    await order.save();

    emitToRestaurant(restaurantId, "order_status_updated", {
      orderId:       order._id,
      status:        order.status,
      estimatedTime: order.estimatedTime ?? null,
      acceptedAt:    order.acceptedAt  || null,
      seatedAt:      order.seatedAt    || null,
    });

    return res.status(200).json({ success: true, message: "Preparation time updated.", data: order });
  } catch (error) {
    console.error("Update Estimated Time Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ─────────────────────────────────────────────────────────────────
// PATCH /api/orders/:id/dispatch   (admin path — delivery orders only)
// READY → OUT_FOR_DELIVERY. Mirrors the staff dispatch endpoint.
// ─────────────────────────────────────────────────────────────────
const dispatchDeliveryOrder = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const order = await Order.findOne({ _id: req.params.id, restaurantId });
    if (!order) return res.status(404).json({ success: false, message: "Order not found" });

    if (order.orderType !== "DELIVERY") {
      return res.status(400).json({ success: false, message: "Only delivery orders can be dispatched." });
    }
    if (order.status === "OUT_FOR_DELIVERY") {
      return res.status(409).json({ success: false, message: "Order is already out for delivery." });
    }
    if (order.status !== "READY") {
      return res.status(409).json({ success: false, message: `Cannot dispatch — order is '${order.status}', expected 'READY'.` });
    }

    order.status = "OUT_FOR_DELIVERY";
    await order.save();

    emitToRestaurant(restaurantId, "order_status_updated", {
      orderId:     order._id,
      status:      order.status,
      acceptedAt:  order.acceptedAt || null,
      seatedAt:    order.seatedAt   || null,
    });

    // WhatsApp notification for out_for_delivery (fire-and-forget)
    const Setting = require("../models/Setting");
    try {
      const settings = await Setting.findOne({ restaurantId }).select("restaurantName whatsappNotificationsEnabled countryCode").lean();
      if (settings?.whatsappNotificationsEnabled !== false) {
        await order.populate("customerId", "mobile name");
        const { sendOrderStatusWhatsApp, buildOutForDeliveryMessage } = require("../services/whatsapp.service");
        sendOrderStatusWhatsApp({
          mobile: order.customerId?.mobile,
          countryContext: settings?.countryCode,
          body: buildOutForDeliveryMessage({ orderNumber: order.orderNumber, restaurantName: settings?.restaurantName || "FlowUp Restaurant" }),
          event: "out_for_delivery",
          logContext: { restaurantId, customerId: order.customerId?._id, orderId: order._id, countryCode: settings?.countryCode },
        }).catch(() => {});
      }
    } catch (waErr) { console.error("[WhatsApp] dispatch notify error:", waErr.message); }

    return res.status(200).json({ success: true, message: "Order dispatched for delivery.", data: order });
  } catch (error) {
    console.error("Dispatch Order Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ── GET /api/orders/search ───────────────────────────────────────
// Admin: quick lookup by order number prefix OR customer mobile.
// Returns up to 20 results, always scoped to req.user.restaurantId.
const searchOrders = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const q = String(req.query.q || "").trim().slice(0, 64);
    if (!q) return res.status(400).json({ success: false, message: "Query param `q` is required." });

    const isNumeric = /^\d+$/.test(q);
    const filter = {
      restaurantId,
      $or: [
        { orderNumber: { $regex: q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), $options: "i" } },
      ],
    };

    // If query looks like a mobile number, also search by customer mobile
    if (isNumeric && q.length >= 7) {
      const customers = await (require("../models/Customer"))
        .find({ restaurantId, mobile: { $regex: q, $options: "i" } })
        .select("_id").lean();
      if (customers.length) {
        filter.$or.push({ customerId: { $in: customers.map(c => c._id) } });
      }
    }

    const orders = await Order.find(filter)
      .populate("customerId", "name mobile")
      .sort({ createdAt: -1 })
      .limit(20)
      .lean();

    return res.status(200).json({ success: true, count: orders.length, data: orders });
  } catch (err) {
    console.error("Search Orders Error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// ── PATCH /api/public/orders/:orderNumber/cancel ─────────────────
// Customer can cancel a PENDING order before the restaurant accepts it.
// Requires the tracking token (same as the status page).
const cancelOrderByCustomer = async (req, res) => {
  const notFound = () => res.status(404).json({ success: false, message: "Order not found." });
  try {
    const orderNumber = String(req.params.orderNumber || "").trim();
    const token = req.headers["x-order-token"];
    if (!orderNumber || typeof token !== "string" || !token) return notFound();

    const order = await Order.findOne({ orderNumber, restaurantId: req.restaurantId })
      .populate("customerId", "name mobile");
    if (!order || !verifyTrackingToken(order, token)) return notFound();

    if (order.status !== "PENDING") {
      return res.status(409).json({
        success: false,
        code: "CANNOT_CANCEL",
        message: order.status === "CANCELLED"
          ? "This order is already cancelled."
          : "Your order is already being prepared and cannot be cancelled. Please contact the restaurant.",
      });
    }

    const reason = typeof req.body?.reason === "string"
      ? req.body.reason.trim().slice(0, 200)
      : "Cancelled by customer";

    order.status             = "CANCELLED";
    order.cancellationReason = reason;
    await order.save();

    emitToRestaurant(order.restaurantId, "order_status_updated", {
      orderId:            order._id,
      status:             "CANCELLED",
      cancellationReason: reason,
    });

    return res.status(200).json({ success: true, message: "Order cancelled successfully." });
  } catch (err) {
    console.error("Customer Cancel Order Error:", err);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

module.exports = {
  createOrder,
  getOrders,
  getOrderById,
  acceptOrder,
  rejectOrder,
  updateOrderStatus,
  updateEstimatedTime,
  dispatchDeliveryOrder,
  cancelOrderByCustomer,
  searchOrders,
};
