/**
 * Payment Controller — Razorpay integration with per-restaurant credentials.
 *
 * Flow (PAYMENT_FIRST):
 * 1. POST /api/payment/create-order  → validates items, stores PaymentIntent, creates Razorpay order
 * 2. Customer pays via Razorpay Checkout
 * 3. EITHER frontend calls POST /api/payment/verify-and-create-order
 *    OR Razorpay webhook calls POST /api/payment/webhook
 *    → whichever arrives first atomically transitions PaymentIntent → creates FlowUp Order
 *
 * Per-restaurant isolation:
 *   • Credentials come from Setting.razorpayKeyId / razorpayKeySecretEncrypted /
 *     razorpayWebhookSecretEncrypted — loaded via razorpayCredentials.service.js.
 *   • process.env.RAZORPAY_* are NEVER used for restaurant payment processing.
 *   • A restaurant without credentials returns 503 for all online payment operations.
 *   • COD is unaffected and continues to work without any credentials.
 */

"use strict";

const crypto        = require("crypto");
const mongoose      = require("mongoose");
const Order         = require("../models/Order");
const PaymentIntent = require("../models/PaymentIntent");
const Menu          = require("../models/Menu");
const Category      = require("../models/Category");
const Customer      = require("../models/Customer");
const Setting       = require("../models/Setting");
const {
  sendOrderStatusWhatsApp,
  buildPaymentConfirmedMessage,
} = require("../services/whatsapp.service");
const { emitToRestaurant }         = require("../socket");
const { validateDeliveryLocation } = require("../utils/validateLocation");
const { withTrackingToken }        = require("../utils/orderTracking");
const {
  getRazorpayForRestaurant,
  getRestaurantRazorpayConfig,
  getRazorpayConfigStatus,
} = require("../services/razorpayCredentials.service");

const INTENT_EXPIRY_MS = 30 * 60 * 1000; // 30 minutes

/**
 * Generate a high-entropy order number for payment-created orders.
 * Format: ORD-<timestamp_ms>-<6 hex chars uppercase>
 */
function generateOrderNumber() {
  const suffix = crypto.randomBytes(3).toString("hex").toUpperCase();
  return `ORD-${Date.now()}-${suffix}`;
}

// ══════════════════════════════════════════════════════════════════
// Shared: Create FlowUp Order from a validated PaymentIntent.
// Called by BOTH frontend verification and webhook.
// Handles E11000 (duplicate key) gracefully — returns existing order.
// ══════════════════════════════════════════════════════════════════
async function createOrderFromIntent(intent) {
  const restaurantId = intent.restaurantId;

  // Check if order already exists for this payment (safety net for retries)
  if (intent.razorpayPaymentId) {
    const existing = await Order.findOne({ razorpayPaymentId: intent.razorpayPaymentId })
      .populate("customerId", "name mobile address");
    if (existing) return existing;
  }

  // Find/create customer
  let customer = await Customer.findOne({ restaurantId, mobile: intent.customer.mobile });
  if (customer && customer.isBlocked) throw new Error("Customer is blocked");

  // ── Shop open + hours check ────────────────────────────────────
  const shopSettings = await Setting.findOne({ restaurantId })
    .select("shopOpen autoHoursEnabled openingTime closingTime")
    .lean();
  if (shopSettings && shopSettings.shopOpen === false) {
    throw Object.assign(new Error("Restaurant is currently closed."), { code: "SHOP_CLOSED", httpStatus: 403 });
  }
  if (shopSettings && shopSettings.autoHoursEnabled && shopSettings.openingTime && shopSettings.closingTime) {
    const { shouldBeOpen } = require("../services/autoHours.service");
    const isOpen = shouldBeOpen(shopSettings.openingTime, shopSettings.closingTime);
    if (isOpen === false) {
      throw Object.assign(
        new Error(`Orders only accepted between ${shopSettings.openingTime} and ${shopSettings.closingTime}.`),
        { code: "OUTSIDE_HOURS", httpStatus: 403 }
      );
    }
  }

  if (!customer) {
    customer = await Customer.create({
      restaurantId,
      name:    intent.customer.name,
      mobile:  intent.customer.mobile,
      address: intent.customer.address || "",
    });
  }

  // Create FlowUp Order from the server-validated PaymentIntent snapshot
  let order;
  try {
    order = await Order.create({
      restaurantId,
      orderNumber:    generateOrderNumber(),
      customerId:     customer._id,
      orderType:      "DELIVERY",
      tableNumber:    null,
      items:          intent.items,
      totalItems:     intent.totalItems,
      subtotalAmount: intent.subtotalAmount,
      deliveryCharge: intent.deliveryCharge,
      totalAmount:    intent.totalAmount,
      note:           intent.note || "",
      address:        intent.address || intent.customer.address || "",
      ...(intent.deliveryLocation?.latitude ? { deliveryLocation: intent.deliveryLocation } : {}),
      paymentMethod:      "ONLINE",
      paymentStatus:      "PAID",
      razorpayOrderId:    intent.razorpayOrderId,
      razorpayPaymentId:  intent.razorpayPaymentId,
      ...(intent.idempotencyKey ? { idempotencyKey: intent.idempotencyKey } : {}),
    });
  } catch (err) {
    // E11000 on idempotencyKey or razorpayPaymentId — order already exists
    if (err.code === 11000) {
      const existing = await Order.findOne({
        $or: [
          ...(intent.idempotencyKey ? [{ restaurantId, idempotencyKey: intent.idempotencyKey }] : []),
          ...(intent.razorpayPaymentId ? [{ razorpayPaymentId: intent.razorpayPaymentId }] : []),
        ],
      }).populate("customerId", "name mobile address");
      if (existing) return existing;
    }
    throw err;
  }

  // Update customer stats
  customer.totalOrders  += 1;
  customer.totalSpent   += intent.totalAmount;
  customer.lastOrderAt  = new Date();
  await customer.save();

  // Populate for socket emit
  const populated = await Order.findById(order._id).populate("customerId", "name mobile address");
  emitToRestaurant(restaurantId, "new_order", populated);

  // WhatsApp: payment confirmed — fire-and-forget, never blocks order creation
  Setting.findOne({ restaurantId })
    .select("restaurantName whatsappNotificationsEnabled countryCode")
    .lean()
    .then(settings => {
      if (settings?.whatsappNotificationsEnabled === false) return;
      const mobile         = populated.customerId?.mobile;
      const restaurantName = settings?.restaurantName || "FlowUp Restaurant";
      return sendOrderStatusWhatsApp({
        mobile,
        countryContext: settings?.countryCode,
        logContext: {
          restaurantId,
          customerId: populated.customerId?._id,
          orderId:    populated._id,
          countryCode: settings?.countryCode,
        },
        templateInput: {
          restaurantName,
          orderNumber: populated.orderNumber,
          amount:      Number(intent.totalAmount).toFixed(2),
        },
        body:  buildPaymentConfirmedMessage({ orderNumber: populated.orderNumber, restaurantName, grandTotal: intent.totalAmount }),
        event: "payment_confirmed",
      });
    })
    .catch(err => console.error("[WhatsApp] payment_confirmed error:", err.message));

  return populated;
}

// ══════════════════════════════════════════════════════════════════
// POST /api/payment/create-order
// ══════════════════════════════════════════════════════════════════
exports.createPaymentOrder = async (req, res) => {
  try {
    const restaurantId = req.restaurantId;
    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "Restaurant context is required." });
    }

    // ── Load per-restaurant Razorpay credentials ──────────────
    // NEVER use process.env.RAZORPAY_* here — wrong account risk.
    const razorpayResult = await getRazorpayForRestaurant(restaurantId);
    if (!razorpayResult.ok) {
      return res.status(503).json({ success: false, message: "Online payment is not configured for this restaurant." });
    }
    const { razorpay, keyId } = razorpayResult;

    const { orderType, customer, items, note, address, deliveryLocation, idempotencyKey } = req.body;

    // ── Request validation ────────────────────────────────────
    if (orderType !== "DELIVERY") {
      return res.status(400).json({ success: false, message: "Online payment is only for delivery orders." });
    }
    if (!customer?.name || !customer?.mobile) {
      return res.status(400).json({ success: false, message: "Customer name and mobile are required." });
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "Order items are required." });
    }
    if (!address && !customer.address) {
      return res.status(400).json({ success: false, message: "Delivery address is required." });
    }

    const locResult = validateDeliveryLocation(deliveryLocation);
    if (!locResult.valid) {
      return res.status(400).json({ success: false, message: locResult.message });
    }

    // ── Restaurant settings validation ────────────────────────
    const settings = await Setting.findOne({ restaurantId });
    if (settings?.shopOpen === false) {
      return res.status(403).json({ success: false, message: "Restaurant is currently closed." });
    }
    if (settings?.onlineDeliveryEnabled === false) {
      return res.status(403).json({ success: false, message: "Delivery is currently unavailable. Please choose Take Away or Dine In." });
    }
    const mode = settings?.deliveryPaymentMode || "COD";
    if (mode === "COD") {
      return res.status(400).json({ success: false, message: "This restaurant only accepts Cash on Delivery." });
    }

    // ── Idempotency ───────────────────────────────────────────
    const safeKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) || null : null;
    if (safeKey) {
      const existing = await PaymentIntent.findOne({ restaurantId, idempotencyKey: safeKey, status: { $ne: "EXPIRED" } });
      if (existing) {
        if (existing.status === "ORDER_CREATED" && existing.orderId) {
          const order = await Order.findById(existing.orderId).populate("customerId", "name mobile address");
          if (order) return res.status(200).json({ success: true, message: "Order already placed", data: withTrackingToken(order), alreadyPaid: true });
        }
        return res.status(200).json({
          success: true,
          razorpayOrderId: existing.razorpayOrderId,
          amount:   existing.totalAmount * 100,
          currency: "INR",
          keyId,          // ← this restaurant's Key ID
          intentId: existing._id,
          alreadyPaid: existing.status === "PAID",
        });
      }
    }

    // ── Validate items + calculate amount server-side ─────────
    let orderItems    = [];
    let totalItems    = 0;
    let subtotalAmount = 0;

    for (const item of items) {
      if (!item.menuId || !item.quantity || item.quantity < 1) {
        return res.status(400).json({ success: false, message: "Invalid item data." });
      }
      const menuItem = await Menu.findOne({ _id: item.menuId, restaurantId });
      if (!menuItem) return res.status(404).json({ success: false, message: `Menu item not found: ${item.menuId}` });
      if (!menuItem.isAvailable) return res.status(400).json({ success: false, message: `${menuItem.name} is currently unavailable.` });
      if (menuItem.categoryId) {
        const cat = await Category.findOne({ _id: menuItem.categoryId, restaurantId }).select("isActive name");
        if (cat && !cat.isActive) return res.status(400).json({ success: false, message: `"${cat.name}" category is unavailable.` });
      }

      const price = menuItem.discountedPrice || menuItem.price;
      let modifierExtra = 0;
      if (Array.isArray(item.modifiers) && item.modifiers.length > 0) {
        for (const modReq of item.modifiers) {
          const dbMod = (menuItem.modifiers || []).find(m => m._id.toString() === String(modReq.id) && m.isAvailable !== false);
          if (dbMod) modifierExtra += dbMod.price;
        }
      }

      const unitPrice = price + modifierExtra;
      const subtotal  = unitPrice * item.quantity;
      orderItems.push({ menuId: menuItem._id, name: menuItem.name, image: menuItem.image, price: unitPrice, quantity: item.quantity, subtotal, itemNote: item.itemNote || "" });
      totalItems     += item.quantity;
      subtotalAmount += subtotal;
    }

    const deliveryCharge = settings?.deliveryCharge > 0 ? settings.deliveryCharge : 0;
    const totalAmount    = subtotalAmount + deliveryCharge;
    const amountInPaise  = Math.round(totalAmount * 100);

    // ── Create Razorpay order under THIS restaurant's account ─
    const rzpOrder = await razorpay.orders.create({
      amount:   amountInPaise,
      currency: "INR",
      receipt:  `flowup_${Date.now()}`,
    });

    // ── Store PaymentIntent ───────────────────────────────────
    const intent = await PaymentIntent.create({
      restaurantId,
      status:         "CREATED",
      razorpayOrderId: rzpOrder.id,
      idempotencyKey: safeKey,
      orderType:      "DELIVERY",
      customer:   { name: customer.name.trim(), mobile: customer.mobile.trim(), address: (address || customer.address || "").trim() },
      items:          orderItems,
      totalItems,
      subtotalAmount,
      deliveryCharge,
      totalAmount,
      note:    note || "",
      address: (address || customer.address || "").trim(),
      ...(deliveryLocation?.latitude && deliveryLocation?.longitude ? { deliveryLocation } : {}),
      expiresAt: new Date(Date.now() + INTENT_EXPIRY_MS),
    });

    return res.status(201).json({
      success:        true,
      razorpayOrderId: rzpOrder.id,
      amount:          rzpOrder.amount,
      currency:        rzpOrder.currency,
      keyId,           // ← this restaurant's Key ID (safe to return to frontend)
      intentId:        intent._id,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(200).json({ success: true, message: "Payment intent already exists. Retry with existing Razorpay order." });
    }
    console.error("[Payment] createPaymentOrder error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to create payment order." });
  }
};

// ══════════════════════════════════════════════════════════════════
// POST /api/payment/verify-and-create-order
// ══════════════════════════════════════════════════════════════════
exports.verifyAndCreateOrder = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Payment verification details are required." });
    }

    // ── Look up PaymentIntent first to get restaurantId ───────
    // restaurantId MUST come from the stored PaymentIntent, never from req.body.
    const intentForRestaurant = await PaymentIntent.findOne({ razorpayOrderId: razorpay_order_id })
      .select("restaurantId status orderId")
      .lean();

    if (!intentForRestaurant) {
      return res.status(400).json({ success: false, message: "Payment intent not found." });
    }

    // If already ORDER_CREATED, return the existing order immediately
    if (intentForRestaurant.status === "ORDER_CREATED" && intentForRestaurant.orderId) {
      const order = await Order.findById(intentForRestaurant.orderId).populate("customerId", "name mobile address");
      if (order) return res.status(200).json({ success: true, message: "Order already placed", data: withTrackingToken(order) });
    }

    const restaurantId = intentForRestaurant.restaurantId;

    // ── Load this restaurant's Key Secret for HMAC verification ─
    const creds = await getRestaurantRazorpayConfig(restaurantId);
    if (!creds.ok) {
      console.error(`[Payment] verifyAndCreateOrder: credentials not available for restaurantId=${restaurantId}`);
      return res.status(503).json({ success: false, message: "Payment credentials not available." });
    }

    // ── Verify Razorpay HMAC signature using restaurant's secret ─
    const expectedSig = crypto
      .createHmac("sha256", creds.keySecret)   // ← this restaurant's secret
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    if (expectedSig !== razorpay_signature) {
      return res.status(400).json({ success: false, message: "Payment verification failed — invalid signature." });
    }

    // ── Atomic PaymentIntent state transition ─────────────────
    const intent = await PaymentIntent.findOneAndUpdate(
      { razorpayOrderId: razorpay_order_id, status: { $in: ["CREATED", "PAID"] } },
      { $set: { status: "PAID", razorpayPaymentId: razorpay_payment_id } },
      { new: true }
    );

    if (!intent) {
      const completed = await PaymentIntent.findOne({ razorpayOrderId: razorpay_order_id, status: "ORDER_CREATED" });
      if (completed?.orderId) {
        const order = await Order.findById(completed.orderId).populate("customerId", "name mobile address");
        if (order) return res.status(200).json({ success: true, message: "Order already placed", data: withTrackingToken(order) });
      }
      return res.status(400).json({ success: false, message: "Payment intent not found or already processed." });
    }

    const orderResult = await PaymentIntent.findOneAndUpdate(
      { _id: intent._id, status: "PAID" },
      { $set: { status: "ORDER_CREATED" } },
      { new: true }
    );

    if (!orderResult || orderResult.status !== "ORDER_CREATED") {
      const existing = await PaymentIntent.findById(intent._id);
      if (existing?.orderId) {
        const order = await Order.findById(existing.orderId).populate("customerId", "name mobile address");
        if (order) return res.status(200).json({ success: true, message: "Order already placed", data: withTrackingToken(order) });
      }
      return res.status(409).json({ success: false, message: "Order already being created." });
    }

    let order;
    try {
      order = await createOrderFromIntent(orderResult);
    } catch (createErr) {
      await PaymentIntent.findByIdAndUpdate(orderResult._id, { $set: { status: "PAID" } });
      console.error("[Payment] Order creation failed after winning race:", createErr.message);
      return res.status(500).json({ success: false, message: "Order creation failed. Your payment is safe — please retry or contact the restaurant." });
    }

    await PaymentIntent.findByIdAndUpdate(orderResult._id, { orderId: order._id });

    return res.status(201).json({
      success: true,
      message: "Payment verified and order placed successfully.",
      data:    withTrackingToken(order),
    });
  } catch (error) {
    console.error("[Payment] verifyAndCreateOrder error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to create order after payment." });
  }
};

// ══════════════════════════════════════════════════════════════════
// POST /api/payment/webhook — Razorpay server-to-server
// ══════════════════════════════════════════════════════════════════
exports.razorpayWebhook = async (req, res) => {
  try {
    const signature   = req.headers["x-razorpay-signature"];
    const bodyToVerify = req.rawBody;

    if (!signature) {
      console.warn("[Webhook] Missing X-Razorpay-Signature header");
      return res.status(400).json({ status: "missing signature" });
    }
    if (!bodyToVerify) {
      console.warn("[Webhook] Raw body missing — cannot verify signature");
      return res.status(400).json({ status: "raw body missing" });
    }

    // ── Extract Razorpay order ID from the raw body ───────────
    // We need restaurantId to load the correct webhook secret.
    // Parse body carefully — only to extract the Razorpay order id.
    let parsedBody;
    try {
      parsedBody = req.body; // already parsed by express.json middleware
    } catch {
      return res.status(400).json({ status: "invalid body" });
    }

    const event   = parsedBody?.event;
    const payload = parsedBody?.payload;

    // Extract the Razorpay order ID depending on event type
    let razorpayOrderId = null;
    if (event === "payment.captured" || event === "payment.failed") {
      razorpayOrderId = payload?.payment?.entity?.order_id || null;
    } else if (event === "refund.created" || event === "refund.processed") {
      // For refund events, look up by payment_id
      razorpayOrderId = null; // handled separately below
    }

    // ── Determine restaurantId from stored PaymentIntent ──────
    let webhookSecret = null;
    let restaurantId  = null;

    if (razorpayOrderId) {
      const intent = await PaymentIntent.findOne({ razorpayOrderId })
        .select("restaurantId")
        .lean();
      if (intent) {
        restaurantId = intent.restaurantId;
        const creds = await getRestaurantRazorpayConfig(restaurantId, { requireWebhookSecret: true });
        if (creds.ok) {
          webhookSecret = creds.webhookSecret;
        }
      }
    }

    // For refund events where we don't have an order ID in the payload,
    // try to look up by payment ID
    if (!webhookSecret && (event === "refund.created" || event === "refund.processed")) {
      const paymentId = payload?.refund?.entity?.payment_id;
      if (paymentId) {
        const order = await Order.findOne({ razorpayPaymentId: paymentId }).select("restaurantId").lean();
        if (order) {
          restaurantId = order.restaurantId;
          const creds = await getRestaurantRazorpayConfig(restaurantId, { requireWebhookSecret: true });
          if (creds.ok) webhookSecret = creds.webhookSecret;
        }
      }
    }

    if (!webhookSecret) {
      console.error("[Webhook] No webhook secret found for this event — rejecting.");
      return res.status(400).json({ status: "webhook not configured" });
    }

    // ── Verify signature using this restaurant's webhook secret ─
    // Uses the original raw body — do NOT re-serialize JSON.
    const expected = crypto
      .createHmac("sha256", webhookSecret)
      .update(bodyToVerify)
      .digest("hex");

    if (expected !== signature) {
      console.warn(`[Webhook] Signature verification FAILED for restaurantId=${restaurantId}`);
      return res.status(400).json({ status: "invalid signature" });
    }

    console.log(`[Webhook] ✓ Signature verified — event: ${event}, restaurantId: ${restaurantId}`);

    // ── payment.captured ──────────────────────────────────────
    if (event === "payment.captured") {
      const payment          = payload?.payment?.entity;
      if (!payment) return res.status(200).json({ status: "ok" });

      const razorpayPaymentId = payment.id;
      console.log(`[Webhook] payment.captured — orderId: ${razorpayOrderId}, paymentId: ${razorpayPaymentId}`);

      const intent = await PaymentIntent.findOneAndUpdate(
        { razorpayOrderId, status: { $in: ["CREATED", "PAID"] } },
        { $set: { status: "PAID", razorpayPaymentId } },
        { new: true }
      );

      if (!intent) {
        console.log(`[Webhook] PaymentIntent not found or already processed for razorpayOrderId: ${razorpayOrderId}`);
        return res.status(200).json({ status: "already_processed" });
      }

      console.log(`[Webhook] PaymentIntent ${intent._id} transitioned to PAID`);

      const transitioned = await PaymentIntent.findOneAndUpdate(
        { _id: intent._id, status: "PAID" },
        { $set: { status: "ORDER_CREATED" } },
        { new: true }
      );

      if (!transitioned || transitioned.status !== "ORDER_CREATED") {
        console.log(`[Webhook] Lost race to frontend verification — order already being created`);
        return res.status(200).json({ status: "race_lost_ok" });
      }

      try {
        const order = await createOrderFromIntent(transitioned);
        await PaymentIntent.findByIdAndUpdate(transitioned._id, { orderId: order._id });
        console.log(`[Webhook] ✓ Order ${order.orderNumber} created from webhook for payment ${razorpayPaymentId}`);
      } catch (orderErr) {
        await PaymentIntent.findByIdAndUpdate(transitioned._id, { $set: { status: "PAID" } });
        console.error(`[Webhook] Order creation failed for payment ${razorpayPaymentId}:`, orderErr.message);
      }
    }

    // ── payment.failed ────────────────────────────────────────
    if (event === "payment.failed") {
      const payment = payload?.payment?.entity;
      if (payment?.order_id) {
        await PaymentIntent.findOneAndUpdate(
          { razorpayOrderId: payment.order_id, status: "CREATED" },
          { $set: { status: "FAILED" } }
        );
      }
    }

    // ── refund events ─────────────────────────────────────────
    if (event === "refund.created" || event === "refund.processed") {
      const refund = payload?.refund?.entity;
      if (refund?.payment_id) {
        const order = await Order.findOne({ razorpayPaymentId: refund.payment_id });
        if (order && order.paymentStatus !== "REFUNDED") {
          order.paymentStatus     = "REFUNDED";
          order.refundStatus      = "PROCESSED";
          order.refundId          = order.refundId || refund.id;
          order.refundAmount      = (refund.amount || 0) / 100;
          order.refundProcessedAt = new Date();
          await order.save();
          console.log(`[Webhook] Refund ${refund.id} confirmed for order ${order.orderNumber}`);
        }
        await PaymentIntent.findOneAndUpdate(
          { razorpayPaymentId: refund.payment_id },
          { $set: { status: "REFUNDED" } }
        );
      }
    }

    return res.status(200).json({ status: "ok" });
  } catch (error) {
    console.error("[Webhook] Error:", error.message);
    return res.status(200).json({ status: "error_logged" });
  }
};

// ══════════════════════════════════════════════════════════════════
// GET /api/payment/config
// Returns safe frontend information only — never secrets.
// ══════════════════════════════════════════════════════════════════
exports.getPaymentConfig = async (req, res) => {
  try {
    const restaurantId = req.restaurantId;
    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "restaurantId is required." });
    }

    const settings = await Setting.findOne({ restaurantId })
      .select("deliveryPaymentMode razorpayKeyId razorpayKeySecretEncrypted")
      .lean();

    const mode        = settings?.deliveryPaymentMode || "COD";
    const hasKeyId    = !!settings?.razorpayKeyId;
    const hasSecret   = !!settings?.razorpayKeySecretEncrypted;
    // Online payment is available only when the restaurant has credentials AND
    // their deliveryPaymentMode allows online payment.
    const onlineAvail = hasKeyId && hasSecret && mode !== "COD";

    return res.status(200).json({
      success:             true,
      deliveryPaymentMode: mode,
      razorpayKeyId:       onlineAvail ? (settings?.razorpayKeyId || "") : "",
      onlinePaymentEnabled: onlineAvail,
    });
  } catch (error) {
    console.error("[Payment] getPaymentConfig error:", error.message);
    return res.status(500).json({ success: false, message: "Internal server error." });
  }
};

// ══════════════════════════════════════════════════════════════════
// POST /api/payment/refund/:orderId — Admin retry refund
// ══════════════════════════════════════════════════════════════════
exports.refundPayment = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const { orderId }  = req.params;

    // ── Load this restaurant's Razorpay credentials ───────────
    const razorpayResult = await getRazorpayForRestaurant(restaurantId);
    if (!razorpayResult.ok) {
      return res.status(503).json({ success: false, message: "Payment gateway not configured for this restaurant." });
    }
    const { razorpay } = razorpayResult;

    // Atomic lock: only transition FAILED → PROCESSING (retry scenario)
    const locked = await Order.findOneAndUpdate(
      {
        _id:               orderId,
        restaurantId,
        paymentMethod:     "ONLINE",
        paymentStatus:     "PAID",
        refundStatus:      "FAILED",
        razorpayPaymentId: { $exists: true, $ne: null },
      },
      { $set: { refundStatus: "PROCESSING", refundInitiatedAt: new Date(), refundFailureReason: null } },
      { new: true }
    );

    if (!locked) {
      const order = await Order.findOne({ _id: orderId, restaurantId });
      if (!order)                                             return res.status(404).json({ success: false, message: "Order not found." });
      if (order.paymentMethod !== "ONLINE")                  return res.status(400).json({ success: false, message: "Only online-paid orders can be refunded." });
      if (order.refundStatus === "PROCESSED" || order.paymentStatus === "REFUNDED") return res.status(400).json({ success: false, message: "Already refunded." });
      if (order.refundStatus === "PROCESSING")               return res.status(409).json({ success: false, message: "Refund is already being processed." });
      if (order.paymentStatus !== "PAID")                    return res.status(400).json({ success: false, message: "Payment is not in PAID status." });
      return res.status(400).json({ success: false, message: "Refund is not in a retryable state." });
    }

    try {
      const refund = await razorpay.payments.refund(locked.razorpayPaymentId, {
        amount: Math.round(locked.totalAmount * 100),
        notes:  { reason: "Admin retry refund", flowup_order: locked.orderNumber, restaurant: restaurantId },
      });

      await Order.findByIdAndUpdate(locked._id, {
        $set: {
          refundStatus:      "PROCESSED",
          refundId:          refund.id,
          refundAmount:      locked.totalAmount,
          refundProcessedAt: new Date(),
          paymentStatus:     "REFUNDED",
        },
      });

      console.log(`[Refund Retry] ✓ ${refund.id} for order ${locked.orderNumber}`);
      return res.status(200).json({ success: true, message: `Refund of ₹${locked.totalAmount} processed.`, refundId: refund.id });
    } catch (refundErr) {
      const errMsg = refundErr.error?.description || refundErr.message || "Unknown error";
      await Order.findByIdAndUpdate(locked._id, { $set: { refundStatus: "FAILED", refundFailureReason: errMsg } });
      console.error(`[Refund Retry] ✗ Order ${locked.orderNumber}:`, errMsg);
      return res.status(500).json({ success: false, message: `Refund failed: ${errMsg}` });
    }
  } catch (error) {
    console.error("[Refund] Error:", error.message);
    return res.status(500).json({ success: false, message: "Failed to process refund." });
  }
};
