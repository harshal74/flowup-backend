const Menu     = require("../models/Menu");
const Category = require("../models/Category");
const mongoose = require("mongoose");
const { logAdminActivity } = require("../services/staffActivityService");
const { deleteR2ImageIfOwned } = require("../services/r2.service");

// ── R2 cleanup with shared-reference protection ──────────────────
// Deletes the old R2 image ONLY when no other Menu (or Category)
// document still references the same URL. The same R2 URL can be
// manually pasted into multiple items via the URL fallback, so deleting
// it while another document references it would break that image.
//
// excludeMenuId: the document being updated/deleted — references from
// the document itself never count.
//
// Never rejects: cleanup must not fail the enclosing (already
// successful) database operation. On any error the deletion is skipped
// (an orphaned object is recoverable; a broken live image is not).
async function cleanupMenuImageSafe(restaurantId, imageUrl, excludeMenuId) {
  try {
    if (!imageUrl) return;

    const menuRefs = await Menu.countDocuments({
      restaurantId,
      image: imageUrl,
      ...(excludeMenuId ? { _id: { $ne: excludeMenuId } } : {}),
    });
    if (menuRefs > 0) return; // still referenced by another menu item

    const categoryRefs = await Category.countDocuments({
      restaurantId,
      image: imageUrl,
    });
    if (categoryRefs > 0) return; // still referenced by a category

    await deleteR2ImageIfOwned(imageUrl, restaurantId);
  } catch (err) {
    console.error("[R2] menu image cleanup skipped:", err.message || err);
  }
}

// Helper: validate ObjectId and return 400 if invalid
function badId(id, res) {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, message: "Invalid ID format" });
    return true;
  }
  return false;
}

// ── Shared validation helper ─────────────────────────────────────
// Returns an error message string, or null if valid.
function validateMenuFields({ name, categoryId, price, discountedPrice }) {
  // Category
  if (!categoryId || !String(categoryId).trim()) {
    return "Category must be selected.";
  }
  if (!mongoose.Types.ObjectId.isValid(categoryId)) {
    return "Invalid category.";
  }

  // Price
  const priceNum = Number(price);
  if (price === undefined || price === null || price === "" || isNaN(priceNum)) {
    return "A valid price is required.";
  }
  if (priceNum < 0) {
    return "Price cannot be negative.";
  }

  // Discounted price — optional but must be strictly less than price when provided
  if (discountedPrice !== null && discountedPrice !== undefined && discountedPrice !== "") {
    const discNum = Number(discountedPrice);
    if (isNaN(discNum)) {
      return "Discounted price must be a valid number.";
    }
    if (discNum < 0) {
      return "Discounted price cannot be negative.";
    }
    if (discNum >= priceNum) {
      return "Discounted price must be less than the actual price.";
    }
  }

  return null; // all valid
}

// Create Menu Item
const createMenu = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;
    const { name, categoryId, price, discountedPrice } = req.body;

    // ── Validation ──────────────────────────────────────────────
    const validationError = validateMenuFields({ name, categoryId, price, discountedPrice });
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    // ── Duplicate name check (case-insensitive, trimmed whitespace) ──
    const trimmedName = String(name).trim();
    const existing = await Menu.findOne({
      restaurantId,
      name: { $regex: `^${trimmedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
    }).select("_id").lean();

    if (existing) {
      return res.status(409).json({
        success: false,
        message: "A menu item with this name already exists in this restaurant.",
      });
    }

    const menu = await Menu.create({
      ...req.body,
      name: trimmedName,
      restaurantId,
    });

    logAdminActivity({ admin: req.user, action: "Created Menu Item", entityType: "Menu", entityId: menu._id, newValue: menu.name, req }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: "Menu item created successfully",
      data: menu,
    });
  } catch (error) {
    console.error("Create Menu Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Get All Menu Items
const getAdminMenus = async (req, res) => {
  try {
    const restaurantId = req.user.restaurantId;

    const menus = await Menu.find({
      restaurantId,
    })
      .populate("categoryId", "name")
      .sort({
        displayOrder: 1,
        createdAt: -1,
      });

    return res.status(200).json({
      success: true,
      count: menus.length,
      data: menus,
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      success: false,
      message: "Internal server error",
    });
  }
};

// IDs of this restaurant's inactive categories. Items in these categories are
// hidden from every customer/staff-facing menu query (admin list is unaffected).
const getInactiveCategoryIds = (restaurantId) =>
  Category.find({ restaurantId, isActive: false }).distinct("_id");

const getPublicMenus = async (req, res) => {
  try {
    const restaurantId = req.restaurantId;

    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "restaurantId is required" });
    }

    const inactiveCategoryIds = await getInactiveCategoryIds(restaurantId);

    const menus = await Menu.find({
      restaurantId,
      isAvailable: true,
      ...(inactiveCategoryIds.length ? { categoryId: { $nin: inactiveCategoryIds } } : {}),
    })
      .populate("categoryId", "name")
      .sort({ displayOrder: 1 });

    return res.status(200).json({ success: true, count: menus.length, data: menus });
  } catch (error) {
    console.error(error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Get Menu By Id — always scoped by restaurant (resolver or JWT)
const getMenuById = async (req, res) => {
  try {
    if (badId(req.params.id, res)) return;
    const restaurantId = req.restaurantId;

    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "restaurantId is required" });
    }

    const menu = await Menu.findOne({ _id: req.params.id, restaurantId }).populate("categoryId", "name isActive");

    if (!menu) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    // Items in an inactive category are hidden everywhere on the public side.
    if (menu.categoryId && menu.categoryId.isActive === false) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    return res.status(200).json({ success: true, data: menu });
  } catch (error) {
    console.error("Get Menu Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Get Menu By Category — scoped by restaurant (resolver or JWT)
const getMenusByCategory = async (req, res) => {
  try {
    const { categoryId } = req.params;
    const restaurantId = req.restaurantId;

    if (!restaurantId) {
      return res.status(400).json({ success: false, message: "restaurantId is required" });
    }

    const inactiveCategoryIds = await getInactiveCategoryIds(restaurantId);
    if (inactiveCategoryIds.some(id => String(id) === String(categoryId))) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }

    const menus = await Menu.find({ categoryId, restaurantId, isAvailable: true });

    return res.status(200).json({
      success: true,
      count: menus.length,
      data: menus,
    });
  } catch (error) {
    console.error("Category Menu Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Update Menu Item — scoped by restaurant, whitelisted fields
const updateMenu = async (req, res) => {
  try {
    if (badId(req.params.id, res)) return;
    const restaurantId = req.user.restaurantId;
    const menu = await Menu.findOne({ _id: req.params.id, restaurantId });
    if (!menu) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    // Whitelist updatable fields — never allow restaurantId to be changed
    const {
      name, description, image, price, discountedPrice,
      isVeg, isAvailable, isRecommended, preparationTime,
      displayOrder, tags, categoryId,
    } = req.body;

    // ── Validation (only on fields being updated) ───────────────
    // Resolve effective values: use incoming value if provided, else keep existing
    const effectivePrice          = price          !== undefined ? price          : menu.price;
    const effectiveDiscounted     = discountedPrice !== undefined ? discountedPrice : menu.discountedPrice;
    const effectiveCategoryId     = categoryId     !== undefined ? categoryId     : String(menu.categoryId);

    const validationError = validateMenuFields({
      name:            name !== undefined ? name : menu.name,
      categoryId:      effectiveCategoryId,
      price:           effectivePrice,
      discountedPrice: effectiveDiscounted,
    });
    if (validationError) {
      return res.status(400).json({ success: false, message: validationError });
    }

    // ── Duplicate name check (excluding this item) ──────────────
    if (name !== undefined) {
      const trimmedName = String(name).trim();
      const duplicate = await Menu.findOne({
        restaurantId,
        _id: { $ne: req.params.id },
        name: { $regex: `^${trimmedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, $options: "i" },
      }).select("_id").lean();

      if (duplicate) {
        return res.status(409).json({
          success: false,
          message: "A menu item with this name already exists in this restaurant.",
        });
      }
    }

    const allowed = {};
    if (name             !== undefined) allowed.name             = String(name).trim();
    if (description      !== undefined) allowed.description      = description;
    if (image            !== undefined) allowed.image            = image;
    if (price            !== undefined) allowed.price            = price;
    if (discountedPrice  !== undefined) allowed.discountedPrice  = discountedPrice;
    if (isVeg            !== undefined) allowed.isVeg            = isVeg;
    if (isAvailable      !== undefined) allowed.isAvailable      = isAvailable;
    if (isRecommended    !== undefined) allowed.isRecommended    = isRecommended;
    if (preparationTime  !== undefined) allowed.preparationTime  = preparationTime;
    if (displayOrder     !== undefined) allowed.displayOrder     = displayOrder;
    if (tags             !== undefined) allowed.tags             = tags;
    if (categoryId       !== undefined) allowed.categoryId       = categoryId;

    const updatedMenu = await Menu.findOneAndUpdate(
      { _id: req.params.id, restaurantId },
      allowed,
      { returnDocument: 'after', runValidators: true }
    );

    // ── R2 cleanup: delete old image if the image URL changed ────
    // Only fires when image is being updated AND was an R2 URL.
    // Runs after DB update succeeds — never before. Skips deletion
    // when any other Menu/Category document still references the URL.
    if (image !== undefined && menu.image && image !== menu.image) {
      cleanupMenuImageSafe(restaurantId, menu.image, req.params.id);
    }

    logAdminActivity({ admin: req.user, action: "Updated Menu Item", entityType: "Menu", entityId: updatedMenu?._id, newValue: updatedMenu?.name, req }).catch(() => {});
    return res.status(200).json({ success: true, message: "Menu updated successfully", data: updatedMenu });
  } catch (error) {
    console.error("Update Menu Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Delete Menu Item — scoped by restaurant
const deleteMenu = async (req, res) => {
  try {
    if (badId(req.params.id, res)) return;
    const restaurantId = req.user.restaurantId;
    const deleted = await Menu.findOneAndDelete({ _id: req.params.id, restaurantId });

    if (!deleted) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    // ── R2 cleanup: delete the image object if it was an R2 URL ─
    // Skips deletion when any other Menu/Category document still
    // references the same URL.
    if (deleted.image) {
      cleanupMenuImageSafe(restaurantId, deleted.image, deleted._id);
    }

    logAdminActivity({ admin: req.user, action: "Deleted Menu Item", entityType: "Menu", entityId: deleted._id, oldValue: deleted.name, req }).catch(() => {});
    return res.status(200).json({ success: true, message: "Menu deleted successfully" });
  } catch (error) {
    console.error("Delete Menu Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Toggle Availability — scoped by restaurant
const toggleAvailability = async (req, res) => {
  try {
    if (badId(req.params.id, res)) return;
    const restaurantId = req.user.restaurantId;
    const menu = await Menu.findOne({ _id: req.params.id, restaurantId });

    if (!menu) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    menu.isAvailable = !menu.isAvailable;
    await menu.save();

    return res.status(200).json({
      success: true,
      message: `Menu item ${menu.isAvailable ? "available" : "unavailable"} successfully`,
      data: menu,
    });
  } catch (error) {
    console.error("Toggle Availability Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

// Toggle Recommended — scoped by restaurant
const toggleRecommendation = async (req, res) => {
  try {
    if (badId(req.params.id, res)) return;
    const restaurantId = req.user.restaurantId;
    const menu = await Menu.findOne({ _id: req.params.id, restaurantId });

    if (!menu) {
      return res.status(404).json({ success: false, message: "Menu item not found" });
    }

    menu.isRecommended = !menu.isRecommended;
    await menu.save();

    return res.status(200).json({
      success: true,
      message: `Menu item ${menu.isRecommended ? "recommended" : "not recommended"}`,
      data: menu,
    });
  } catch (error) {
    console.error("Toggle Recommendation Error:", error);
    return res.status(500).json({ success: false, message: "Internal server error" });
  }
};

module.exports = {
  createMenu,
  getAdminMenus,
  getPublicMenus,
  getMenuById,
  getMenusByCategory,
  updateMenu,
  deleteMenu,
  toggleAvailability,
  toggleRecommendation,
  updateModifiers,
};

// ── PATCH /api/menu/:id/modifiers ────────────────────────────────
// Replace the full modifiers array for a menu item (admin only).
// Body: { modifiers: [{ name, price, isAvailable? }] }
async function updateModifiers(req, res) {
  try {
    const restaurantId = req.user.restaurantId;
    const { id }       = req.params;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid menu item ID." });
    }

    const rawMods = req.body?.modifiers;
    if (!Array.isArray(rawMods)) {
      return res.status(400).json({ success: false, message: "modifiers must be an array." });
    }

    // Validate and sanitise each modifier
    const mods = [];
    for (const m of rawMods) {
      if (!m.name || typeof m.name !== "string" || !m.name.trim()) {
        return res.status(400).json({ success: false, message: "Each modifier must have a name." });
      }
      const price = Number(m.price);
      if (!Number.isFinite(price) || price < 0) {
        return res.status(400).json({ success: false, message: `Modifier "${m.name}" has an invalid price.` });
      }
      mods.push({
        name:        m.name.trim().slice(0, 60),
        price:       Math.round(price * 100) / 100,
        isAvailable: m.isAvailable !== false,
      });
    }

    if (mods.length > 20) {
      return res.status(400).json({ success: false, message: "A menu item can have at most 20 modifiers." });
    }

    const item = await Menu.findOneAndUpdate(
      { _id: id, restaurantId },
      { $set: { modifiers: mods } },
      { new: true, runValidators: true }
    );

    if (!item) return res.status(404).json({ success: false, message: "Menu item not found." });

    return res.status(200).json({ success: true, message: "Modifiers updated.", data: item });
  } catch (err) {
    console.error("Update Modifiers Error:", err);
    return res.status(500).json({ success: false, message: "Internal server error." });
  }
}