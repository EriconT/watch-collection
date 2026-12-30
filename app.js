import {
    initializeApp, initializeAuth, indexedDBLocalPersistence, browserLocalPersistence, onAuthStateChanged,
    signInWithEmailAndPassword, sendPasswordResetEmail, signOut, connectAuthEmulator,
    initializeFirestore, persistentLocalCache, persistentMultipleTabManager, connectFirestoreEmulator,
    collection, doc, query, where, onSnapshot, updateDoc, deleteField, FieldPath,
    serverTimestamp, writeBatch, getDocFromServer, getDocFromCache
} from './vendor/firebase.js';
import { firebaseConfig } from './firebase-config.js';

// Each watch is one Firestore document in "watches". Its fields are the watch's details
// ("Brand", "Case Size", any custom field...). Names starting with "_" are internal.
const STANDARD_FIELDS = ['Brand', 'Model', 'Reference', 'Case Size', 'Lug-To-Lug', 'Movement', 'Purchase Date', 'ImageURL', 'Status', 'Sold Price', 'Sold Date', 'Notes'];
// Kept in the owner-only "watchCosts" collection, never in the public watch itself.
const PRIVATE_FIELDS = ['Purchase Price', 'Gift'];
const DATE_KEYS = ['PurchaseDate', 'Date', 'Date Acquired', 'Purchase Date', 'Acquired'];
const IGNORE_KEYS = ['Brand', 'Model', 'Reference', 'ImageURL', 'Notes', 'Status', 'status', 'Sold', 'sold', 'Sold Price', 'SoldPrice', 'Sale Price', 'SalePrice'];

const NO_IMAGE = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 400"><rect width="600" height="400" fill="#1e293b"/><text x="300" y="210" fill="#94a3b8" font-family="sans-serif" font-size="28" text-anchor="middle">No image</text></svg>');

const BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

// --- STATE ---
let auth = null;
let db = null;
let allWatches = [];      // everything not deleted
let deletedWatches = [];  // owner only
let isOwner = false;
let hasLoaded = false;
let currentTab = 'active'; // 'active' or 'sold'
let currentSort = 'date-desc';
let editId = null;
let editOriginal = {};
let quickSoldId = null;
let keptPhoto = '';       // form: the uploaded photo the watch already has, as "photo:ID"
let newPhoto = null;      // form: { id, full, thumb } chosen but not saved yet
let photoRun = 0;
let shownWatches = [];    // the gallery's current list, in order
let fromServer = false;   // whether the list has been confirmed by the server
let unsubscribe = null;
let unsubscribeCosts = null;
let costs = new Map();    // owner only: watch ID -> { price, gift }
let costsReady = false;
let costOriginal = { price: '', gift: false };
let authRun = 0;

// --- DOM ELEMENTS ---
const $ = (id) => document.getElementById(id);
const gallery = $('gallery');
const dashboard = $('dashboard');
const loadingIndicator = $('loading-indicator');
const searchInput = $('search-input');
const sortSelect = $('sort-select');
const statusBadge = $('status-badge');
const themeToggleBtn = $('theme-toggle');
const sunIcon = $('sun-icon');
const moonIcon = $('moon-icon');
const toastBanner = $('toast-banner');
const toastAction = $('toast-action');
const addModal = $('add-modal');
const addForm = $('add-form');
const submitBtn = $('submit-watch-btn');
const submitText = $('submit-text');
const submitSpinner = $('submit-spinner');
const formError = $('form-error');
const customFields = $('custom-fields');
const soldModal = $('sold-modal');
const quickSoldForm = $('quick-sold-form');
const quickSoldPrice = $('quick-sold-price');
const confirmQuickSoldBtn = $('confirm-quick-sold-btn');
const quickSoldSpinner = $('quick-sold-spinner');
const accountModal = $('account-modal');
const detailModal = $('detail-modal');
const signInMessage = $('sign-in-message');
const htmlElement = document.documentElement;

function showToast(msg, isError = false, action = null) {
    const color = isError ? 'red' : 'blue';
    toastBanner.className = {
        red: 'p-4 rounded-xl shadow-lg bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-300 flex items-center justify-between text-sm fade-in',
        blue: 'p-4 rounded-xl shadow-lg bg-blue-50 dark:bg-blue-950 border border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-300 flex items-center justify-between text-sm fade-in'
    }[color];
    $('toast-message').textContent = msg;
    toastAction.classList.toggle('hidden', !action);
    toastAction.textContent = action ? action.label : '';
    toastAction.onclick = action ? () => { toastBanner.classList.add('hidden'); action.run(); } : null;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toastBanner.classList.add('hidden'), action ? 10000 : 5000);
}

// --- THEME LOGIC ---
if (localStorage.getItem('theme') === 'dark' || (!('theme' in localStorage) && window.matchMedia('(prefers-color-scheme: dark)').matches)) {
    enableDarkMode();
} else {
    enableLightMode();
}

themeToggleBtn.addEventListener('click', () => {
    if (htmlElement.classList.contains('dark')) {
        enableLightMode(); localStorage.setItem('theme', 'light');
    } else {
        enableDarkMode(); localStorage.setItem('theme', 'dark');
    }
});
function enableDarkMode() { htmlElement.classList.add('dark'); moonIcon.classList.add('hidden'); sunIcon.classList.remove('hidden'); }
function enableLightMode() { htmlElement.classList.remove('dark'); sunIcon.classList.add('hidden'); moonIcon.classList.remove('hidden'); }

// --- HELPER FUNCTIONS ---

// Every value from the database goes through this before it is put into HTML.
function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function today() {
    const now = new Date();
    return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10); // local date, not UTC
}

function watchName(watch) {
    return `${watch?.Brand || ''} ${watch?.Model || ''}`.trim() || 'this watch';
}

// User-visible field names: standard ones first, then custom ones A-Z.
function fieldNames(watch) {
    const keys = Object.keys(watch).filter(key => !key.startsWith('_') && (key !== 'Sold Date' || isWatchSold(watch)));
    return [...STANDARD_FIELDS.filter(key => keys.includes(key)), ...keys.filter(key => !STANDARD_FIELDS.includes(key)).sort()];
}

function customFieldNames(watches) {
    return [...new Set(watches.flatMap(fieldNames))].filter(key => !STANDARD_FIELDS.includes(key)).sort();
}

function processImage(url) {
    const cleanUrl = String(url || '').trim();
    if (!/^https?:\/\//i.test(cleanUrl)) return null;
    if (cleanUrl.includes('drive.google.com')) {
        const idMatch = cleanUrl.match(/\/d\/([a-zA-Z0-9_-]+)/);
        if (idMatch && idMatch[1]) return `https://drive.google.com/thumbnail?id=${idMatch[1]}&sz=w1000`;
    }
    return cleanUrl;
}

function isWatchSold(watch) {
    if (!watch) return false;
    const status = String(watch.Status || watch.status || watch.Sold || '').trim().toLowerCase();
    return status === 'sold' || status === 'yes' || status === 'true';
}

function getSoldPrice(watch) {
    if (!watch) return '';
    const price = watch['Sold Price'] || watch.SoldPrice || watch['Sale Price'] || watch.SalePrice || '';
    return String(price).trim();
}

// Reads both 1,250.00 and 1.250,00: the last separator is the decimal point unless three digits follow it.
function parsePriceValue(priceStr) {
    let text = String(priceStr ?? '').replace(/[^0-9.,]/g, '');
    const decimal = text.match(/[.,](\d{1,2})$/);
    if (decimal) text = text.slice(0, -decimal[0].length).replace(/[.,]/g, '') + '.' + decimal[1];
    else text = text.replace(/[.,]/g, '');
    return parseFloat(text) || 0;
}

// Adds "$" to plain numbers. Anything typed with its own currency is shown as typed.
function formatCurrency(priceStr) {
    const trimmed = String(priceStr ?? '').trim();
    const num = parsePriceValue(trimmed);
    if (!/^[\d.,\s]+$/.test(trimmed) || num === 0) return trimmed;
    return '$' + num.toLocaleString('en-US');
}

function currencyOf(priceStr) {
    const symbol = String(priceStr).replace(/[\d.,\s]/g, '').toUpperCase();
    return { '': '$', USD: '$', US$: '$', EUR: '€', GBP: '£' }[symbol] || symbol;
}

function money(amount, currency) {
    const digits = Number.isInteger(amount) ? 0 : 2;
    return currency + Math.abs(amount).toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

const signed = (amount, currency) => (amount < 0 ? '−' : '+') + money(amount, currency);

// { amount, paid, currency }, or null unless the watch was bought and sold in the same currency.
// Gifts have no purchase price, so they are never counted as profit.
function getGain(watch) {
    const cost = costs.get(watch._id);
    const paid = parsePriceValue(cost?.price);
    const sold = parsePriceValue(getSoldPrice(watch));
    if (!isWatchSold(watch) || cost?.gift || !paid || !sold) return null;
    const currency = currencyOf(cost.price);
    if (currency !== currencyOf(getSoldPrice(watch))) return null;
    return { amount: Math.round((sold - paid) * 100) / 100, paid, currency };
}

// Owner only: one line under the statistics, about the watches in the current tab.
function renderCostSummary(watches) {
    const isSoldTab = currentTab === 'sold';
    const known = watches.map(w => ({ watch: w, cost: costs.get(w._id) })).filter(({ cost }) => cost);
    const gifts = known.filter(({ cost }) => cost.gift).length;
    const bought = known.filter(({ cost }) => !cost.gift && parsePriceValue(cost.price) > 0);
    const gains = watches.map(getGain).filter(Boolean);
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    // Currencies are never added together.
    const total = (items, format) => Object.entries(items.reduce((sums, [currency, amount]) => ({ ...sums, [currency]: (sums[currency] || 0) + amount }), {}))
        .map(([currency, amount]) => format(Math.round(amount * 100) / 100, currency)).join(', ');

    const parts = [];
    if (isSoldTab && gains.length) parts.push(`Gain/loss: ${total(gains.map(g => [g.currency, g.amount]), signed)} on ${count(gains.length, 'purchased watch', 'purchased watches')}`);
    if (!isSoldTab && bought.length) parts.push(`Spent: ${total(bought.map(({ cost }) => [currencyOf(cost.price), parsePriceValue(cost.price)]), money)} on ${count(bought.length, 'watch', 'watches')}`);
    if (gifts) parts.push(count(gifts, 'gift or inherited', 'gifts or inherited'));
    $('cost-summary').textContent = `🔒 ${parts.join(' · ')}`;
    $('cost-summary').classList.toggle('hidden', !isOwner || !parts.length);
}

function costText(watch) {
    const cost = costs.get(watch._id);
    if (!isOwner || !cost) return '';
    if (cost.gift) return '🔒 Gift or inherited';
    const gain = getGain(watch);
    return `🔒 Purchased for ${formatCurrency(cost.price)}` + (gain ? ` · ${gain.amount < 0 ? 'Loss' : 'Gain'}: ${money(gain.amount, gain.currency)} (${Math.abs(Math.round(gain.amount / gain.paid * 100))}%)` : '');
}

// Smart finder for Date
function getWatchDate(watch) {
    return watch.PurchaseDate || watch.Date || watch['Date Acquired'] || watch['Purchase Date'] || watch['Acquired'] || '';
}

// Smart finder for Size
function getWatchSize(watch) {
    const val = watch['Case Size'] || watch['CaseSize'] || watch['Size'] || watch['Diameter'] || '0';
    return parseFloat(val) || 0;
}

function getTimestamp(dateStr) {
    if (!dateStr) return 0;
    if (typeof dateStr === 'string' && dateStr.includes('-')) return new Date(dateStr).getTime();
    if (typeof dateStr === 'string' && dateStr.includes('/')) {
        const parts = dateStr.split('/');
        if (parts.length === 3) return new Date(`${parts[2]}-${parts[1]}-${parts[0]}`).getTime();
    }
    return new Date(dateStr).getTime();
}

function formatToISO(dateStr) {
    if (!dateStr) return '';
    if (typeof dateStr === 'string' && dateStr.includes('T')) {
        dateStr = dateStr.split('T')[0];
    }
    if (typeof dateStr === 'string' && dateStr.includes('-')) return dateStr;
    if (typeof dateStr === 'string' && dateStr.includes('/')) {
        const parts = dateStr.split('/');
        if(parts.length === 3) return `${parts[2]}-${parts[1]}-${parts[0]}`;
    }
    return dateStr;
}

// --- TAB SWITCHING ---
window.switchTab = switchTab;
function switchTab(tab) {
    currentTab = tab;

    const activeTabClass = 'flex items-center justify-center gap-1.5 px-3 py-2 md:py-1.5 rounded-lg bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 shadow-sm transition-all duration-200';
    const inactiveTabClass = 'flex items-center justify-center gap-1.5 px-3 py-2 md:py-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white transition-all duration-200';

    const activeBtns = document.querySelectorAll('.tab-active-btn');
    const soldBtns = document.querySelectorAll('.tab-sold-btn');

    if (currentTab === 'active') {
        activeBtns.forEach(btn => btn.className = 'tab-active-btn ' + activeTabClass);
        soldBtns.forEach(btn => btn.className = 'tab-sold-btn ' + inactiveTabClass);
        document.getElementById('no-results-text').textContent = 'No matching watches in active collection.';
    } else {
        soldBtns.forEach(btn => btn.className = 'tab-sold-btn ' + activeTabClass);
        activeBtns.forEach(btn => btn.className = 'tab-active-btn ' + inactiveTabClass);
        document.getElementById('no-results-text').textContent = 'No sold watches found.';
    }

    filterAndRender();
}

// --- SORT LOGIC ---
function sortCollection(watches, criteria) {
    return [...watches].sort((a, b) => {
        switch (criteria) {
            case 'date-desc':
                return getTimestamp(getWatchDate(b)) - getTimestamp(getWatchDate(a));
            case 'date-asc':
                return getTimestamp(getWatchDate(a)) - getTimestamp(getWatchDate(b));
            case 'brand-asc':
                return String(a.Brand || '').localeCompare(String(b.Brand || ''));
            case 'brand-desc':
                return String(b.Brand || '').localeCompare(String(a.Brand || ''));
            case 'size-asc':
                return getWatchSize(a) - getWatchSize(b);
            case 'size-desc':
                return getWatchSize(b) - getWatchSize(a);
            case 'price-desc':
                return parsePriceValue(getSoldPrice(b)) - parsePriceValue(getSoldPrice(a));
            case 'price-asc':
                return parsePriceValue(getSoldPrice(a)) - parsePriceValue(getSoldPrice(b));
            default:
                return 0;
        }
    });
}

// --- DATABASE ---

const watchesRef = () => collection(db, 'watches');
const watchRef = (id) => doc(db, 'watches', id);
const findWatch = (id) => [...allWatches, ...deletedWatches].find(w => w._id === id);

// Changes only the given fields. A blank value removes the field.
function changeArgs(changes) {
    const args = [new FieldPath('_updatedAt'), serverTimestamp()];
    Object.entries(changes).forEach(([key, value]) => args.push(new FieldPath(key), value === '' ? deleteField() : value));
    return args;
}

function updateWatch(id, changes) {
    return updateDoc(watchRef(id), ...changeArgs(changes));
}

const costRef = (id) => doc(db, 'watchCosts', id);

// --- UPLOADED PHOTOS ---
// Stored in "photos" as two shrunken JPEGs: ID for the details page and ID_thumb for the cards.
// The watch's ImageURL is then "photo:ID". A photo is never changed, only replaced by a new one.
const MAX_PHOTO_CHARS = 900000; // a Firestore document holds at most 1 MiB
const photoRef = (id) => doc(db, 'photos', id);
const photoId = (imageUrl) => String(imageUrl || '').match(/^photo:([\w-]+)$/)?.[1] || null;
const photoData = new Map();

async function loadPhoto(id) {
    if (photoData.has(id)) return photoData.get(id);
    const snap = await getDocFromCache(photoRef(id)).catch(() => getDocFromServer(photoRef(id)));
    const data = String(snap.data()?.data || '');
    if (!data.startsWith('data:image/jpeg;base64,')) throw new Error('Photo not found');
    photoData.set(id, data);
    return data;
}

// Card photos load when they are about to be seen.
const photoObserver = new IntersectionObserver(entries => entries.forEach(({ isIntersecting, target }) => {
    if (!isIntersecting) return;
    photoObserver.unobserve(target);
    loadPhoto(target.dataset.photo).catch(() => NO_IMAGE).then(src => { target.src = src; });
}), { rootMargin: '400px' });

async function shrinkPhoto(file) {
    const url = URL.createObjectURL(file);
    try {
        const img = new Image();
        img.src = url;
        await img.decode();
        // Redrawing also drops hidden details such as the location where the photo was taken.
        const draw = (maxSide, quality) => {
            const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
            canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#fff'; // transparent images would turn black in a JPEG
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            return canvas.toDataURL('image/jpeg', quality);
        };
        let full = '';
        for (const [side, quality] of [[1800, 0.85], [1800, 0.7], [1400, 0.7], [1000, 0.6]]) {
            full = draw(side, quality);
            if (full.length <= MAX_PHOTO_CHARS) break;
        }
        return { full, thumb: draw(800, 0.75) };
    } finally {
        URL.revokeObjectURL(url);
    }
}

function deletePhoto(batch, imageUrl) {
    const id = photoId(imageUrl);
    if (!id) return;
    batch.delete(photoRef(id));
    batch.delete(photoRef(`${id}_thumb`));
}

function putCost(batch, id, cost) {
    if (cost.price || cost.gift) batch.set(costRef(id), { ...cost, _updatedAt: serverTimestamp() });
    else batch.delete(costRef(id));
}

// Reports success only once the server has accepted the change. While offline, Firestore keeps
// the change on this device and sends it later, so say exactly that instead of waiting forever.
async function confirmSave(write, message, action, patience = 6000) {
    const wait = navigator.onLine ? patience : 300;
    const result = await Promise.race([write.then(() => 'saved'), new Promise(done => setTimeout(done, wait, 'pending'))]);
    if (result === 'saved') {
        showToast(`✓ ${message}`, false, action);
    } else {
        showToast('Saved on this device. It will sync when the connection returns.', false, action);
        write.catch(err => showToast(`A change was rejected and undone: ${describeError(err)}`, true));
    }
}

function describeError(err) {
    console.error(err);
    return {
        'permission-denied': 'this account is not allowed to do that.',
        'not-found': 'that watch no longer exists.',
        'unavailable': 'the database cannot be reached.',
        'resource-exhausted': "today's free Firebase quota is used up."
    }[err.code] || err.message;
}

function setStatus(text, color) {
    statusBadge.textContent = text;
    // Phones have little room, so there it shows only when something is wrong.
    const needsAttention = color === 'amber' || color === 'red';
    statusBadge.className = (needsAttention ? 'block' : 'hidden md:block') + ' px-3 py-1 rounded-full text-xs font-medium mr-1 ' + {
        blue: 'bg-blue-50 dark:bg-slate-800 text-blue-600 dark:text-blue-400 animate-pulse',
        green: 'bg-green-50 text-green-600 dark:bg-green-900/30 dark:text-green-400',
        amber: 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400',
        red: 'bg-red-50 text-red-600 dark:bg-red-900/30 dark:text-red-400'
    }[color];
}

function subscribe() {
    unsubscribe?.();
    hasLoaded = false;
    fromServer = false;
    // The rules let visitors read only watches that are not deleted, so their query must say so.
    const source = isOwner ? watchesRef() : query(watchesRef(), where('_deletedAt', '==', null));
    unsubscribe = onSnapshot(source, { includeMetadataChanges: true }, snap => {
        const { fromCache, hasPendingWrites } = snap.metadata;
        if (snap.empty && fromCache) {
            if (!hasLoaded) showError('You appear to be offline, and no copy is saved on this device yet.');
            return;
        }
        if (fromCache) setStatus(navigator.onLine ? 'Syncing...' : 'Offline', navigator.onLine ? 'blue' : 'amber');
        else if (hasPendingWrites) setStatus('Saving...', 'blue');
        else setStatus('Live', 'green');

        fromServer = !fromCache;
        if (hasLoaded && snap.docChanges().length === 0) return renderDetail();
        const docs = snap.docs.map(d => ({ ...d.data(), _id: d.id }));
        allWatches = docs.filter(w => !w._deletedAt);
        deletedWatches = docs.filter(w => w._deletedAt);
        showCollection();
    }, err => {
        const isPrivate = err.code === 'permission-denied' && !isOwner;
        showError(isPrivate ? 'This collection is private. Sign in to view it.' : describeError(err));
    });
}

function subscribeCosts() {
    unsubscribeCosts?.();
    unsubscribeCosts = null;
    costs = new Map();
    costsReady = false;
    if (!isOwner) return;
    unsubscribeCosts = onSnapshot(collection(db, 'watchCosts'), snap => {
        costsReady = !(snap.empty && snap.metadata.fromCache);
        costs = new Map(snap.docs.map(d => [d.id, d.data()]));
        if (hasLoaded) { renderCostSummary(tabWatches()); renderDetail(); } // cards don't show prices, so leave them alone
    }, err => { costsReady = false; console.error('Purchase prices are unavailable:', err); }); // the rest of the app still works
}

function showCollection() {
    hasLoaded = true;
    loadingIndicator.classList.add('hidden');
    $('error-message').classList.add('hidden');
    gallery.classList.remove('hidden');
    dashboard.classList.remove('hidden');
    searchInput.disabled = false;
    sortSelect.value = currentSort;
    renderTrash();
    filterAndRender();
    renderDetail();
}

// --- ACCOUNT ---
async function checkOwner(user) {
    if (!user) return false;
    try {
        await getDocFromServer(doc(db, 'private', 'access')); // the rules allow only the owner to read this
        localStorage.setItem('ownerUid', user.uid);
        return true;
    } catch (err) {
        if (err.code === 'permission-denied') {
            localStorage.removeItem('ownerUid');
            return false;
        }
        return localStorage.getItem('ownerUid') === user.uid; // offline: use the last known answer
    }
}

async function onUserChanged(user) {
    const run = ++authRun;
    // Known owner on this device: show everything now and confirm in the background.
    const known = !!user && localStorage.getItem('ownerUid') === user.uid;
    if (known) applyUser(user, true);
    const owner = await checkOwner(user);
    if (run === authRun && !(known && owner)) applyUser(user, owner);
}

function applyUser(user, owner) {
    isOwner = owner;
    allWatches = [];
    deletedWatches = [];
    $('add-btn').classList.toggle('hidden', !isOwner);
    $('sign-in-form').classList.toggle('hidden', !!user);
    $('signed-in-panel').classList.toggle('hidden', !user);
    $('owner-panel').classList.toggle('hidden', !isOwner);
    $('not-owner-message').classList.toggle('hidden', !user || isOwner);
    $('account-email').textContent = user?.email || '';
    $('account-uid').textContent = user?.uid || '';
    if (isOwner) closeModal(accountModal);
    subscribeCosts();
    subscribe();
}

function showSignInMessage(text) {
    signInMessage.textContent = text;
    signInMessage.classList.toggle('hidden', !text);
}

$('account-btn').addEventListener('click', () => { showSignInMessage(''); openModal(accountModal); });

$('sign-in-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!auth) return showSignInMessage('Firebase is not set up yet. See README.md.');
    $('sign-in-btn').disabled = true;
    showSignInMessage('');
    try {
        await signInWithEmailAndPassword(auth, $('sign-in-email').value.trim(), $('sign-in-password').value);
        $('sign-in-password').value = '';
    } catch (err) {
        showSignInMessage({
            'auth/invalid-credential': 'Wrong email or password.',
            'auth/wrong-password': 'Wrong email or password.',
            'auth/user-not-found': 'Wrong email or password.',
            'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
            'auth/network-request-failed': 'No connection. Try again when you are online.'
        }[err.code] || err.message);
    } finally {
        $('sign-in-btn').disabled = false;
    }
});

$('reset-password-btn').addEventListener('click', async () => {
    const email = $('sign-in-email').value.trim();
    if (!auth || !email) return showSignInMessage('Enter your email first.');
    try {
        await sendPasswordResetEmail(auth, email);
        showSignInMessage('If that account exists, a reset email is on its way.');
    } catch (err) {
        showSignInMessage(err.message);
    }
});

$('sign-out-btn').addEventListener('click', async () => {
    await signOut(auth);
    closeModal(accountModal);
});

$('export-btn').addEventListener('click', async () => {
    const headers = [...STANDARD_FIELDS, ...PRIVATE_FIELDS, ...customFieldNames(allWatches)];
    const row = w => ({ ...w, 'Purchase Price': costs.get(w._id)?.price, Gift: costs.get(w._id)?.gift ? 'Yes' : '' });
    const cell = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
    const csv = '\ufeff' + [headers.map(cell), ...allWatches.map(row).map(w => headers.map(h => cell(w[h])))].map(row => row.join(',')).join('\r\n');
    const file = new File([csv], `watches-${new Date().toISOString().slice(0, 10)}.csv`, { type: 'text/csv' });
    // Home Screen apps on iPhone cannot download files, so use the share sheet there.
    if (navigator.standalone && navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file] }).catch(() => {});
        return;
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = file.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
});

function renderTrash() {
    $('trash-list').innerHTML = deletedWatches.map(w => `
        <li class="flex items-center justify-between gap-3">
            <span class="min-w-0 break-words">${esc(watchName(w))}</span>
            <span class="flex gap-3 flex-shrink-0">
                <button data-trash="restore" data-id="${esc(w._id)}" class="font-medium text-blue-600 dark:text-blue-400">Restore</button>
                <button data-trash="purge" data-id="${esc(w._id)}" class="font-medium text-red-600 dark:text-red-400">Delete forever</button>
            </span>
        </li>`).join('') || '<li class="text-slate-500 dark:text-slate-400">Nothing here.</li>';
}

$('trash-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-trash]');
    if (!btn) return;
    if (btn.dataset.trash === 'restore') undelete(btn.dataset.id);
    else purge(btn.dataset.id);
});

// Photos that fail to load get the placeholder. "error" does not bubble, hence the capture.
gallery.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG' || img.src === NO_IMAGE) return;
    const { src } = img;
    window.caches?.open('photos').then(cache => cache.delete(src)).catch(() => {}); // retry it next time
    img.src = NO_IMAGE;
}, true);

// --- WATCH ACTIONS ---
const ACTIONS = { view: openDetail, edit: openEditModal, sold: openSoldModal, restore: returnToCollection, delete: deleteWatch };

gallery.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    const card = e.target.closest('[data-card]');
    if (btn) ACTIONS[btn.dataset.action](btn.dataset.id);
    else if (card && !String(getSelection())) openDetail(card.dataset.card); // not when selecting text
});

async function deleteWatch(id) {
    const name = watchName(findWatch(id));
    if (!confirm(`Delete "${name}"? You can restore it later from the Account menu.`)) return;
    try {
        await confirmSave(updateWatch(id, { _deletedAt: serverTimestamp() }), `"${name}" deleted.`, { label: 'Undo', run: () => undelete(id) });
    } catch (err) {
        showToast(`Could not delete "${name}": ${describeError(err)}`, true);
    }
}

async function undelete(id) {
    const name = watchName(findWatch(id));
    try {
        await confirmSave(updateWatch(id, { _deletedAt: null }), `"${name}" restored.`);
    } catch (err) {
        showToast(`Could not restore "${name}": ${describeError(err)}`, true);
    }
}

async function purge(id) {
    const name = watchName(findWatch(id));
    if (!confirm(`Permanently delete "${name}"? This cannot be undone.`)) return;
    try {
        const batch = writeBatch(db);
        batch.delete(watchRef(id));
        if (costs.has(id)) batch.delete(costRef(id));
        deletePhoto(batch, findWatch(id)?.ImageURL);
        await confirmSave(batch.commit(), `"${name}" permanently deleted.`);
    } catch (err) {
        showToast(`Could not delete "${name}": ${describeError(err)}`, true);
    }
}

async function returnToCollection(id) {
    const name = watchName(findWatch(id));
    if (!confirm(`Move "${name}" back to your active collection?`)) return;
    try {
        await confirmSave(updateWatch(id, { Status: 'In Collection' }), `"${name}" restored to Active Collection.`);
        switchTab('active');
    } catch (err) {
        showToast(`Could not move "${name}": ${describeError(err)}`, true);
    }
}

// --- MODALS ---
function openModal(modal) {
    toastBanner.classList.add('hidden'); // it would cover the form on a phone
    modal.classList.remove('hidden');
    document.documentElement.classList.add('modal-open');
}
function closeModal(modal) {
    modal.classList.add('hidden');
    // The details page may still be open underneath.
    document.documentElement.classList.toggle('modal-open', !detailModal.classList.contains('hidden'));
}
[[addModal, 'close-modal-btn'], [soldModal, 'close-sold-modal-btn'], [accountModal, 'close-account-btn']].forEach(([modal, closeId]) => {
    $(closeId).addEventListener('click', () => closeModal(modal));
    modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(modal); });
});
$('cancel-quick-sold-btn').addEventListener('click', () => closeModal(soldModal));

// A swipe on a window with nothing to scroll would otherwise scroll the list behind it.
[detailModal, addModal, soldModal, accountModal].forEach(modal => modal.addEventListener('touchmove', (e) => {
    const panel = e.target.closest('.modal-panel, #detail-panel');
    const canScroll = panel && panel.scrollHeight > panel.clientHeight;
    if (!canScroll && e.touches.length === 1 && e.cancelable) e.preventDefault(); // two fingers: allow zooming
}, { passive: false }));

document.addEventListener('keydown', (e) => {
    const top = [accountModal, soldModal, addModal].find(modal => !modal.classList.contains('hidden'));
    if (top) {
        if (e.key === 'Escape') closeModal(top);
    } else if (!detailModal.classList.contains('hidden')) {
        if (e.key === 'Escape') closeDetail();
        if (e.key === 'ArrowLeft') stepDetail(-1);
        if (e.key === 'ArrowRight') stepDetail(1);
    }
});

// --- WATCH DETAILS ---
// The open watch is kept in the address (#watch=ID), so Back closes it and links can be shared.
function detailId() {
    const match = location.hash.match(/^#watch=(.+)$/);
    try { return match && decodeURIComponent(match[1]); } catch { return null; }
}

const detailUrl = (id) => `#watch=${encodeURIComponent(id)}`;

function openDetail(id) {
    history.pushState({ detail: true }, '', detailUrl(id));
    renderDetail();
    $('detail-panel').scrollTop = 0;
    $('detail-panel').focus();
}

function closeDetail() {
    if (history.state?.detail) return history.back(); // popstate then hides it
    history.replaceState(null, '', location.pathname + location.search);
    renderDetail();
}

function stepDetail(step) {
    const next = shownWatches[shownWatches.findIndex(w => w._id === detailId()) + step];
    if (!next || !shownWatches.some(w => w._id === detailId())) return;
    history.replaceState(history.state, '', detailUrl(next._id));
    renderDetail();
    $('detail-panel').scrollTop = 0;
}

function renderDetail() {
    const id = detailId();
    const watch = id && allWatches.find(w => w._id === id);
    if (!watch) {
        const wasOpen = !detailModal.classList.contains('hidden');
        // A shared link may arrive before the data; give up only once the server has answered.
        if (id && (fromServer || wasOpen)) {
            history.replaceState(null, '', location.pathname + location.search);
            if (!wasOpen) showToast('That watch is no longer in the collection.', true);
        }
        if (wasOpen) closeModal(detailModal);
        return;
    }

    const isSold = isWatchSold(watch);
    const price = isSold ? formatCurrency(getSoldPrice(watch)) : '';
    const fields = [
        ['Status', isSold ? 'Sold' : 'In Collection'],
        ['Sold Price', price],
        ['Date Acquired', formatToISO(getWatchDate(watch))],
        ...fieldNames(watch).filter(key => !IGNORE_KEYS.includes(key) && !DATE_KEYS.includes(key)).map(key => [key, watch[key]])
    ].filter(([, value]) => String(value ?? '').trim());

    $('detail-brand').textContent = watch.Brand || 'Unknown';
    $('detail-model').textContent = watch.Model || 'Unknown';
    $('detail-reference').textContent = watch.Reference || '';
    $('detail-fields').innerHTML = fields.map(([name, value]) => `
        <div class="min-w-0"><dt class="text-slate-500 dark:text-slate-400 mb-0.5 break-words">${esc(name)}</dt><dd class="font-medium text-slate-800 dark:text-slate-200 break-words">${esc(value)}</dd></div>`).join('');
    $('detail-cost').textContent = costText(watch);
    $('detail-cost').classList.toggle('hidden', !costText(watch));
    $('detail-notes').textContent = watch.Notes || '';
    $('detail-notes').classList.toggle('hidden', !String(watch.Notes || '').trim());

    const button = (action, label, color) => `<button data-action="${action}" class="px-4 py-2 rounded-lg border border-slate-300 dark:border-slate-700 text-sm font-medium ${color}">${label}</button>`;
    $('detail-actions').innerHTML = isOwner ? [
        button('edit', 'Edit', 'text-blue-600 dark:text-blue-400'),
        isSold ? button('restore', 'Return to Collection', 'text-emerald-700 dark:text-emerald-400') : button('sold', 'Mark as Sold', 'text-amber-700 dark:text-amber-400'),
        button('delete', 'Delete', 'text-red-600 dark:text-red-400')
    ].join('') : '';

    const index = shownWatches.findIndex(w => w._id === id);
    $('detail-position').textContent = index < 0 ? '' : `${index + 1} of ${shownWatches.length}`;
    $('detail-prev-btn').disabled = index <= 0;
    $('detail-next-btn').disabled = index < 0 || index === shownWatches.length - 1;

    if (photoId(watch.ImageURL)) showUploadedPhoto(photoId(watch.ImageURL), watchName(watch));
    else showDetailPhoto(processImage(watch.ImageURL) || NO_IMAGE, watchName(watch));
    if (detailModal.classList.contains('hidden')) openModal(detailModal);
}

// Shows the card's photo at once (it is saved for offline use), then swaps in a sharper one if it loads.
function showDetailPhoto(src, alt) {
    const photo = $('detail-photo');
    if (photo.dataset.src === src) return;
    photo.dataset.src = src;
    photo.alt = alt;
    photo.src = src;
    if (!src.includes('&sz=w1000')) return;
    const sharp = new Image();
    sharp.onload = () => { if (photo.dataset.src === src) photo.src = sharp.src; };
    sharp.src = src.replace('&sz=w1000', '&sz=w2000');
}

async function showUploadedPhoto(id, alt) {
    const photo = $('detail-photo');
    if (photo.dataset.src === id) return;
    photo.dataset.src = id;
    photo.alt = alt;
    photo.src = photoData.get(`${id}_thumb`) || BLANK;
    let shown = photo.src !== BLANK;
    for (const name of [`${id}_thumb`, id]) {
        const src = await loadPhoto(name).catch(() => null);
        if (photo.dataset.src !== id) return; // moved on to another watch
        if (src) { photo.src = src; shown = true; }
    }
    if (!shown) photo.src = NO_IMAGE;
}

$('detail-photo').addEventListener('error', (e) => { if (e.target.src !== NO_IMAGE) e.target.src = NO_IMAGE; });
$('detail-close-btn').addEventListener('click', closeDetail);
$('detail-prev-btn').addEventListener('click', () => stepDetail(-1));
$('detail-next-btn').addEventListener('click', () => stepDetail(1));
detailModal.addEventListener('click', (e) => { if (e.target === detailModal) closeDetail(); });
$('detail-actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) ACTIONS[btn.dataset.action](detailId());
});
window.addEventListener('popstate', renderDetail); // also fires when the #hash is edited

function openSoldModal(id) {
    const watch = findWatch(id);
    if (!watch) return;
    quickSoldId = id;
    $('quick-sold-watch-name').textContent = watchName(watch);
    quickSoldPrice.value = getSoldPrice(watch);
    $('quick-sold-date').value = watch['Sold Date'] || today();
    openModal(soldModal);
    setTimeout(() => quickSoldPrice.focus(), 100);
}

quickSoldForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const name = watchName(findWatch(quickSoldId));
    confirmQuickSoldBtn.disabled = true;
    quickSoldSpinner.classList.remove('hidden');
    try {
        await confirmSave(updateWatch(quickSoldId, { Status: 'Sold', 'Sold Price': quickSoldPrice.value.trim(), 'Sold Date': $('quick-sold-date').value }), `"${name}" marked as Sold.`);
        closeModal(soldModal);
        switchTab('sold');
    } catch (err) {
        closeModal(soldModal);
        showToast(`Could not mark "${name}" as sold: ${describeError(err)}`, true);
    } finally {
        confirmQuickSoldBtn.disabled = false;
        quickSoldSpinner.classList.add('hidden');
    }
});

// --- ADD / EDIT FORM ---
function addCustomInput(name, value = '') {
    const wrap = document.createElement('div');
    const label = document.createElement('label');
    label.className = 'block text-sm font-medium text-slate-700 dark:text-slate-300 mb-1';
    const input = document.createElement('input');
    input.type = 'text';
    input.name = name;
    input.value = value;
    input.className = addForm.elements.Brand.className;
    label.append(name, input);
    wrap.append(label);
    customFields.append(wrap);
    return input;
}

$('add-field-btn').addEventListener('click', () => {
    const name = (prompt('Name of the new field, for example "Water Resistance":') || '').trim();
    if (!name) return;
    const taken = [...STANDARD_FIELDS, ...PRIVATE_FIELDS, ...IGNORE_KEYS, ...DATE_KEYS, ...[...customFields.querySelectorAll('input')].map(i => i.name)];
    if (name.startsWith('_') || name.length > 40) return alert('Use up to 40 characters, not starting with an underscore.');
    if (taken.some(t => t.toLowerCase() === name.toLowerCase())) return alert(`"${name}" already exists.`);
    addCustomInput(name).focus();
});

function openForm(watch) {
    editId = watch?._id || null;
    addForm.reset();
    customFields.replaceChildren();
    customFieldNames(allWatches).forEach(name => addCustomInput(name, watch?.[name] ?? ''));
    STANDARD_FIELDS.filter(name => name !== 'ImageURL').forEach(name => { addForm.elements[name].value = watch?.[name] ?? ''; });
    addForm.elements['Purchase Date'].value = watch ? formatToISO(getWatchDate(watch)) : '';
    addForm.elements.Status.value = (watch ? isWatchSold(watch) : currentTab === 'sold') ? 'Sold' : 'In Collection';
    submitBtn.disabled = false;
    photoRun++;
    newPhoto = null;
    keptPhoto = photoId(watch?.ImageURL) ? watch.ImageURL : '';
    $('photo-link').value = keptPhoto ? '' : watch?.ImageURL || '';
    $('photo-link-details').open = false;
    showPhotoMessage('');
    showPhotoPreview();
    const cost = costs.get(editId);
    costOriginal = { price: cost?.price || '', gift: !!cost?.gift };
    $('form-purchase-price').value = costOriginal.price;
    $('form-gift').checked = costOriginal.gift;
    $('form-gift').disabled = !costsReady;
    $('cost-unavailable').classList.toggle('hidden', costsReady);
    $('cost-unavailable').textContent = costsReady ? '' : 'Not available right now. If you are online, the Firestore rules need updating (see README.md).';
    updateCostInput();
    editOriginal = readForm();
    addModal.querySelector('h3').textContent = editId ? 'Edit Watch' : 'Add New Watch';
    submitText.textContent = editId ? 'Save Changes' : 'Add Watch';
    formError.classList.add('hidden');
    openModal(addModal);
}

const chosenImage = () => newPhoto ? `photo:${newPhoto.id}` : keptPhoto || $('photo-link').value.trim();

function showPhotoMessage(text, isError = false) {
    $('photo-message').textContent = text;
    $('photo-message').className = `${text ? '' : 'hidden '}mt-2 text-sm ${isError ? 'text-red-600 dark:text-red-400' : 'text-slate-500 dark:text-slate-400'}`;
}

function showPhotoPreview() {
    const image = chosenImage();
    const run = photoRun;
    $('photo-remove-btn').classList.toggle('hidden', !image);
    $('photo-choose-btn').textContent = image ? 'Replace photo' : 'Choose photo';
    $('photo-preview').src = newPhoto?.thumb || processImage(image) || NO_IMAGE;
    if (keptPhoto && !newPhoto) {
        loadPhoto(`${photoId(keptPhoto)}_thumb`).then(src => { if (run === photoRun) $('photo-preview').src = src; }).catch(() => {});
    }
}

async function choosePhoto(file) {
    if (!file) return;
    const run = ++photoRun; // ignore the result if the form is closed or another photo is chosen meanwhile
    submitBtn.disabled = true;
    showPhotoMessage('Preparing photo...');
    try {
        const photo = await shrinkPhoto(file);
        if (run !== photoRun) return;
        newPhoto = { id: doc(collection(db, 'photos')).id, ...photo };
        $('photo-link').value = '';
        showPhotoMessage('');
        showPhotoPreview();
    } catch (err) {
        console.error(err);
        if (run === photoRun) showPhotoMessage("This file can't be opened as a photo here. iPhone HEIC photos often don't open on a PC: upload them from the iPhone, or save them as JPEG first.", true);
    } finally {
        if (run === photoRun) submitBtn.disabled = false;
    }
}

$('photo-choose-btn').addEventListener('click', () => $('photo-file').click());
$('photo-file').addEventListener('change', (e) => {
    choosePhoto(e.target.files[0]);
    e.target.value = ''; // so the same file can be chosen again
});
$('photo-remove-btn').addEventListener('click', () => {
    photoRun++;
    submitBtn.disabled = false;
    newPhoto = null;
    keptPhoto = '';
    $('photo-link').value = '';
    showPhotoMessage('');
    showPhotoPreview();
});
$('photo-link').addEventListener('input', () => {
    if (!$('photo-link').value.trim()) return;
    photoRun++;
    submitBtn.disabled = false;
    newPhoto = null;
    keptPhoto = '';
    showPhotoMessage('');
    showPhotoPreview();
});
$('photo-preview').addEventListener('error', (e) => { if (e.target.src !== NO_IMAGE) e.target.src = NO_IMAGE; });

// On a computer: drop a file anywhere on the form, or paste a copied picture.
const imageIn = (data) => [...(data?.files || [])].find(file => file.type.startsWith('image/') || /\.(heic|heif)$/i.test(file.name));
const highlightDrop = (on) => $('photo-drop').classList.toggle('drop-target', on);
addModal.addEventListener('dragover', (e) => { e.preventDefault(); highlightDrop(true); });
addModal.addEventListener('dragleave', (e) => { if (!addModal.contains(e.relatedTarget)) highlightDrop(false); });
addModal.addEventListener('drop', (e) => {
    e.preventDefault(); // otherwise the browser leaves the app to open the file
    highlightDrop(false);
    const file = imageIn(e.dataTransfer);
    if (file) choosePhoto(file);
    else showPhotoMessage('Drop a photo file saved on your computer.', true);
});
document.addEventListener('paste', (e) => {
    const file = !addModal.classList.contains('hidden') && imageIn(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    choosePhoto(file);
});

// A gift has no purchase price.
function updateCostInput() {
    const gift = $('form-gift').checked;
    $('form-purchase-price').disabled = gift || !costsReady;
    if (gift) $('form-purchase-price').value = '';
}
$('form-gift').addEventListener('change', updateCostInput);

function readForm() {
    return { ...Object.fromEntries([...new FormData(addForm)].map(([key, value]) => [key, value.trim()])), ImageURL: chosenImage() };
}

function openEditModal(id) {
    const watch = findWatch(id);
    if (watch) openForm(watch);
}
$('add-btn').addEventListener('click', () => openForm(null));

addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError.classList.add('hidden');
    submitBtn.disabled = true;
    submitSpinner.classList.remove('hidden');
    const values = readForm();
    try {
        const id = editId || doc(watchesRef()).id;
        const cost = { price: $('form-purchase-price').value.trim(), gift: $('form-gift').checked };
        const costChanged = cost.price !== costOriginal.price || cost.gift !== costOriginal.gift;
        const batch = writeBatch(db); // the watch and its private price are saved together or not at all
        if (costChanged) putCost(batch, id, cost);
        if (newPhoto) {
            batch.set(photoRef(newPhoto.id), { data: newPhoto.full });
            batch.set(photoRef(`${newPhoto.id}_thumb`), { data: newPhoto.thumb });
            photoData.set(`${newPhoto.id}_thumb`, newPhoto.thumb);
        }
        if (values.ImageURL !== editOriginal.ImageURL) deletePhoto(batch, editOriginal.ImageURL);
        const patience = newPhoto ? 45000 : undefined; // uploads take longer
        if (editId) {
            // Send only what was changed, so edits made on another device are not overwritten.
            const changes = Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== (editOriginal[key] ?? '')));
            const changed = Object.keys(changes).length > 0;
            if (changed) batch.update(watchRef(id), ...changeArgs(changes));
            if (changed || costChanged) await confirmSave(batch.commit(), 'Watch updated.', null, patience);
        } else {
            const watch = Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
            batch.set(watchRef(id), { ...watch, _deletedAt: null, _createdAt: serverTimestamp(), _updatedAt: serverTimestamp() });
            await confirmSave(batch.commit(), 'Watch added.', null, patience);
        }
        closeModal(addModal);
        switchTab(values.Status === 'Sold' ? 'sold' : 'active');
    } catch (err) {
        formError.textContent = err.code === 'permission-denied' && newPhoto
            ? 'Not saved: the Firestore rules need updating to allow photos (see README.md).'
            : `Not saved: ${describeError(err)}`;
        formError.classList.remove('hidden');
    } finally {
        submitBtn.disabled = false;
        submitSpinner.classList.add('hidden');
    }
});

// --- RENDERING ---
searchInput.addEventListener('input', filterAndRender);
sortSelect.addEventListener('change', (e) => { currentSort = e.target.value; filterAndRender(); });

function updateBadges() {
    const activeCount = allWatches.filter(w => !isWatchSold(w)).length;
    const soldCount = allWatches.filter(w => isWatchSold(w)).length;
    document.querySelectorAll('.active-count-badge').forEach(el => el.textContent = activeCount);
    document.querySelectorAll('.sold-count-badge').forEach(el => el.textContent = soldCount);
}

const tabWatches = () => allWatches.filter(watch => isWatchSold(watch) === (currentTab === 'sold'));

function filterAndRender() {
    updateBadges();

    // Filter by active tab (active vs sold)
    const subset = tabWatches();

    // Filter by search term
    const term = searchInput.value.toLowerCase();
    let filtered = subset.filter(watch => 
        fieldNames(watch).some(key => String(watch[key]).toLowerCase().includes(term))
    );

    // Sort
    filtered = sortCollection(filtered, currentSort);

    // Render analytics for current tab subset
    renderStats(subset);
    renderCostSummary(subset);

    // Render cards
    shownWatches = filtered;
    renderCollection(filtered);
}

function renderStats(watches) {
    const isSoldTab = currentTab === 'sold';
    const titleEl = document.getElementById('dashboard-title');
    const subtitleEl = document.getElementById('dashboard-subtitle');

    if (isSoldTab) {
        titleEl.textContent = 'Sold Archive Analytics';
        subtitleEl.textContent = 'Archived Watches';
        document.getElementById('stat-label-1').textContent = 'Total Sold';
        document.getElementById('stat-label-2').textContent = 'Total Realized';
        document.getElementById('stat-label-3').textContent = 'Top Sold Brand';
        document.getElementById('stat-label-4').textContent = 'Avg Sale Price';
    } else {
        titleEl.textContent = 'Collection Analytics';
        subtitleEl.textContent = 'Active Pieces';
        document.getElementById('stat-label-1').textContent = 'Total Pieces';
        document.getElementById('stat-label-2').textContent = 'Top Brand';
        document.getElementById('stat-label-3').textContent = 'Fav Movement';
        document.getElementById('stat-label-4').textContent = 'Latest Acquisition';
    }

    document.getElementById('stat-val-1').textContent = watches.length;

    const brands = {};
    const movements = {};
    let totalSoldValue = 0;
    let soldWithPriceCount = 0;

    watches.forEach(w => {
        const b = String(w.Brand || 'Unknown').trim();
        const m = String(w.Movement || 'Unknown').trim();
        brands[b] = (brands[b] || 0) + 1;
        movements[m] = (movements[m] || 0) + 1;

        if (isSoldTab) {
            const priceVal = parsePriceValue(getSoldPrice(w));
            if (priceVal > 0) {
                totalSoldValue += priceVal;
                soldWithPriceCount++;
            }
        }
    });

    const topBrand = Object.keys(brands).length ? Object.keys(brands).reduce((a, b) => brands[a] > brands[b] ? a : b) : '-';

    if (isSoldTab) {
        document.getElementById('stat-val-2').textContent = totalSoldValue > 0 ? '$' + Math.round(totalSoldValue).toLocaleString('en-US') : '-';
        document.getElementById('stat-val-3').textContent = topBrand;
        const avgPrice = soldWithPriceCount > 0 ? totalSoldValue / soldWithPriceCount : 0;
        document.getElementById('stat-val-4').textContent = avgPrice > 0 ? '$' + Math.round(avgPrice).toLocaleString('en-US') : '-';
    } else {
        document.getElementById('stat-val-2').textContent = topBrand;
        document.getElementById('stat-val-3').textContent = Object.keys(movements).length ? Object.keys(movements).reduce((a, b) => movements[a] > movements[b] ? a : b) : '-';

        const chronWatches = sortCollection(watches, 'date-desc');
        if(chronWatches[0]) {
             document.getElementById('stat-val-4').textContent = formatToISO(getWatchDate(chronWatches[0])).slice(0, 4) || '-';
        } else {
             document.getElementById('stat-val-4').textContent = '-';
        }
    }

    // Brand Bar & Legend
    const barContainer = document.getElementById('brand-bar');
    const legendContainer = document.getElementById('brand-legend');
    barContainer.innerHTML = ''; legendContainer.innerHTML = '';

    if (watches.length === 0) return;

    const colors = ['bg-slate-800 dark:bg-slate-600', 'bg-blue-600 dark:bg-blue-500', 'bg-slate-500 dark:bg-slate-400', 'bg-blue-400 dark:bg-blue-300', 'bg-slate-300 dark:bg-slate-200'];
    let colorIndex = 0;
    Object.entries(brands).sort(([,a], [,b]) => b - a).forEach(([brand, count]) => {
        const percentage = (count / watches.length) * 100;
        const colorClass = colors[colorIndex % colors.length];
        const segment = document.createElement('div'); segment.className = `${colorClass} h-full`; segment.style.width = `${percentage}%`; barContainer.appendChild(segment);
        const legendItem = document.createElement('div'); legendItem.className = 'flex items-center gap-1'; legendItem.innerHTML = `<div class="w-2 h-2 rounded-full ${colorClass.split(' ')[0]}"></div><span>${esc(brand)} (${count})</span>`; legendContainer.appendChild(legendItem);
        colorIndex++;
    });
}

function renderCollection(watches) {
    if (watches.length === 0) {
        gallery.innerHTML = '';
        document.getElementById('no-results').classList.remove('hidden');
        return;
    }
    document.getElementById('no-results').classList.add('hidden');

    gallery.innerHTML = watches.map(watch => {
        const photo = photoId(watch.ImageURL) && `${photoId(watch.ImageURL)}_thumb`;
        const isWaiting = photo && !photoData.has(photo);
        const imageSrc = photo ? photoData.get(photo) || BLANK : processImage(watch.ImageURL) || NO_IMAGE;
        const isSold = isWatchSold(watch);
        const soldPrice = getSoldPrice(watch);
        const formattedPrice = formatCurrency(soldPrice);

        const hasNotes = String(watch.Notes || '').trim() !== '';
        const notesHtml = hasNotes ? `<div class="mt-4 pt-4 border-t border-slate-100 dark:border-slate-800"><p class="text-sm text-slate-500 dark:text-slate-400 italic line-clamp-3">"${esc(watch.Notes)}"</p></div>` : '';

        const rawDate = getWatchDate(watch);
        const displayDate = formatToISO(rawDate);

        let gridHtml = '';
        if (displayDate) {
            gridHtml += `<div class="min-w-0 overflow-hidden"><span class="text-slate-400 dark:text-slate-500 block mb-0.5 truncate">Date Acquired</span><span class="font-medium text-slate-700 dark:text-slate-300 break-words">${esc(displayDate)}</span></div>`;
        }

        fieldNames(watch).forEach(key => {
            if (IGNORE_KEYS.includes(key) || !watch[key] || String(watch[key]).trim() === '') return;
            if (key === 'PurchaseDate' || key === 'Date' || key === 'Date Acquired' || key === 'Purchase Date') return;

            gridHtml += `<div class="min-w-0 overflow-hidden"><span class="text-slate-400 dark:text-slate-500 block mb-0.5 truncate">${esc(key)}</span><span class="font-medium text-slate-700 dark:text-slate-300 break-words">${esc(watch[key])}</span></div>`;
        });

        // Top left badge for sold status
        const soldBadgeHtml = isSold ? `
            <div class="absolute top-3 left-3 z-10">
                <span class="px-2.5 py-1 bg-amber-500 text-slate-950 font-black text-[11px] uppercase tracking-wider rounded-md shadow-md flex items-center gap-1">
                    <svg class="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 13l4 4L19 7"></path></svg>
                    Sold
                </span>
            </div>` : '';

        // Price display banner if sold
        const soldPriceDisplayHtml = (isSold && formattedPrice) ? `
            <div class="mt-3 p-2.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 flex items-center justify-between min-w-0">
                <span class="text-xs font-semibold text-emerald-800 dark:text-emerald-400 uppercase tracking-wider flex items-center gap-1">
                    <svg class="w-4 h-4 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8c-1.657 0-3 .895-3 2s1.343 2 3 2 3 .895 3 2-1.343 2-3 2m0-8c1.11 0 2.08.402 2.599 1M12 8V7m0 1v8m0 0v1m0-1c-1.11 0-2.08-.402-2.599-1M21 12a9 9 0 11-18 0 9 9 0 0118 0z"></path></svg>
                    Sold Price
                </span>
                <span class="text-sm font-bold text-emerald-700 dark:text-emerald-300 font-mono truncate ml-2">${esc(formattedPrice)}</span>
            </div>` : '';

        // Action buttons in overlay
        let actionButtonsHtml = `
            <button data-action="edit" data-id="${esc(watch._id)}" class="p-1.5 text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 transition-colors" title="Edit">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"></path></svg>
            </button>`;

        if (!isSold) {
            actionButtonsHtml += `
                <button data-action="sold" data-id="${esc(watch._id)}" class="p-1.5 text-amber-600 hover:text-amber-800 dark:text-amber-400 dark:hover:text-amber-300 transition-colors" title="Mark as Sold">
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12l2 2 4-4M7.835 4.697a3.42 3.42 0 001.946-.806 3.42 3.42 0 014.438 0 3.42 3.42 0 001.946.806 3.42 3.42 0 013.138 3.138 3.42 3.42 0 00.806 1.946 3.42 3.42 0 010 4.438 3.42 3.42 0 00-.806 1.946 3.42 3.42 0 01-3.138 3.138 3.42 3.42 0 00-1.946.806 3.42 3.42 0 01-4.438 0 3.42 3.42 0 00-1.946-.806 3.42 3.42 0 01-3.138-3.138 3.42 3.42 0 00-.806-1.946 3.42 3.42 0 010-4.438 3.42 3.42 0 00.806-1.946 3.42 3.42 0 013.138-3.138z"></path></svg>
                </button>`;
        } else {
            actionButtonsHtml += `
                <button data-action="restore" data-id="${esc(watch._id)}" class="p-1.5 text-emerald-600 hover:text-emerald-800 dark:text-emerald-400 dark:hover:text-emerald-300 transition-colors" title="Return to Collection">
                    <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"></path></svg>
                </button>`;
        }

        actionButtonsHtml += `
            <button data-action="delete" data-id="${esc(watch._id)}" class="p-1.5 text-red-600 hover:text-red-800 dark:text-red-400 dark:hover:text-red-300 transition-colors" title="Delete">
                <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg>
            </button>`;

        return `
        <div data-card="${esc(watch._id)}" class="cursor-pointer bg-white dark:bg-slate-900 rounded-xl overflow-hidden shadow-sm hover:shadow-xl dark:shadow-none dark:hover:bg-slate-850 transition-all duration-300 border border-slate-200 dark:border-slate-800 flex flex-col group relative w-full max-w-full ${isSold ? 'border-amber-500/30 dark:border-amber-500/20' : ''}">
            ${soldBadgeHtml}
            ${isOwner ? `<div class="absolute top-2 right-2 z-10 flex gap-1 card-actions transition-opacity duration-300 bg-white/90 dark:bg-slate-900/90 backdrop-blur rounded-lg p-1 shadow-md">
                ${actionButtonsHtml}
            </div>` : ''}
            <div class="h-56 sm:h-64 overflow-hidden bg-slate-100 dark:bg-slate-800 relative w-full">
                <img ${isWaiting ? `data-photo="${esc(photo)}"` : ''} loading="lazy" src="${esc(imageSrc)}" alt="${esc(watch.Model)}" class="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500 ${isSold ? 'filter brightness-95 saturate-[0.85]' : ''}">
            </div>
            <div class="p-4 sm:p-5 flex-1 flex flex-col min-w-0">
                <div class="mb-2 min-w-0">
                    <h3 class="text-[10px] font-bold text-blue-600 dark:text-blue-400 uppercase tracking-widest mb-1 truncate">${esc(watch.Brand || 'Unknown')}</h3>
                    <h2 class="text-lg sm:text-xl font-bold text-slate-900 dark:text-white leading-tight break-words"><button data-action="view" data-id="${esc(watch._id)}" class="text-left break-words max-w-full">${esc(watch.Model || 'Unknown')}</button></h2>
                    <p class="text-xs text-slate-400 dark:text-slate-500 mt-1 font-mono break-all">${esc(watch.Reference)}</p>
                </div>
                ${soldPriceDisplayHtml}
                ${notesHtml}
                <div class="mt-auto pt-4 border-t border-slate-100 dark:border-slate-800 grid grid-cols-2 gap-2 text-xs min-w-0">
                    ${gridHtml}
                </div>
            </div>
        </div>`;
    }).join('');
    photoObserver.disconnect();
    gallery.querySelectorAll('[data-photo]').forEach(img => photoObserver.observe(img));
}

function showError(msg) {
    loadingIndicator.classList.add('hidden');
    $('error-message').classList.remove('hidden');
    $('error-details').textContent = msg;
    setStatus('Error', 'red');
}

// --- START ---
navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data === 'updated') showToast('A new version of the app is ready.', false, { label: 'Reload', run: () => location.reload() });
});

if (!firebaseConfig.apiKey) {
    showError('Firebase is not set up yet. Follow the steps in README.md.');
} else {
    const app = initializeApp(firebaseConfig);
    auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
    db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
    if (firebaseConfig.useEmulators) { // local testing only
        connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
        connectFirestoreEmulator(db, '127.0.0.1', 8080);
    }
    onAuthStateChanged(auth, onUserChanged);
}
