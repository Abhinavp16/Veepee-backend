const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const { toStoredWebp } = require('../utils/imageProcessing');
const { User, RefreshToken, DeviceToken } = require('../models');
const { getStorage } = require('../config/firebase');
const { UnauthorizedError, ConflictError, BadRequestError, ForbiddenError } = require('../utils/errors');
const { USER_ROLES, AUTH_PROVIDERS } = require('../utils/constants');
const { sanitizeUser } = require('../utils/helpers');
const { requireAcceptance, buildAcceptanceFields } = require('../config/legalAcceptance');
const { notifyTeam } = require('../services/adminNotificationService');
// Used through the module so tests can stand in for storage.
const proofStorage = require('../services/proofStorage');
const { recordRequest } = require('../services/passwordResetRequestService');
const logger = require('../utils/logger');
const mongoose = require('mongoose');

// Ends every session of an account (all its renewal tokens), as a password
// reset does.
const revokeAllSessions = (userId) =>
  RefreshToken.updateMany({ userId, isRevoked: false }, { $set: { isRevoked: true } });

const { ACCESS_SECONDS, REFRESH_SECONDS, DASHBOARD_SESSION_SECONDS, tokenExpiry } = require('../utils/sessionTokens');

// `sessionEndsAt` (a Date) hard-limits the session, as it does for staff.
// `recordId` sets the stored record's id (a renewal picks it first, to link
// the old token to it in one step).
const generateTokens = async (userId, deviceInfo, { sessionEndsAt = null, recordId = null } = {}) => {
  const sx = sessionEndsAt ? Math.floor(sessionEndsAt.getTime() / 1000) : null;
  const accessExp = tokenExpiry(ACCESS_SECONDS(), sx);
  const refreshExp = tokenExpiry(REFRESH_SECONDS(), sx);

  const accessToken = jwt.sign(
    { userId, ...(sx && { sx }), exp: accessExp },
    process.env.JWT_SECRET
  );

  const refreshToken = jwt.sign(
    { userId, type: 'refresh', jti: uuidv4(), ...(sx && { sx }), exp: refreshExp },
    process.env.JWT_SECRET
  );

  const record = await RefreshToken.create({
    ...(recordId && { _id: recordId }),
    userId,
    token: refreshToken,
    deviceInfo,
    expiresAt: new Date(refreshExp * 1000),
    sessionExpiresAt: sessionEndsAt,
  });

  const tokens = { accessToken, refreshToken, ...(sessionEndsAt && { sessionExpiresAt: sessionEndsAt.toISOString() }) };
  // The stored record, for renewals to link old → new (never sent: not enumerable).
  Object.defineProperty(tokens, 'recordId', { value: record._id, enumerable: false });
  return tokens;
};

// Staff sign in only through the staff login, so their sessions are always
// time-limited; the shared logins turn them away.
// Admin and staff sessions end 5 hours after sign-in; customers' don't.
const isDashboardRole = (role) => role === USER_ROLES.ADMIN || role === USER_ROLES.STAFF;
const sessionEndFor = (user) => (isDashboardRole(user.role)
  ? new Date(Date.now() + DASHBOARD_SESSION_SECONDS() * 1000)
  : null);

const rejectStaff = (user) => {
  if (user.role === USER_ROLES.STAFF) {
    throw new ForbiddenError('Staff accounts sign in from the staff area', 'STAFF_LOGIN_REQUIRED');
  }
};

exports.register = async (req, res, next) => {
  try {
    const { name, email, password, phone, marketingConsent } = req.body;

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      throw new ConflictError('Email already registered', 'USER_ALREADY_EXISTS');
    }

    const user = await User.create({
      name,
      email,
      phone,
      passwordHash: password,
      authProvider: AUTH_PROVIDERS.EMAIL,
      role: USER_ROLES.BUYER,
      marketingConsent,
      consentTimestamp: marketingConsent ? new Date() : null,
    });

    const tokens = await generateTokens(user._id, req.headers['user-agent']);

    res.status(201).json({
      success: true,
      message: 'Registration successful. Please verify your phone.',
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

// Old app versions still offer "sign up as a wholesaler". Those sign-ups now
// make a normal customer account (business name kept for when they apply);
// wholesale access only comes through an application with proof photos.
const APPLY_FROM_PROFILE_MESSAGE = 'Your account is ready. To get wholesale prices, apply for a wholesaler account from Profile.';

exports.registerWholesaler = async (req, res, next) => {
  try {
    const { name, email, password, phone, businessName, gstNumber, marketingConsent } = req.body;

    const existingUser = await User.findOne({ email });
    if (existingUser) {
      throw new ConflictError('Email already registered', 'USER_ALREADY_EXISTS');
    }

    const user = await User.create({
      name,
      email,
      phone,
      passwordHash: password,
      authProvider: AUTH_PROVIDERS.EMAIL,
      role: USER_ROLES.BUYER,
      businessInfo: {
        businessName,
        gstNumber: gstNumber || null,
        status: 'none',
        verified: false,
      },
      marketingConsent,
      consentTimestamp: marketingConsent ? new Date() : null,
    });

    const tokens = await generateTokens(user._id, req.headers['user-agent']);

    res.status(201).json({
      success: true,
      message: APPLY_FROM_PROFILE_MESSAGE,
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

// A one-time password from OXON support works for 24 hours and 5 wrong tries.
const TEMP_PASSWORD_MAX_FAILURES = 5;
const hasSupportPassword = (user) => user.mustChangePassword && Boolean(user.tempPasswordExpiresAt);

const assertTemporaryPasswordValid = (user) => {
  if (!hasSupportPassword(user)) return;
  if (user.tempPasswordExpiresAt < new Date() || (user.tempPasswordFailures || 0) >= TEMP_PASSWORD_MAX_FAILURES) {
    throw new UnauthorizedError(
      'This one-time password no longer works. Call or WhatsApp OXON for a new one.',
      'TEMP_PASSWORD_EXPIRED'
    );
  }
};

// "ox 1234 5678" or "12345678" → "OX-1234-5678".
const oneTimePasswordForm = (typed) => {
  const digits = String(typed || '').replace(/\D/g, '');
  return digits.length === 8 ? `OX-${digits.slice(0, 4)}-${digits.slice(4)}` : null;
};

/**
 * Whether [typed] is the user's password. A one-time password from support
 * may be typed in any case or spacing, and wrong tries at it are counted.
 */
const passwordMatches = async (user, typed) => {
  if (await user.comparePassword(typed)) return true;
  if (!hasSupportPassword(user)) return false;
  const form = oneTimePasswordForm(typed);
  if (form && form !== typed && (await user.comparePassword(form))) return true;
  await User.updateOne({ _id: user._id }, { $inc: { tempPasswordFailures: 1 } });
  return false;
};

exports.login = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email }).select('+passwordHash');
    if (!user) {
      throw new UnauthorizedError('Invalid credentials', 'AUTH_INVALID_CREDENTIALS');
    }

    if (user.authProvider !== AUTH_PROVIDERS.EMAIL) {
      throw new BadRequestError(`Please login with ${user.authProvider}`, 'AUTH_WRONG_PROVIDER');
    }

    const isMatch = await passwordMatches(user, password);
    if (!isMatch) {
      throw new UnauthorizedError('Invalid credentials', 'AUTH_INVALID_CREDENTIALS');
    }

    assertTemporaryPasswordValid(user);

    if (!user.isActive) {
      throw new UnauthorizedError('Account is deactivated', 'ACCOUNT_DEACTIVATED');
    }
    rejectStaff(user);

    user.lastLoginAt = new Date();
    await user.save();

    const tokens = await generateTokens(user._id, req.headers['user-agent'], { sessionEndsAt: sessionEndFor(user) });

    res.json({
      success: true,
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.staffLogin = async (req, res, next) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email, role: USER_ROLES.STAFF }).select('+passwordHash');
    // Same answer for "no such staff" and "wrong password".
    if (!user || !(await user.comparePassword(password))) {
      throw new UnauthorizedError('Invalid credentials', 'AUTH_INVALID_CREDENTIALS');
    }
    if (!user.isActive) {
      throw new UnauthorizedError('Account is deactivated', 'ACCOUNT_DEACTIVATED');
    }

    user.lastLoginAt = new Date();
    if (user.role === 'buyer' || user.role === 'wholesaler') user.lastSeenAt = user.lastLoginAt;
    await user.save();

    const tokens = await generateTokens(user._id, req.headers['user-agent'], { sessionEndsAt: sessionEndFor(user) });

    res.json({
      success: true,
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.changePassword = async (req, res, next) => {
  try {
    const { currentPassword, newPassword } = req.body;
    const user = await User.findById(req.user._id).select('+passwordHash');

    if (!(await passwordMatches(user, currentPassword))) {
      throw new UnauthorizedError('Current password is incorrect', 'AUTH_INVALID_CREDENTIALS');
    }
    assertTemporaryPasswordValid(user);
    if (await user.comparePassword(newPassword)) {
      throw new BadRequestError('Choose a password you have not used just now', 'PASSWORD_UNCHANGED');
    }

    user.passwordHash = newPassword;
    user.mustChangePassword = false;
    user.tempPasswordExpiresAt = null;
    user.tempPasswordFailures = 0;
    user.passwordChangedAt = new Date();
    await user.save();

    // Every other sign-in is ended; this one continues with fresh tokens and
    // keeps its original session end.
    await RefreshToken.updateMany({ userId: user._id, isRevoked: false }, { isRevoked: true });
    const sx = req.auth?.sx;
    const tokens = await generateTokens(user._id, req.headers['user-agent'], {
      sessionEndsAt: sx ? new Date(sx * 1000) : null,
    });

    res.json({
      success: true,
      message: 'Password changed',
      data: { user: sanitizeUser(user), ...tokens },
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /auth/forgot-password: the customer asks OXON to reset their
 * password. Admin can only reset it after this (see resetCustomerPassword).
 * The answer is the same whether or not the number has an account.
 */
exports.requestPasswordReset = async (req, res, next) => {
  try {
    const { phone } = req.body;
    const customer = await User.findOne({
      phone,
      role: { $in: [USER_ROLES.BUYER, USER_ROLES.WHOLESALER] },
      deletedAt: null,
      isActive: true,
    }).select('name phone role').lean();

    if (customer) {
      const { created } = await recordRequest(customer);
      // One alert per request; asking again the same day only extends it.
      if (created) {
        notifyTeam({
          type: 'password_reset_request',
          audience: 'admin',
          title: 'Password reset requested',
          body: `${customer.name || 'A customer'} (${customer.phone}) asked to reset their password from the app.`,
          link: '/password-reset-requests',
          data: { userId: customer._id },
        });
      }
    }

    res.json({
      success: true,
      message: 'Request sent. Call or WhatsApp OXON from this number for your one-time password.',
    });
  } catch (error) {
    next(error);
  }
};

exports.loginWithPhone = async (req, res, next) => {
  try {
    const { phone, password, expectedRole } = req.body;

    const user = await User.findOne({ phone }).select('+passwordHash');
    if (!user) {
      throw new UnauthorizedError('Invalid credentials', 'AUTH_INVALID_CREDENTIALS');
    }

    const isMatch = await passwordMatches(user, password);
    if (!isMatch) {
      throw new UnauthorizedError('Invalid credentials', 'AUTH_INVALID_CREDENTIALS');
    }

    assertTemporaryPasswordValid(user);

    if (!user.isActive) {
      throw new UnauthorizedError('Account is deactivated', 'ACCOUNT_DEACTIVATED');
    }

    rejectStaff(user);

    // Validate role if expectedRole is provided
    if (expectedRole) {
      const isWholesaler = user.role === USER_ROLES.WHOLESALER;
      const expectsWholesaler = expectedRole === 'wholesaler';

      if (isWholesaler && !expectsWholesaler) {
        throw new UnauthorizedError('This is a wholesaler account. Please use the Wholesaler login.', 'AUTH_ROLE_MISMATCH');
      }
      if (!isWholesaler && expectsWholesaler) {
        throw new UnauthorizedError('This is a customer account. Please use the Customer login.', 'AUTH_ROLE_MISMATCH');
      }
    }

    user.lastLoginAt = new Date();
    if (user.role === 'buyer' || user.role === 'wholesaler') user.lastSeenAt = user.lastLoginAt;
    await user.save();

    const tokens = await generateTokens(user._id, req.headers['user-agent'], { sessionEndsAt: sessionEndFor(user) });

    res.json({
      success: true,
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.registerWithPhone = async (req, res, next) => {
  try {
    const { name, phone, password } = req.body;
    if (requireAcceptance() && !(req.body.termsAccepted === true && req.body.privacyPolicyAccepted === true)) {
      throw new BadRequestError(
        'Please accept the Terms and Privacy Policy to continue',
        'TERMS_NOT_ACCEPTED'
      );
    }

    const existingUser = await User.findOne({ phone });
    if (existingUser) {
      throw new ConflictError('Phone number already registered', 'USER_ALREADY_EXISTS');
    }

    const user = await User.create({
      name,
      phone,
      passwordHash: password,
      authProvider: AUTH_PROVIDERS.EMAIL,
      role: USER_ROLES.BUYER,
      ...buildAcceptanceFields(req.body),
    });

    const tokens = await generateTokens(user._id, req.headers['user-agent']);

    res.status(201).json({
      success: true,
      message: 'Registration successful',
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.registerWholesalerWithPhone = async (req, res, next) => {
  try {
    const { name, phone, password, businessName } = req.body;
    if (requireAcceptance() && !(req.body.termsAccepted === true && req.body.privacyPolicyAccepted === true)) {
      throw new BadRequestError(
        'Please accept the Terms and Privacy Policy to continue',
        'TERMS_NOT_ACCEPTED'
      );
    }

    const existingUser = await User.findOne({ phone });
    if (existingUser) {
      throw new ConflictError('Phone number already registered', 'USER_ALREADY_EXISTS');
    }

    const user = await User.create({
      name,
      phone,
      passwordHash: password,
      authProvider: AUTH_PROVIDERS.EMAIL,
      // A customer account (see APPLY_FROM_PROFILE_MESSAGE).
      role: USER_ROLES.BUYER,
      businessInfo: {
        businessName: businessName || null,
        status: 'none',
        verified: false,
      },
      ...buildAcceptanceFields(req.body),
    });

    const tokens = await generateTokens(user._id, req.headers['user-agent']);

    res.status(201).json({
      success: true,
      message: APPLY_FROM_PROFILE_MESSAGE,
      data: {
        user: sanitizeUser(user),
        ...tokens,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.sendOtp = async (req, res, next) => {
  try {
    const { phone } = req.body;

    // TODO: Integrate actual OTP service (e.g., Twilio, MSG91)
    // For development, OTP is always 123456

    res.json({
      success: true,
      message: 'OTP sent successfully',
      data: { expiresIn: 300 },
    });
  } catch (error) {
    next(error);
  }
};

exports.verifyPhone = async (req, res, next) => {
  try {
    const { phone, otp } = req.body;

    // TODO: Verify OTP from cache/service
    // For development, accept 123456
    if (otp !== '123456') {
      throw new BadRequestError('Invalid OTP', 'INVALID_OTP');
    }

    const user = req.user;
    if (user) {
      user.phoneVerified = true;
      await user.save();
    }

    res.json({
      success: true,
      message: 'Phone verified successfully',
    });
  } catch (error) {
    next(error);
  }
};

exports.refreshToken = async (req, res, next) => {
  try {
    const { refreshToken } = req.body;

    const decoded = jwt.verify(refreshToken, process.env.JWT_SECRET);

    if (decoded.type !== 'refresh') {
      throw new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    }

    const [storedToken, user] = await Promise.all([
      RefreshToken.findOne({ token: refreshToken, userId: decoded.userId }),
      User.findOne({ _id: decoded.userId, isActive: true }).select('_id role'),
    ]);

    const refuse = (reason) => {
      logger.warn(`[Auth] Renewal refused (${reason}) for user ${decoded.userId}`);
      return new UnauthorizedError('Invalid refresh token', 'INVALID_REFRESH_TOKEN');
    };
    if (!storedToken) throw refuse('unknown token');
    if (!user) throw refuse('account closed');

    // Admin and staff sessions end at a fixed time and cannot be renewed past
    // it. One with no recorded end predates that rule, so it ends now.
    const sessionEndsAt = storedToken.sessionExpiresAt;
    if (isDashboardRole(user.role) && !sessionEndsAt) {
      throw new UnauthorizedError('Session expired, please sign in again', 'SESSION_EXPIRED');
    }
    if (sessionEndsAt && sessionEndsAt <= new Date()) {
      throw new UnauthorizedError('Session expired, please sign in again', 'SESSION_EXPIRED');
    }

    const now = new Date();
    // The new token's record id is chosen first, so "this token was replaced
    // by that one" is written in the same step that claims the token: there
    // is never a moment where a swapped token points nowhere.
    const nextId = new mongoose.Types.ObjectId();
    let claimed = null;
    if (!storedToken.isRevoked) {
      // The normal case: swap this token, once (two requests at the same
      // moment can't both use it).
      claimed = await RefreshToken.findOneAndUpdate(
        { _id: storedToken._id, isRevoked: false },
        { $set: { isRevoked: true, usedAt: now, replacedBy: nextId } },
        { new: true }
      );
    }
    if (!claimed) {
      const fresh = await RefreshToken.findById(storedToken._id).select('replacedBy usedAt cancelledAt');
      // A token a lost-reply recovery cancelled is being used: someone else
      // has a copy of the session. End all of this account's sessions.
      if (fresh?.cancelledAt) {
        await revokeAllSessions(user._id);
        throw refuse('a cancelled token was used: all sessions ended');
      }
      // Signed out (or revoked) without ever being swapped.
      if (!fresh?.usedAt || !fresh.replacedBy) throw refuse('signed out or revoked');
      const replacement = await RefreshToken.findById(fresh.replacedBy).select('isRevoked usedAt');
      if (replacement?.usedAt) {
        // The phone got and used the new token, yet the old one came back: a
        // copy. End all of this account's sessions.
        await revokeAllSessions(user._id);
        throw refuse('reused after its replacement was used: all sessions ended');
      }
      if (replacement?.isRevoked) throw refuse('its replacement was signed out or revoked');
      // The reply never reached the phone (weak network, app closed
      // mid-request): its replacement is unused (or was never even created).
      // Swap again, cancel the unused one, and send a fresh pair instead of
      // signing the person out.
      claimed = await RefreshToken.findOneAndUpdate(
        { _id: fresh._id, replacedBy: fresh.replacedBy },
        { $set: { replacedBy: nextId } },
        { new: true }
      );
      if (!claimed) throw refuse('renewed at the same moment');
      if (replacement) {
        await RefreshToken.updateOne(
          { _id: replacement._id, usedAt: null },
          { $set: { isRevoked: true, cancelledAt: now } }
        );
      }
      logger.warn(`[Auth] Renewal reply was lost; issuing a new pair for user ${decoded.userId}`);
    }

    const tokens = await generateTokens(user._id, req.headers['user-agent'], { sessionEndsAt, recordId: nextId });

    res.json({
      success: true,
      data: tokens,
    });
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      next(new UnauthorizedError('Refresh token expired', 'REFRESH_TOKEN_EXPIRED'));
    } else {
      next(error);
    }
  }
};

exports.logout = async (req, res, next) => {
  try {
    const { refreshToken, fcmToken } = req.body;

    if (refreshToken) {
      // This token and every token it was swapped for since (the app may
      // have renewed just before signing out, or lost a renewal reply):
      // none of them may bring the session back.
      let current = await RefreshToken.findOneAndUpdate(
        { token: refreshToken, userId: req.user._id },
        { $set: { isRevoked: true } },
        { new: true }
      );
      for (let hops = 0; current?.replacedBy && hops < 50; hops += 1) {
        current = await RefreshToken.findOneAndUpdate(
          { _id: current.replacedBy, userId: req.user._id },
          { $set: { isRevoked: true } },
          { new: true }
        );
      }
    }

    // Stop pushes for this user on this device once they sign out.
    if (fcmToken) {
      await DeviceToken.updateMany(
        { userId: req.user._id, fcmToken },
        { $set: { isActive: false } }
      );
    }

    res.json({
      success: true,
      message: 'Logged out successfully',
    });
  } catch (error) {
    next(error);
  }
};

exports.updatePreferences = async (req, res, next) => {
  try {
    req.user.preferredLanguage = req.body.language;
    await req.user.save();

    res.json({
      success: true,
      message: 'Preferences updated',
      data: { language: req.user.preferredLanguage },
    });
  } catch (error) {
    next(error);
  }
};

const addressesPayload = (user) => ({
  addresses: (user.savedAddresses || []).map((address) => ({
    id: address.id,
    slot: address.slot,
    fullName: address.fullName,
    phone: address.phone,
    addressLine1: address.addressLine1,
    city: address.city,
    state: address.state,
    pincode: address.pincode,
  })),
  selectedAddressId: user.selectedAddressId || null,
});

exports.getAddresses = async (req, res, next) => {
  try {
    const user = await User.findById(req.user._id).select('+savedAddresses +selectedAddressId');
    res.json({ success: true, data: addressesPayload(user) });
  } catch (error) {
    next(error);
  }
};

// Replaces the account's saved addresses with the app's list (at most one
// primary and one secondary).
exports.saveAddresses = async (req, res, next) => {
  try {
    const { addresses, selectedAddressId } = req.body;
    const user = await User.findById(req.user._id).select('+savedAddresses +selectedAddressId');
    user.savedAddresses = addresses;
    user.selectedAddressId = addresses.some((address) => address.id === selectedAddressId)
      ? selectedAddressId
      : addresses[0]?.id || null;
    await user.save();
    res.json({ success: true, message: 'Addresses saved', data: addressesPayload(user) });
  } catch (error) {
    next(error);
  }
};

exports.getMe = async (req, res, next) => {
  try {
    res.json({
      success: true,
      data: sanitizeUser(req.user),
    });
  } catch (error) {
    next(error);
  }
};

exports.updateProfile = async (req, res, next) => {
  try {
    const { name, avatar, phone, address } = req.body;
    const user = req.user;

    if (name) user.name = name;
    if (avatar !== undefined) user.avatar = avatar;
    if (phone) user.phone = phone;
    if (address !== undefined) user.address = address;

    await user.save();

    res.json({
      success: true,
      message: 'Profile updated successfully',
      data: sanitizeUser(user),
    });
  } catch (error) {
    next(error);
  }
};

exports.uploadProfileAvatar = async (req, res, next) => {
  try {
    const bucket = getStorage();
    if (!bucket) {
      return res.status(503).json({
        success: false,
        message: 'Image upload service is unavailable',
      });
    }

    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No image file uploaded',
      });
    }

    const webpBuffer = await toStoredWebp(req.file.buffer);
    const filename = `avatars/${req.user._id}/${uuidv4()}.webp`;
    const fileUpload = bucket.file(filename);

    await new Promise((resolve, reject) => {
      const blobStream = fileUpload.createWriteStream({
        metadata: {
          contentType: 'image/webp',
          metadata: {
            originalName: req.file.originalname,
            uploadedBy: req.user._id.toString(),
            uploadedAt: new Date().toISOString(),
          },
        },
      });

      blobStream.on('error', reject);
      blobStream.on('finish', resolve);
      blobStream.end(webpBuffer);
    });

    await fileUpload.makePublic();
    const avatarUrl = `https://storage.googleapis.com/${bucket.name}/${filename}`;

    const user = req.user;
    user.avatar = avatarUrl;
    await user.save();

    res.json({
      success: true,
      message: 'Avatar updated successfully',
      data: {
        avatarUrl,
        user: sanitizeUser(user),
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.registerFcmToken = async (req, res, next) => {
  try {
    const { fcmToken } = req.body;
    const user = req.user;

    if (!user.fcmTokens.includes(fcmToken)) {
      user.fcmTokens.push(fcmToken);
      await user.save();
    }

    res.json({
      success: true,
      message: 'FCM token registered',
    });
  } catch (error) {
    next(error);
  }
};

exports.convertToWholesaler = async (req, res, next) => {
  try {
    // Field names are the ones every app version sends. contactPerson and
    // phone are the business's contact details only: the account's own name
    // and sign-in phone never change here.
    const { businessName, gstNumber, businessAddress, contactPerson, phone } = req.body;
    const user = req.user;

    if (user.role === USER_ROLES.WHOLESALER) {
      throw new BadRequestError('Your account already has wholesale prices.', 'ALREADY_WHOLESALER');
    }

    // 1 to 3 photos (the route accepts at most 3), every time: applying
    // again needs new photos, the old ones are not reused.
    const files = Array.isArray(req.files) ? req.files : [];
    if (files.length === 0) {
      throw new BadRequestError(
        'Add at least one proof photo of your business (shop photo, GST certificate or trade licence).',
        'PROOF_REQUIRED'
      );
    }
    // All or nothing: if one photo fails, the ones already saved are deleted.
    const uploads = await Promise.allSettled(files.map((file) => proofStorage.uploadProof(user._id, file.buffer)));
    const proofImageUrls = uploads.filter((u) => u.status === 'fulfilled').map((u) => u.value);
    const failed = uploads.find((u) => u.status === 'rejected');
    if (failed) {
      await proofStorage.deleteProofs(proofImageUrls);
      throw failed.reason;
    }

    // Admin verifies before the account becomes a wholesaler.
    if (!user.businessInfo) user.businessInfo = {};
    const info = user.businessInfo;
    const oldProofs = [...(info.proofImages || [])];

    // Applying again: the earlier decision is kept for admin, and its
    // removal details no longer describe the account.
    if (['accepted', 'rejected', 'removed'].includes(info.status)) {
      const history = [...(info.previousApplications || [])];
      history.push({
        status: info.status,
        businessName: info.businessName || null,
        gstNumber: info.gstNumber || null,
        appliedAt: info.appliedAt || null,
        reviewedAt: info.reviewedAt || null,
        reviewedBy: { id: info.reviewedBy?.id || null, name: info.reviewedBy?.name || null },
        removedAt: info.removedAt || null,
        removalReason: info.removalReason || null,
        removalReasonShared: Boolean(info.removalReasonShared),
      });
      info.previousApplications = history.slice(-10);
    }
    info.removedAt = null;
    info.removalReason = null;
    info.removalReasonShared = false;

    info.businessName = businessName;
    info.gstNumber = gstNumber || null;
    info.businessAddress = businessAddress;
    info.contactPerson = contactPerson;
    info.contactPhone = phone;
    info.status = 'pending';
    info.verified = false;
    info.proofImages = proofImageUrls;
    info.appliedAt = new Date();
    // A new application waits for a new decision.
    info.reviewedAt = null;
    info.reviewedBy = { id: null, name: null };

    try {
      await user.save();
    } catch (error) {
      await proofStorage.deleteProofs(proofImageUrls);
      throw error;
    }
    // The earlier application's photos are no longer needed.
    proofStorage.deleteProofs(oldProofs.filter((url) => !proofImageUrls.includes(url)))
      .catch((error) => console.error('Old proof cleanup failed:', error.message));

    notifyTeam({
      type: 'upgrade_request',
      audience: 'admin',
      title: 'Wholesaler upgrade request',
      body: `${user.name} applied for a wholesaler account (${businessName || 'no business name'}).`,
      link: '/account-upgrades',
      data: { userId: user._id },
    });

    res.json({
      success: true,
      message: 'Application sent. We will check your details and let you know.',
      data: sanitizeUser(user),
    });
  } catch (error) {
    next(error);
  }
};
