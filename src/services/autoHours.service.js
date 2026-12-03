/**
 * Auto-hours scheduler — checks every minute whether each restaurant's
 * opening/closing time has been crossed and flips shopOpen accordingly.
 *
 * Only runs for restaurants with autoHoursEnabled = true.
 * Uses the Haversine formula for delivery radius separately; this service
 * only handles shopOpen.
 *
 * Time comparison is done in UTC with an IST offset (+330 min) as the default.
 * A per-restaurant timezone field could be added later; for now IST is assumed
 * since the deployment target is India.
 */

const Setting = require("../models/Setting");

const IST_OFFSET = 330; // minutes

/** Returns the current local minute-of-day for IST. */
function localMinsNow() {
  const now = new Date();
  return (now.getUTCHours() * 60 + now.getUTCMinutes() + IST_OFFSET) % 1440;
}

/** "HH:MM" → minutes since midnight. */
function timeToMins(hhmm) {
  if (!hhmm || typeof hhmm !== "string") return null;
  const [h, m] = hhmm.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return null;
  return h * 60 + m;
}

function shouldBeOpen(openingTime, closingTime) {
  const local     = localMinsNow();
  const openMins  = timeToMins(openingTime);
  const closeMins = timeToMins(closingTime);
  if (openMins === null || closeMins === null) return null; // cannot determine
  if (closeMins > openMins) {
    return local >= openMins && local < closeMins;      // same-day window
  }
  return local >= openMins || local < closeMins;        // overnight window
}

async function runAutoHours() {
  try {
    const restaurants = await Setting.find({ autoHoursEnabled: true })
      .select("restaurantId shopOpen openingTime closingTime")
      .lean();

    for (const r of restaurants) {
      const desired = shouldBeOpen(r.openingTime, r.closingTime);
      if (desired === null) continue;
      if (desired !== r.shopOpen) {
        await Setting.updateOne({ restaurantId: r.restaurantId }, { $set: { shopOpen: desired } });
        console.log(
          `[AutoHours] ${r.restaurantId} shopOpen → ${desired} ` +
          `(${r.openingTime}–${r.closingTime})`
        );
      }
    }
  } catch (err) {
    console.error("[AutoHours] error:", err.message);
  }
}

let timer = null;
function startAutoHoursScheduler() {
  if (timer) return timer;
  // Run immediately on startup, then every 60 seconds
  runAutoHours();
  timer = setInterval(runAutoHours, 60_000);
  if (typeof timer.unref === "function") timer.unref(); // never keep process alive
  return timer;
}

module.exports = { startAutoHoursScheduler, runAutoHours, shouldBeOpen };
