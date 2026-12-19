const assert = require('assert');

// Admin Negotiations search: by negotiation or request number, product name
// or code, and the wholesaler's name, phone or business name. Typed text is
// matched as text, and only real statuses filter.
//
//   NEGOTIATION_SEARCH_TEST_MONGODB_URI='mongodb://127.0.0.1:27233/oxon_negotiation_search_test?replicaSet=rs0' node tests/negotiationSearch.test.js

process.env.JWT_SECRET = 'test-access-secret-0123456789-abcdefghij';
process.env.API_RATE_LIMIT_MAX = '100000';
process.env.NODE_ENV = 'test';
delete process.env.FIREBASE_PROJECT_ID;
delete process.env.FIREBASE_PRIVATE_KEY;
delete process.env.FIREBASE_CLIENT_EMAIL;

const uri = process.env.NEGOTIATION_SEARCH_TEST_MONGODB_URI;
if (!uri) {
  console.log('SKIP: set NEGOTIATION_SEARCH_TEST_MONGODB_URI to a local MongoDB to run this test');
  process.exit(0);
}
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(uri)) {
  console.error('Refusing to run: NEGOTIATION_SEARCH_TEST_MONGODB_URI must point at a database on this machine');
  process.exit(1);
}
process.env.MONGODB_URI = uri;

const randomPhone = () => {
  for (;;) {
    const candidate = String(6 + Math.floor(Math.random() * 4)) + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
    if (!/^(\d)\1+$/.test(candidate) && new Set(candidate).size > 4) return candidate;
  }
};

async function run() {
  const http = require('http');
  const jwt = require('jsonwebtoken');
  const mongoose = require('mongoose');
  const app = require('../src/app');
  const connectDB = require('../src/config/database');
  const { User, Negotiation } = require('../src/models');

  await connectDB();
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const suffix = Date.now().toString(36);
  const made = { users: [], negotiations: [] };

  try {
    const makeUser = async (name, role, extra = {}) => {
      const user = await User.create({ name, phone: randomPhone(), passwordHash: 'secret123', authProvider: 'email', role, ...extra });
      made.users.push(user._id);
      return user;
    };
    const staff = await makeUser(`Staff ${suffix}`, 'staff');
    const capital = await makeUser(`Capital ${suffix}`, 'wholesaler', { businessInfo: { businessName: `Capital Machinery ${suffix}` } });
    const other = await makeUser(`Other ${suffix}`, 'wholesaler');
    const negotiate = async (wholesaler, product, sku, status = 'pending', group = null) => {
      const n = await Negotiation.create({
        wholesalerId: wholesaler._id,
        productId: new mongoose.Types.ObjectId(),
        productSnapshot: { name: `${product} ${suffix}`, sku: `${sku}-${suffix}`, price: 1000 },
        requestedQuantity: 2,
        requestedPricePerUnit: 900,
        requestedTotalPrice: 1800,
        currentPricePerUnit: 900,
        currentTotalPrice: 1800,
        status,
        currentOfferBy: 'wholesaler',
        expiresAt: new Date(Date.now() + 7 * 864e5),
        ...(group && { requestGroup: { id: group, number: group } }),
      });
      made.negotiations.push(n._id);
      return n;
    };
    const washer = await negotiate(capital, 'CAR WASHER 1200W', 'CW', 'pending', `REQ-${suffix}`);
    const weeder = await negotiate(other, 'POWER WEEDER 75P', 'PW', 'accepted');

    const token = jwt.sign({ userId: staff._id }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const find = async (query) => {
      const res = await fetch(`${base}/admin/negotiations?limit=100&${query}`, { headers: { Authorization: `Bearer ${token}` } });
      const json = await res.json();
      assert.strictEqual(res.status, 200, JSON.stringify(json));
      return json.data.map((n) => n.negotiationNumber).filter((number) => [washer.negotiationNumber, weeder.negotiationNumber].includes(number));
    };
    const q = (text) => `search=${encodeURIComponent(text)}`;

    assert.deepStrictEqual(await find(q(washer.negotiationNumber)), [washer.negotiationNumber], 'by negotiation number');
    assert.deepStrictEqual(await find(q(`REQ-${suffix}`)), [washer.negotiationNumber], 'by request number');
    assert.deepStrictEqual(await find(q(`power weeder 75p ${suffix}`)), [weeder.negotiationNumber], 'by product name, any case');
    assert.deepStrictEqual(await find(q(`PW-${suffix}`)), [weeder.negotiationNumber], 'by product code');
    assert.deepStrictEqual(await find(q(`Capital Machinery ${suffix}`)), [washer.negotiationNumber], 'by business name');
    assert.deepStrictEqual(await find(q(capital.phone)), [washer.negotiationNumber], 'by phone');
    assert.deepStrictEqual(await find(q(`Other ${suffix}`)), [weeder.negotiationNumber], 'by wholesaler name');
    assert.deepStrictEqual(await find(q(`nothing-like-this-${suffix}`)), [], 'no match');
    assert.deepStrictEqual(await find(q('.*')), [], 'typed text is text, not a pattern');
    console.log('ok - search finds negotiations by number, product and wholesaler');

    assert.deepStrictEqual(await find('status=accepted'), [weeder.negotiationNumber], 'a real status filters');
    assert.strictEqual((await find('status[$ne]=x')).length, 2, 'a query object is ignored');
    console.log('ok - only real statuses filter');

    console.log('negotiationSearch.test.js: all checks passed');
  } finally {
    await Negotiation.deleteMany({ _id: { $in: made.negotiations } });
    await User.deleteMany({ _id: { $in: made.users } });
    server.close();
    await mongoose.disconnect();
  }
}

run().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
