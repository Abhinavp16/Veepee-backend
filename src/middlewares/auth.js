const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { UnauthorizedError, ForbiddenError } = require('../utils/errors');
const { noteSeen } = require('../services/lastSeenService');

const PASSWORD_CHANGE_ALLOWED = ['/auth/change-password', '/auth/me', '/auth/logout'];

// A token issued before the password last changed (or was reset by support)
// no longer works. Same-second tokens pass: change-password issues one.
const issuedBeforePasswordChange = (decoded, user) => Boolean(
  user.passwordChangedAt && decoded.iat && decoded.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)
);

const protect = async (req, res, next) => {
  try {
    let token;

    if (req.headers.authorization?.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      throw new UnauthorizedError('Access token required', 'AUTH_TOKEN_REQUIRED');
    }

    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    // A refresh token is not an access token.
    if (decoded.type === 'refresh') {
      throw new UnauthorizedError('Invalid token', 'INVALID_TOKEN');
    }
    // Sessions with a hard end (admin and staff) stop working at that moment.
    if (decoded.sx && Date.now() / 1000 >= decoded.sx) {
      throw new UnauthorizedError('Session expired, please sign in again', 'SESSION_EXPIRED');
    }

    const user = await User.findById(decoded.userId).select('-passwordHash');

    if (!user) {
      throw new UnauthorizedError('User not found', 'USER_NOT_FOUND');
    }

    if (!user.isActive) {
      throw new UnauthorizedError('Account is deactivated', 'ACCOUNT_DEACTIVATED');
    }

    if (issuedBeforePasswordChange(decoded, user)) {
      throw new UnauthorizedError('Password changed, please sign in again', 'PASSWORD_CHANGED');
    }

    // After an admin issues a temporary password, only changing it is allowed.
    if (user.mustChangePassword && !PASSWORD_CHANGE_ALLOWED.some((path) => req.originalUrl.split('?')[0].endsWith(path))) {
      throw new ForbiddenError('Please change your temporary password first', 'PASSWORD_CHANGE_REQUIRED');
    }

    req.user = user;
    req.auth = decoded;
    // Admin Customers "Last seen" (customers and wholesalers only).
    noteSeen(user);
    next();
  } catch (error) {
    if (error.name === 'JsonWebTokenError') {
      next(new UnauthorizedError('Invalid token', 'INVALID_TOKEN'));
    } else if (error.name === 'TokenExpiredError') {
      next(new UnauthorizedError('Token expired', 'TOKEN_EXPIRED'));
    } else {
      next(error);
    }
  }
};

const optionalAuth = async (req, res, next) => {
  try {
    let token;

    if (req.headers.authorization?.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (token) {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      // A refresh token is not an access token: browse as a guest.
      const user = decoded.type === 'refresh'
        ? null
        : await User.findById(decoded.userId).select('-passwordHash');
      if (user && user.isActive && !issuedBeforePasswordChange(decoded, user)) {
        req.user = user;
        noteSeen(user);
      }
    }

    next();
  } catch (error) {
    next();
  }
};

const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return next(new UnauthorizedError('Authentication required', 'AUTH_REQUIRED'));
    }

    if (!roles.includes(req.user.role)) {
      return next(new ForbiddenError('Not authorized for this action', 'INSUFFICIENT_PERMISSIONS'));
    }

    next();
  };
};

const adminOnly = authorize('admin');
const wholesalerOnly = authorize('wholesaler', 'admin');
const buyerOrWholesaler = authorize('buyer', 'wholesaler', 'admin');

module.exports = {
  protect,
  optionalAuth,
  authorize,
  adminOnly,
  wholesalerOnly,
  buyerOrWholesaler,
};
