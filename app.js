const KEYS = {
    biz: 'invoice-maker-biz',
    docs: 'invoice-maker-docs',
    counters: 'invoice-maker-counters'
};

const $ = (id) => document.getElementById(id);
let supabaseClient = null;
let previewReturnFocus = null;

/* ---------- storage ---------- */
function load(key, fallback) {
    try {
        const v = JSON.parse(localStorage.getItem(key));
        return v === null || v === undefined ? fallback : v;
    } catch (e) {
        return fallback;
    }
}

function save(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch (e) {
        alert('Could not save. Your browser storage may be full or blocked.');
        return false;
    }
}

/* ---------- server-backed account gate ---------- */
function setAuthenticated(open) {
    document.body.classList.toggle('auth-locked', !open);
    if (!open && $('previewPage')) {
        $('previewPage').hidden = true;
        document.body.classList.remove('preview-mode');
        previewReturnFocus = null;
    }
    $('authGate').hidden = open;
    $('logoutBtn').hidden = !open;
    $('creditsBadge').hidden = !open;
}

function openWorkspace(message) {
    $('authGate').hidden = true;
    $('loadingScreen').hidden = false;
    document.body.classList.add('auth-locked');
    window.setTimeout(function () {
        $('loadingScreen').hidden = true;
        setAuthenticated(true);
        toast(message);
    }, 1400);
}

async function apiRequest(url, options) {
    const requestOptions = Object.assign({ credentials: 'same-origin' }, options || {});
    requestOptions.headers = Object.assign({}, requestOptions.headers || {});
    if (supabaseClient && url.startsWith('/api/')) {
        const { data, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        if (data.session) {
            requestOptions.headers.Authorization = `Bearer ${data.session.access_token}`;
        }
    }
    if (requestOptions.body && !requestOptions.headers['Content-Type']) {
        requestOptions.headers['Content-Type'] = 'application/json';
    }

    const response = await fetch(url, requestOptions);
    if (response.status === 204) return {};
    let result = {};
    try {
        result = await response.json();
    } catch (error) {
        if (response.ok) throw new Error('The PayJoint server returned an unreadable response.');
    }
    if (!response.ok) throw new Error(result.error || 'The request could not be completed.');
    return result;
}

function showAuthMode(mode) {
    const creating = mode === 'create';
    $('loginTab').classList.toggle('active', !creating);
    $('createTab').classList.toggle('active', creating);
    $('loginForm').hidden = creating;
    $('createForm').hidden = !creating;
    $('loginError').textContent = '';
    $('createError').textContent = '';
    $('loginError').classList.remove('success');
    $('createError').classList.remove('success');
}

$('loginTab').addEventListener('click', () => showAuthMode('login'));
$('createTab').addEventListener('click', () => showAuthMode('create'));

async function requestMagicLink(event, creating) {
    event.preventDefault();
    const form = creating ? $('createForm') : $('loginForm');
    const status = creating ? $('createError') : $('loginError');
    const button = form.querySelector('button[type="submit"]');
    const payload = {
        email: $(creating ? 'createEmail' : 'loginEmail').value.trim().toLowerCase()
    };
    if (creating) payload.name = $('createName').value.trim();

    button.disabled = true;
    status.textContent = '';
    status.classList.remove('success');
    try {
        if (!supabaseClient) throw new Error('Supabase is not configured. Ask the administrator to finish the setup.');
        const { error } = await supabaseClient.auth.signInWithOtp({
            email: payload.email,
            options: {
                emailRedirectTo: `${window.location.origin}/`,
                shouldCreateUser: creating,
                ...(creating ? { data: { full_name: payload.name } } : {})
            }
        });
        if (error) throw error;
        $('otpEmail').value = payload.email;
        $('otpCode').value = '';
        $('showOtpBtn').hidden = true;
        $('otpForm').hidden = false;
        status.textContent = 'Check your email for the 7-digit code.';
        status.classList.add('success');
    } catch (error) {
        status.textContent = error.message;
        console.error('Could not request a PayJoint sign-in email:', error.message);
    } finally {
        button.disabled = false;
    }
}

$('loginForm').addEventListener('submit', (event) => requestMagicLink(event, false));
$('createForm').addEventListener('submit', (event) => requestMagicLink(event, true));

function showOtpForm(show) {
    $('otpForm').hidden = !show;
    $('showOtpBtn').hidden = show;
    if (show) $('otpCode').focus();
}

$('showOtpBtn').addEventListener('click', () => showOtpForm(true));
$('hideOtpBtn').addEventListener('click', () => showOtpForm(false));

$('otpForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const status = $('otpError');
    const button = $('otpForm').querySelector('button[type="submit"]');
    status.textContent = '';
    status.classList.remove('success');
    button.disabled = true;
    try {
        if (!supabaseClient) throw new Error('Supabase is not configured. Ask the administrator to finish the setup.');
        const { error } = await supabaseClient.auth.verifyOtp({
            email: $('otpEmail').value.trim().toLowerCase(),
            token: $('otpCode').value.trim(),
            type: 'email'
        });
        if (error) throw error;
        const result = await apiRequest('/api/me');
        if (!result.authenticated) throw new Error('The code was accepted, but PayJoint could not verify your session.');
        updateCredits(result.user);
        history.replaceState({}, '', window.location.pathname);
        $('otpCode').value = '';
        openWorkspace('Email verified. Welcome to PayJoint.');
    } catch (error) {
        status.textContent = error.message || 'That code could not be verified. Request a new email and try again.';
        console.error('Could not verify the PayJoint email code:', error.message);
    } finally {
        button.disabled = false;
    }
});

function updateCredits(user) {
    $('creditsBadge').textContent = `${Number(user.credits || 0).toLocaleString()} credits`;
}

function showSignedOutScreen() {
    setAuthenticated(false);
    $('authLanding').hidden = true;
    $('signedOutScreen').hidden = false;
    $('authGate').setAttribute('aria-labelledby', 'signedOutTitle');
    $('ratingFeedback').textContent = 'Select a rating from 1 to 5 stars.';
    document.querySelectorAll('.rating-star').forEach((star) => {
        star.classList.remove('is-selected');
        star.setAttribute('aria-pressed', 'false');
    });
}

async function initializeAuthentication() {
    const authCallback = window.location.search.includes('code=') ||
        window.location.hash.includes('access_token=') ||
        window.location.hash.includes('type=magiclink') ||
        window.location.hash.includes('type=signup');
    try {
        const config = await apiRequest('/api/config');
        const { createClient } = await import('https://esm.sh/@supabase/supabase-js@2.120.0');
        supabaseClient = createClient(config.supabaseUrl, config.supabaseKey, {
            auth: {
                autoRefreshToken: true,
                persistSession: true,
                detectSessionInUrl: true,
                flowType: 'implicit'
            }
        });
        const { data, error } = await supabaseClient.auth.getSession();
        if (error) throw error;
        if (!data.session) {
            setAuthenticated(false);
            return;
        }

        const result = await apiRequest('/api/me');
        updateCredits(result.user);
        const query = new URLSearchParams(window.location.search);
        const paymentStatus = query.get('payment');
        let message = authCallback ? 'Email verified. Welcome to PayJoint.' : 'Welcome back.';
        if (paymentStatus === 'success') message = 'Payment verified. Your credits have been added.';
        if (paymentStatus === 'pending') message = 'Payment is still processing. Credits will appear after verification.';
        if (paymentStatus === 'failed' || paymentStatus === 'verify-error') message = 'Payment was not verified. No credits were added.';
        if (authCallback || paymentStatus) history.replaceState({}, '', window.location.pathname);
        openWorkspace(message);
    } catch (error) {
        setAuthenticated(false);
        $('loginError').textContent = window.location.protocol === 'file:'
            ? 'Run PayJoint with npm start, then open http://localhost:3000 to sign in.'
            : error.message;
        console.error('Could not connect to the PayJoint server:', error.message);
    }
}

$('logoutBtn').addEventListener('click', async function () {
    try {
        if (!supabaseClient) throw new Error('Supabase authentication is not ready. Refresh and try again.');
        const { error } = await supabaseClient.auth.signOut();
        if (error) throw error;
        $('loginEmail').value = '';
        $('createName').value = '';
        $('createEmail').value = '';
        $('otpEmail').value = '';
        $('otpCode').value = '';
        $('otpForm').hidden = true;
        $('showOtpBtn').hidden = true;
        showAuthMode('login');
        showSignedOutScreen();
    } catch (error) {
        toast(error.message);
        console.error('Could not sign out of PayJoint:', error.message);
    }
});

$('signInAgainBtn').addEventListener('click', () => {
    $('signedOutScreen').hidden = true;
    $('authLanding').hidden = false;
    $('authGate').setAttribute('aria-labelledby', 'authTitle');
    showAuthMode('login');
    $('loginEmail').focus();
});

document.querySelectorAll('.rating-star').forEach((star) => {
    star.addEventListener('click', () => {
        const rating = Number(star.dataset.rating);
        document.querySelectorAll('.rating-star').forEach((candidate) => {
            const value = Number(candidate.dataset.rating);
            candidate.classList.toggle('is-selected', value <= rating);
            candidate.setAttribute('aria-pressed', String(value === rating));
        });
        $('ratingFeedback').textContent = `You selected ${rating} out of 5 stars.`;
    });
});

$('headerNewBtn').addEventListener('click', () => $('newBtn').click());

function openDialog(dialog, trigger) {
    $('updateDialog').hidden = true;
    $('premiumDialog').hidden = true;
    dialog.hidden = false;
    document.body.classList.add('dialog-open');
    dialog._returnFocus = trigger;
    const closeButton = dialog.querySelector('.modal-close');
    if (closeButton) closeButton.focus();
}

function closeDialog(dialog) {
    if (!dialog || dialog.hidden) return;
    dialog.hidden = true;
    if ($('updateDialog').hidden && $('premiumDialog').hidden) document.body.classList.remove('dialog-open');
    if (dialog._returnFocus) dialog._returnFocus.focus();
}

$('updateBtn').addEventListener('click', function () {
    openDialog($('updateDialog'), this);
});

function setPremiumMessage(message, success) {
    const status = $('premiumMessage');
    status.textContent = message;
    status.classList.toggle('success', Boolean(success));
}

function renderPremiumPlans(plans) {
    const list = $('premiumPlans');
    list.replaceChildren();
    plans.forEach((plan, index) => {
        const card = document.createElement('article');
        card.className = `plan-card${index === 2 ? ' featured' : ''}`;

        const title = document.createElement('h3');
        title.textContent = plan.name;
        const price = document.createElement('p');
        price.className = 'plan-price';
        price.textContent = `₦${Number(plan.amountNgn).toLocaleString('en-NG')}`;
        const period = document.createElement('p');
        period.className = 'plan-term';
        period.textContent = `${plan.durationMonths} month${plan.durationMonths === 1 ? '' : 's'}`;
        const credits = document.createElement('p');
        credits.className = 'plan-credits';
        credits.textContent = `${Number(plan.credits).toLocaleString()} credits`;
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'plan-buy';
        button.textContent = 'Continue to Paystack';
        button.addEventListener('click', () => startCheckout(plan.id, button));

        card.append(title, price, period, credits, button);
        list.appendChild(card);
    });
}

async function loadPremiumPlans() {
    const loading = document.createElement('p');
    loading.className = 'muted';
    loading.textContent = 'Loading plans…';
    $('premiumPlans').replaceChildren(loading);
    setPremiumMessage('', false);
    try {
        const results = await Promise.all([apiRequest('/api/plans'), apiRequest('/api/me')]);
        if (!results[1].authenticated) throw new Error('Sign in with your email link to view Premium plans.');
        updateCredits(results[1].user);
        $('premiumCredits').textContent = `Your credits: ${Number(results[1].user.credits || 0).toLocaleString()}`;
        renderPremiumPlans(results[0]);
    } catch (error) {
        $('premiumPlans').replaceChildren();
        setPremiumMessage(error.message, false);
    }
}

$('premiumBtn').addEventListener('click', function () {
    openDialog($('premiumDialog'), this);
    loadPremiumPlans();
});

async function startCheckout(planId, button) {
    button.disabled = true;
    setPremiumMessage('Connecting securely to Paystack…', true);
    try {
        const result = await apiRequest('/api/payments/initialize', {
            method: 'POST',
            body: JSON.stringify({ planId })
        });
        window.location.assign(result.authorizationUrl);
    } catch (error) {
        setPremiumMessage(error.message, false);
        button.disabled = false;
    }
}

document.querySelectorAll('[data-close-dialog]').forEach((button) => {
    button.addEventListener('click', () => closeDialog(button.closest('.modal-backdrop')));
});
[$('updateDialog'), $('premiumDialog')].forEach((dialog) => {
    dialog.addEventListener('click', (event) => {
        if (event.target === dialog) closeDialog(dialog);
    });
});
document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    closeDialog($('premiumDialog'));
    closeDialog($('updateDialog'));
});

/* ---------- helpers ---------- */
function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function pad(n, len) { return String(n).padStart(len || 2, '0'); }

function todayString() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function fmtDate(str) {
    if (!str) return '-';
    const d = new Date(str + 'T00:00:00');
    return isNaN(d) ? str : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
}

function round2(n) { return Math.round(n * 100) / 100; }

function naira(n) {
    const v = Number(n);
    const whole = Number.isInteger(v);
    return '₦' + v.toLocaleString('en-NG', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
}

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

let toastTimer = null;
function toast(message) {
    const t = $('toast');
    t.textContent = message;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

const PREFIX = { invoice: 'INV-', receipt: 'RCT-' };

function nextNumber(type) {
    const c = load(KEYS.counters, { invoice: 0, receipt: 0 });
    return PREFIX[type] + pad((c[type] || 0) + 1, 4);
}

function bumpCounter(type, number) {
    const m = String(number).match(/(\d+)\s*$/);
    if (!m) return;
    const c = load(KEYS.counters, { invoice: 0, receipt: 0 });
    c[type] = Math.max(c[type] || 0, parseInt(m[1], 10));
    save(KEYS.counters, c);
}

/* ---------- document state ---------- */
function blankDoc(type) {
    const biz = load(KEYS.biz, {});
    return {
        id: null,
        type: type,
        number: nextNumber(type),
        date: todayString(),
        due: '',
        method: 'Bank transfer',
        theme: 'forest',
        layout: 'studio',
        client: { name: '', address: '', phone: '', email: '' },
        items: [{ id: uid(), desc: '', qty: 1, price: 0 }],
        discount: 0,
        vatOn: false,
        vatRate: 7.5,
        paid: '',
        notes: 'Thank you for your business.',
        footer: '',
        biz: Object.assign(
            { name: '', address: '', phone: '', email: '', logo: '', bankName: '', accName: '', accNumber: '' },
            biz
        )
    };
}

let doc = blankDoc('invoice');
const calendarViews = {
    docDate: { year: 0, month: 0 },
    docDue: { year: 0, month: 0 }
};

/* ---------- calculations ---------- */
function totals(source = doc) {
    const items = Array.isArray(source.items) ? source.items : [];
    const subtotal = round2(items.reduce((s, i) => s + (Number(i.qty) || 0) * (Number(i.price) || 0), 0));
    const discount = Math.min(Math.max(Number(source.discount) || 0, 0), subtotal);
    const taxable = round2(subtotal - discount);
    const vat = source.vatOn ? round2(taxable * (Number(source.vatRate) || 0) / 100) : 0;
    const total = round2(taxable + vat);

    let paid;
    if (source.paid === '' || source.paid === null) paid = source.type === 'receipt' ? total : 0;
    else paid = Math.max(Number(source.paid) || 0, 0);

    return { subtotal, discount, vat, total, paid, balance: round2(total - paid) };
}

/* ---------- form <-> state ---------- */
function fillForm() {
    doc.client = Object.assign({ name: '', address: '', phone: '', email: '' }, doc.client || {});
    if (!['forest', 'ocean', 'terracotta', 'plum', 'midnight', 'sage', 'berry', 'slate', 'custom'].includes(doc.theme)) doc.theme = 'forest';
    if (!['studio', 'banner', 'minimal', 'editorial', 'compact', 'ledger', 'split', 'framed', 'formal'].includes(doc.layout)) doc.layout = 'studio';
    if (!/^#[0-9a-f]{6}$/i.test(doc.customColor || '')) doc.customColor = '#183d33';
    $('docType').value = doc.type;
    $('docNumber').value = doc.number;
    $('docDate').value = doc.date;
    $('docDue').value = doc.due;
    syncDatePicker('docDate');
    syncDatePicker('docDue');
    $('payMethod').value = doc.method;

    $('bizName').value = doc.biz.name;
    $('bizAddress').value = doc.biz.address;
    $('bizPhone').value = doc.biz.phone;
    $('bizEmail').value = doc.biz.email;
    $('removeLogoBtn').hidden = !doc.biz.logo;

    $('clientName').value = doc.client.name;
    $('clientAddress').value = doc.client.address;
    $('clientPhone').value = doc.client.phone;
    $('clientEmail').value = doc.client.email || '';

    $('discount').value = doc.discount;
    $('amountPaid').value = doc.paid;
    $('vatOn').checked = doc.vatOn;
    $('vatRate').value = doc.vatRate;

    $('bankName').value = doc.biz.bankName;
    $('accName').value = doc.biz.accName;
    $('accNumber').value = doc.biz.accNumber;
    $('notes').value = doc.notes;
    $('footerText').value = doc.footer || '';
    $('customThemeColor').value = doc.customColor;
    $('customThemeHex').value = doc.customColor;
    $('customThemeSwatch').style.backgroundColor = doc.customColor;
    document.querySelectorAll('input[name="docTheme"]').forEach((input) => {
        input.checked = input.value === doc.theme;
        input.closest('.theme-choice').classList.toggle('is-selected', input.checked);
    });
    document.querySelectorAll('input[name="docLayout"]').forEach((input) => {
        input.checked = input.value === doc.layout;
        input.closest('.layout-choice').classList.toggle('is-selected', input.checked);
    });

    renderItems();
    updateVisibility();
}

function readForm() {
    doc.type = $('docType').value;
    doc.theme = document.querySelector('input[name="docTheme"]:checked').value;
    doc.layout = document.querySelector('input[name="docLayout"]:checked').value;
    doc.customColor = $('customThemeColor').value;
    document.querySelectorAll('.theme-choice').forEach((choice) => {
        choice.classList.toggle('is-selected', choice.querySelector('input').checked);
    });
    document.querySelectorAll('.layout-choice').forEach((choice) => {
        choice.classList.toggle('is-selected', choice.querySelector('input').checked);
    });
    doc.number = $('docNumber').value.trim();
    doc.date = $('docDate').value;
    doc.due = $('docDue').value;
    doc.method = $('payMethod').value;

    doc.biz.name = $('bizName').value.trim();
    doc.biz.address = $('bizAddress').value.trim();
    doc.biz.phone = $('bizPhone').value.trim();
    doc.biz.email = $('bizEmail').value.trim();
    doc.biz.bankName = $('bankName').value.trim();
    doc.biz.accName = $('accName').value.trim();
    doc.biz.accNumber = $('accNumber').value.trim();

    doc.client.name = $('clientName').value.trim();
    doc.client.address = $('clientAddress').value.trim();
    doc.client.phone = $('clientPhone').value.trim();
    doc.client.email = $('clientEmail').value.trim();

    doc.items = Array.from(document.querySelectorAll('.item-row')).map((row) => ({
        id: row.dataset.id,
        desc: row.querySelector('.i-desc').value,
        qty: Number(row.querySelector('.i-qty').value) || 0,
        price: Number(row.querySelector('.i-price').value) || 0
    }));

    doc.discount = $('discount').value;
    doc.paid = $('amountPaid').value;
    doc.vatOn = $('vatOn').checked;
    doc.vatRate = $('vatRate').value;
    doc.notes = $('notes').value.trim();
    doc.footer = $('footerText').value.trim();

    // update line amounts shown in the form
    document.querySelectorAll('.item-row').forEach((row, i) => {
        row.querySelector('.i-amount').textContent = naira(round2(doc.items[i].qty * doc.items[i].price));
    });

    save(KEYS.biz, doc.biz);
}

function updateVisibility() {
    const isReceipt = doc.type === 'receipt';
    $('dueRow').hidden = isReceipt;
    $('methodRow').hidden = !isReceipt;
    $('clientTitleText').textContent = isReceipt ? 'Received from' : 'Bill to';
    $('vatRow').hidden = !doc.vatOn;
    $('paidHint').textContent = isReceipt
        ? 'Leave empty to mark the full total as paid.'
        : 'Leave empty if nothing has been paid yet.';
}

function dateToIso(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dateFromIso(value) {
    return value ? new Date(value + 'T00:00:00') : new Date();
}

function syncDatePicker(fieldId) {
    const value = $(fieldId).value;
    const date = dateFromIso(value);
    $(`${fieldId}Display`).textContent = value ? fmtDate(value) : 'Choose a date';
    calendarViews[fieldId].year = date.getFullYear();
    calendarViews[fieldId].month = date.getMonth();
}

function renderCalendar(fieldId) {
    const view = calendarViews[fieldId];
    const input = $(fieldId);
    const monthStart = new Date(view.year, view.month, 1);
    const startDay = monthStart.getDay();
    const today = todayString();
    const monthName = monthStart.toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
    $(`${fieldId}Month`).textContent = monthName;

    const days = $(`${fieldId}Days`);
    days.setAttribute('aria-label', monthName);
    days.textContent = '';
    for (let index = 0; index < 42; index += 1) {
        const date = new Date(view.year, view.month, index - startDay + 1);
        const iso = dateToIso(date);
        const day = el('button', 'calendar-day', String(date.getDate()));
        day.type = 'button';
        day.dataset.date = iso;
        day.setAttribute('role', 'gridcell');
        day.setAttribute('aria-label', date.toLocaleDateString('en-GB', {
            weekday: 'long',
            day: 'numeric',
            month: 'long',
            year: 'numeric'
        }));
        day.setAttribute('aria-pressed', String(iso === input.value));
        if (date.getMonth() !== view.month) day.classList.add('outside-month');
        if (iso === today) {
            day.classList.add('is-today');
            day.setAttribute('aria-current', 'date');
        }
        if (iso === input.value) day.classList.add('is-selected');
        day.tabIndex = iso === (input.value || today) ? 0 : -1;
        day.addEventListener('click', () => setCalendarValue(fieldId, iso));
        day.addEventListener('keydown', (event) => moveCalendarFocus(fieldId, date, event));
        days.appendChild(day);
    }
}

function moveCalendarFocus(fieldId, date, event) {
    let nextDate = new Date(date.getTime());
    const moves = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
    if (moves[event.key] !== undefined) {
        nextDate.setDate(nextDate.getDate() + moves[event.key]);
    } else if (event.key === 'Home') {
        nextDate.setDate(nextDate.getDate() - nextDate.getDay());
    } else if (event.key === 'End') {
        nextDate.setDate(nextDate.getDate() + (6 - nextDate.getDay()));
    } else if (event.key === 'PageUp' || event.key === 'PageDown') {
        const monthShift = event.key === 'PageUp' ? -1 : 1;
        const targetMonth = new Date(date.getFullYear(), date.getMonth() + monthShift, 1);
        const lastDay = new Date(targetMonth.getFullYear(), targetMonth.getMonth() + 1, 0).getDate();
        nextDate = new Date(targetMonth.getFullYear(), targetMonth.getMonth(), Math.min(date.getDate(), lastDay));
    } else {
        return;
    }

    event.preventDefault();
    calendarViews[fieldId].year = nextDate.getFullYear();
    calendarViews[fieldId].month = nextDate.getMonth();
    renderCalendar(fieldId);
    $(`${fieldId}Days`).querySelector(`[data-date="${dateToIso(nextDate)}"]`).focus();
}

function setCalendarValue(fieldId, value) {
    $(fieldId).value = value;
    syncDatePicker(fieldId);
    closeDateCalendars();
    $(fieldId).dispatchEvent(new Event('input', { bubbles: true }));
    $(`${fieldId}Trigger`).focus();
}

function closeDateCalendars(returnFocus) {
    ['docDate', 'docDue'].forEach((fieldId) => {
        $(`${fieldId}Calendar`).hidden = true;
        $(`${fieldId}Calendar`).classList.remove('opens-up');
        $(`${fieldId}Calendar`).style.maxHeight = '';
        $(`${fieldId}Trigger`).setAttribute('aria-expanded', 'false');
    });
    if (returnFocus) returnFocus.focus();
}

function openDateCalendar(fieldId) {
    const panel = $(`${fieldId}Calendar`);
    if (!panel.hidden) {
        closeDateCalendars();
        return;
    }

    closeDateCalendars();
    syncDatePicker(fieldId);
    renderCalendar(fieldId);
    panel.hidden = false;
    $(`${fieldId}Trigger`).setAttribute('aria-expanded', 'true');
    const panelBounds = panel.getBoundingClientRect();
    const triggerBounds = $(`${fieldId}Trigger`).getBoundingClientRect();
    const spaceBelow = Math.max(0, window.innerHeight - panelBounds.top - 12);
    const spaceAbove = Math.max(0, triggerBounds.top - 12);
    if (panelBounds.height > spaceBelow) {
        if (spaceAbove > spaceBelow) panel.classList.add('opens-up');
        panel.style.maxHeight = `${Math.max(120, Math.max(spaceAbove, spaceBelow))}px`;
    }
    const initialDay = $(`${fieldId}Days`).querySelector('.is-selected') ||
        $(`${fieldId}Days`).querySelector('.is-today') ||
        $(`${fieldId}Days`).querySelector(':not(.outside-month)');
    if (initialDay) initialDay.focus();
}

function shiftCalendarMonth(fieldId, amount, buttonId) {
    const view = calendarViews[fieldId];
    const nextMonth = new Date(view.year, view.month + amount, 1);
    view.year = nextMonth.getFullYear();
    view.month = nextMonth.getMonth();
    renderCalendar(fieldId);
    $(buttonId).focus();
}

['docDate', 'docDue'].forEach((fieldId) => {
    $(`${fieldId}Trigger`).addEventListener('click', () => openDateCalendar(fieldId));
    $(`${fieldId}Previous`).addEventListener('click', () => shiftCalendarMonth(fieldId, -1, `${fieldId}Previous`));
    $(`${fieldId}Next`).addEventListener('click', () => shiftCalendarMonth(fieldId, 1, `${fieldId}Next`));
    $(`${fieldId}Today`).addEventListener('click', () => setCalendarValue(fieldId, todayString()));
    $(`${fieldId}Clear`).addEventListener('click', () => setCalendarValue(fieldId, ''));
});

document.addEventListener('click', (event) => {
    if (!event.target.closest('.date-picker')) closeDateCalendars();
});
document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openCalendar = document.querySelector('.calendar-popover:not([hidden])');
    if (!openCalendar) return;
    const fieldId = openCalendar.id === 'docDateCalendar' ? 'docDate' : 'docDue';
    closeDateCalendars($(`${fieldId}Trigger`));
});

/* ---------- items ---------- */
function renderItems() {
    const box = $('itemsBox');
    box.textContent = '';
    if (doc.items.length === 0) doc.items.push({ id: uid(), desc: '', qty: 1, price: 0 });

    doc.items.forEach((item) => {
        const row = el('div', 'item-row');
        row.dataset.id = item.id;

        const desc = el('input', 'i-desc');
        desc.type = 'text';
        desc.placeholder = 'Item or service';
        desc.value = item.desc;
        desc.setAttribute('aria-label', 'Description');

        const qty = el('input', 'i-qty');
        qty.type = 'number';
        qty.min = '0';
        qty.step = 'any';
        qty.value = item.qty;
        qty.inputMode = 'decimal';

        const price = el('input', 'i-price');
        price.type = 'number';
        price.min = '0';
        price.step = 'any';
        price.value = item.price;
        price.placeholder = 'Price';
        price.inputMode = 'decimal';

        const amount = el('span', 'i-amount', naira(round2(item.qty * item.price)));

        const del = el('button', 'small danger i-remove', 'Remove');
        del.type = 'button';
        del.setAttribute('aria-label', 'Remove this item');

        // small visible captions above each field (labels also name the inputs for screen readers)
        const qtyBox = el('label', 'mini');
        qtyBox.append(el('span', 'cap', 'Qty'), qty);
        const priceBox = el('label', 'mini');
        priceBox.append(el('span', 'cap', 'Unit price (₦)'), price);
        const amountBox = el('div', 'mini');
        amountBox.append(el('span', 'cap', 'Amount'), amount);

        row.append(desc, del, qtyBox, priceBox, amountBox);
        box.appendChild(row);
    });
}

$('addItemBtn').addEventListener('click', function () {
    readForm();
    doc.items.push({ id: uid(), desc: '', qty: 1, price: 0 });
    renderItems();
    renderPreview();
    const rows = document.querySelectorAll('.item-row');
    rows[rows.length - 1].querySelector('.i-desc').focus();
});

$('itemsBox').addEventListener('click', function (e) {
    if (!e.target.classList.contains('i-remove')) return;
    readForm();
    const id = e.target.closest('.item-row').dataset.id;
    doc.items = doc.items.filter((i) => i.id !== id);
    renderItems();
    renderPreview();
});

/* ---------- events ---------- */
// select the whole number when a field is tapped, so typing replaces the default 0 / 1
$('formArea').addEventListener('focusin', function (e) {
    const t = e.target;
    if (t.tagName === 'INPUT' && t.type === 'number') setTimeout(() => t.select(), 0);
});

$('formArea').addEventListener('input', function (e) {
    if (e.target.id === 'bizLogo') return;
    if (['clientName', 'clientAddress', 'clientPhone', 'clientEmail'].includes(e.target.id)) $('clientPreset').value = '';
    readForm();
    updateVisibility();
    renderPreview();
});

function updateCustomColorControls(color) {
    $('customThemeColor').value = color;
    $('customThemeHex').value = color;
    $('customThemeSwatch').style.backgroundColor = color;
    document.querySelector('input[name="docTheme"][value="custom"]').checked = true;
    $('customThemeError').hidden = true;
}

$('customThemeColor').addEventListener('input', function () {
    updateCustomColorControls(this.value);
});

$('applyCustomTheme').addEventListener('click', function () {
    const match = $('customThemeHex').value.trim().match(/^#?([0-9a-f]{6})$/i);
    if (!match) {
        $('customThemeError').hidden = false;
        return;
    }

    updateCustomColorControls('#' + match[1]);
    readForm();
    renderPreview();
});

$('docType').addEventListener('change', function () {
    // give a fresh number of the new type if this document is not saved yet
    if (!doc.id) {
        doc.number = nextNumber($('docType').value);
        $('docNumber').value = doc.number;
    }
    readForm();
    updateVisibility();
    renderPreview();
});

// logo upload (resized to keep storage small)
$('bizLogo').addEventListener('change', function () {
    const file = this.files[0];
    if (!file) return;
    if (!file.type.startsWith('image/')) {
        alert('Please choose an image file.');
        return;
    }
    const reader = new FileReader();
    reader.onload = function () {
        const img = new Image();
        img.onload = function () {
            const max = 240;
            const scale = Math.min(1, max / Math.max(img.width, img.height));
            const canvas = document.createElement('canvas');
            canvas.width = Math.round(img.width * scale);
            canvas.height = Math.round(img.height * scale);
            canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
            readForm();
            doc.biz.logo = canvas.toDataURL('image/png');
            save(KEYS.biz, doc.biz);
            $('removeLogoBtn').hidden = false;
            renderPreview();
        };
        img.onerror = function () { alert('That image could not be read.'); };
        img.src = reader.result;
    };
    reader.readAsDataURL(file);
});

$('removeLogoBtn').addEventListener('click', function () {
    doc.biz.logo = '';
    $('bizLogo').value = '';
    this.hidden = true;
    save(KEYS.biz, doc.biz);
    renderPreview();
});

/* ---------- preview ---------- */
function metaLine(label, value) {
    const p = el('p', 'meta-line');
    p.append(el('span', 'meta-label', label + ': '), el('strong', '', value));
    return p;
}

function totalRow(label, value, cls) {
    const row = el('div', 'tot-row' + (cls ? ' ' + cls : ''));
    row.append(el('span', '', label), el('strong', '', value));
    return row;
}

function mixHex(color, other, amount) {
    const colorChannels = color.slice(1).match(/.{2}/g).map((part) => parseInt(part, 16));
    const otherChannels = other.slice(1).match(/.{2}/g).map((part) => parseInt(part, 16));
    return '#' + colorChannels.map((channel, i) =>
        Math.round(channel + (otherChannels[i] - channel) * amount).toString(16).padStart(2, '0')
    ).join('');
}

function luminance(hex) {
    const channels = hex.slice(1).match(/.{2}/g).map((part) => parseInt(part, 16) / 255);
    const linear = channels.map((channel) =>
        channel <= 0.04045 ? channel / 12.92 : Math.pow((channel + 0.055) / 1.055, 2.4)
    );
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

function readableOnWhite(hex) {
    let color = hex;
    for (let amount = 0.05; 1.05 / (luminance(color) + 0.05) < 4.5 && amount <= 0.8; amount += 0.05) {
        color = mixHex(hex, '#000000', amount);
    }
    return color;
}

function renderPreview() {
    const t = totals();
    const isReceipt = doc.type === 'receipt';
    const p = $('preview');
    const palette = doc.theme || 'forest';
    p.dataset.palette = palette;
    p.dataset.layout = doc.layout || 'studio';
    ['--green', '--green-dark', '--green-soft', '--gold', '--gold-soft', '--paper-line'].forEach((name) => {
        p.style.removeProperty(name);
    });
    if (palette === 'custom') {
        const color = /^#[0-9a-f]{6}$/i.test(doc.customColor || '') ? doc.customColor : '#183d33';
        const [red, green, blue] = color.slice(1).match(/.{2}/g).map((part) => parseInt(part, 16));
        p.style.setProperty('--green', readableOnWhite(color));
        p.style.setProperty('--green-dark', mixHex(color, '#000000', 0.24));
        p.style.setProperty('--green-soft', mixHex(color, '#ffffff', 0.92));
        p.style.setProperty('--gold', luminance(color) > 0.35 ? mixHex(color, '#000000', 0.28) : mixHex(color, '#ffffff', 0.22));
        p.style.setProperty('--gold-soft', mixHex(color, '#ffffff', 0.90));
        p.style.setProperty('--paper-line', `rgba(${red}, ${green}, ${blue}, .025)`);
    }
    p.textContent = '';

    /* header */
    const head = el('div', 'p-head');

    const left = el('div', 'p-biz');
    if (doc.biz.logo) {
        const img = el('img', 'p-logo');
        img.src = doc.biz.logo;
        img.alt = 'Business logo';
        left.appendChild(img);
    }
    left.appendChild(el('h2', '', doc.biz.name || 'Your business name'));
    if (doc.biz.address) left.appendChild(el('p', 'pre', doc.biz.address));
    const contact = [doc.biz.phone, doc.biz.email].filter(Boolean).join(' • ');
    if (contact) left.appendChild(el('p', '', contact));

    const right = el('div', 'p-meta');
    right.appendChild(el('h1', '', isReceipt ? 'RECEIPT' : 'INVOICE'));
    right.appendChild(metaLine('No.', doc.number || '-'));
    right.appendChild(metaLine('Date', fmtDate(doc.date)));
    if (!isReceipt && doc.due) right.appendChild(metaLine('Due', fmtDate(doc.due)));
    if (isReceipt) right.appendChild(metaLine('Method', doc.method));

    head.append(left, right);
    p.appendChild(head);

    /* client */
    const client = el('div', 'p-client');
    client.appendChild(el('h3', '', isReceipt ? 'Received from' : 'Bill to'));
    client.appendChild(el('p', 'strong', doc.client.name || 'Customer name'));
    if (doc.client.address) client.appendChild(el('p', 'pre', doc.client.address));
    if (doc.client.phone) client.appendChild(el('p', '', doc.client.phone));
    if (doc.client.email) client.appendChild(el('p', '', doc.client.email));
    p.appendChild(client);

    /* items table */
    const wrap = el('div', 'table-wrap');
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    ['#', 'Description', 'Qty', 'Unit price', 'Amount'].forEach((h, i) => {
        const th = el('th', i >= 2 ? 'num' : '', h);
        hr.appendChild(th);
    });
    thead.appendChild(hr);
    table.appendChild(thead);

    const tbody = el('tbody');
    const shown = doc.items.filter((i) => i.desc.trim() !== '' || i.qty * i.price > 0);
    if (shown.length === 0) {
        const tr = el('tr');
        const td = el('td', 'muted center', 'No items yet');
        td.colSpan = 5;
        tr.appendChild(td);
        tbody.appendChild(tr);
    }
    shown.forEach((item, idx) => {
        const tr = el('tr');
        tr.appendChild(el('td', '', String(idx + 1)));
        tr.appendChild(el('td', 'pre', item.desc));
        tr.appendChild(el('td', 'num', String(item.qty)));
        tr.appendChild(el('td', 'num', naira(item.price)));
        tr.appendChild(el('td', 'num', naira(round2(item.qty * item.price))));
        tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    wrap.appendChild(table);
    p.appendChild(wrap);

    /* totals */
    const tots = el('div', 'p-totals');
    tots.appendChild(totalRow('Subtotal', naira(t.subtotal)));
    if (t.discount > 0) tots.appendChild(totalRow('Discount', '-' + naira(t.discount)));
    if (doc.vatOn) tots.appendChild(totalRow(`VAT (${Number(doc.vatRate) || 0}%)`, naira(t.vat)));
    tots.appendChild(totalRow('Total', naira(t.total), 'grand'));
    if (t.paid > 0) tots.appendChild(totalRow('Amount paid', naira(t.paid)));
    if (!isReceipt || t.balance > 0) {
        tots.appendChild(totalRow(isReceipt ? 'Balance remaining' : 'Balance due', naira(Math.max(t.balance, 0)), 'balance'));
    }
    p.appendChild(tots);

    /* status stamp */
    let stamp = '';
    if (t.total > 0 && t.balance <= 0) stamp = isReceipt ? 'PAID IN FULL' : 'PAID';
    else if (isReceipt && t.paid > 0) stamp = 'PART PAYMENT';
    if (stamp) p.appendChild(el('div', 'stamp', stamp));

    /* payment details */
    const hasBank = doc.biz.bankName || doc.biz.accName || doc.biz.accNumber;
    if (!isReceipt && hasBank) {
        const pay = el('div', 'p-pay');
        pay.appendChild(el('h3', '', 'Payment details'));
        if (doc.biz.bankName) pay.appendChild(el('p', '', 'Bank: ' + doc.biz.bankName));
        if (doc.biz.accName) pay.appendChild(el('p', '', 'Account name: ' + doc.biz.accName));
        if (doc.biz.accNumber) pay.appendChild(el('p', '', 'Account number: ' + doc.biz.accNumber));
        p.appendChild(pay);
    }

    /* notes */
    if (doc.notes) {
        const notes = el('div', 'p-notes');
        notes.appendChild(el('h3', '', 'Notes'));
        notes.appendChild(el('p', 'pre', doc.notes));
        p.appendChild(notes);
    }

    if (doc.footer) {
        const footer = el('footer', 'p-footer');
        footer.appendChild(el('p', 'pre', doc.footer));
        p.appendChild(footer);
    }
}

function showPreviewPage(event) {
    if ($('previewPage').hidden) {
        previewReturnFocus = event ? event.currentTarget : $('previewDocumentBtn');
    }
    readForm();
    renderPreview();
    $('previewPage').hidden = false;
    document.body.classList.add('preview-mode');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    $('backToEditBtn').focus();
}

function showEditorPage() {
    $('previewPage').hidden = true;
    document.body.classList.remove('preview-mode');
    window.scrollTo({ top: 0, behavior: 'smooth' });
    const target = previewReturnFocus && previewReturnFocus.isConnected
        ? previewReturnFocus
        : $('previewDocumentBtn');
    previewReturnFocus = null;
    target.focus();
}

document.querySelectorAll('.preview-document-btn').forEach((button) => {
    button.addEventListener('click', showPreviewPage);
});
$('backToEditBtn').addEventListener('click', showEditorPage);

/* ---------- print ---------- */
function printDocument() {
    readForm();
    renderPreview();
    if ($('previewPage').hidden) {
        previewReturnFocus = $('printBtn');
        $('previewPage').hidden = false;
    }
    document.body.classList.add('preview-mode');
    const oldTitle = document.title;
    document.title = `${doc.type}-${doc.number || 'document'}`;
    window.onafterprint = function () {
        document.title = oldTitle;
        window.onafterprint = null;
    };
    window.print();
}

$('printBtn').addEventListener('click', printDocument);
$('previewPrintBtn').addEventListener('click', printDocument);

/* ---------- saved documents ---------- */
function getDocs() { return load(KEYS.docs, []); }

function outstandingBalance(record) {
    return Math.max(totals(record).balance, 0);
}

function isOverdue(record) {
    return record.type === 'invoice' && Boolean(record.due) &&
        record.due < todayString() && outstandingBalance(record) > 0;
}

function setBackupMessage(message, isError) {
    const status = $('backupMessage');
    status.textContent = message;
    status.classList.toggle('error', Boolean(isError));
    status.hidden = !message;
}

function validateBackup(data) {
    if (!data || typeof data !== 'object' || data.format !== 'payjoint-backup' || data.version !== 1) {
        return 'This file is not a supported PayJoint backup.';
    }
    if (!data.business || typeof data.business !== 'object' || Array.isArray(data.business) || !Array.isArray(data.documents)) {
        return 'The backup is missing business or document data.';
    }
    const validBusiness =
        ['name', 'address', 'phone', 'email', 'bankName', 'accName', 'accNumber'].every((key) =>
            data.business[key] === undefined || typeof data.business[key] === 'string'
        ) &&
        (data.business.logo === undefined || data.business.logo === '' || /^data:image\/png;base64,/i.test(data.business.logo));
    if (!validBusiness) return 'The backup contains an invalid business profile.';
    if (!data.counters || typeof data.counters !== 'object' || Array.isArray(data.counters) ||
        !Number.isFinite(Number(data.counters.invoice)) || Number(data.counters.invoice) < 0 ||
        !Number.isFinite(Number(data.counters.receipt)) || Number(data.counters.receipt) < 0) {
        return 'The backup has invalid document counters.';
    }
    const validDocuments = data.documents.every((record) =>
        record &&
        typeof record === 'object' &&
        typeof record.id === 'string' &&
        (record.type === 'invoice' || record.type === 'receipt') &&
        typeof record.number === 'string' &&
        typeof record.date === 'string' &&
        record.client &&
        typeof record.client === 'object' &&
        !Array.isArray(record.client) &&
        record.biz &&
        typeof record.biz === 'object' &&
        !Array.isArray(record.biz) &&
        ['name', 'address', 'phone'].every((key) => record.client[key] === undefined || typeof record.client[key] === 'string') &&
        ['name', 'address', 'phone', 'email', 'bankName', 'accName', 'accNumber'].every((key) =>
            record.biz[key] === undefined || typeof record.biz[key] === 'string'
        ) &&
        (record.biz.logo === undefined || record.biz.logo === '' || /^data:image\/png;base64,/i.test(record.biz.logo)) &&
        (record.notes === undefined || typeof record.notes === 'string') &&
        (record.footer === undefined || typeof record.footer === 'string') &&
        Array.isArray(record.items) &&
        record.items.every((item) =>
            item &&
            typeof item === 'object' &&
            typeof item.id === 'string' &&
            typeof item.desc === 'string' &&
            Number.isFinite(Number(item.qty)) &&
            Number.isFinite(Number(item.price))
        )
    );
    return validDocuments ? '' : 'The backup contains an invalid document.';
}

$('exportBackupBtn').addEventListener('click', function () {
    const backup = {
        format: 'payjoint-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        business: load(KEYS.biz, {}),
        documents: getDocs(),
        counters: load(KEYS.counters, { invoice: 0, receipt: 0 })
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = el('a');
    link.href = url;
    link.download = `payjoint-backup-${todayString()}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Backup downloaded');
});

$('importBackupBtn').addEventListener('click', function () {
    setBackupMessage('', false);
    $('backupFile').click();
});

$('backupFile').addEventListener('change', function () {
    const file = this.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onerror = function () {
        setBackupMessage('Could not read that backup file.', true);
        $('backupFile').value = '';
    };
    reader.onload = function () {
        let data;
        try {
            data = JSON.parse(reader.result);
        } catch (error) {
            setBackupMessage('That file is not valid JSON.', true);
            $('backupFile').value = '';
            return;
        }

        const validationError = validateBackup(data);
        if (validationError) {
            setBackupMessage(validationError, true);
            $('backupFile').value = '';
            return;
        }
        if (!confirm('Restore this backup? It will replace your saved business profile and documents, and discard the current unsaved draft.')) {
            setBackupMessage('Backup restore canceled.', false);
            $('backupFile').value = '';
            return;
        }

        const entries = [
            [KEYS.biz, data.business],
            [KEYS.docs, data.documents],
            [KEYS.counters, data.counters]
        ].map(([key, value]) => [key, JSON.stringify(value)]);
        const previous = entries.map(([key]) => [key, localStorage.getItem(key)]);

        try {
            entries.forEach(([key, value]) => localStorage.setItem(key, value));
        } catch (error) {
            let restored = true;
            try {
                previous.forEach(([key, value]) => {
                    if (value === null) localStorage.removeItem(key);
                    else localStorage.setItem(key, value);
                });
            } catch (restoreError) {
                restored = false;
            }
            setBackupMessage(
                restored
                    ? 'Restore failed. Your previous saved data was kept.'
                    : 'Restore failed and the browser could not fully restore previous data. Export any remaining data before continuing.',
                true
            );
            $('backupFile').value = '';
            return;
        }

        doc = blankDoc($('docType').value);
        fillForm();
        renderPreview();
        renderSaved();
        setBackupMessage('Backup restored successfully.', false);
        $('backupFile').value = '';
        toast('Backup restored');
    };
    reader.readAsText(file);
});

$('saveBtn').addEventListener('click', function () {
    readForm();
    if (!doc.number) {
        alert('Please give the document a number first.');
        return;
    }
    const docs = getDocs();
    if (!doc.id) doc.id = uid();
    const t = totals();
    const record = JSON.parse(JSON.stringify(doc));
    record.savedTotal = t.total;
    record.savedAt = todayString();

    const i = docs.findIndex((d) => d.id === doc.id);
    if (i >= 0) docs[i] = record;
    else docs.push(record);

    const isUpdate = i >= 0;
    if (save(KEYS.docs, docs)) {
        bumpCounter(doc.type, doc.number);
        renderSaved();
        toast(isUpdate ? 'Changes saved' : 'Saved to history');
    }
});

$('clientPreset').addEventListener('change', function () {
    if (!this.value) return;
    const saved = getDocs().slice().reverse().find((record) =>
        record.client && String(record.client.name || '').trim().toLowerCase() === this.value
    );
    if (!saved) {
        renderCustomerPicker();
        toast('Saved customer could not be found');
        return;
    }

    doc.client = Object.assign({ name: '', address: '', phone: '', email: '' }, saved.client || {});
    $('clientName').value = doc.client.name;
    $('clientAddress').value = doc.client.address;
    $('clientPhone').value = doc.client.phone;
    $('clientEmail').value = doc.client.email || '';
    readForm();
    renderPreview();
    toast('Customer details added');
});

$('newBtn').addEventListener('click', function () {
    doc = blankDoc($('docType').value);
    fillForm();
    renderPreview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast('Started a new ' + doc.type);
});

function loadDoc(id) {
    const found = getDocs().find((d) => d.id === id);
    if (!found) return;
    doc = JSON.parse(JSON.stringify(found));
    fillForm();
    renderPreview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
}

function duplicateDoc(id) {
    const found = getDocs().find((record) => record.id === id);
    if (!found) {
        toast('Saved document could not be found');
        return;
    }

    doc = JSON.parse(JSON.stringify(found));
    doc.id = null;
    doc.number = nextNumber(doc.type);
    doc.date = todayString();
    doc.due = '';
    doc.paid = '';
    fillForm();
    renderPreview();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    toast('Copy ready to edit');
}

function deleteDoc(id) {
    if (!confirm('Delete this saved document?')) return;
    const docs = getDocs().filter((d) => d.id !== id);
    save(KEYS.docs, docs);
    if (doc.id === id) doc.id = null;
    renderSaved();
    toast('Deleted');
}

function draftPaymentReminder(id) {
    const record = getDocs().find((saved) => saved.id === id);
    if (!record || !isOverdue(record)) {
        toast('This invoice is no longer overdue.');
        return;
    }

    const client = record.client || {};
    const email = String(client.email || '').trim();
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        loadDoc(id);
        $('clientEmail').focus();
        toast(email ? 'Enter a valid customer email to prepare a reminder.' : 'Add the customer email to prepare a reminder.');
        return;
    }

    const subject = `Friendly reminder: Invoice ${record.number} is overdue`;
    const message = [
        `Hello ${client.name || 'there'},`,
        '',
        `This is a friendly reminder that Invoice ${record.number} for ${naira(outstandingBalance(record))} was due on ${fmtDate(record.due)}.`,
        '',
        'Please ignore this message if you have already paid.',
        '',
        `Thank you,`,
        record.biz && record.biz.name ? record.biz.name : 'PayJoint'
    ].join('\n');

    const recipient = encodeURIComponent(email).replace(/%40/gi, '@');
    window.location.href = `mailto:${recipient}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}`;
}

function renderCustomerPicker() {
    const picker = $('clientPreset');
    const customers = new Map();
    getDocs().slice().reverse().forEach((record) => {
        if (!record.client || !record.client.name) return;
        const key = record.client.name.trim().toLowerCase();
        if (key && !customers.has(key)) customers.set(key, record.client.name.trim());
    });

    picker.textContent = '';
    const placeholder = el('option', '', customers.size ? 'Choose a saved customer…' : 'No saved customers yet');
    placeholder.value = '';
    picker.appendChild(placeholder);
    customers.forEach((name, key) => {
        const option = el('option', '', name);
        option.value = key;
        picker.appendChild(option);
    });
    picker.disabled = customers.size === 0;
}

function renderSaved() {
    const list = $('savedList');
    list.textContent = '';
    renderCustomerPicker();
    const allDocs = getDocs().slice().reverse();
    const query = $('historySearch').value.trim().toLowerCase();
    const filter = $('historyFilter').value;
    const docs = allDocs.filter((record) => {
        const client = record.client || {};
        const searchable = [record.type, record.number, client.name, client.email].filter(Boolean).join(' ').toLowerCase();
        const matchesQuery = !query || searchable.includes(query);
        const matchesFilter = filter === 'all' || filter === 'overdue' || record.type === filter;
        const matchesOverdue = filter !== 'overdue' || isOverdue(record);
        return matchesQuery && matchesFilter && matchesOverdue;
    });

    renderDashboard(allDocs);
    $('noSaved').hidden = allDocs.length > 0;
    $('noResults').hidden = allDocs.length === 0 || docs.length > 0;
    $('historyCount').hidden = allDocs.length === 0;
    $('historyCount').textContent = allDocs.length
        ? `Showing ${docs.length} of ${allDocs.length} saved documents.`
        : '';

    docs.forEach((d) => {
        const li = el('li', 'saved');
        const info = el('div', 'info');
        const client = d.client || {};
        info.appendChild(el('strong', '', `${d.type === 'receipt' ? 'Receipt' : 'Invoice'} ${d.number}`));
        const savedTotal = Number(d.savedTotal);
        const amount = d.savedTotal !== null && d.savedTotal !== undefined && Number.isFinite(savedTotal)
            ? savedTotal
            : totals(d).total;
        info.appendChild(el('small', '', `${client.name || 'No customer'} • ${naira(amount)} • ${fmtDate(d.date)}`));
        if (isOverdue(d)) {
            info.appendChild(el('small', 'overdue-status', `Overdue • ${naira(outstandingBalance(d))} outstanding • due ${fmtDate(d.due)}`));
        }

        const btns = el('div', 'btns');
        const open = el('button', 'small ok', 'Open');
        open.type = 'button';
        open.addEventListener('click', () => loadDoc(d.id));
        const copy = el('button', 'small secondary', 'Copy');
        copy.type = 'button';
        copy.setAttribute('aria-label', 'Duplicate this document');
        copy.addEventListener('click', () => duplicateDoc(d.id));
        btns.append(open, copy);
        if (isOverdue(d)) {
            const reminder = el('button', 'small secondary', 'Draft reminder');
            reminder.type = 'button';
            reminder.title = 'Open an email draft to remind this customer';
            reminder.addEventListener('click', () => draftPaymentReminder(d.id));
            btns.appendChild(reminder);
        }
        const del = el('button', 'small danger', 'Delete');
        del.type = 'button';
        del.addEventListener('click', () => deleteDoc(d.id));
        btns.appendChild(del);

        li.append(info, btns);
        list.appendChild(li);
    });
}

function renderDashboard(docs) {
    const invoices = docs.filter((record) => record.type === 'invoice');
    const invoiceTotals = invoices.map((record) => totals(record));
    const invoiced = invoiceTotals.reduce((sum, result) => sum + result.total, 0);
    const paid = invoiceTotals.reduce((sum, result) => sum + result.paid, 0);
    const overdueInvoices = invoices.filter(isOverdue);
    const overdue = overdueInvoices.reduce((sum, record) => sum + outstandingBalance(record), 0);

    $('invoicedTotal').textContent = naira(invoiced);
    $('invoiceCount').textContent = `${invoices.length} ${invoices.length === 1 ? 'invoice' : 'invoices'}`;
    $('paidTotal').textContent = naira(paid);
    $('overdueTotal').textContent = naira(overdue);
    $('overdueCount').textContent = `${overdueInvoices.length} ${overdueInvoices.length === 1 ? 'overdue invoice' : 'overdue invoices'}`;
}

$('historySearch').addEventListener('input', renderSaved);
$('historyFilter').addEventListener('change', renderSaved);

/* ---------- start ---------- */
setAuthenticated(false);
fillForm();
renderPreview();
renderSaved();
initializeAuthentication();