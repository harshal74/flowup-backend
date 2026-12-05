/**
 * Per-restaurant Razorpay credential resolver.
 *
 * Rules:
 *   • Credentials are stored in Setting: razorpayKeyId (plaintext),
 *     razorpayKeySecretEncrypted, razorpayWebhookSecretEncrypted (AES-256-GCM).
 *   • Encryption key comes from RAZORPAY_CREDS_ENC_KEY env var.
 *   • NEVER fall back to process.env.RAZORPAY_KEY_ID/SECRET for restaurant payments.
 *     That would route money to the wrong account.
 *   • Never log credentials or include them in error messages.
 *   • Never return credentials to any frontend — they stay server-side.
 */

"use strict";

const Razorpay = require("razorpay");
const Setting  = require("../models/Setting");
const { decrypt } = require("../utils/encrypt");

// ── Encryption key ────────────────────────────────────────────────
// Loaded once at module init. If missing, every credential resolution fails
// clearly rather than silently falling through to plaintext storage.
function getEncKey() {
  const raw = process.env.RAZORPAY_CREDS_ENC_KEY;
  if (!raw) {
    throw new Error(
      "[RazorpayCreds] RAZORPAY_CREDS_ENC_KEY is not set. " +
      "Configure this env var before using per-restaurant Razorpay credentials."
    );
  }
  return raw; // resolveKey() inside encrypt.js accepts 64-char hex strings
}

/**
 * Load and decrypt a restaurant's Razorpay credentials.
 *
 * Returns:
 *   { ok: true,  keyId, keySecret, webhookSecret }
 *   { ok: false, reason: "NOT_CONFIGURED" | "DECRYPT_ERROR" | "ENC_KEY_MISSING", message }
 *
 * keyId       — plaintext Key ID (safe to send to frontend)
 * keySecret   — decrypted Key Secret (server-side only, never log/return)
 * webhookSecret — decrypted Webhook Secret (server-side only, never log/return)
 * webhookSecret may be null if the restaurant hasn't set it yet.
 *
 * @param {string} restaurantId  Trusted restaurantId (from req.user or middleware).
 * @param {{ requireWebhookSecret?: boolean }} [opts]
 * @returns {Promise<object>}
 */
async function getRestaurantRazorpayConfig(restaurantId, opts = {}) {
  if (!restaurantId) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "restaurantId is required." };
  }

  // ── Load encryption key (fail fast if not configured) ────────
  let encKey;
  try {
    encKey = getEncKey();
  } catch (e) {
    console.error(e.message);
    return { ok: false, reason: "ENC_KEY_MISSING", message: "Payment credentials encryption is not configured on this server." };
  }

  // ── Load restaurant settings ──────────────────────────────────
  const settings = await Setting.findOne({ restaurantId })
    .select("razorpayKeyId razorpayKeySecretEncrypted razorpayWebhookSecretEncrypted")
    .lean();

  if (!settings) {
    return { ok: false, reason: "NOT_CONFIGURED", message: "Restaurant not found." };
  }

  const { razorpayKeyId, razorpayKeySecretEncrypted, razorpayWebhookSecretEncrypted } = settings;

  // ── Key ID and Secret are both required for order creation ───
  if (!razorpayKeyId || !razorpayKeySecretEncrypted) {
    return {
      ok: false,
      reason: "NOT_CONFIGURED",
      message: "Online payment is not configured for this restaurant.",
    };
  }

  // ── Decrypt Key Secret ────────────────────────────────────────
  let keySecret;
  try {
    keySecret = decrypt(razorpayKeySecretEncrypted, encKey);
  } catch {
    // Do NOT log decryption internals or the ciphertext value.
    console.error(`[RazorpayCreds] Failed to decrypt keySecret for restaurantId=${restaurantId}`);
    return { ok: false, reason: "DECRYPT_ERROR", message: "Failed to load payment credentials." };
  }

  if (!keySecret) {
    return { ok: false, reason: "DECRYPT_ERROR", message: "Failed to load payment credentials." };
  }

  // ── Decrypt Webhook Secret (optional unless caller requires it) ──
  let webhookSecret = null;
  if (razorpayWebhookSecretEncrypted) {
    try {
      webhookSecret = decrypt(razorpayWebhookSecretEncrypted, encKey);
    } catch {
      console.error(`[RazorpayCreds] Failed to decrypt webhookSecret for restaurantId=${restaurantId}`);
      if (opts.requireWebhookSecret) {
        return { ok: false, reason: "DECRYPT_ERROR", message: "Failed to load webhook credentials." };
      }
      // Non-fatal if caller doesn't require it
      webhookSecret = null;
    }
  }

  if (opts.requireWebhookSecret && !webhookSecret) {
    return {
      ok: false,
      reason: "NOT_CONFIGURED",
      message: "Webhook secret is not configured for this restaurant.",
    };
  }

  return { ok: true, keyId: razorpayKeyId, keySecret, webhookSecret };
}

/**
 * Construct a Razorpay client for a specific restaurant.
 * Returns null-equivalent wrapped in ok/error shape so callers stay consistent.
 *
 * @param {string} restaurantId  Trusted restaurantId.
 * @returns {Promise<{ ok: true, razorpay: Razorpay } | { ok: false, reason, message }>}
 */
async function getRazorpayForRestaurant(restaurantId) {
  const creds = await getRestaurantRazorpayConfig(restaurantId);
  if (!creds.ok) return creds;

  try {
    const razorpay = new Razorpay({ key_id: creds.keyId, key_secret: creds.keySecret });
    return { ok: true, razorpay, keyId: creds.keyId, keySecret: creds.keySecret };
  } catch (e) {
    console.error(`[RazorpayCreds] Failed to construct Razorpay client for restaurantId=${restaurantId}:`, e.message);
    return { ok: false, reason: "INIT_ERROR", message: "Failed to initialize payment gateway." };
  }
}

/**
 * Safe status check — returns only booleans, never secrets.
 * Used by GET endpoints to tell the frontend/platform whether credentials exist.
 *
 * @param {string} restaurantId
 * @returns {Promise<{ keyId: string|null, keySecretSet: boolean, webhookSecretSet: boolean, onlinePaymentEnabled: boolean }>}
 */
async function getRazorpayConfigStatus(restaurantId) {
  const settings = await Setting.findOne({ restaurantId })
    .select("razorpayKeyId razorpayKeySecretEncrypted razorpayWebhookSecretEncrypted deliveryPaymentMode")
    .lean();

  if (!settings) {
    return { keyId: null, keySecretSet: false, webhookSecretSet: false, onlinePaymentEnabled: false };
  }

  const keyId             = settings.razorpayKeyId || null;
  const keySecretSet      = !!settings.razorpayKeySecretEncrypted;
  const webhookSecretSet  = !!settings.razorpayWebhookSecretEncrypted;
  const mode              = settings.deliveryPaymentMode || "COD";
  // Online payment is only enabled when restaurant has credentials AND
  // their deliveryPaymentMode is PAYMENT_FIRST or BOTH.
  const onlinePaymentEnabled = !!(keyId && keySecretSet && mode !== "COD");

  return { keyId, keySecretSet, webhookSecretSet, onlinePaymentEnabled };
}

module.exports = {
  getRestaurantRazorpayConfig,
  getRazorpayForRestaurant,
  getRazorpayConfigStatus,
};
