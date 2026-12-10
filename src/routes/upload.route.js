/**
 * Upload routes — POST /api/upload
 *
 * Authentication strategy:
 *
 *   imageType  Who uploads         Middleware
 *   ─────────  ───────────────     ─────────────────────────────────────
 *   menu       Restaurant admin    protect (admin JWT)
 *   category   Restaurant admin    protect (admin JWT)
 *   logo       Restaurant admin    protect (admin JWT)
 *   staff      Staff member        staffAuth (staff JWT)
 *
 * Both routes share the same controller — the controller enforces the
 * role-based restriction internally (staff cannot upload menu/category/logo).
 *
 * Middleware ordering (critical):
 *   1. auth        — reject unauthenticated requests before any file parsing
 *   2. rateLimit   — bound upload frequency BEFORE Multer buffers 5 MB in RAM
 *   3. handleUpload — Multer memoryStorage, size/MIME limits
 *
 * The rate-limit key is a composite of IP + restaurantId, following the
 * pattern in staffRoutes.js. restaurantId is derived exclusively from the
 * authenticated JWT context (req.user / req.staff), never from the request
 * body, so the limit cannot be evaded by spoofing request fields.
 */

const express     = require("express");
const router      = express.Router();
const protect     = require("../middleware/auth.middleware");
const staffAuth   = require("../middleware/staffAuth");
const { rateLimit } = require("../middleware/rateLimit");
const { handleUpload } = require("../middleware/upload.middleware");
const { uploadImage }  = require("../controllers/upload.controller");

// ── Upload rate limiter ───────────────────────────────────────────
// 10 uploads per minute per IP + restaurant. Generous for real admin use
// (replacing a logo plus a handful of menu images) while preventing
// memory-pressure and R2 cost abuse via rapid-fire 5 MB requests.
const uploadLimiter = rateLimit({
  windowMs: 60000,
  max: 10,
  message: "Too many image uploads. Please wait a minute before uploading again.",
  keyGenerator: (req) => {
    const ip = req.ip || "unknown";
    const restaurantId =
      req.user?.restaurantId ||   // set by protect (admin)
      req.staff?.restaurantId ||  // set by staffAuth (staff)
      "anon";
    return `upload:${ip}:${restaurantId}`;
  },
});

// ── Admin upload: menu, category, logo ───────────────────────────
// protect sets req.user and req.user.restaurantId
router.post("/admin", protect, uploadLimiter, handleUpload, uploadImage);

// ── Staff upload: profile image ───────────────────────────────────
// staffAuth sets req.staff and req.staff.restaurantId
router.post("/staff", staffAuth, uploadLimiter, handleUpload, uploadImage);

module.exports = router;
