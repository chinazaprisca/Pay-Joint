'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const { PLANS, addOneMonth, createApp, isSupabaseSecretKey, validEmail } = require('./server');

function fakeResponse(body, status) {
    const responseStatus = status || 200;
    return {
        ok: responseStatus >= 200 && responseStatus < 300,
        json: async () => body
    };
}

test('Premium prices and credit amounts match the published plans', () => {
    assert.deepEqual(PLANS.map(({ amountNgn, credits, durationMonths }) => ({ amountNgn, credits, durationMonths })), [
        { amountNgn: 1000, credits: 100, durationMonths: 1 },
        { amountNgn: 5000, credits: 1000, durationMonths: 1 },
        { amountNgn: 10000, credits: 5000, durationMonths: 1 }
    ]);
});

test('email validation and monthly term handle expected input and month ends', () => {
    assert.equal(validEmail('person@example.com'), true);
    assert.equal(validEmail('not-an-email'), false);
    assert.equal(new Date(addOneMonth(Date.UTC(2026, 0, 31))).toISOString(), '2026-02-28T00:00:00.000Z');
});

test('Supabase secret keys are rejected before exposing auth config', () => {
    assert.equal(isSupabaseSecretKey('sb_secret_do_not_expose'), true);
    const serviceRolePayload = Buffer.from(JSON.stringify({ role: 'service_role' })).toString('base64url');
    assert.equal(isSupabaseSecretKey(`header.${serviceRolePayload}.signature`), true);
    assert.equal(isSupabaseSecretKey('sb_publishable_public_key'), false);
});

test('frontend receives a clear setup error until Supabase is configured', async () => {
    const db = new DatabaseSync(':memory:');
    const app = createApp({ db, publicBaseUrl: 'http://localhost:3000', env: { NODE_ENV: 'test' } });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/api/config`);
        assert.equal(response.status, 503);
        assert.match((await response.json()).error, /SUPABASE_URL/);
    } finally {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        db.close();
    }
});

test('Supabase-authenticated users can access verified Paystack payments', async () => {
    const db = new DatabaseSync(':memory:');
    let initializedPayment;
    let verificationAmountOverride;
    const fetchImpl = async (url, options) => {
        if (url.endsWith('/auth/v1/user')) {
            assert.equal(options.headers.apikey, 'test-publishable-key');
            assert.equal(options.headers.Authorization, 'Bearer test_access_token');
            return fakeResponse({
                id: '00000000-0000-4000-8000-000000000001',
                email: 'buyer@example.com',
                email_confirmed_at: '2026-01-01T00:00:00.000Z',
                user_metadata: { full_name: 'Buyer' }
            });
        }
        if (url.endsWith('/transaction/initialize')) {
            initializedPayment = JSON.parse(options.body);
            return fakeResponse({
                status: true,
                data: {
                    authorization_url: 'https://checkout.paystack.com/test',
                    reference: initializedPayment.reference
                }
            });
        }
        if (url.includes('/transaction/verify/')) {
            const reference = decodeURIComponent(url.split('/').pop());
            return fakeResponse({
                status: true,
                data: {
                    status: 'success',
                    reference,
                    amount: verificationAmountOverride === undefined ? initializedPayment.amount : verificationAmountOverride,
                    currency: 'NGN',
                    customer: { email: initializedPayment.email }
                }
            });
        }
        throw new Error('Unexpected mocked Paystack request.');
    };

    const app = createApp({
        db,
        publicBaseUrl: 'http://localhost:3000',
        env: { NODE_ENV: 'test' },
        supabaseUrl: 'https://test-project.supabase.co',
        supabaseKey: 'test-publishable-key',
        fetchImpl,
        paystackSecret: 'test_secret'
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = `http://127.0.0.1:${server.address().port}`;

    try {
        const home = await fetch(`${base}/`);
        assert.equal(home.status, 200);
        assert.match(await home.text(), /href="styles\.css"/);
        assert.equal((await fetch(`${base}/styles.css`)).status, 200);
        assert.equal((await fetch(`${base}/app.js`)).status, 200);

        const configResponse = await fetch(`${base}/api/config`);
        assert.deepEqual(await configResponse.json(), {
            supabaseUrl: 'https://test-project.supabase.co',
            supabaseKey: 'test-publishable-key'
        });
        const unauthenticated = await fetch(`${base}/api/me`);
        assert.equal(unauthenticated.status, 401);

        const authHeaders = { Authorization: 'Bearer test_access_token' };
        const meResponse = await fetch(`${base}/api/me`, { headers: authHeaders });
        const me = await meResponse.json();
        assert.equal(me.authenticated, true);
        assert.equal(me.user.email, 'buyer@example.com');
        assert.equal(me.user.name, 'Buyer');
        assert.equal(me.user.credits, 0);

        const invalidPlan = await fetch(`${base}/api/payments/initialize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ planId: 'made-up' })
        });
        assert.equal(invalidPlan.status, 400);

        const checkout = await fetch(`${base}/api/payments/initialize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ planId: 'business' })
        });
        assert.equal(checkout.status, 200);
        assert.equal((await checkout.json()).authorizationUrl, 'https://checkout.paystack.com/test');
        assert.equal(initializedPayment.amount, 500000);

        const callbackUrl = `${base}/api/payments/callback?reference=${encodeURIComponent(initializedPayment.reference)}`;
        const callback = await fetch(callbackUrl, { redirect: 'manual' });
        assert.equal(callback.headers.get('location'), '/?payment=success');
        await fetch(callbackUrl, { redirect: 'manual' });

        const updatedMe = await fetch(`${base}/api/me`, { headers: authHeaders });
        const updatedUser = await updatedMe.json();
        assert.equal(updatedUser.user.credits, 1000);
        assert.ok(updatedUser.user.premiumUntil);

        const secondCheckout = await fetch(`${base}/api/payments/initialize`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ planId: 'starter' })
        });
        assert.equal(secondCheckout.status, 200);
        verificationAmountOverride = initializedPayment.amount - 100;
        const invalidCallback = await fetch(
            `${base}/api/payments/callback?reference=${encodeURIComponent(initializedPayment.reference)}`,
            { redirect: 'manual' }
        );
        verificationAmountOverride = undefined;
        assert.equal(invalidCallback.headers.get('location'), '/?payment=failed');
        const paymentStatus = await fetch(
            `${base}/api/payments/status/${encodeURIComponent(initializedPayment.reference)}`,
            { headers: authHeaders }
        );
        assert.equal((await paymentStatus.json()).status, 'invalid');

        const unchangedMe = await fetch(`${base}/api/me`, { headers: authHeaders });
        assert.equal((await unchangedMe.json()).user.credits, 1000);
    } finally {
        await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
        db.close();
    }
});
