/**
 * Image Upload Controller
 *
 * POST /api/upload
 *
 * Accepts a multipart/form-data request with:
 *   image:      (file)   Required. JPEG / PNG / WebP / GIF. Max 5 MB.
 *   imageType:  (string) Required. "menu" | "category" | "logo" | "staff"
 *   entityId:   (string) Optional. MongoDB _id of the entity being updated.
 *                        A UUID is generated automatically when absent
 *                        (e.g. for new menu items before they are created).
 *
 * Authentication:
 *   - Restaurant admins: use the standard `protect` middleware.
 *     restaurantId comes from req.user.restaurantId (JWT).
 *   - Staff members: use the `staffAuth` middleware.
 *     restaurantId comes from req.staff.restaurantId (JWT).
 *   - The route layer decides which middleware applies based on imageType.
 *
 * Returns:
 *   { success: true, url: "https://images.flowup.co.in/...", key: "restaurants/..." }
 */

const sharp = require("sharp");
const { v4: uuidv4 } = require("uuid");
const { uploadToR2 } = require("../services/r2.service");
const { isValidMagicBytes } = require("../middleware/upload.middleware");

// ── Allowed image types ───────────────────────────────────────────
const ADMIN_IMAGE_TYPES = new Set(["menu", "category", "logo"]);
const STAFF_IMAGE_TYPES = new Set(["staff"]);
const ALL_IMAGE_TYPES   = new Set([...ADMIN_IMAGE_TYPES, ...STAFF_IMAGE_TYPES]);

// ── Entity ID validation ──────────────────────────────────────────
// entityId is client-supplied on the admin route and is inserted into
// the R2 object key. Only safe characters and a bounded length are
// accepted; anything else falls back to a server-generated UUID.
// Blocks slashes, traversal sequences, whitespace, arbitrary Unicode
// and oversized values.
const ENTITY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// ── Sharp processing config ───────────────────────────────────────
// limitInputPixels: 40 MP (e.g. 8000x5000) — far above any real food
// photo, blocks decompression bombs that pass the 5 MB compressed limit.
// failOn: 'error' — reject files with any decoder-level error instead
// of processing partially corrupt images.
const SHARP_OPTIONS = {
  maxWidth:        1200,
  quality:         80,
  limitInputPixels: 40_000_000,
  failOn:          "error",
};

// ── Upload handler ────────────────────────────────────────────────
const uploadImage = async (req, res) => {
  try {
    // ── 1. Verify file was provided ─────────────────────────────
    if (!req.file || !req.file.buffer) {
      return res.status(400).json({
        success: false,
        message: "No image file provided. Send a file in the \"image\" field.",
      });
    }

    const { imageType, entityId } = req.body;

    // ── 2. Validate imageType ───────────────────────────────────
    if (!imageType || !ALL_IMAGE_TYPES.has(imageType)) {
      return res.status(400).json({
        success: false,
        message: `imageType must be one of: ${[...ALL_IMAGE_TYPES].join(", ")}.`,
      });
    }

    // ── 3. Resolve restaurantId from JWT (never from body) ──────
    // Admin tokens populate req.user; staff tokens populate req.staff.
    // The route middleware guarantees exactly one of these is present.
    let restaurantId;
    let isAdminRequest = false;
    let isStaffRequest = false;

    if (req.user && req.user.restaurantId) {
      restaurantId   = req.user.restaurantId;
      isAdminRequest = true;
    } else if (req.staff && req.staff.restaurantId) {
      restaurantId   = req.staff.restaurantId;
      isStaffRequest = true;
    } else {
      return res.status(401).json({ success: false, message: "Unauthorized: could not resolve restaurant identity." });
    }

    // ── 4. Role-based image type restrictions ───────────────────
    // Admins: menu, category, logo only.
    // Staff: their own profile image only.
    if (isStaffRequest && !STAFF_IMAGE_TYPES.has(imageType)) {
      return res.status(403).json({
        success: false,
        message: "Staff members can only upload profile images. Use imageType=\"staff\".",
      });
    }

    if (isAdminRequest && !ADMIN_IMAGE_TYPES.has(imageType)) {
      return res.status(403).json({
        success: false,
        message: `Admins cannot upload imageType="${imageType}". Allowed: ${[...ADMIN_IMAGE_TYPES].join(", ")}.`,
      });
    }

    // ── 5. Magic-byte validation (content-type spoofing prevention) ──
    if (!isValidMagicBytes(req.file.buffer, req.file.mimetype)) {
      return res.status(400).json({
        success: false,
        message: "File content does not match the declared image type. The file may be corrupt or not a valid image.",
      });
    }

    // ── 6. Resolve entity ID ────────────────────────────────────
    // Use the client-provided entityId only when it passes strict
    // format validation; otherwise generate a server-side UUID.
    // Staff uploads always use the authenticated staff member's own ID.
    let resolvedEntityId;
    if (isStaffRequest) {
      resolvedEntityId = String(req.staff._id);
    } else {
      const candidate = typeof entityId === "string" ? entityId.trim() : "";
      resolvedEntityId = ENTITY_ID_RE.test(candidate) ? candidate : uuidv4();
    }

    // ── 7. Process image with Sharp ─────────────────────────────
    let processedBuffer;
    try {
      processedBuffer = await sharp(req.file.buffer, {
        limitInputPixels: SHARP_OPTIONS.limitInputPixels,
        failOn:           SHARP_OPTIONS.failOn,
      })
        .resize({
          width:               SHARP_OPTIONS.maxWidth,
          withoutEnlargement:  true, // never upscale smaller images
          fit:                 "inside",
        })
        .webp({ quality: SHARP_OPTIONS.quality })
        .toBuffer();
    } catch (sharpErr) {
      // Pixel-limit violations get a specific, actionable message.
      if (sharpErr.message && sharpErr.message.includes("pixel limit")) {
        return res.status(400).json({
          success: false,
          message: "Image dimensions are too large. Maximum supported size is 40 megapixels.",
        });
      }
      // Any other decoder failure — generic message, no internals leaked.
      console.error("[Upload] Sharp processing error:", sharpErr.message);
      return res.status(400).json({
        success: false,
        message: "Could not process image. The file may be corrupt or in an unsupported format.",
      });
    }

    // ── 8. Upload to R2 ─────────────────────────────────────────
    let result;
    try {
      result = await uploadToR2(processedBuffer, restaurantId, imageType, resolvedEntityId);
    } catch (r2Err) {
      console.error("[Upload] R2 upload error:", r2Err.message);

      // Surface config errors clearly so developers can act on them
      if (r2Err.message.includes("not configured")) {
        return res.status(503).json({
          success: false,
          message: "Image storage is not configured. Contact the platform administrator.",
        });
      }

      return res.status(502).json({
        success: false,
        message: "Image upload failed. Please try again.",
      });
    }

    // ── 9. Return the public URL ─────────────────────────────────
    return res.status(200).json({
      success: true,
      url:     result.url,
      key:     result.key,
    });
  } catch (err) {
    console.error("[Upload] Unexpected error:", err);
    return res.status(500).json({ success: false, message: "Internal server error." });
  }
};

module.exports = { uploadImage };
