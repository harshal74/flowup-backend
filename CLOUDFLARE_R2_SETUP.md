# Cloudflare R2 Image Storage — Setup Guide

This document explains the manual Cloudflare configuration required for
FlowUp's image storage system. All application code is already implemented;
once the steps below are complete, image uploads will work in production.

---

## 1. Create the R2 Bucket

1. Log in to the [Cloudflare Dashboard](https://dash.cloudflare.com/).
2. In the left sidebar, go to **R2 Object Storage** → **Overview**.
3. If this is your first time using R2, you may need to activate it
   (Cloudflare requires a payment method on file, but the free tier
   includes 10 GB storage and 1 million Class A operations per month —
   far more than FlowUp needs initially).
4. Click **Create bucket**.
5. Name it `flowup-images` (or any name — you will set the same value
   in `R2_BUCKET_NAME`).
6. Location: leave as **Automatic** (region "auto").

## 2. Enable Public Access on the Bucket

Two options exist. The recommended one for FlowUp is the **custom domain**
because it gives you a clean, branded URL and free Cloudflare CDN caching.

### Option A (Recommended): Custom Domain

1. In the R2 bucket view, open the **Settings** tab.
2. Under **Public access**, click **Connect Domain**.
3. Enter `images.flowup.co.in`.
4. Cloudflare will automatically create the DNS record and issue a free
   certificate for the domain (the domain must already be in your
   Cloudflare account as a zone).
5. Wait for the certificate to become active (usually a few minutes).
6. Verify: open `https://images.flowup.co.in/anything` — you should get
   an XML `NoSuchKey` error, not a DNS failure. That means the domain
   is connected correctly.

> Because `flowup.co.in` must be a zone in your Cloudflare account for
> this to work, the DNS for the apex domain must be hosted on
> Cloudflare. If it is currently hosted elsewhere, you need to move
> DNS hosting to Cloudflare first.

### Option B (Not recommended): r2.dev Public URL

Each bucket can also expose a public `*.r2.dev` URL. This works but:
- The URL is long and unbranded.
- It is rate-limited and not intended for production traffic.

Use Option A unless you cannot move DNS to Cloudflare.

## 3. Create the R2 API Token

1. In the R2 dashboard, go to **Manage R2 API Tokens** (top right of the
   R2 overview page).
2. Click **Create API Token**.
3. Configure:
   - **Token name**: `flowup-backend`
   - **Permissions**: **Object Read & Write**
   - **Specify bucket(s)**: select `flowup-images` only
     (bucket-level scoping — the token cannot touch any other bucket)
   - **TTL**: leave as forever, or set a rotation schedule if your team
     has one.
4. Click **Create API Token**.
5. Copy BOTH values shown on the success screen:
   - **Access Key ID** → `R2_ACCESS_KEY_ID`
   - **Secret Access Key** → `R2_SECRET_ACCESS_KEY`
6. Also note your **Account ID** (shown on the R2 overview page or the
   dashboard right sidebar) → `R2_ACCOUNT_ID`.

> These credentials are server-side only. Never put them in any
> frontend, never commit them, never paste them into logs.

## 4. CORS Configuration for the Bucket

The upload requests come from the FlowUp admin and waiter frontends
(browser → backend). Note: because the browser uploads the file to the
FlowUp *backend* (which then uploads to R2 server-to-server), the
frontend never talks to R2 directly. **No CORS configuration on R2 is
required for uploads.**

If in the future you add direct browser-to-R2 uploads (presigned URLs),
add a CORS policy on the bucket allowing `PUT` from:
- `https://admin.flowup.co.in`
- `https://staff.flowup.co.in`

For the current architecture, skip this step.

## 5. Add Environment Variables on Render

In the Render dashboard, open your FlowUp backend service →
**Environment** → add these five variables:

| Variable | Value |
|---|---|
| `R2_ACCOUNT_ID` | Your Cloudflare Account ID |
| `R2_ACCESS_KEY_ID` | Access Key ID from the API token |
| `R2_SECRET_ACCESS_KEY` | Secret Access Key from the API token |
| `R2_BUCKET_NAME` | `flowup-images` |
| `R2_PUBLIC_BASE_URL` | `https://images.flowup.co.in` |

Then redeploy the backend service.

## 6. Local Development Configuration

Copy the values into `backend/.env` (this file is git-ignored):

```
R2_ACCOUNT_ID=...
R2_ACCESS_KEY_ID=...
R2_SECRET_ACCESS_KEY=...
R2_BUCKET_NAME=flowup-images
R2_PUBLIC_BASE_URL=https://images.flowup.co.in
```

**Without these variables**, the backend still starts and every other
feature works normally — only image uploads return HTTP 503 with the
message "Image storage is not configured."

## 7. Verify Public Image Access

After completing steps 1–5:

1. Start the backend locally (or use the deployed backend).
2. Log in to the admin frontend.
3. Open **Menu** → **Add Menu Item** → upload a JPEG in the image field.
4. A green toast "Image uploaded" should appear and the preview shows
   the image.
5. The returned URL looks like:
   `https://images.flowup.co.in/restaurants/{RESTAURANT_ID}/menu/{ENTITY_ID}/{uuid}.webp`
6. Open that URL in a new browser tab — the WebP image must render.
7. In the Cloudflare R2 dashboard → bucket → **Objects**, you should see
   the object under the `restaurants/{restaurantId}/menu/...` path.

## 8. Troubleshooting

| Symptom | Likely cause |
|---|---|
| 503 "Image storage is not configured" | One of the five env vars is missing on the backend |
| 502 "Image upload failed" | R2 credentials wrong, bucket name wrong, or token lacks write permission |
| URL returns 404 in browser | Custom domain not connected, or DNS not yet propagated |
| 400 "File content does not match the declared image type" | The file is corrupt or not actually an image |
| 400 "File is too large" | Image exceeds 5 MB |
| 400 "Image dimensions are too large" | Image exceeds 40 megapixels |
| 403 "Staff members can only upload profile images" | A staff token was used with imageType menu/category/logo — by design |
| 429 "Too many image uploads" | More than 10 uploads per minute from the same IP + restaurant |

## 9. GIF Conversion Behavior

**GIF uploads are converted to static WebP. Only the first frame is
retained; animation is not preserved.** This is intentional:

- Animated images add significant weight to menu pages and hurt
  customer load times on mobile data.
- The Sharp pipeline converts every upload to a single still WebP at
  quality 80, resized to at most 1200 px wide.
- If an animated image is ever required, it must be added as a
  separate, explicit feature — no animated GIF processing exists in
  the current implementation.

Upload an animated GIF expecting a still image; the first frame is
what customers will see.
