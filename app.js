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
let currentView = 'collection'; // 'collection', 'timeline' or 'stats'
let currentTab = 'active'; // 'active' or 'sold'
let timelineOrder = localStorage.getItem('timelineOrder') === 'date-desc' ? 'date-desc' : 'date-asc';
let currentMovement = '';  // '' shows every movement
let currentSort = 'date-desc';
let editId = null;
let editOriginal = {};
let quickSoldId = null;
let keptPhoto = '';       // form: the uploaded photo the watch already has, as "photo:ID"
let newPhoto = null;      // form: { id, full, thumb } chosen but not saved yet
let photoRun = 0;
let shownWatches = [];    // the current list, in order
let openWatchId = null;   // the watch on the details page
let formRun = 0;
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
const main = $('main');
const loadingIndicator = $('loading-indicator');
const searchInput = $('search-input');
const sortSelect = $('sort-select');
const statusBadge = $('status-badge');
const toastBanner = $('toast-banner');
const toastAction = $('toast-action');
$('toast-close').addEventListener('click', () => toastBanner.classList.add('hidden'));
const addModal = $('add-modal');
const addForm = $('add-form');
const submitBtn = $('submit-watch-btn');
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
const desktop = matchMedia('(min-width: 1024px)'); // the same width as in index.html
const isOpen = (modal) => !modal.classList.contains('hidden');

const icon = (path, size = 'w-5 h-5') => `<svg class="${size} flex-none" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true">${path}</svg>`;
const LOCK_ICON = icon('<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 018 0v3"/>', 'w-4 h-4');

function showToast(msg, isError = false, action = null) {
    toastBanner.classList.toggle('toast-error', isError);
    toastBanner.classList.remove('hidden');
    $('toast-message').textContent = msg;
    toastAction.classList.toggle('hidden', !action);
    toastAction.textContent = action ? action.label : '';
    toastAction.onclick = action ? () => { toastBanner.classList.add('hidden'); action.run(); } : null;
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => toastBanner.classList.add('hidden'), action ? 10000 : 5000);
}

// --- THEME LOGIC ---
// "Auto" follows the device and is stored as no choice at all.
const systemDark = matchMedia('(prefers-color-scheme: dark)');
function applyTheme() {
    const choice = localStorage.getItem('theme') || 'auto';
    const dark = choice === 'dark' || (choice === 'auto' && systemDark.matches);
    htmlElement.classList.toggle('dark', dark);
    document.querySelector('meta[name="theme-color"]').content = dark ? '#000000' : '#f3f4f3';
    $('theme-seg').querySelectorAll('button').forEach(btn => btn.setAttribute('aria-pressed', btn.dataset.theme === choice));
}
$('theme-seg').addEventListener('click', (e) => {
    const choice = e.target.closest('[data-theme]')?.dataset.theme;
    if (!choice) return;
    if (choice === 'auto') localStorage.removeItem('theme');
    else localStorage.setItem('theme', choice);
    applyTheme();
});
systemDark.addEventListener('change', applyTheme);
applyTheme();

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

// Currencies are never added together. items: [[currency, amount], ...]
const total = (items, format) => Object.entries(items.reduce((sums, [currency, amount]) => ({ ...sums, [currency]: (sums[currency] || 0) + amount }), {}))
    .map(([currency, amount]) => format(Math.round(amount * 100) / 100, currency)).join(', ');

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

// Owner only: one line about the cost of the given watches, or ''.
function costSummary(watches) {
    if (!isOwner) return '';
    const isSoldTab = currentTab === 'sold';
    const known = watches.map(w => ({ watch: w, cost: costs.get(w._id) })).filter(({ cost }) => cost);
    const gifts = known.filter(({ cost }) => cost.gift).length;
    const bought = known.filter(({ cost }) => !cost.gift && parsePriceValue(cost.price) > 0);
    const gains = watches.map(getGain).filter(Boolean);
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const parts = [];
    if (isSoldTab && gains.length) parts.push(`Gain/loss: ${total(gains.map(g => [g.currency, g.amount]), signed)} on ${count(gains.length, 'purchased watch', 'purchased watches')}`);
    if (!isSoldTab && bought.length) parts.push(`Spent: ${total(bought.map(({ cost }) => [currencyOf(cost.price), parsePriceValue(cost.price)]), money)} on ${count(bought.length, 'watch', 'watches')}`);
    if (gifts) parts.push(count(gifts, 'gift or inherited', 'gifts or inherited'));
    return parts.join(' · ');
}

function costText(watch) {
    const cost = costs.get(watch._id);
    if (!isOwner || !cost) return '';
    if (cost.gift) return 'Gift or inherited';
    const gain = getGain(watch);
    return `Purchased for ${formatCurrency(cost.price)}` + (gain ? ` · ${gain.amount < 0 ? 'Loss' : 'Gain'}: ${money(gain.amount, gain.currency)} (${Math.abs(Math.round(gain.amount / gain.paid * 100))}%)` : '');
}

// Smart finder for Date
function getWatchDate(watch) {
    return watch.PurchaseDate || watch.Date || watch['Date Acquired'] || watch['Purchase Date'] || watch['Acquired'] || '';
}

// A plain number means millimetres. Anything else is kept as typed.
function sizeNumber(value) {
    const match = String(value ?? '').trim().match(/^(\d+(?:[.,]\d+)?)\s*(?:mm)?$/i);
    return match ? match[1].replace(',', '.') : null;
}
const sizeText = (value) => sizeNumber(value) ? `${sizeNumber(value)} mm` : String(value ?? '').trim();

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "8 Aug 2025". 1 January stands for "some time that year", so then only the year is shown.
function dateText(value) {
    const iso = formatToISO(value);
    const [, year, month, day] = String(iso).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/) || [];
    if (!year || !MONTHS[month - 1]) return String(iso);
    return +month === 1 && +day === 1 ? year : `${+day} ${MONTHS[month - 1]} ${year}`;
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

// --- VIEWS ---
const VIEWS = { collection: 'Collection', timeline: 'Timeline', stats: 'Stats' };

function showView(view) {
    const isNew = view !== currentView;
    currentView = view;
    $('view-title').textContent = VIEWS[view];
    $('nav').querySelectorAll('button').forEach(btn => {
        if (btn.dataset.view === view) btn.setAttribute('aria-current', 'page');
        else btn.removeAttribute('aria-current');
    });
    if (hasLoaded) filterAndRender();
    if (isNew) scrollTo(0, 0);
}
$('nav').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    if (btn.dataset.view !== 'collection') closeSearch();
    if (btn.dataset.view === currentView) scrollTo({ top: 0, behavior: 'smooth' });
    showView(btn.dataset.view);
});

// Switches between owned ('active') and sold watches.
function switchTab(tab) {
    if (tab !== currentTab) {
        currentTab = tab;
        currentMovement = '';
        if (currentSort.startsWith('price')) currentSort = 'date-desc';
        if (currentView === 'timeline') showView('collection'); // the timeline has owned watches only
    }
    filterAndRender();
}
$('toolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (btn?.dataset.shelf) switchTab(btn.dataset.shelf);
    else if (btn?.dataset.order) {
        timelineOrder = btn.dataset.order;
        localStorage.setItem('timelineOrder', timelineOrder);
        filterAndRender();
    }
    else if (btn && 'movement' in btn.dataset) {
        currentMovement = btn.dataset.movement;
        filterAndRender();
    }
});

// On phones the search box opens at the top, where the keyboard cannot cover it.
$('find-btn').addEventListener('click', () => {
    showView('collection');
    htmlElement.classList.add('finding');
    scrollTo(0, 0);
    searchInput.focus(); // must happen during the tap, or iOS does not show the keyboard
});
function closeSearch() {
    htmlElement.classList.remove('finding');
    if (!searchInput.value) return;
    searchInput.value = '';
    filterAndRender();
}
$('close-find-btn').addEventListener('click', closeSearch);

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
    // Nothing to say when all is well. Phones have little room, so there it shows only when something is wrong.
    const needsAttention = color === 'amber' || color === 'red';
    statusBadge.classList.toggle('text-danger', needsAttention);
    statusBadge.classList.toggle('hidden', color === 'green' || (!needsAttention && !desktop.matches));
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
        if (!hasLoaded) return;
        if (currentView === 'stats') renderStats(tabWatches()); // photo lists don't show prices, so leave them alone
        renderDetail();
    }, err => { costsReady = false; console.error('Purchase prices are unavailable:', err); }); // the rest of the app still works
}

function showCollection() {
    if (!hasLoaded && isWatchSold(allWatches.find(w => w._id === detailId()))) currentTab = 'sold'; // opened from a link
    hasLoaded = true;
    loadingIndicator.classList.add('hidden');
    $('error-message').classList.add('hidden');
    searchInput.disabled = false;
    renderTrash();
    filterAndRender();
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
        <li class="flex items-center justify-between gap-3 min-h-[44px]">
            <span class="min-w-0 break-words">${esc(watchName(w))}</span>
            <span class="flex flex-shrink-0">
                <button data-trash="restore" data-id="${esc(w._id)}" class="min-h-[44px] px-2 font-semibold text-acc">Restore</button>
                <button data-trash="purge" data-id="${esc(w._id)}" class="min-h-[44px] pl-2 font-semibold text-danger">Delete forever</button>
            </span>
        </li>`).join('') || '<li class="text-dim">Nothing here.</li>';
}

$('trash-list').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-trash]');
    if (!btn) return;
    if (btn.dataset.trash === 'restore') undelete(btn.dataset.id);
    else purge(btn.dataset.id);
});

// Photos that fail to load get the placeholder. "error" does not bubble, hence the capture.
main.addEventListener('error', (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG' || img.src === NO_IMAGE) return;
    const { src } = img;
    window.caches?.open('photos').then(cache => cache.delete(src)).catch(() => {}); // retry it next time
    img.src = NO_IMAGE;
}, true);

// --- WATCH ACTIONS ---
const ACTIONS = { edit: openEditModal, sold: openSoldModal, restore: returnToCollection, share: shareWatch, delete: deleteWatch };

main.addEventListener('click', (e) => {
    const tile = e.target.closest('[data-card]');
    if (tile) openDetail(tile.dataset.card);
    if (e.target.closest('#fill-in-btn')) {
        openForm(missingSize()[0]);
        addForm.elements['Case Size'].focus();
    }
});

async function shareWatch(id) {
    const url = new URL(detailUrl(id), location.href).href;
    try {
        if (navigator.share) await navigator.share({ title: watchName(findWatch(id)), url });
        else {
            await navigator.clipboard.writeText(url);
            showToast('Link copied.');
        }
    } catch (err) {
        if (err.name !== 'AbortError') showToast(`Copy this link: ${url}`);
    }
}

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
    if (!confirm(`Move "${name}" back to your collection?`)) return;
    try {
        await confirmSave(updateWatch(id, { Status: 'In Collection' }), `"${name}" is back in your collection.`);
        switchTab('active');
        selectOnDesktop(id);
    } catch (err) {
        showToast(`Could not move "${name}": ${describeError(err)}`, true);
    }
}

// --- MODALS ---
function openModal(modal) {
    toastBanner.classList.add('hidden'); // it would cover the form on a phone
    modal.classList.remove('hidden');
    updateScrollLock();
}
// Stops the page behind from scrolling. On computers the details and the form sit beside the list, so it stays free.
function updateScrollLock() {
    const covered = isOpen(soldModal) || isOpen(accountModal) || (!desktop.matches && (isOpen(addModal) || isOpen(detailModal)));
    htmlElement.classList.toggle('modal-open', covered);
}
function closeModal(modal) {
    modal.classList.add('hidden');
    updateScrollLock();
}
[soldModal, accountModal].forEach(modal => modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(modal); }));
$('close-account-btn').addEventListener('click', () => closeModal(accountModal));
$('cancel-quick-sold-btn').addEventListener('click', () => closeModal(soldModal));

// A swipe on a window with nothing to scroll would otherwise scroll the list behind it.
[detailModal, addModal, soldModal, accountModal].forEach(modal => modal.addEventListener('touchmove', (e) => {
    const panel = e.target.closest('.modal-panel, #detail-panel');
    const canScroll = panel && panel.scrollHeight > panel.clientHeight;
    if (!canScroll && e.touches.length === 1 && e.cancelable) e.preventDefault(); // two fingers: allow zooming
}, { passive: false }));

document.addEventListener('keydown', (e) => {
    const dialog = [accountModal, soldModal].find(isOpen);
    const typing = e.target.closest?.('input, select, textarea');
    if (dialog) {
        if (e.key === 'Escape') closeModal(dialog);
    } else if (isOpen(addModal)) {
        if (e.key === 'Escape') closeForm();
    } else if (e.key === 'Escape') {
        if ($('more-menu') && isOpen($('more-menu'))) toggleMenu(false);
        else if (typing === searchInput) closeSearch();
        else if (!desktop.matches && isOpen(detailModal)) closeDetail();
    } else if (isOpen(detailModal) && !typing) {
        if (e.key === 'ArrowLeft') stepDetail(-1);
        if (e.key === 'ArrowRight') stepDetail(1);
    }
});

// --- WATCH DETAILS ---
// The open watch is kept in the address (#watch=ID), so Back closes it on phones and links can be shared.
// On computers the panel always shows a watch: the chosen one, or else the first in the list.
function detailId() {
    const match = location.hash.match(/^#watch=(.+)$/);
    try { return match && decodeURIComponent(match[1]); } catch { return null; }
}

const detailUrl = (id) => `#watch=${encodeURIComponent(id)}`;

function openDetail(id) {
    if (desktop.matches) {
        if (!isOpen(addModal) || closeForm()) selectOnDesktop(id);
        return;
    }
    history.pushState({ detail: true }, '', detailUrl(id));
    renderDetail();
    $('detail-panel').scrollTop = 0;
    $('detail-panel').focus();
}

// On phones this does nothing: there, the details page opens only when a watch is tapped.
function selectOnDesktop(id) {
    if (!desktop.matches) return;
    history.replaceState(null, '', detailUrl(id));
    renderDetail();
    $('detail-panel').scrollTop = 0;
}

function closeDetail() {
    if (history.state?.detail) return history.back(); // popstate then hides it
    history.replaceState(null, '', location.pathname + location.search);
    renderDetail();
}

function stepDetail(step) {
    const index = shownWatches.findIndex(w => w._id === openWatchId);
    const next = index >= 0 && shownWatches[index + step];
    if (!next) return;
    history.replaceState(history.state, '', detailUrl(next._id));
    renderDetail();
    $('detail-panel').scrollTop = 0;
    if (desktop.matches) main.querySelector(`[data-card="${CSS.escape(next._id)}"]`)?.scrollIntoView({ block: 'nearest' });
}

function renderDetail() {
    if (!hasLoaded) return;
    const id = detailId();
    let watch = id && allWatches.find(w => w._id === id);
    // A shared link may arrive before the data; give up only once the server has answered.
    if (id && !watch && (fromServer || id === openWatchId)) {
        history.replaceState(null, '', location.pathname + location.search);
        if (id !== openWatchId) showToast('That watch is no longer in the collection.', true);
    }
    if (desktop.matches && !shownWatches.includes(watch)) watch = shownWatches[0];

    const changed = openWatchId !== (watch?._id ?? null);
    openWatchId = watch?._id ?? null;
    detailModal.classList.toggle('hidden', !watch);
    updateScrollLock();
    main.querySelectorAll('[data-card]').forEach(tile => {
        const selected = desktop.matches && tile.dataset.card === openWatchId;
        tile.classList.toggle('selected', selected);
        if (selected) tile.setAttribute('aria-current', 'true');
        else tile.removeAttribute('aria-current');
    });
    if (!watch) return;

    const isSold = isWatchSold(watch);
    const price = isSold ? formatCurrency(getSoldPrice(watch)) : '';
    const missing = isOwner ? 'Not set' : '–';
    const pairs = (items, size) => items.map(([name, value]) => `
        <div class="min-w-0"><dt class="text-[13px] text-dim break-words">${esc(name)}</dt><dd class="mt-0.5 ${size} font-semibold break-words">${esc(value)}</dd></div>`).join('');
    const SPECS = ['Case Size', 'Lug-To-Lug', 'Movement', 'Sold Date'];
    const others = fieldNames(watch).filter(key => !SPECS.includes(key) && !IGNORE_KEYS.includes(key) && !DATE_KEYS.includes(key) && String(watch[key] ?? '').trim());

    $('detail-brand').textContent = watch.Brand || 'Unknown';
    $('detail-model').textContent = watch.Model || 'Unknown';
    const reference = String(watch.Reference || '').trim();
    $('detail-reference').textContent = `Ref. ${reference}`;
    $('detail-reference').classList.toggle('hidden', !reference || reference === String(watch.Model).trim());
    $('detail-specs').innerHTML = pairs([
        ['Case', sizeText(watch['Case Size']) || missing],
        ['Lug to lug', sizeText(watch['Lug-To-Lug']) || missing],
        ['Movement', watch.Movement || missing]
    ], 'text-lg leading-6');
    $('detail-fields').innerHTML = pairs(others.map(key => [key, watch[key]]), 'text-base');
    $('detail-fields').classList.toggle('hidden', !others.length);
    $('detail-dates').textContent = [
        getWatchDate(watch) && `Acquired ${dateText(getWatchDate(watch))}`,
        isSold && ['Sold', price && `for ${price}`, watch['Sold Date'] && `on ${dateText(watch['Sold Date'])}`].filter(Boolean).join(' ')
    ].filter(Boolean).join(' · ');
    $('detail-cost').textContent = costText(watch);
    $('detail-cost').parentElement.classList.toggle('hidden', !costText(watch));
    $('detail-notes').textContent = watch.Notes || '';
    $('detail-notes').classList.toggle('hidden', !String(watch.Notes || '').trim());

    // Rebuilt only when needed, so a sync does not close the open menu or lose the keyboard focus.
    const actions = `${watch._id} ${isOwner} ${isSold}`;
    if ($('detail-actions').dataset.for !== actions) {
        $('detail-actions').dataset.for = actions;
        $('detail-actions').innerHTML = isOwner ? `
            <button data-action="edit" class="btn btn-main flex-1">Edit</button>
            <button data-action="${isSold ? 'restore' : 'sold'}" class="btn flex-1">${isSold ? 'Return' : 'Mark sold'}</button>
            <div class="relative flex-none">
                <button id="more-btn" class="round-btn" style="width: 48px; height: 48px; border-radius: 24px" aria-label="More" aria-expanded="false" aria-controls="more-menu">${icon('<path stroke-width="3" d="M5 12h.01M12 12h.01M19 12h.01"/>')}</button>
                <div id="more-menu" class="hidden absolute right-0 bottom-14 w-48 rounded-2xl bg-raise border border-line overflow-hidden shadow-lg">
                    <button data-action="share" class="block w-full min-h-[48px] px-4 text-left">Share link</button>
                    <button data-action="delete" class="block w-full min-h-[48px] px-4 text-left text-danger border-t border-line">Delete</button>
                </div>
            </div>` : '<button data-action="share" class="btn flex-1">Share link</button>';
    }

    const index = shownWatches.indexOf(watch);
    $('detail-position').textContent = index < 0 ? '' : `${index + 1} of ${shownWatches.length}`;
    $('detail-prev-btn').disabled = index <= 0;
    $('detail-next-btn').disabled = index < 0 || index === shownWatches.length - 1;

    if (changed) $('detail-photo').classList.remove('fill');
    if (photoId(watch.ImageURL)) showUploadedPhoto(photoId(watch.ImageURL), watchName(watch));
    else showDetailPhoto(processImage(watch.ImageURL) || NO_IMAGE, watchName(watch));
}

function toggleMenu(open) {
    $('more-menu')?.classList.toggle('hidden', !open);
    $('more-btn')?.setAttribute('aria-expanded', open);
}
document.addEventListener('click', (e) => {
    if ($('more-menu')) toggleMenu(!!e.target.closest('#more-btn') && !isOpen($('more-menu')));
});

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

// Wide photos fill the space, with the empty sides cut off. Tall ones are shown whole.
$('detail-photo').addEventListener('load', ({ target }) => target.classList.toggle('fill', target.naturalWidth >= target.naturalHeight * 1.3));
$('detail-photo').addEventListener('error', (e) => { if (e.target.src !== NO_IMAGE) e.target.src = NO_IMAGE; });
$('detail-close-btn').addEventListener('click', closeDetail);
$('detail-prev-btn').addEventListener('click', () => stepDetail(-1));
$('detail-next-btn').addEventListener('click', () => stepDetail(1));
$('detail-actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) ACTIONS[btn.dataset.action](openWatchId);
});
window.addEventListener('popstate', renderDetail); // also fires when the #hash is edited
desktop.addEventListener('change', renderDetail);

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
    const id = quickSoldId;
    const name = watchName(findWatch(id));
    confirmQuickSoldBtn.disabled = true;
    quickSoldSpinner.classList.remove('hidden');
    try {
        await confirmSave(updateWatch(id, { Status: 'Sold', 'Sold Price': quickSoldPrice.value.trim(), 'Sold Date': $('quick-sold-date').value }), `"${name}" marked as Sold.`);
        closeModal(soldModal);
        switchTab('sold');
        selectOnDesktop(id);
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
    const row = document.createElement('label');
    row.className = 'row';
    const label = document.createElement('span');
    label.textContent = name;
    const input = document.createElement('input');
    input.type = 'text';
    input.name = name;
    input.value = value;
    row.append(label, input);
    customFields.append(row);
    return input;
}

// The usual movements are one tap; anything else is typed.
const MOVEMENTS = ['Quartz', 'Automatic', 'Kinetic', 'Manual'];
$('movement-seg').innerHTML = [...MOVEMENTS, 'Other'].map(name => `<button type="button" data-value="${name}" style="flex: 1 1 auto; padding: 0 6px; font-size: 14px">${name}</button>`).join('');
function showMovement(isOther) {
    const value = addForm.elements.Movement.value.trim();
    const other = isOther ?? (value !== '' && !MOVEMENTS.includes(value));
    $('movement-other').classList.toggle('hidden', !other);
    $('movement-seg').querySelectorAll('button').forEach(btn => btn.setAttribute('aria-pressed', other ? btn.dataset.value === 'Other' : btn.dataset.value === value));
}
$('movement-seg').addEventListener('click', (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    const input = addForm.elements.Movement;
    const isOther = btn.dataset.value === 'Other';
    const wasPressed = btn.getAttribute('aria-pressed') === 'true';
    if (!isOther) input.value = wasPressed ? '' : btn.dataset.value; // a second tap clears it
    else if (MOVEMENTS.includes(input.value)) input.value = '';
    showMovement(isOther);
    if (isOther) input.focus();
});

const showSoldRows = () => addForm.querySelectorAll('.sold-row').forEach(row => row.classList.toggle('hidden', $('form-status').value !== 'Sold'));
$('form-status').addEventListener('change', showSoldRows);

$('add-field-btn').addEventListener('click', () => {
    const name = (prompt('Name of the new field, for example "Water Resistance":') || '').trim();
    if (!name) return;
    const taken = [...STANDARD_FIELDS, ...PRIVATE_FIELDS, ...IGNORE_KEYS, ...DATE_KEYS, ...[...customFields.querySelectorAll('input')].map(i => i.name)];
    if (name.startsWith('_') || name.length > 40) return alert('Use up to 40 characters, not starting with an underscore.');
    if (taken.some(t => t.toLowerCase() === name.toLowerCase())) return alert(`"${name}" already exists.`);
    addCustomInput(name).focus();
});

function openForm(watch) {
    formRun++;
    editId = watch?._id || null;
    addForm.reset();
    customFields.replaceChildren();
    customFieldNames(allWatches).forEach(name => addCustomInput(name, watch?.[name] ?? ''));
    STANDARD_FIELDS.filter(name => name !== 'ImageURL').forEach(name => { addForm.elements[name].value = watch?.[name] ?? ''; });
    SIZE_FIELDS.forEach(name => { addForm.elements[name].value = sizeNumber(watch?.[name]) ?? watch?.[name] ?? ''; });
    showMovement();
    $('brand-list').innerHTML = [...new Set(allWatches.map(w => w.Brand).filter(Boolean))].sort().map(name => `<option value="${esc(name)}"></option>`).join('');
    addForm.elements['Purchase Date'].value = watch ? formatToISO(getWatchDate(watch)) : '';
    addForm.elements.Status.value = (watch ? isWatchSold(watch) : currentTab === 'sold') ? 'Sold' : 'In Collection';
    showSoldRows();
    submitBtn.disabled = false;
    submitSpinner.classList.add('hidden');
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
    $('form-title').textContent = editId ? 'Edit watch' : 'Add watch';
    formError.classList.add('hidden');
    openModal(addModal);
    addModal.querySelector('.modal-panel').scrollTop = 0;
}

// Returns false if there are changes and the user chose to keep them.
function closeForm() {
    const cost = readCost();
    const changed = JSON.stringify(readForm()) !== JSON.stringify(editOriginal) || cost.price !== costOriginal.price || cost.gift !== costOriginal.gift;
    const saving = isOpen(submitSpinner);
    const preparingPhoto = submitBtn.disabled;
    if (!saving && (changed || preparingPhoto) && !confirm('Discard your changes?')) return false;
    formRun++;
    photoRun++;
    closeModal(addModal);
    return true;
}
$('close-modal-btn').addEventListener('click', closeForm);

const chosenImage = () => newPhoto ? `photo:${newPhoto.id}` : keptPhoto || $('photo-link').value.trim();

function showPhotoMessage(text, isError = false) {
    $('photo-message').textContent = text;
    $('photo-message').className = `${text ? '' : 'hidden '}mt-2 text-sm ${isError ? 'text-danger' : 'text-dim'}`;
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

const SIZE_FIELDS = ['Case Size', 'Lug-To-Lug'];
function readForm() {
    const values = Object.fromEntries([...new FormData(addForm)].map(([key, value]) => [key, value.trim()]));
    SIZE_FIELDS.forEach(name => { if (sizeNumber(values[name])) values[name] = `${sizeNumber(values[name])}mm`; });
    return { ...values, ImageURL: chosenImage() };
}
const readCost = () => ({ price: $('form-purchase-price').value.trim(), gift: $('form-gift').checked });

function openEditModal(id) {
    const watch = findWatch(id);
    if (watch) openForm(watch);
}
$('add-btn').addEventListener('click', () => { if (!isOpen(addModal) || closeForm()) openForm(null); });

addForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    formError.classList.add('hidden');
    submitBtn.disabled = true;
    submitSpinner.classList.remove('hidden');
    const values = readForm();
    const run = formRun; // on computers, another watch may be opened while this one is saving
    try {
        const id = editId || doc(watchesRef()).id;
        const cost = readCost();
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
        if (run !== formRun) return;
        closeModal(addModal);
        if (!editId) closeSearch();
        if (!editId && currentView === 'stats') showView('collection');
        switchTab(values.Status === 'Sold' ? 'sold' : 'active');
        selectOnDesktop(id);
    } catch (err) {
        formError.textContent = err.code === 'permission-denied' && newPhoto
            ? 'Not saved: the Firestore rules need updating to allow photos (see README.md).'
            : `Not saved: ${describeError(err)}`;
        if (run !== formRun) return showToast(formError.textContent, true);
        formError.classList.remove('hidden');
        formError.scrollIntoView({ block: 'center' });
    } finally {
        if (run !== formRun) return;
        submitBtn.disabled = false;
        submitSpinner.classList.add('hidden');
    }
});

// --- RENDERING ---
searchInput.addEventListener('input', () => {
    if (currentView !== 'collection') showView('collection');
    else filterAndRender();
});
searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') searchInput.blur(); }); // hides the phone's keyboard
sortSelect.addEventListener('change', (e) => { currentSort = e.target.value; filterAndRender(); });

const tabWatches = (tab = currentTab) => allWatches.filter(watch => isWatchSold(watch) === (tab === 'sold'));
const movementOf = (watch) => String(watch.Movement || '').trim();
const missingSize = () => sortCollection(tabWatches('active'), 'date-desc').filter(w => !getWatchSize(w));

// [[value, count], ...], most common first. Blank values are left out.
function tally(values) {
    const counts = {};
    values.map(value => String(value || '').trim()).filter(Boolean).forEach(value => { counts[value] = (counts[value] || 0) + 1; });
    return Object.entries(counts).sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
}

function filterAndRender() {
    if (!hasLoaded) return;
    const subset = tabWatches();
    renderToolbar(subset);

    const term = searchInput.value.trim().toLowerCase();
    if (currentView === 'collection') {
        shownWatches = sortCollection(subset.filter(watch =>
            (!currentMovement || movementOf(watch) === currentMovement) &&
            fieldNames(watch).some(key => key !== 'ImageURL' && String(watch[key]).toLowerCase().includes(term))
        ), currentSort);
    } else if (currentView === 'timeline') {
        const sorted = sortCollection(tabWatches('active'), timelineOrder);
        const hasDate = (watch) => !!timelineYear(watch);
        shownWatches = [...sorted.filter(hasDate), ...sorted.filter(watch => !hasDate(watch))]; // undated ones last
    } else {
        shownWatches = sortCollection(subset, 'date-desc');
    }

    gallery.innerHTML = currentView === 'collection' ? shownWatches.map(tileHtml).join('') : '';
    $('timeline').innerHTML = currentView === 'timeline' ? timelineHtml(shownWatches) : '';
    if (currentView === 'stats') renderStats(subset);
    for (const view of ['gallery', 'timeline', 'stats']) $(view).classList.toggle('hidden', view !== (currentView === 'collection' ? 'gallery' : currentView));

    $('no-results').classList.toggle('hidden', shownWatches.length > 0 || currentView === 'stats');
    $('no-results').textContent = term || currentMovement ? 'No watches match. Try another movement or search.'
        : currentTab === 'sold' ? 'No sold watches yet.' : 'No watches yet.';

    photoObserver.disconnect();
    main.querySelectorAll('[data-photo]').forEach(img => photoObserver.observe(img));
    renderDetail();
}

const SORTS = {
    'date-desc': 'Newest', 'date-asc': 'Oldest', 'brand-asc': 'Brand A–Z', 'brand-desc': 'Brand Z–A',
    'size-asc': 'Smallest', 'size-desc': 'Largest', 'price-desc': 'Highest price', 'price-asc': 'Lowest price'
};

function renderToolbar(subset) {
    $('toolbar').classList.remove('hidden');
    $('shelf-seg').classList.toggle('hidden', currentView === 'timeline'); // the timeline has owned watches only
    $('order-seg').classList.toggle('hidden', currentView !== 'timeline');
    document.querySelectorAll('[data-order]').forEach(btn => btn.setAttribute('aria-pressed', btn.dataset.order === timelineOrder));
    $('sort-box').classList.toggle('hidden', currentView !== 'collection');
    $('active-count').textContent = tabWatches('active').length;
    $('sold-count').textContent = tabWatches('sold').length;
    document.querySelectorAll('[data-shelf]').forEach(btn => btn.setAttribute('aria-pressed', btn.dataset.shelf === currentTab));

    sortSelect.innerHTML = Object.entries(SORTS).filter(([key]) => currentTab === 'sold' || !key.startsWith('price'))
        .map(([key, label]) => `<option value="${key}">${label}</option>`).join('');
    sortSelect.value = currentSort;

    const movements = tally(subset.map(movementOf));
    if (!movements.some(([name]) => name === currentMovement)) currentMovement = '';
    const chip = (value, label) => `<button class="chip" data-movement="${esc(value)}" aria-pressed="${value === currentMovement}">${esc(label)}</button>`;
    const html = chip('', 'All') + movements.map(([name, count]) => chip(name, `${name} ${count}`)).join('');
    // Left alone when nothing changed, so the row keeps its sideways position.
    if ($('chips').dataset.html !== html) {
        const focused = document.activeElement?.dataset?.movement;
        $('chips').dataset.html = html;
        const { scrollLeft } = $('chips');
        $('chips').innerHTML = html;
        $('chips').scrollLeft = scrollLeft;
        if (focused !== undefined) [...$('chips').children].find(btn => btn.dataset.movement === focused)?.focus({ preventScroll: true });
    }
    $('chips').classList.toggle('hidden', currentView !== 'collection' || movements.length < 2);
}

function photoHtml(watch, className = '') {
    const photo = photoId(watch.ImageURL) && `${photoId(watch.ImageURL)}_thumb`;
    const isWaiting = photo && !photoData.has(photo);
    const src = photo ? photoData.get(photo) || BLANK : processImage(watch.ImageURL) || NO_IMAGE;
    return `<img ${isWaiting ? `data-photo="${esc(photo)}"` : ''} loading="lazy" src="${esc(src)}" alt="" class="photo ${className}">`;
}

function tileHtml(watch) {
    const price = isWatchSold(watch) ? formatCurrency(getSoldPrice(watch)) : '';
    return `
        <button data-card="${esc(watch._id)}" class="tile flex flex-col min-w-0 text-left">
            ${photoHtml(watch)}
            <span class="block w-full pt-2 px-1.5 pb-5">
                <span class="flex justify-between gap-2 text-[13px] text-dim"><span class="truncate">${esc(watch.Brand || 'Unknown')}</span><span class="text-ink font-semibold">${esc(price)}</span></span>
                <span class="line-clamp-2 mt-0.5 text-[15px] leading-5 font-semibold break-words">${esc(watch.Model || 'Unknown')}</span>
            </span>
        </button>`;
}

const timelineYear = (watch) => String(formatToISO(getWatchDate(watch))).match(/^\d{4}/)?.[0];

// Years with a few watches tell their stories; busier years show a grid of photos.
function timelineHtml(watches) {
    const years = new Map();
    watches.forEach(watch => {
        const year = timelineYear(watch) || 'No date';
        years.set(year, [...(years.get(year) || []), watch]);
    });

    return [...years].map(([year, items]) => `
        <section class="year border-t border-line pt-3.5 pb-5 lg:py-5">
            <div class="flex lg:block items-baseline justify-between mb-3 lg:mb-0">
                <h2 class="title text-3xl leading-9 tabular-nums">${year}</h2>
                ${items.length > 1 ? `<p class="text-sm text-dim">${items.length} watches</p>` : ''}
            </div>
            ${items.length < 3 ? `<div class="grid gap-3.5 lg:grid-cols-2">${items.map(watch => `
                <button data-card="${esc(watch._id)}" class="tile flex items-center gap-4 min-w-0 text-left">
                    <span class="block w-[104px] flex-none">${photoHtml(watch)}</span>
                    <span class="block min-w-0">
                        <span class="block text-[13px] text-dim">${esc(watch.Brand || 'Unknown')}</span>
                        <span class="block text-[17px] leading-[22px] font-semibold break-words">${esc(watch.Model || 'Unknown')}</span>
                        <span class="line-clamp-4 mt-1.5 text-[15px] leading-[21px] text-dim break-words">${esc(watch.Notes || '')}</span>
                    </span>
                </button>`).join('')}</div>`
            : `<div class="grid grid-cols-[repeat(auto-fill,minmax(82px,1fr))] gap-1">${items.map(watch => `
                <button data-card="${esc(watch._id)}" class="tile" aria-label="${esc(watchName(watch))}" title="${esc(watchName(watch))}">${photoHtml(watch)}</button>`).join('')}</div>`}
        </section>`).join('');
}

function renderStats(watches) {
    const isSoldTab = currentTab === 'sold';
    const count = (n) => `${n} ${n === 1 ? 'watch' : 'watches'}`;
    const brands = tally(watches.map(w => w.Brand || 'Unknown'));
    const movements = tally(watches.map(movementOf));

    // Headline
    let headline = '';
    if (isSoldTab) {
        const sales = watches.map(w => [currencyOf(getSoldPrice(w)), parsePriceValue(getSoldPrice(w))]).filter(([, amount]) => amount > 0);
        const whole = (amount, currency) => money(Math.round(amount), currency);
        headline = `${count(watches.length)} sold${sales.length ? ` for ${total(sales, whole)}` : ''}.`;
        if (sales.length > 1 && new Set(sales.map(([currency]) => currency)).size === 1) {
            headline += ` ${whole(sales.reduce((sum, [, amount]) => sum + amount, 0) / sales.length, sales[0][0])} on average.`;
        }
    } else {
        const first = watches.map(w => String(formatToISO(getWatchDate(w))).match(/^\d{4}/)?.[0]).filter(Boolean).sort()[0];
        headline = `${count(watches.length)} from ${brands.length} ${brands.length === 1 ? 'brand' : 'brands'}${first ? `, collected since ${first}` : ''}.`;
    }

    const heading = (text) => `<h2 class="mb-3 text-[17px] font-bold">${text}</h2>`;
    const bars = (rows) => rows.map(([name, n]) => `
        <div class="grid grid-cols-[88px_1fr] items-center gap-3 min-h-[30px] text-[15px]" title="${esc(name)}: ${n} of ${watches.length}">
            <span class="break-words min-w-0">${esc(name)}</span>
            <span class="flex items-center gap-2"><span class="h-3 rounded-r bg-acc" style="width: ${n / rows[0][1] * 82}%"></span><span class="font-semibold tabular-nums">${n}</span></span>
        </div>`).join('');

    const repeated = brands.filter(([, n]) => n > 1);
    const single = brands.filter(([, n]) => n === 1).map(([name]) => name);
    const sections = [];
    if (brands.length) sections.push(heading('Brands') + bars(repeated) + (single.length ? `<p class="mt-2.5 text-sm text-dim">${repeated.length ? 'One each: ' : ''}${esc(single.join(', '))}</p>` : ''));
    if (movements.length) sections.push(heading('Movement') + bars(movements));

    // One dot per watch, in whole millimetres
    const sizes = tally(watches.map(getWatchSize).filter(Boolean).map(Math.round)).map(([mm, n]) => [+mm, n]);
    if (sizes.length > 1) {
        const all = sizes.map(([mm]) => mm);
        const range = Array.from({ length: Math.max(...all) - Math.min(...all) + 1 }, (_, i) => Math.min(...all) + i);
        const dot = Math.min(12, Math.max(3, Math.floor(110 / sizes[0][1]) - 3));
        const amount = (mm) => sizes.find(([size]) => size === mm)?.[1] || 0;
        const labelEvery = Math.ceil(range.length / 12);
        sections.push(`${heading('Case size')}
            <div role="img" aria-label="${range.filter(amount).map(mm => `${mm} mm: ${amount(mm)}`).join(', ')}">
                <div class="flex items-end border-b border-line pb-1" style="height: ${sizes[0][1] * (dot + 3) + 8}px">${range.map(mm => `
                    <div class="flex-1 h-full flex flex-col items-center justify-end gap-[3px]" title="${mm} mm: ${count(amount(mm))}">${`<span class="flex-none rounded-full bg-acc" style="width: ${dot}px; height: ${dot}px"></span>`.repeat(amount(mm))}</div>`).join('')}</div>
                <div class="flex pt-1.5 text-[13px] text-dim tabular-nums">${range.map((mm, i) => `<span class="flex-1 text-center">${i % labelEvery ? '' : mm}</span>`).join('')}</div>
            </div>
            <p class="mt-2 text-sm text-dim">Millimetres, rounded.${sizes[0][1] > sizes[1][1] ? ` ${sizes[0][0]} mm is the most common.` : ''}</p>`);
    }
    const missing = isOwner && !isSoldTab ? missingSize().length : 0;
    if (missing) sections.push(`${heading('To complete')}
        <p class="mb-3 text-[15px] text-dim">${count(missing)} ${missing === 1 ? 'has' : 'have'} no case size yet. Only you see this.</p>
        <button id="fill-in-btn" class="btn">Fill in ${missing === 1 ? 'the size' : 'the first one'}</button>`);

    const cost = costSummary(watches);
    $('stats').innerHTML = `
        <p class="title mt-2 text-2xl leading-[31px]" style="text-wrap: balance">${esc(headline)}</p>
        ${cost ? `<p class="mt-3 text-[15px] text-dim flex items-center gap-2">${LOCK_ICON}<span>${esc(cost)}</span></p>` : ''}
        <div class="mt-7 grid gap-x-14 gap-y-8 lg:grid-cols-2">${sections.map(html => `<section class="min-w-0">${html}</section>`).join('')}</div>`;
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
