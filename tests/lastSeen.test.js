const assert = require('assert');

// Admin Customers "Last seen": the app's signed-in requests note the time
// (customers and wholesalers only, at most every 10 minutes); the list can
// be sorted by it and filtered to active (7 days) or inactive (30+ days).
//
//   LAST_SEEN_TEST_MONGODB_URI='mongodb://127.0.0.1:27233/oxon_last_seen_test?replicaSet=rs0' node tests/lastSeen.test.js

process.env.JWT_SECRET = 'test-access-secret-0123456789-abcdefghij';
process.env.API_RATE_LIMIT_MAX = '100000';
process.env.NODE_ENV = 'test';
delete process.env.FIREBASE_PROJECT_ID;
delete process.env.FIREBASE_PRIVATE_KEY;
delete process.env.FIREBASE_CLIENT_EMAIL;

const uri = process.env.LAST_SEEN_TEST_MONGODB_URI;
if (!uri) {
  console.log('SKIP: set LAST_SEEN_TEST_MONGODB_URI to a local MongoDB to run this test');
  process.exit(0);
}
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\//i.test(uri)) {
  console.error('Refusing to run: LAST_SEEN_TEST_MONGODB_URI must point at a database on this machine');
  process.exit(1);
}
process.env.MONGODB_URI = uri;

const randomPhone = () => {
  for (;;) {
    const candidate = String(6 + Math.floor(Math.random() * 4)) + String(Math.floor(Math.random() * 1e9)).padStart(9, '0');
    if (!/^(\d)\1+$/.test(candidate) && new Set(candidate).size > 4) return candidate;
  }
};

const waitFor = async (check, label) => {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out: ${label}`);
};

async function run() {
  const http = require('http');
  const jwt = require('jsonwebtoken');
  const mongoose = require('mongoose');
  const app = require('../src/app');
  const connectDB = require('../src/config/database');
  const { User } = require('../src/models');

  await connectDB();
  const server = http.createServer(app).listen(0);
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;
  const suffix = Date.now().toString(36);
  const made = [];
  const makeUser = async (name, role, extra = {}) => {
    const user = await User.create({ name: `${name} ${suffix}`, phone: randomPhone(), passwordHash: 'secret123', authProvider: 'email', role, ...extra });
    made.push(user._id);
    return user;
  };
  const get = async (path, user) => {
    const token = jwt.sign({ userId: user._id }, process.env.JWT_SECRET, { expiresIn: '10m' });
    const res = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
    return { status: res.status, json: await res.json().catch(() => ({})) };
  };
  const seenAt = async (user) => (await User.findById(user._id).select('lastSeenAt').lean()).lastSeenAt;
  const day = 24 * 60 * 60 * 1000;

  try {
    const admin = await makeUser('Admin', 'admin');
    const buyer = await makeUser('Buyer', 'buyer');
    const wholesaler = await makeUser('Wholesaler', 'wholesaler');

    // 1. Using the app notes the time; admins and staff are not counted.
    assert.strictEqual(await seenAt(buyer), null);
    assert.strictEqual((await get('/auth/me', buyer)).status, 200);
    await waitFor(async () => (await seenAt(buyer)) !== null, 'buyer seen');
    await get('/auth/me', wholesaler);
    await waitFor(async () => (await seenAt(wholesaler)) !== null, 'wholesaler seen');
    await get('/auth/me', admin);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual(await seenAt(admin), null, 'admins are not counted');
    console.log('ok - signed-in app use notes the time (customers and wholesalers only)');

    // 2. At most every 10 minutes.
    const first = await seenAt(buyer);
    await get('/auth/me', buyer);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.strictEqual((await seenAt(buyer)).getTime(), first.getTime(), 'not saved again within 10 minutes');
    await User.updateOne({ _id: buyer._id }, { $set: { lastSeenAt: new Date(Date.now() - 11 * 60 * 1000) } });
    await get('/auth/me', buyer);
    await waitFor(async () => Date.now() - (await seenAt(buyer)).getTime() < 60 * 1000, 'saved again after 10 minutes');
    console.log('ok - saved at most every 10 minutes');

    // 3. The list: sorted by Last seen, and the active / inactive filters.
    const old = await makeUser('Old', 'buyer', { lastSeenAt: new Date(Date.now() - 40 * day) });
    const never = await makeUser('Never', 'buyer', { lastLoginAt: new Date(Date.now() - 45 * day) });
    const loggedInLately = await makeUser('Lately', 'buyer', { lastLoginAt: new Date(Date.now() - 2 * day) });
    const list = async (query) => {
      const res = await get(`/admin/customers?limit=100&search=${suffix}&${query}`, admin);
      assert.strictEqual(res.status, 200, JSON.stringify(res.json));
      return res.json.data.map((c) => c.name.split(' ')[0]);
    };

    const sorted = await list('sort=lastSeen');
    assert.deepStrictEqual(sorted.slice(0, 2).sort(), ['Buyer', 'Wholesaler'], 'seen just now first');
    assert.strictEqual(sorted[2], 'Old', 'then seen 40 days ago, before people never seen');
    assert.ok(sorted.indexOf('Lately') < sorted.indexOf('Never'), 'never seen: the latest login first');

    assert.deepStrictEqual((await list('seen=active7')).sort(), ['Buyer', 'Wholesaler']);
    assert.deepStrictEqual((await list('seen=inactive30')).sort(), ['Never', 'Old'], 'Lately logged in 2 days ago: not inactive');
    const details = await get(`/admin/customers/${buyer._id}`, admin);
    assert.ok(details.json.data.lastSeenAt, 'the profile shows it');
    assert.strictEqual(old.role, 'buyer');
    assert.ok(never && loggedInLately);
    console.log('ok - the list sorts and filters by Last seen');

    console.log('lastSeen.test.js: all checks passed');
  } finally {
    await User.deleteMany({ _id: { $in: made } });
    server.close();
    await mongoose.disconnect();
  }
}

run().then(() => process.exit(0)).catch((error) => {
  console.error(error);
  process.exit(1);
});
