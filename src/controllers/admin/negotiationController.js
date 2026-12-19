const { Negotiation, User } = require('../../models');
const { NotFoundError, BadRequestError } = require('../../utils/errors');
const { paginate, formatPaginationResponse } = require('../../utils/helpers');
const { NEGOTIATION_STATUS, NEGOTIATION_ACTIONS } = require('../../utils/constants');
const notificationService = require('../../services/notificationService');
const requirementService = require('../../services/requirementGroupService');
const { groupPayload } = require('../negotiationController');

exports.getNegotiations = async (req, res, next) => {
  try {
    const { status, search } = req.query;
    const { page, limit, skip } = paginate(req.query.page, req.query.limit);

    const query = {};
    // Only real statuses (a query object here could change the search).
    if (Object.values(NEGOTIATION_STATUS).includes(status)) query.status = status;
    // Search: negotiation or request number, product name or code, and the
    // wholesaler's name, phone or business name. Typed text is matched as text.
    const text = typeof search === 'string' ? search.trim().slice(0, 100) : '';
    if (text) {
      const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      // Only people who have negotiations, so a common word ("kumar",
      // "gmail") can't crowd out the wholesaler being looked for.
      const people = await User.find({
        _id: { $in: await Negotiation.distinct('wholesalerId') },
        $or: [{ name: pattern }, { phone: pattern }, { email: pattern }, { 'businessInfo.businessName': pattern }],
      }).select('_id').lean();
      query.$or = [
        { negotiationNumber: pattern },
        { 'requestGroup.number': pattern },
        { 'productSnapshot.name': pattern },
        { 'productSnapshot.sku': pattern },
        ...(people.length ? [{ wholesalerId: { $in: people.map((person) => person._id) } }] : []),
      ];
    }

    let negotiations = await Negotiation.find(query)
      .populate('wholesalerId', 'name email phone businessInfo.businessName')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const total = await Negotiation.countDocuments(query);

    const formatted = negotiations.map(n => ({
      id: n._id,
      negotiationNumber: n.negotiationNumber,
      // A deleted account leaves no user to show; the page says "Unknown".
      wholesaler: n.wholesalerId ? {
        id: n.wholesalerId._id,
        name: n.wholesalerId.name,
        email: n.wholesalerId.email,
        phone: n.wholesalerId.phone,
        businessName: n.wholesalerId.businessInfo?.businessName,
      } : null,
      product: {
        id: n.productId,
        name: n.productSnapshot.name,
        price: n.productSnapshot.price,
        image: n.productSnapshot.image,
      },
      requestGroup: n.requestGroup?.id ? { id: n.requestGroup.id, number: n.requestGroup.number } : null,
      requestedQuantity: n.requestedQuantity,
      requestedPricePerUnit: n.requestedPricePerUnit,
      requestedTotalPrice: n.requestedTotalPrice,
      currentPricePerUnit: n.currentPricePerUnit,
      currentTotalPrice: n.currentTotalPrice,
      status: n.status,
      currentOfferBy: n.currentOfferBy,
      expiresAt: n.expiresAt,
      createdAt: n.createdAt,
    }));

    res.json({
      success: true,
      ...formatPaginationResponse(formatted, total, page, limit),
    });
  } catch (error) {
    next(error);
  }
};

exports.getNegotiationById = async (req, res, next) => {
  try {
    const negotiation = await Negotiation.findById(req.params.id)
      // Business details without the private proof photos.
      .populate('wholesalerId', 'name email phone businessInfo.businessName businessInfo.gstNumber businessInfo.businessAddress businessInfo.contactPerson businessInfo.contactPhone businessInfo.status businessInfo.verified');

    if (!negotiation) {
      throw new NotFoundError('Negotiation not found', 'NEGOTIATION_NOT_FOUND');
    }

    res.json({
      success: true,
      data: negotiation,
    });
  } catch (error) {
    next(error);
  }
};

exports.acceptNegotiation = async (req, res, next) => {
  try {
    const { message } = req.body;

    const negotiation = await Negotiation.findById(req.params.id);
    if (!negotiation) {
      throw new NotFoundError('Negotiation not found', 'NEGOTIATION_NOT_FOUND');
    }

    if (negotiation.status !== NEGOTIATION_STATUS.PENDING) {
      throw new BadRequestError('Cannot accept in current status', 'INVALID_NEGOTIATION_STATUS');
    }

    negotiation.history.push({
      action: NEGOTIATION_ACTIONS.ACCEPTED,
      by: 'admin',
      pricePerUnit: negotiation.currentPricePerUnit,
      totalPrice: negotiation.currentTotalPrice,
      message,
    });

    negotiation.status = NEGOTIATION_STATUS.ACCEPTED;
    negotiation.finalPricePerUnit = negotiation.currentPricePerUnit;
    negotiation.finalTotalPrice = negotiation.currentTotalPrice;

    await negotiation.save();

    // Send push notification to user
    try {
      await notificationService.sendToUser(negotiation.wholesalerId, {
        title: 'Negotiation Accepted! ✅',
        body: `Your offer for ${negotiation.productSnapshot.name} has been accepted at ₹${negotiation.finalPricePerUnit}/unit.`,
      }, {
        type: 'negotiation_accepted',
        negotiationId: negotiation._id.toString(),
      });
    } catch (notifErr) {
      console.error('Failed to send negotiation accepted notification:', notifErr.message);
    }

    res.json({
      success: true,
      message: 'Negotiation accepted',
      data: {
        status: negotiation.status,
        finalPricePerUnit: negotiation.finalPricePerUnit,
        finalTotalPrice: negotiation.finalTotalPrice,
      },
    });
  } catch (error) {
    next(error);
  }
};

exports.rejectNegotiation = async (req, res, next) => {
  try {
    const { reason } = req.body;

    const negotiation = await Negotiation.findById(req.params.id);
    if (!negotiation) {
      throw new NotFoundError('Negotiation not found', 'NEGOTIATION_NOT_FOUND');
    }

    if ([NEGOTIATION_STATUS.REJECTED, NEGOTIATION_STATUS.CONVERTED, NEGOTIATION_STATUS.ACCEPTED].includes(negotiation.status)) {
      throw new BadRequestError('Cannot reject in current status', 'INVALID_NEGOTIATION_STATUS');
    }

    negotiation.history.push({
      action: NEGOTIATION_ACTIONS.REJECTED,
      by: 'admin',
      message: reason,
    });

    negotiation.status = NEGOTIATION_STATUS.REJECTED;
    await negotiation.save();

    // Send push notification to user
    try {
      await notificationService.sendToUser(negotiation.wholesalerId, {
        title: 'Negotiation Declined',
        body: reason
          ? `Your negotiation for ${negotiation.productSnapshot.name} was declined: ${reason}`
          : `Your negotiation for ${negotiation.productSnapshot.name} was declined.`,
      }, {
        type: 'negotiation_rejected',
        negotiationId: negotiation._id.toString(),
      });
    } catch (notifErr) {
      console.error('Failed to send negotiation rejected notification:', notifErr.message);
    }

    res.json({
      success: true,
      message: 'Negotiation rejected',
    });
  } catch (error) {
    next(error);
  }
};

exports.counterNegotiation = async (req, res, next) => {
  try {
    const { pricePerUnit, message } = req.body;

    const negotiation = await Negotiation.findById(req.params.id);
    if (!negotiation) {
      throw new NotFoundError('Negotiation not found', 'NEGOTIATION_NOT_FOUND');
    }

    if (![NEGOTIATION_STATUS.PENDING, NEGOTIATION_STATUS.COUNTERED].includes(negotiation.status)) {
      throw new BadRequestError('Cannot counter in current status', 'INVALID_NEGOTIATION_STATUS');
    }

    const totalPrice = negotiation.requestedQuantity * pricePerUnit;

    negotiation.history.push({
      action: NEGOTIATION_ACTIONS.COUNTERED,
      by: 'admin',
      pricePerUnit,
      totalPrice,
      message,
    });

    negotiation.status = NEGOTIATION_STATUS.COUNTERED;
    negotiation.currentOfferBy = 'admin';
    negotiation.currentPricePerUnit = pricePerUnit;
    negotiation.currentTotalPrice = totalPrice;

    await negotiation.save();

    // Send push notification to user
    try {
      await notificationService.sendToUser(negotiation.wholesalerId, {
        title: 'New Counter Offer',
        body: `Admin counter-offered ₹${pricePerUnit}/unit for ${negotiation.productSnapshot.name}. Review and respond.`,
      }, {
        type: 'negotiation_countered',
        negotiationId: negotiation._id.toString(),
      });
    } catch (notifErr) {
      console.error('Failed to send negotiation counter notification:', notifErr.message);
    }

    res.json({
      success: true,
      message: 'Counter offer sent',
      data: {
        status: negotiation.status,
        currentPricePerUnit: negotiation.currentPricePerUnit,
        currentTotalPrice: negotiation.currentTotalPrice,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ---- Requirements ---------------------------------------------------------

exports.getRequirement = async (req, res, next) => {
  try {
    const members = await requirementService.loadGroup(req.params.groupId);
    res.json({ success: true, data: groupPayload(members, requirementService.summarizeGroup(members)) });
  } catch (error) {
    next(error);
  }
};

exports.respondToRequirement = (action) => async (req, res, next) => {
  try {
    const { members, summary } = await requirementService.respondAsDealer({
      groupId: req.params.groupId,
      action,
      counters: req.body.counters,
      message: req.body.message,
    });
    res.json({
      success: true,
      message: { accept: 'Requirement accepted', counter: 'Counter offer sent', reject: 'Requirement declined' }[action],
      data: groupPayload(members, summary),
    });
  } catch (error) {
    next(error);
  }
};
