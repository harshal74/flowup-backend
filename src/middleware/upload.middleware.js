/**
 * Multer upload middleware for image uploads.
 *
 * Uses memoryStorage — files are held in RAM as Buffer objects
 * and passed directly to Sharp + R2. Nothing is ever written to disk.
 *
 * Accepted MIME types:  image/jpeg, image/png, image/webp, image/gif
 * Maximum file size:    5 MB
 *
 * File signatures checked (magic bytes) to prevent MIME-type spoofing.
 * SVG and non-image files are always rejected.
 */

const multer = require("multer");

// ── File size limit ───────────────────────────────────────────────
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MB

// ── Allowed MIME types ────────────────────────────────────────────
const ALLOWED_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

// ── Magic-byte signatures ─────────────────────────────────────────
// First few bytes that identify each allowed image format.
// We check these in the controller after the full buffer is available;
// here we do a cheap first-pass on MIME type to reject non-images early.
const MAGIC_BYTES = [
  // JPEG: FF D8 FF
  { mime: "image/jpeg", signature: Buffer.from([0xff, 0xd8, 0xff]) },
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  { mime: "image/png",  signature: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  // WebP: starts with RIFF .... WEBP
  { mime: "image/webp", signature: Buffer.from([0x52, 0x49, 0x46, 0x46]) },
  // GIF: GIF87a or GIF89a
  { mime: "image/gif",  signature: Buffer.from([0x47, 0x49, 0x46, 0x38]) },
];

/**
 * Verify that a Buffer's leading bytes match the declared MIME type.
 * This prevents content-type spoofing (e.g. a renamed .html file).
 *
 * @param {Buffer} buffer  - File contents
 * @param {string} mime    - Declared MIME type
 * @returns {boolean}
 */
function isValidMagicBytes(buffer, mime) {
  const entry = MAGIC_BYTES.find(m => m.mime === mime);
  if (!entry) return false;
  return buffer.subarray(0, entry.signature.length).equals(entry.signature);
}

// ── Multer instance ───────────────────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),

  limits: {
    fileSize: MAX_FILE_SIZE,
    files: 1, // only one file per request
  },

  fileFilter: (_req, file, cb) => {
    // Reject SVG regardless of extension or declared MIME
    if (
      file.mimetype === "image/svg+xml" ||
      file.originalname.toLowerCase().endsWith(".svg")
    ) {
      return cb(
        Object.assign(new Error("SVG files are not allowed."), { status: 400 }),
        false
      );
    }

    if (!ALLOWED_MIMES.has(file.mimetype)) {
      return cb(
        Object.assign(
          new Error(
            `Unsupported file type: ${file.mimetype}. Accepted types: JPEG, PNG, WebP, GIF.`
          ),
          { status: 400 }
        ),
        false
      );
    }

    cb(null, true);
  },
});

// ── Express error handler for Multer errors ───────────────────────
/**
 * Wraps multer's single-file middleware and translates Multer errors
 * into standard { success: false, message } JSON responses.
 * Must be used instead of calling upload.single() directly in routes.
 *
 * Usage: router.post("/upload", handleUpload, uploadController);
 */
function handleUpload(req, res, next) {
  upload.single("image")(req, res, (err) => {
    if (!err) return next();

    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(400).json({
        success: false,
        message: "File is too large. Maximum allowed size is 5 MB.",
      });
    }

    if (err.code === "LIMIT_UNEXPECTED_FILE") {
      return res.status(400).json({
        success: false,
        message: "Unexpected file field. Use the field name \"image\".",
      });
    }

    return res.status(err.status || 400).json({
      success: false,
      message: err.message || "File upload error.",
    });
  });
}

module.exports = { handleUpload, isValidMagicBytes, ALLOWED_MIMES };
