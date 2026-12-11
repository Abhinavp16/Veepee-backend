const { User } = require('../models');
const { USER_ROLES } = require('../utils/constants');

// "Last seen" for customers and wholesalers (admin Customers page): when
// their app last talked to the server while signed in. Saved at most once
// every 10 minutes per person, and never for admins or staff.

const LAST_SEEN_EVERY_MS = 10 * 60 * 1000;
const APP_ROLES = new Set([USER_ROLES.BUYER, USER_ROLES.WHOLESALER]);

/**
 * Notes that [user] (a User document or plain object) is using the app now.
 * Fire and forget: never slows down or fails the request.
 */
function noteSeen(user, now = new Date()) {
  if (!user || !APP_ROLES.has(user.role)) return;
  const last = user.lastSeenAt ? new Date(user.lastSeenAt).getTime() : 0;
  if (now.getTime() - last < LAST_SEEN_EVERY_MS) return;
  const cutoff = new Date(now.getTime() - LAST_SEEN_EVERY_MS);
  User.updateOne(
    { _id: user._id, $or: [{ lastSeenAt: null }, { lastSeenAt: { $lt: cutoff } }] },
    { $set: { lastSeenAt: now } }
  ).catch((error) => {
    console.error(`Could not save last seen for ${user._id}: ${error.message}`);
  });
}

module.exports = { LAST_SEEN_EVERY_MS, noteSeen };
