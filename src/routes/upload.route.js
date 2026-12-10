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
 * Multer runs AFTER authentication so that unauthenticated requests are
 * rejected before any file parsing happens.
 */

const express     = require("express");
const router      = express.Router();
const protect     = require("../middleware/auth.middleware");
const staffAuth   = require("../middleware/staffAuth");
const { handleUpload } = require("../middleware/upload.middleware");
const { uploadImage }  = require("../controllers/upload.controller");

// ── Admin upload: menu, category, logo ───────────────────────────
// protect sets req.user and req.user.restaurantId
router.post("/admin", protect, handleUpload, uploadImage);

// ── Staff upload: profile image ───────────────────────────────────
// staffAuth sets req.staff and req.staff.restaurantId
router.post("/staff", staffAuth, handleUpload, uploadImage);

module.exports = router;
