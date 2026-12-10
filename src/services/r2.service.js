/**
 * Cloudflare R2 Service
 *
 * Centralised S3-compatible client for Cloudflare R2 object storage.
 * All upload and deletion operations go through this module — no other
 * file should instantiate its own S3Client or import @aws-sdk/client-s3.
 *
 * Object key format:
 *   restaurants/{restaurantId}/{imageType}/{entityId}/{uuid}.webp
 *
 * Public URL format:
 *   {R2_PUBLIC_BASE_URL}/{key}
 *   e.g. https://images.flowup.co.in/restaurants/REST001/menu/abc123/550e8400.webp
 */

const { S3Client, PutObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");

// ── Lazy-initialized client ──────────────────────────────────────
// We initialise on first use rather than at module load so the
// application can start normally when R2 credentials are absent
// (useful for local dev that never touches image upload).
let _client = null;

function getClient() {
  if (_client) return _client;

  const { r2AccountId, r2AccessKeyId, r2SecretAccessKey } = env;

  if (!r2AccountId || !r2AccessKeyId || !r2SecretAccessKey) {
    throw new Error(
      "Cloudflare R2 is not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, " +
      "R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, and R2_PUBLIC_BASE_URL in your environment."
    );
  }

  _client = new S3Client({
    region: "auto",
    endpoint: `https://${r2AccountId}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId:     r2AccessKeyId,
      secretAccessKey: r2SecretAccessKey,
    },
  });

  return _client;
}

// ── Object key builder ───────────────────────────────────────────
/**
 * Build a deterministic, tenant-scoped R2 object key.
 * @param {string} restaurantId  - From JWT (never from client body)
 * @param {string} imageType     - "menu" | "category" | "logo" | "staff"
 * @param {string} entityId      - MongoDB _id of the entity, or a UUID when unknown
 * @returns {{ key: string, url: string }}
 */
function buildKey(restaurantId, imageType, entityId) {
  const uuid = uuidv4();
  const key  = `restaurants/${restaurantId}/${imageType}/${entityId}/${uuid}.webp`;
  const url  = `${env.r2PublicBaseUrl}/${key}`;
  return { key, url };
}

// ── Upload ───────────────────────────────────────────────────────
/**
 * Upload a Buffer to R2.
 *
 * @param {Buffer}  buffer       - WebP image bytes (already processed by Sharp)
 * @param {string}  restaurantId - Tenant ID from JWT
 * @param {string}  imageType    - "menu" | "category" | "logo" | "staff"
 * @param {string}  entityId     - Entity ID or generated UUID
 * @returns {Promise<{ key: string, url: string }>}
 */
async function uploadToR2(buffer, restaurantId, imageType, entityId) {
  const bucket = env.r2BucketName;
  if (!bucket) {
    throw new Error("R2_BUCKET_NAME is not configured.");
  }

  const { key, url } = buildKey(restaurantId, imageType, entityId);

  const command = new PutObjectCommand({
    Bucket:      bucket,
    Key:         key,
    Body:        buffer,
    ContentType: "image/webp",
    // Cache for 1 year — images are immutable (new UUID on every upload)
    CacheControl: "public, max-age=31536000, immutable",
  });

  await getClient().send(command);

  return { key, url };
}

// ── Delete ───────────────────────────────────────────────────────
/**
 * Delete an R2 object by key.
 * Returns silently for missing objects (DeleteObject is idempotent in R2).
 *
 * @param {string} key - R2 object key
 */
async function deleteFromR2(key) {
  const bucket = env.r2BucketName;
  if (!bucket) {
    throw new Error("R2_BUCKET_NAME is not configured.");
  }

  const command = new DeleteObjectCommand({
    Bucket: bucket,
    Key:    key,
  });

  await getClient().send(command);
}

// ── Tenant-safe deletion utility ─────────────────────────────────
/**
 * Delete an image from R2 only if:
 *  1. The URL belongs to our R2 domain (not an external URL)
 *  2. The object key contains the authenticated restaurantId (tenant isolation)
 *  3. The key looks like a valid R2 image path
 *
 * This is the ONLY function that should be called from controllers.
 * Failures are logged but never propagated to callers — cleanup must
 * never cause the main database operation to report failure.
 *
 * @param {string} url          - URL currently stored in MongoDB
 * @param {string} restaurantId - Authenticated restaurant ID from JWT
 */
async function deleteR2ImageIfOwned(url, restaurantId) {
  if (!url || typeof url !== "string") return;

  // Skip silently when R2 is not configured — there is nothing to clean
  // up, and attempting deletion would only produce misleading
  // "not configured" errors in the logs.
  const { r2AccountId, r2AccessKeyId, r2SecretAccessKey, r2BucketName, r2PublicBaseUrl } = env;
  if (!r2AccountId || !r2AccessKeyId || !r2SecretAccessKey || !r2BucketName) return;

  const base = r2PublicBaseUrl;
  if (!base) return; // R2 not configured — nothing to clean up

  // Only act on URLs belonging to our R2 domain
  if (!url.startsWith(base + "/")) return;

  // Extract the object key
  const key = url.slice(base.length + 1); // strips leading slash

  // Safety: key must be non-empty and belong to this restaurant
  if (!key) return;

  // Tenant isolation: the key must contain the authenticated restaurantId
  // at the expected path prefix. Pattern: restaurants/{restaurantId}/...
  const expectedPrefix = `restaurants/${restaurantId}/`;
  if (!key.startsWith(expectedPrefix)) {
    // This should never happen in normal operation. Log without exposing key.
    console.warn(
      "[R2] deleteR2ImageIfOwned: attempted cross-tenant deletion blocked " +
      `(restaurantId=${restaurantId})`
    );
    return;
  }

  // Key must end with an image extension
  if (!/\.(webp|jpg|jpeg|png|gif)$/i.test(key)) return;

  try {
    await deleteFromR2(key);
  } catch (err) {
    // Log the failure but never re-throw — cleanup errors must not
    // fail the HTTP response after a successful DB write.
    console.error("[R2] deleteR2ImageIfOwned failed:", err.message || err);
  }
}

module.exports = {
  uploadToR2,
  deleteFromR2,
  deleteR2ImageIfOwned,
  buildKey,
};
