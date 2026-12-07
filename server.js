'use strict';

const path = require('node:path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const crypto = require('node:crypto');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');

const FRONTEND_DIR = path.join(__dirname, '..', 'frontend');

const PLANS = Object.freeze([
    { id: 'starter', name: 'Starter', amountNgn: 1000, credits: 100, durationMonths: 1 },
    { id: 'business', name: 'Business', amountNgn: 5000, credits: 1000, durationMonths: 1 },
    { id: 'premium', name: 'Premium', amountNgn: 10000, credits: 5000, durationMonths: 1 }
]);

function normalizeEmail(value) {
    return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function validEmail(value) {
    return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function addOneMonth(timestamp) {
    const date = new Date(timestamp);
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + 1);
    const lastDay = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, lastDay));
    return date.getTime();
}

function openDatabase(databasePath) {
    if (databasePath === ':memory:') return new DatabaseSync(':memory:');
    const fullPath = path.resolve(__dirname, databasePath || './data/payjoint.db');
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    return new DatabaseSync(fullPath);
}

function initializeDatabase(db) {
    db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA journal_mode = WAL;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            email TEXT NOT NULL UNIQUE,
            name TEXT NOT NULL DEFAULT '',
            credits INTEGER NOT NULL DEFAULT 0 CHECK (credits >= 0),
            premium_until INTEGER,
            created_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS payments (
            reference TEXT PRIMARY KEY,
            user_id TEXT NOT NULL REFERENCES users(id),
            plan_id TEXT NOT NULL,
            amount_kobo INTEGER NOT NULL,
            credits INTEGER NOT NULL,
            status TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            paid_at INTEGER
        );

        CREATE INDEX IF NOT EXISTS payments_user_idx ON payments(user_id, created_at);
    `);
    return db;
}

function normalizeSupabaseUrl(value) {
    if (!value) return '';
    const url = new URL(value);
    const localHttp = url.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !localHttp) || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('SUPABASE_URL must be an HTTPS project origin (or a local development URL).');
    }
    return url.origin;
}

function isSupabaseSecretKey(value) {
    if (typeof value !== 'string') return false;
    if (value.startsWith('sb_secret_')) return true;
    const payload = value.split('.')[1];
    if (!payload) return false;
    try {
        return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')).role === 'service_role';
    } catch {
        return false;
    }
}

function createApp(options) {
    const settings = options || {};
    const env = settings.env || process.env;
    const publicUrl = new URL(settings.publicBaseUrl || env.PUBLIC_BASE_URL || 'http://localhost:3000');
    if (publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) {
        throw new Error('PUBLIC_BASE_URL must be an origin such as https://payjoint.example.com.');
    }
    if (env.NODE_ENV === 'production' && publicUrl.protocol !== 'https:') {
        throw new Error('PUBLIC_BASE_URL must use HTTPS in production.');
    }

    const db = initializeDatabase(settings.db || openDatabase(settings.databasePath || env.DATABASE_PATH));
    const supabaseUrl = normalizeSupabaseUrl(settings.supabaseUrl || env.SUPABASE_URL || '');
    const supabaseKey = settings.supabaseKey || env.SUPABASE_PUBLISHABLE_KEY || env.SUPABASE_ANON_KEY || '';
    if (supabaseKey && isSupabaseSecretKey(supabaseKey)) {
        throw new Error('Use a Supabase publishable or anon key; secret and service-role keys must never be exposed to the frontend.');
    }
    const fetchImpl = settings.fetchImpl || globalThis.fetch;
    const paystackSecret = settings.paystackSecret === undefined ? env.PAYSTACK_SECRET_KEY : settings.paystackSecret;
    const app = express();

    app.disable('x-powered-by');
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
        next();
    });

    function checkSameOrigin(req, res, next) {
        const origin = req.get('origin');
        if (!origin) return next();
        let requestOrigin;
        try {
            requestOrigin = new URL(origin).origin;
        } catch {
            return res.status(403).json({ error: 'Request origin is not allowed.' });
        }
        if (requestOrigin !== publicUrl.origin) return res.status(403).json({ error: 'Request origin is not allowed.' });
        next();
    }

    function readAccessToken(req) {
        const match = (req.get('authorization') || '').match(/^Bearer\s+([^\s]+)$/i);
        return match ? match[1] : '';
    }

    async function currentUser(req) {
        const token = readAccessToken(req);
        if (!token) return null;
        if (!supabaseUrl || !supabaseKey) throw new Error('Supabase authentication is not configured.');

        const response = await fetchImpl(`${supabaseUrl}/auth/v1/user`, {
            headers: {
                apikey: supabaseKey,
                Authorization: `Bearer ${token}`
            }
        });
        if (response.status === 401 || response.status === 403) return null;
        if (!response.ok) throw new Error(`Supabase session verification returned ${response.status}.`);

        const authUser = await response.json();
        const email = normalizeEmail(authUser && authUser.email);
        if (!authUser || !authUser.id || !validEmail(email) ||
            !(authUser.email_confirmed_at || authUser.confirmed_at)) {
            return null;
        }

        const metadata = authUser.user_metadata || {};
        const name = typeof metadata.full_name === 'string' ? metadata.full_name.trim().slice(0, 80) : '';
        const existingUser = db.prepare('SELECT id FROM users WHERE id = ? OR email = ?')
            .get(authUser.id, email);
        const userId = existingUser ? existingUser.id : authUser.id;
        db.prepare(`
            INSERT INTO users (id, email, name, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                email = excluded.email,
                name = CASE WHEN users.name = '' THEN excluded.name ELSE users.name END
        `).run(userId, email, name, Date.now());
        return db.prepare('SELECT id, email, name, credits, premium_until FROM users WHERE id = ?')
            .get(userId);
    }

    async function requireUser(req, res, next) {
        try {
            const user = await currentUser(req);
            if (!user) return res.status(401).json({ error: 'Sign in with your verified email link to continue.' });
            req.user = user;
            return next();
        } catch (error) {
            console.error('Supabase session verification failed:', error.message);
            return res.status(503).json({ error: 'PayJoint could not verify your Supabase session. Try again shortly.' });
        }
    }

    async function paystackRequest(endpoint, payload) {
        const response = await fetchImpl(`https://api.paystack.co${endpoint}`, {
            method: payload ? 'POST' : 'GET',
            headers: {
                Authorization: `Bearer ${paystackSecret}`,
                'Content-Type': 'application/json'
            },
            body: payload ? JSON.stringify(payload) : undefined
        });
        let result;
        try {
            result = await response.json();
        } catch {
            throw new Error('Paystack returned an unreadable response.');
        }
        if (!response.ok || result.status !== true) {
            throw new Error(result.message || 'Paystack request failed.');
        }
        return result.data;
    }

    async function verifyAndCredit(reference) {
        const payment = db.prepare('SELECT * FROM payments WHERE reference = ?').get(reference);
        if (!payment) return { state: 'unknown' };
        if (payment.status === 'success') return { state: 'success', alreadyApplied: true };
        if (!paystackSecret) throw new Error('Paystack is not configured.');

        const verification = await paystackRequest(`/transaction/verify/${encodeURIComponent(reference)}`);
        if (verification.status !== 'success') return { state: 'pending' };

        const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(payment.user_id);
        const providerEmail = normalizeEmail(verification.customer && verification.customer.email);
        if (!user ||
            verification.reference !== payment.reference ||
            verification.amount !== payment.amount_kobo ||
            verification.currency !== 'NGN' ||
            providerEmail !== user.email) {
            db.prepare("UPDATE payments SET status = 'invalid' WHERE reference = ? AND status != 'success'").run(reference);
            return { state: 'invalid' };
        }

        const now = Date.now();
        db.exec('BEGIN IMMEDIATE');
        try {
            const latest = db.prepare('SELECT status, user_id, credits FROM payments WHERE reference = ?').get(reference);
            if (!latest) {
                db.exec('ROLLBACK');
                return { state: 'unknown' };
            }
            if (latest.status === 'success') {
                db.exec('COMMIT');
                return { state: 'success', alreadyApplied: true };
            }
            if (latest.user_id !== user.id) {
                db.exec('ROLLBACK');
                return { state: 'invalid' };
            }

            const latestUser = db.prepare('SELECT premium_until FROM users WHERE id = ?').get(user.id);
            if (!latestUser) {
                db.exec('ROLLBACK');
                return { state: 'invalid' };
            }
            const startAt = Math.max(now, latestUser.premium_until || 0);
            const premiumUntil = addOneMonth(startAt);
            db.prepare('UPDATE users SET credits = credits + ?, premium_until = ? WHERE id = ?')
                .run(latest.credits, premiumUntil, user.id);
            db.prepare("UPDATE payments SET status = 'success', paid_at = ? WHERE reference = ?")
                .run(now, reference);
            db.exec('COMMIT');
            return { state: 'success', alreadyApplied: false };
        } catch (error) {
            db.exec('ROLLBACK');
            throw error;
        }
    }

    app.post('/api/payments/webhook', express.raw({ type: 'application/json', limit: '128kb' }), async (req, res) => {
        if (!paystackSecret) return res.status(503).send('Webhook is not configured.');
        if (!Buffer.isBuffer(req.body)) return res.status(400).send('Invalid event body.');
        const signature = req.get('x-paystack-signature') || '';
        const expected = crypto.createHmac('sha512', paystackSecret).update(req.body).digest();
        let provided;
        try {
            provided = Buffer.from(signature, 'hex');
        } catch {
            return res.status(401).send('Invalid signature.');
        }
        if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
            return res.status(401).send('Invalid signature.');
        }
        let event;
        try {
            event = JSON.parse(req.body.toString('utf8'));
        } catch {
            return res.status(400).send('Invalid event body.');
        }
        if (event.event !== 'charge.success' || !event.data || !event.data.reference) return res.sendStatus(200);
        try {
            const result = await verifyAndCredit(String(event.data.reference));
            if (result.state === 'unknown') return res.sendStatus(200);
            return res.sendStatus(200);
        } catch (error) {
            console.error('Paystack webhook verification failed:', error.message);
            return res.status(503).send('Payment verification is temporarily unavailable.');
        }
    });

    app.use(express.json({ limit: '16kb' }));
    app.use('/api', checkSameOrigin);

    app.get('/api/health', (req, res) => res.json({ ok: true }));

    app.get('/api/config', (req, res) => {
        if (!supabaseUrl || !supabaseKey) {
            return res.status(503).json({
                error: 'Supabase is not configured. Set SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY in backend/.env.'
            });
        }
        return res.json({ supabaseUrl, supabaseKey });
    });

    app.get('/api/me', requireUser, (req, res) => {
        const user = req.user;
        return res.json({
            authenticated: true,
            user: {
                email: user.email,
                name: user.name,
                credits: user.credits,
                premiumUntil: user.premium_until ? new Date(user.premium_until).toISOString() : null
            }
        });
    });

    app.get('/api/plans', (req, res) => {
        return res.json(PLANS.map((plan) => ({
            id: plan.id,
            name: plan.name,
            amountNgn: plan.amountNgn,
            credits: plan.credits,
            durationMonths: plan.durationMonths
        })));
    });

    app.post('/api/payments/initialize', requireUser, async (req, res) => {
        if (!paystackSecret) return res.status(503).json({ error: 'Paystack is not configured on the server yet.' });
        const plan = PLANS.find((item) => item.id === (req.body && req.body.planId));
        if (!plan) return res.status(400).json({ error: 'Choose a valid Premium plan.' });

        const reference = `pj_${crypto.randomUUID().replace(/-/g, '')}`;
        const now = Date.now();
        const amountKobo = plan.amountNgn * 100;
        db.prepare(`
            INSERT INTO payments (reference, user_id, plan_id, amount_kobo, credits, status, created_at)
            VALUES (?, ?, ?, ?, ?, 'initiated', ?)
        `).run(reference, req.user.id, plan.id, amountKobo, plan.credits, now);

        try {
            const result = await paystackRequest('/transaction/initialize', {
                email: req.user.email,
                amount: amountKobo,
                currency: 'NGN',
                reference,
                callback_url: `${publicUrl.origin}/api/payments/callback`,
                metadata: { user_id: req.user.id, plan_id: plan.id }
            });
            if (result.reference !== reference || !result.authorization_url) {
                throw new Error('Paystack did not return a valid checkout link.');
            }
            return res.json({ authorizationUrl: result.authorization_url });
        } catch (error) {
            db.prepare("UPDATE payments SET status = 'failed' WHERE reference = ?").run(reference);
            console.error('Paystack checkout initialization failed:', error.message);
            return res.status(502).json({ error: 'Paystack checkout could not be started. Please try again.' });
        }
    });

    app.get('/api/payments/callback', async (req, res) => {
        const reference = typeof req.query.reference === 'string'
            ? req.query.reference
            : typeof req.query.trxref === 'string' ? req.query.trxref : '';
        if (!reference || reference.length > 100) return res.redirect('/?payment=failed');
        try {
            const result = await verifyAndCredit(reference);
            if (result.state === 'success') return res.redirect('/?payment=success');
            if (result.state === 'pending') return res.redirect('/?payment=pending');
            return res.redirect('/?payment=failed');
        } catch (error) {
            console.error('Paystack callback verification failed:', error.message);
            return res.redirect('/?payment=verify-error');
        }
    });

    app.get('/api/payments/status/:reference', requireUser, (req, res) => {
        const payment = db.prepare('SELECT status, credits, plan_id FROM payments WHERE reference = ? AND user_id = ?')
            .get(req.params.reference, req.user.id);
        if (!payment) return res.status(404).json({ error: 'Payment was not found.' });
        return res.json({ status: payment.status, credits: payment.credits, planId: payment.plan_id });
    });

    app.get('/victory.html', (req, res) => res.sendFile(path.join(FRONTEND_DIR, 'index.html')));
    app.get('/victory.css', (req, res) => res.sendFile(path.join(FRONTEND_DIR, 'styles.css')));
    app.get('/victory.js', (req, res) => res.sendFile(path.join(FRONTEND_DIR, 'app.js')));
    app.use(express.static(FRONTEND_DIR));

    app.use((req, res) => res.status(404).json({ error: 'Not found.' }));
    app.use((error, req, res, next) => {
        if (res.headersSent) return next(error);
        console.error('PayJoint server error:', error.message);
        return res.status(500).json({ error: 'An unexpected server error occurred.' });
    });

    app.locals.database = db;
    app.locals.supabaseConfigured = Boolean(supabaseUrl && supabaseKey);
    app.locals.paystackConfigured = Boolean(paystackSecret);
    return app;
}

if (require.main === module) {
    const app = createApp();
    const host = process.env.HOST || '127.0.0.1';
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be a valid port number.');
    app.listen(port, host, () => {
        console.log(`PayJoint is available at ${process.env.PUBLIC_BASE_URL || `http://${host}:${port}`}`);
        console.log(`Supabase authentication: ${app.locals.supabaseConfigured ? 'configured' : 'not configured'}.`);
        console.log(`Paystack checkout: ${app.locals.paystackConfigured ? 'configured' : 'not configured'}.`);
    });
}

module.exports = {
    PLANS,
    addOneMonth,
    createApp,
    initializeDatabase,
    isSupabaseSecretKey,
    normalizeEmail,
    validEmail
};
