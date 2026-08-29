/* My Wallet — Personal Finance Manager — single-file app logic */
(function () {
'use strict';

/* ---------- from services/eventBus.js ---------- */
/* ==========================================================================
   services/eventBus.js — tiny pub/sub used as the app's state-management
   backbone. Services publish events after mutating IndexedDB; screens and
   components subscribe to know when to re-render. Deliberately minimal —
   no framework, no virtual DOM, just events + direct DOM updates.
   ========================================================================== */

const listeners = new Map();

const eventBus = {
  on(event, handler) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(handler);
    return () => eventBus.off(event, handler);
  },
  off(event, handler) {
    listeners.get(event)?.delete(handler);
  },
  emit(event, payload) {
    listeners.get(event)?.forEach((fn) => {
      try { fn(payload); } catch (e) { console.error(`[eventBus] handler error for "${event}"`, e); }
    });
    // wildcard listeners for debugging / global refresh
    listeners.get('*')?.forEach((fn) => fn({ event, payload }));
  },
};


/* Common event names (documented for reuse — not enforced):
   'data:changed'        -> generic "something changed, re-fetch" signal
   'transactions:changed'
   'accounts:changed'
   'categories:changed'
   'budgets:changed'
   'savings:changed'
   'loans:changed'
   'notes:changed'
   'route:changed'       -> { screen, params }
   'toast:show'          -> { message, type }
   'sw:updateAvailable'
*/


/* ---------- from storage/db.js ---------- */
/* ==========================================================================
   storage/db.js — IndexedDB helper layer
   A small promise-based wrapper around IndexedDB used as the app's primary,
   offline-first data store. Every service module talks to the database
   only through this file, so the storage engine can be swapped or extended
   (e.g. cloud sync) later without touching business logic.
   ========================================================================== */

const DB_NAME = 'MyWalletDB';
const DB_VERSION = 1;

/** Object store definitions: name -> { keyPath, indexes } */
const STORE_DEFS = {
  accounts: { keyPath: 'id', indexes: [] },
  categories: { keyPath: 'id', indexes: [{ name: 'type', keyPath: 'type' }] },
  transactions: {
    keyPath: 'id',
    indexes: [
      { name: 'date', keyPath: 'date' },
      { name: 'accountId', keyPath: 'accountId' },
      { name: 'categoryId', keyPath: 'categoryId' },
      { name: 'type', keyPath: 'type' },
    ],
  },
  budgets: { keyPath: 'id', indexes: [{ name: 'month', keyPath: 'month' }] },
  savings: { keyPath: 'id', indexes: [] },
  loans: { keyPath: 'id', indexes: [{ name: 'type', keyPath: 'type' }] },
  notes: { keyPath: 'id', indexes: [] },
  meta: { keyPath: 'key', indexes: [] },
};

let dbPromise = null;

function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = req.result;
      Object.entries(STORE_DEFS).forEach(([storeName, def]) => {
        let store;
        if (!db.objectStoreNames.contains(storeName)) {
          store = db.createObjectStore(storeName, { keyPath: def.keyPath });
        } else {
          store = req.transaction.objectStore(storeName);
        }
        def.indexes.forEach((idx) => {
          if (!store.indexNames.contains(idx.name)) {
            store.createIndex(idx.name, idx.keyPath, { unique: false });
          }
        });
      });
    };

    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => console.warn('[db] upgrade blocked by another open tab');
  });
  return dbPromise;
}

function tx(storeName, mode = 'readonly') {
  return openDB().then((db) => db.transaction(storeName, mode).objectStore(storeName));
}

/** Generic CRUD ------------------------------------------------------- */

const db = {
  async put(storeName, value) {
    const store = await tx(storeName, 'readwrite');
    return new Promise((resolve, reject) => {
      const req = store.put(value);
      req.onsuccess = () => resolve(value);
      req.onerror = () => reject(req.error);
    });
  },

  async bulkPut(storeName, values) {
    const store = await tx(storeName, 'readwrite');
    return new Promise((resolve, reject) => {
      values.forEach((v) => store.put(v));
      store.transaction.oncomplete = () => resolve(values);
      store.transaction.onerror = () => reject(store.transaction.error);
    });
  },

  async get(storeName, key) {
    const store = await tx(storeName);
    return new Promise((resolve, reject) => {
      const req = store.get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  },

  async getAll(storeName) {
    const store = await tx(storeName);
    return new Promise((resolve, reject) => {
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async getAllByIndex(storeName, indexName, value) {
    const store = await tx(storeName);
    return new Promise((resolve, reject) => {
      const req = store.index(indexName).getAll(value);
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  },

  async delete(storeName, key) {
    const store = await tx(storeName, 'readwrite');
    return new Promise((resolve, reject) => {
      const req = store.delete(key);
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  },

  async clear(storeName) {
    const store = await tx(storeName, 'readwrite');
    return new Promise((resolve, reject) => {
      const req = store.clear();
      req.onsuccess = () => resolve(true);
      req.onerror = () => reject(req.error);
    });
  },

  async count(storeName) {
    const store = await tx(storeName);
    return new Promise((resolve, reject) => {
      const req = store.count();
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },

  /** Export the entire database as a plain JSON-serialisable object. */
  async exportAll() {
    const out = { _meta: { app: 'My Wallet', exportedAt: new Date().toISOString(), version: DB_VERSION } };
    for (const storeName of Object.keys(STORE_DEFS)) {
      out[storeName] = await db.getAll(storeName);
    }
    return out;
  },

  /** Import a previously exported JSON object. Replaces existing data. */
  async importAll(data, { merge = false } = {}) {
    for (const storeName of Object.keys(STORE_DEFS)) {
      if (!Array.isArray(data[storeName])) continue;
      if (!merge) await db.clear(storeName);
      await db.bulkPut(storeName, data[storeName]);
    }
    return true;
  },

  storeNames: Object.keys(STORE_DEFS),
};



/* ---------- from storage/preferences.js ---------- */
/* ==========================================================================
   storage/preferences.js — LocalStorage wrapper for lightweight user
   preferences (theme, currency, last screen, onboarding flags...).
   IndexedDB remains the source of truth for financial data; this file is
   only for small, synchronous UI/UX settings.
   ========================================================================== */

const PREF_KEY = 'mywallet:preferences';

const DEFAULTS = {
  theme: 'light',
  currency: 'PKR',
  currencySymbol: '₨',
  onboardingDone: false,
  lastScreen: 'dashboard',
  monthStartDay: 1,
  hapticFeedback: true,
  installPromptDismissed: false,
  cloudSyncEnabled: false, // reserved for future cloud sync
};

function readAll() {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    return raw ? { ...DEFAULTS, ...JSON.parse(raw) } : { ...DEFAULTS };
  } catch (e) {
    console.warn('[preferences] read failed, using defaults', e);
    return { ...DEFAULTS };
  }
}

function writeAll(obj) {
  try {
    localStorage.setItem(PREF_KEY, JSON.stringify(obj));
  } catch (e) {
    console.warn('[preferences] write failed', e);
  }
}

const preferences = {
  getAll() {
    return readAll();
  },
  get(key) {
    return readAll()[key];
  },
  set(key, value) {
    const all = readAll();
    all[key] = value;
    writeAll(all);
    return value;
  },
  update(patch) {
    const all = { ...readAll(), ...patch };
    writeAll(all);
    return all;
  },
  reset() {
    writeAll({ ...DEFAULTS });
  },
};



/* ---------- from utils/formatters.js ---------- */
/* ==========================================================================
   utils/formatters.js — currency / number / text formatting helpers
   ========================================================================== */

function formatCurrency(amount, { showSymbol = true, decimals = 0 } = {}) {
  const symbol = preferences.get('currencySymbol') || '₨';
  const n = Number(amount) || 0;
  const abs = Math.abs(n);
  const formatted = abs.toLocaleString('en-PK', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
  const sign = n < 0 ? '-' : '';
  return `${sign}${showSymbol ? symbol + ' ' : ''}${formatted}`;
}

function formatCompact(amount) {
  const n = Number(amount) || 0;
  const abs = Math.abs(n);
  const symbol = preferences.get('currencySymbol') || '₨';
  let out;
  if (abs >= 10000000) out = (n / 10000000).toFixed(1) + 'Cr';
  else if (abs >= 100000) out = (n / 100000).toFixed(1) + 'L';
  else if (abs >= 1000) out = (n / 1000).toFixed(1) + 'K';
  else out = n.toFixed(0);
  return `${symbol} ${out}`;
}

function formatNumber(n, decimals = 0) {
  return Number(n || 0).toLocaleString('en-PK', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function truncate(str, len = 24) {
  if (!str) return '';
  return str.length > len ? str.slice(0, len - 1) + '…' : str;
}

function capitalize(str) {
  if (!str) return '';
  return str.charAt(0).toUpperCase() + str.slice(1);
}


/* ---------- from utils/dateUtils.js ---------- */
/* ==========================================================================
   utils/dateUtils.js — date helpers used across screens/services
   ========================================================================== */

function todayISO() {
  return new Date().toISOString();
}

function toDateInputValue(isoOrDate) {
  const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  const off = d.getTimezoneOffset();
  const local = new Date(d.getTime() - off * 60000);
  return local.toISOString().slice(0, 10);
}

function currentMonthKey(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
}

function monthLabel(monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
}

function isSameDay(a, b) {
  const da = new Date(a);
  const db = new Date(b);
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate();
}

function isToday(dateStr) {
  return isSameDay(dateStr, new Date());
}

function isThisMonth(dateStr, ref = new Date()) {
  const d = new Date(dateStr);
  return d.getFullYear() === ref.getFullYear() && d.getMonth() === ref.getMonth();
}

function formatDisplayDate(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-US', { day: '2-digit', month: 'short', year: 'numeric' });
}

function formatDisplayTime(dateStr) {
  const d = new Date(dateStr);
  return d.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
}

function formatRelativeGroup(dateStr) {
  if (isToday(dateStr)) return 'Today';
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  if (isSameDay(dateStr, yesterday)) return 'Yesterday';
  return formatDisplayDate(dateStr);
}

function daysBetween(a, b = new Date()) {
  const MS = 1000 * 60 * 60 * 24;
  return Math.round((new Date(a) - new Date(b)) / MS);
}

function last7Days() {
  const out = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    out.push(d);
  }
  return out;
}

function last6Months() {
  const out = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date();
    d.setMonth(d.getMonth() - i);
    out.push(currentMonthKey(d));
  }
  return out;
}


/* ---------- from utils/idGenerator.js ---------- */
/* ==========================================================================
   utils/idGenerator.js
   ========================================================================== */
function generateId(prefix = 'id') {
  const rand = Math.random().toString(36).slice(2, 9);
  const time = Date.now().toString(36);
  return `${prefix}_${time}_${rand}`;
}



/* ---------- from utils/validators.js ---------- */
/* ==========================================================================
   utils/validators.js — small, dependency-free validation helpers
   ========================================================================== */

function isPositiveNumber(value) {
  const n = Number(value);
  return !Number.isNaN(n) && n > 0;
}

function isNonEmpty(value) {
  return typeof value === 'string' ? value.trim().length > 0 : value != null;
}

function validateTransaction(txn) {
  const errors = {};
  if (!isPositiveNumber(txn.amount)) errors.amount = 'Enter an amount greater than 0';
  if (!txn.accountId) errors.accountId = 'Select an account';
  if (txn.type !== 'transfer' && !txn.categoryId) errors.categoryId = 'Select a category';
  if (txn.type === 'transfer' && !txn.toAccountId) errors.toAccountId = 'Select destination account';
  if (txn.type === 'transfer' && txn.toAccountId === txn.accountId) errors.toAccountId = 'Choose a different account';
  return { valid: Object.keys(errors).length === 0, errors };
}

function validateAccount(acc) {
  const errors = {};
  if (!isNonEmpty(acc.name)) errors.name = 'Enter an account name';
  return { valid: Object.keys(errors).length === 0, errors };
}

function validateBudget(b) {
  const errors = {};
  if (!b.categoryId) errors.categoryId = 'Select a category';
  if (!isPositiveNumber(b.amount)) errors.amount = 'Enter a budget amount';
  return { valid: Object.keys(errors).length === 0, errors };
}

function validateGoal(g) {
  const errors = {};
  if (!isNonEmpty(g.title)) errors.title = 'Enter a goal title';
  if (!isPositiveNumber(g.targetAmount)) errors.targetAmount = 'Enter a target amount';
  return { valid: Object.keys(errors).length === 0, errors };
}

function validateLoan(l) {
  const errors = {};
  if (!isNonEmpty(l.person)) errors.person = 'Enter a person/party name';
  if (!isPositiveNumber(l.amount)) errors.amount = 'Enter an amount';
  return { valid: Object.keys(errors).length === 0, errors };
}


/* ---------- from services/accountService.js ---------- */
/* ==========================================================================
   services/accountService.js — bank accounts / wallets CRUD
   ========================================================================== */

const ACCOUNT_TYPES = [
  { id: 'cash', label: 'Cash', icon: '💵' },
  { id: 'bank', label: 'Bank Account', icon: '🏦' },
  { id: 'card', label: 'Card', icon: '💳' },
  { id: 'mobile_wallet', label: 'Mobile Wallet', icon: '📱' },
  { id: 'savings', label: 'Savings', icon: '🐖' },
];

const ACCENT_COLORS = ['#B11226', '#3B82F6', '#22C55E', '#8B5CF6', '#F59E0B'];

const accountService = {
  async list() {
    const all = await db.getAll('accounts');
    return all.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  },

  async get(id) {
    return db.get('accounts', id);
  },

  async create(input) {
    const { valid, errors } = validateAccount(input);
    if (!valid) throw Object.assign(new Error('Invalid account'), { errors });
    const count = await db.count('accounts');
    const account = {
      id: generateId('acc'),
      name: input.name.trim(),
      type: input.type || 'cash',
      icon: input.icon || (ACCOUNT_TYPES.find((t) => t.id === input.type)?.icon ?? '💰'),
      color: input.color || ACCENT_COLORS[count % ACCENT_COLORS.length],
      balance: Number(input.openingBalance) || 0,
      openingBalanceDate: input.openingBalanceDate || todayISO(),
      includeInTotal: input.includeInTotal !== false,
      order: count,
      createdAt: todayISO(),
    };
    await db.put('accounts', account);
    eventBus.emit('accounts:changed');
    eventBus.emit('data:changed');
    return account;
  },

  async update(id, patch) {
    const existing = await db.get('accounts', id);
    if (!existing) throw new Error('Account not found');
    const updated = { ...existing, ...patch };
    await db.put('accounts', updated);
    eventBus.emit('accounts:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  /** Adjust balance by a signed delta (positive = credit, negative = debit). */
  async adjustBalance(id, delta) {
    const acc = await db.get('accounts', id);
    if (!acc) return null;
    acc.balance = Number((acc.balance + delta).toFixed(2));
    await db.put('accounts', acc);
    eventBus.emit('accounts:changed');
    return acc;
  },

  async remove(id) {
    await db.delete('accounts', id);
    eventBus.emit('accounts:changed');
    eventBus.emit('data:changed');
  },

  async totalBalance({ includeExcluded = false } = {}) {
    const all = await accountService.list();
    return all
      .filter((a) => includeExcluded || a.includeInTotal)
      .reduce((sum, a) => sum + (a.balance || 0), 0);
  },
};



/* ---------- from services/categoryService.js ---------- */
/* ==========================================================================
   services/categoryService.js — categories & sub-categories CRUD
   ========================================================================== */

const categoryService = {
  async list(type = null) {
    const all = await db.getAll('categories');
    const sorted = all.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    return type ? sorted.filter((c) => c.type === type) : sorted;
  },

  async get(id) {
    return db.get('categories', id);
  },

  async create(input) {
    const count = await db.count('categories');
    const category = {
      id: generateId('cat'),
      name: input.name.trim(),
      type: input.type || 'expense',
      icon: input.icon || '🏷️',
      color: input.color || '#B11226',
      subcategories: input.subcategories || [],
      order: count,
      createdAt: todayISO(),
    };
    await db.put('categories', category);
    eventBus.emit('categories:changed');
    eventBus.emit('data:changed');
    return category;
  },

  async update(id, patch) {
    const existing = await db.get('categories', id);
    if (!existing) throw new Error('Category not found');
    const updated = { ...existing, ...patch };
    await db.put('categories', updated);
    eventBus.emit('categories:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async remove(id) {
    await db.delete('categories', id);
    eventBus.emit('categories:changed');
    eventBus.emit('data:changed');
  },

  async addSubcategory(categoryId, name) {
    const cat = await db.get('categories', categoryId);
    if (!cat) throw new Error('Category not found');
    cat.subcategories = cat.subcategories || [];
    cat.subcategories.push({ id: generateId('sub'), name: name.trim() });
    await db.put('categories', cat);
    eventBus.emit('categories:changed');
    return cat;
  },

  async removeSubcategory(categoryId, subId) {
    const cat = await db.get('categories', categoryId);
    if (!cat) return;
    cat.subcategories = (cat.subcategories || []).filter((s) => s.id !== subId);
    await db.put('categories', cat);
    eventBus.emit('categories:changed');
  },
};



/* ---------- from services/transactionService.js ---------- */
/* ==========================================================================
   services/transactionService.js — income / expense / transfer transactions.
   Owns the logic that keeps account balances in sync whenever a transaction
   is created, edited, or deleted.
   ========================================================================== */

/** Apply a transaction's effect on account balances. sign = +1 to apply, -1 to reverse. */
async function applyBalanceEffect(txn, sign = 1) {
  if (txn.type === 'income') {
    await accountService.adjustBalance(txn.accountId, sign * txn.amount);
  } else if (txn.type === 'expense') {
    await accountService.adjustBalance(txn.accountId, -sign * txn.amount);
  } else if (txn.type === 'transfer') {
    await accountService.adjustBalance(txn.accountId, -sign * txn.amount);
    await accountService.adjustBalance(txn.toAccountId, sign * txn.amount);
  }
}

const transactionService = {
  async list() {
    const all = await db.getAll('transactions');
    return all.sort((a, b) => new Date(b.date) - new Date(a.date));
  },

  async get(id) {
    return db.get('transactions', id);
  },

  async create(input) {
    const { valid, errors } = validateTransaction(input);
    if (!valid) throw Object.assign(new Error('Invalid transaction'), { errors });

    const txn = {
      id: generateId('txn'),
      type: input.type, // income | expense | transfer
      amount: Number(input.amount),
      accountId: input.accountId,
      toAccountId: input.type === 'transfer' ? input.toAccountId : null,
      categoryId: input.type !== 'transfer' ? input.categoryId : null,
      subcategoryId: input.subcategoryId || null,
      note: (input.note || '').trim(),
      date: input.date || todayISO(),
      createdAt: todayISO(),
    };
    await db.put('transactions', txn);
    await applyBalanceEffect(txn, 1);
    eventBus.emit('transactions:changed');
    eventBus.emit('data:changed');
    return txn;
  },

  async update(id, patch) {
    const existing = await db.get('transactions', id);
    if (!existing) throw new Error('Transaction not found');
    // reverse old effect, apply new
    await applyBalanceEffect(existing, -1);
    const updated = { ...existing, ...patch, amount: Number(patch.amount ?? existing.amount) };
    await db.put('transactions', updated);
    await applyBalanceEffect(updated, 1);
    eventBus.emit('transactions:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async remove(id) {
    const existing = await db.get('transactions', id);
    if (!existing) return;
    await applyBalanceEffect(existing, -1);
    await db.delete('transactions', id);
    eventBus.emit('transactions:changed');
    eventBus.emit('data:changed');
  },

  async listToday() {
    const all = await transactionService.list();
    return all.filter((t) => isToday(t.date));
  },

  async listThisMonth(ref = new Date()) {
    const all = await transactionService.list();
    return all.filter((t) => isThisMonth(t.date, ref));
  },

  async listByAccount(accountId) {
    return db.getAllByIndex('transactions', 'accountId', accountId);
  },

  async listByCategory(categoryId) {
    return db.getAllByIndex('transactions', 'categoryId', categoryId);
  },

  async listByDateRange(startDate, endDate) {
    const all = await transactionService.list();
    const s = new Date(startDate).getTime();
    const e = new Date(endDate).getTime();
    return all.filter((t) => {
      const d = new Date(t.date).getTime();
      return d >= s && d <= e;
    });
  },

  totals(transactions) {
    return transactions.reduce(
      (acc, t) => {
        if (t.type === 'income') acc.income += t.amount;
        else if (t.type === 'expense') acc.expense += t.amount;
        return acc;
      },
      { income: 0, expense: 0 }
    );
  },
};



/* ---------- from services/budgetService.js ---------- */
/* ==========================================================================
   services/budgetService.js — per-category monthly budget management
   ========================================================================== */

const budgetService = {
  async list(month = currentMonthKey()) {
    return db.getAllByIndex('budgets', 'month', month);
  },

  async create(input) {
    const { valid, errors } = validateBudget(input);
    if (!valid) throw Object.assign(new Error('Invalid budget'), { errors });
    const budget = {
      id: generateId('bud'),
      categoryId: input.categoryId,
      amount: Number(input.amount),
      month: input.month || currentMonthKey(),
      createdAt: todayISO(),
    };
    await db.put('budgets', budget);
    eventBus.emit('budgets:changed');
    eventBus.emit('data:changed');
    return budget;
  },

  async update(id, patch) {
    const existing = await db.get('budgets', id);
    if (!existing) throw new Error('Budget not found');
    const updated = { ...existing, ...patch };
    await db.put('budgets', updated);
    eventBus.emit('budgets:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async remove(id) {
    await db.delete('budgets', id);
    eventBus.emit('budgets:changed');
    eventBus.emit('data:changed');
  },

  /** Returns budgets for the month enriched with spent amount + percentage. */
  async listWithProgress(month = currentMonthKey()) {
    const [budgets, txns] = await Promise.all([
      budgetService.list(month),
      transactionService.listThisMonth(new Date(`${month}-01`)),
    ]);
    const expenses = txns.filter((t) => t.type === 'expense');
    return budgets.map((b) => {
      const spent = expenses
        .filter((t) => t.categoryId === b.categoryId)
        .reduce((sum, t) => sum + t.amount, 0);
      const pct = b.amount > 0 ? Math.min(100, Math.round((spent / b.amount) * 100)) : 0;
      return { ...b, spent, remaining: Math.max(0, b.amount - spent), pct, overBudget: spent > b.amount };
    });
  },
};



/* ---------- from services/savingsService.js ---------- */
/* ==========================================================================
   services/savingsService.js — savings & investment goals
   ========================================================================== */

const savingsService = {
  async list() {
    const all = await db.getAll('savings');
    return all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  },

  async get(id) {
    return db.get('savings', id);
  },

  async create(input) {
    const { valid, errors } = validateGoal(input);
    if (!valid) throw Object.assign(new Error('Invalid goal'), { errors });
    const goal = {
      id: generateId('sav'),
      title: input.title.trim(),
      kind: input.kind || 'saving', // saving | investment
      icon: input.icon || '🎯',
      color: input.color || '#8B5CF6',
      targetAmount: Number(input.targetAmount),
      currentAmount: Number(input.currentAmount) || 0,
      deadline: input.deadline || null,
      contributions: [],
      createdAt: todayISO(),
    };
    await db.put('savings', goal);
    eventBus.emit('savings:changed');
    eventBus.emit('data:changed');
    return goal;
  },

  async update(id, patch) {
    const existing = await db.get('savings', id);
    if (!existing) throw new Error('Goal not found');
    const updated = { ...existing, ...patch };
    await db.put('savings', updated);
    eventBus.emit('savings:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async contribute(id, amount, note = '') {
    const goal = await db.get('savings', id);
    if (!goal) throw new Error('Goal not found');
    goal.currentAmount = Number((goal.currentAmount + Number(amount)).toFixed(2));
    goal.contributions = goal.contributions || [];
    goal.contributions.push({ amount: Number(amount), note, date: todayISO() });
    await db.put('savings', goal);
    eventBus.emit('savings:changed');
    eventBus.emit('data:changed');
    return goal;
  },

  async remove(id) {
    await db.delete('savings', id);
    eventBus.emit('savings:changed');
    eventBus.emit('data:changed');
  },
};



/* ---------- from services/loanService.js ---------- */
/* ==========================================================================
   services/loanService.js — money lent to / borrowed from people
   ========================================================================== */

const loanService = {
  async list(type = null) {
    const all = await db.getAll('loans');
    const sorted = all.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    return type ? sorted.filter((l) => l.type === type) : sorted;
  },

  async get(id) {
    return db.get('loans', id);
  },

  async create(input) {
    const { valid, errors } = validateLoan(input);
    if (!valid) throw Object.assign(new Error('Invalid loan'), { errors });
    const loan = {
      id: generateId('loan'),
      type: input.type || 'lent', // lent | borrowed
      person: input.person.trim(),
      amount: Number(input.amount),
      paidAmount: 0,
      date: input.date || todayISO(), // "Given Date" for lent, "Borrowed Date" for borrowed
      dueDate: input.dueDate || null,
      note: input.note || '',
      status: 'open', // open | settled
      history: [{ amount: Number(input.amount), note: 'Initial amount', date: todayISO() }],
      createdAt: todayISO(),
    };
    await db.put('loans', loan);
    eventBus.emit('loans:changed');
    eventBus.emit('data:changed');
    return loan;
  },

  async recordPayment(id, amount, note = '') {
    const loan = await db.get('loans', id);
    if (!loan) throw new Error('Loan not found');
    loan.paidAmount = Number((loan.paidAmount + Number(amount)).toFixed(2));
    loan.history = loan.history || [];
    loan.history.push({ amount: Number(amount), note: note || 'Repayment', date: todayISO() });
    if (loan.paidAmount >= loan.amount) loan.status = 'settled';
    await db.put('loans', loan);
    eventBus.emit('loans:changed');
    eventBus.emit('data:changed');
    return loan;
  },

  async update(id, patch) {
    const existing = await db.get('loans', id);
    if (!existing) throw new Error('Loan not found');
    const updated = { ...existing, ...patch };
    await db.put('loans', updated);
    eventBus.emit('loans:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async remove(id) {
    await db.delete('loans', id);
    eventBus.emit('loans:changed');
    eventBus.emit('data:changed');
  },

  async totals() {
    const all = await loanService.list();
    const open = all.filter((l) => l.status === 'open');
    const lent = open.filter((l) => l.type === 'lent').reduce((s, l) => s + (l.amount - l.paidAmount), 0);
    const borrowed = open.filter((l) => l.type === 'borrowed').reduce((s, l) => s + (l.amount - l.paidAmount), 0);
    return { lent, borrowed, net: lent - borrowed };
  },
};



/* ---------- from services/noteService.js ---------- */
/* ==========================================================================
   services/noteService.js — special notes (reminders, financial notes)
   ========================================================================== */

const NOTE_COLORS = ['#FFF7E0', '#E9F6FF', '#F1E9FF', '#E9FFF1', '#FFE9EC'];

const noteService = {
  async list() {
    const all = await db.getAll('notes');
    return all.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return new Date(b.updatedAt || b.createdAt) - new Date(a.updatedAt || a.createdAt);
    });
  },

  async get(id) {
    return db.get('notes', id);
  },

  async create(input) {
    const count = await db.count('notes');
    const note = {
      id: generateId('note'),
      title: (input.title || '').trim(),
      text: (input.text || '').trim(),
      pinned: !!input.pinned,
      color: input.color || NOTE_COLORS[count % NOTE_COLORS.length],
      createdAt: todayISO(),
      updatedAt: todayISO(),
    };
    await db.put('notes', note);
    eventBus.emit('notes:changed');
    eventBus.emit('data:changed');
    return note;
  },

  async update(id, patch) {
    const existing = await db.get('notes', id);
    if (!existing) throw new Error('Note not found');
    const updated = { ...existing, ...patch, updatedAt: todayISO() };
    await db.put('notes', updated);
    eventBus.emit('notes:changed');
    eventBus.emit('data:changed');
    return updated;
  },

  async togglePin(id) {
    const note = await db.get('notes', id);
    if (!note) return;
    note.pinned = !note.pinned;
    await db.put('notes', note);
    eventBus.emit('notes:changed');
    return note;
  },

  async remove(id) {
    await db.delete('notes', id);
    eventBus.emit('notes:changed');
    eventBus.emit('data:changed');
  },
};



/* ---------- from services/exportService.js ---------- */
/* ==========================================================================
   services/exportService.js — data import / export
   CSV and JSON are implemented natively (zero dependencies, always work
   offline). XLSX (SheetJS), PDF (jsPDF) and JPEG (html2canvas) use small
   vendor libraries loaded from CDN and cached by the service worker on
   first visit, so exports keep working offline after that first load.
   ========================================================================== */

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function buildTransactionRows() {
  const [txns, accounts, categories] = await Promise.all([
    transactionService.list(),
    accountService.list(),
    categoryService.list(),
  ]);
  const accMap = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c.name]));
  return txns.map((t) => ({
    Date: formatDisplayDate(t.date),
    Type: t.type,
    Amount: t.amount,
    Account: accMap[t.accountId] || '',
    ToAccount: t.toAccountId ? accMap[t.toAccountId] || '' : '',
    Category: t.categoryId ? catMap[t.categoryId] || '' : '',
    Note: t.note || '',
  }));
}

/** Detailed 7-column row shape used by History's filtered exports:
 *  Date, Bank Account, Category, Sub-Category, Description, Transaction Type, Amount. */
function buildDetailedRows(transactions, accounts, categories) {
  const accMap = Object.fromEntries(accounts.map((a) => [a.id, a.name]));
  const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
  return transactions.map((t) => {
    const cat = t.categoryId ? catMap[t.categoryId] : null;
    const sub = cat?.subcategories?.find((s) => s.id === t.subcategoryId);
    return {
      Date: formatDisplayDate(t.date),
      'Bank Account': t.type === 'transfer' ? `${accMap[t.accountId] || ''} → ${accMap[t.toAccountId] || ''}` : accMap[t.accountId] || '',
      Category: cat?.name || (t.type === 'transfer' ? 'Transfer' : ''),
      'Sub-Category': sub?.name || '',
      Description: t.note || '',
      'Transaction Type': t.type.charAt(0).toUpperCase() + t.type.slice(1),
      Amount: t.amount,
    };
  });
}

const exportService = {
  async toCSV() {
    const rows = await buildTransactionRows();
    if (!rows.length) throw new Error('No transactions to export');
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(','))];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    download(blob, `my-wallet-transactions-${Date.now()}.csv`);
  },

  async toJSON() {
    const data = await db.exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    download(blob, `my-wallet-backup-${Date.now()}.json`);
  },

  async fromJSONFile(file, { merge = false } = {}) {
    const text = await file.text();
    const data = JSON.parse(text);
    await db.importAll(data, { merge });
  },

  async toXLSX() {
    if (typeof window.XLSX === 'undefined') {
      throw new Error('XLSX export needs an internet connection the first time (library not cached yet).');
    }
    const rows = await buildTransactionRows();
    if (!rows.length) throw new Error('No transactions to export');
    const ws = window.XLSX.utils.json_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, 'Transactions');
    window.XLSX.writeFile(wb, `my-wallet-transactions-${Date.now()}.xlsx`);
  },

  async toPDF() {
    if (typeof window.jspdf === 'undefined') {
      throw new Error('PDF export needs an internet connection the first time (library not cached yet).');
    }
    const rows = await buildTransactionRows();
    if (!rows.length) throw new Error('No transactions to export');
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();
    doc.setFontSize(16);
    doc.text('My Wallet — Transactions', 14, 16);
    doc.setFontSize(9);
    let y = 26;
    const headers = Object.keys(rows[0]);
    doc.text(headers.join('  |  '), 14, y);
    y += 6;
    rows.forEach((r) => {
      if (y > 280) { doc.addPage(); y = 16; }
      doc.text(headers.map((h) => String(r[h])).join('  |  '), 14, y);
      y += 6;
    });
    doc.save(`my-wallet-transactions-${Date.now()}.pdf`);
  },

  async toJPEG(elementId = 'app-root') {
    if (typeof window.html2canvas === 'undefined') {
      throw new Error('Image export needs an internet connection the first time (library not cached yet).');
    }
    const el = document.getElementById(elementId);
    const canvas = await window.html2canvas(el, { backgroundColor: '#F2F4F8', scale: 3 });
    canvas.toBlob((blob) => download(blob, `my-wallet-receipt-${Date.now()}.jpg`), 'image/jpeg', 0.95);
  },

  /* ------------------------------------------------------------------
     Filtered exports — used by Transaction History's Export sheet.
     Operate only on the transactions passed in (i.e. whatever the
     currently-applied filters produced), never the full dataset.
     Column set: Date, Bank Account, Category, Sub-Category,
     Description, Transaction Type, Amount.
     ------------------------------------------------------------------ */

  async filteredToCSV(transactions, accounts, categories) {
    const rows = buildDetailedRows(transactions, accounts, categories);
    if (!rows.length) throw new Error('No transactions match the current filters');
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(','))];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    download(blob, `my-wallet-history-${Date.now()}.csv`);
  },

  async filteredToXLSX(transactions, accounts, categories) {
    if (typeof window.XLSX === 'undefined') {
      throw new Error('XLSX export needs an internet connection the first time (library not cached yet).');
    }
    const rows = buildDetailedRows(transactions, accounts, categories);
    if (!rows.length) throw new Error('No transactions match the current filters');
    const ws = window.XLSX.utils.json_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, 'Transaction History');
    window.XLSX.writeFile(wb, `my-wallet-history-${Date.now()}.xlsx`);
  },

  async filteredToJSON(transactions, accounts, categories) {
    const rows = buildDetailedRows(transactions, accounts, categories);
    if (!rows.length) throw new Error('No transactions match the current filters');
    const blob = new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' });
    download(blob, `my-wallet-history-${Date.now()}.json`);
  },

  async filteredToPDF(transactions, accounts, categories, meta = {}) {
    if (typeof window.jspdf === 'undefined') {
      throw new Error('PDF export needs an internet connection the first time (library not cached yet).');
    }
    const rows = buildDetailedRows(transactions, accounts, categories);
    if (!rows.length) throw new Error('No transactions match the current filters');
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF();

    doc.setFontSize(16);
    doc.setTextColor(20);
    doc.text('My Wallet — Transaction History Report', 14, 16);

    doc.setFontSize(9);
    doc.setTextColor(120);
    doc.text(`Generated: ${new Date().toLocaleString()}`, 14, 23);
    let y = 23;
    if (meta.filterSummary) {
      y += 5;
      doc.text(`Filters applied: ${meta.filterSummary}`, 14, y);
    }

    y += 9;
    doc.setTextColor(20);
    doc.setFont(undefined, 'bold');
    doc.text('Date | Bank Account | Category | Sub-Category | Description | Type | Amount', 14, y);
    doc.setFont(undefined, 'normal');
    y += 6;
    doc.setDrawColor(220);
    doc.line(14, y - 4, 196, y - 4);

    rows.forEach((r) => {
      if (y > 275) { doc.addPage(); y = 16; }
      const line = [r.Date, r['Bank Account'], r.Category, r['Sub-Category'], r.Description, r['Transaction Type'], String(r.Amount)]
        .map((v) => v || '-')
        .join(' | ');
      doc.text(line, 14, y);
      y += 6;
    });

    if (meta.totals) {
      y += 4;
      if (y > 270) { doc.addPage(); y = 16; }
      doc.setDrawColor(20);
      doc.line(14, y - 4, 196, y - 4);
      doc.setFont(undefined, 'bold');
      doc.text(
        `Total Income: ${meta.totals.income}     Total Expenses: ${meta.totals.expense}     Net Balance: ${meta.totals.net}`,
        14,
        y
      );
    }

    doc.save(`my-wallet-history-${Date.now()}.pdf`);
  },

  /* ------------------------------------------------------------------
     Generic "simple table" exports — shared by Budget, Savings and
     Loan & Lend, which only ever need one clean table, not a full
     multi-section report.
     ------------------------------------------------------------------ */
  async simpleToCSV(rows, filenamePrefix) {
    if (!rows.length) throw new Error('Nothing to export');
    const headers = Object.keys(rows[0]);
    const lines = [headers.join(','), ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(','))];
    download(new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' }), `my-wallet-${filenamePrefix}-${Date.now()}.csv`);
  },

  async simpleToXLSX(rows, sheetName, filenamePrefix) {
    if (typeof window.XLSX === 'undefined') {
      throw new Error('XLSX export needs an internet connection the first time (library not cached yet).');
    }
    if (!rows.length) throw new Error('Nothing to export');
    const ws = window.XLSX.utils.json_to_sheet(rows);
    const wb = window.XLSX.utils.book_new();
    window.XLSX.utils.book_append_sheet(wb, ws, sheetName.slice(0, 31));
    window.XLSX.writeFile(wb, `my-wallet-${filenamePrefix}-${Date.now()}.xlsx`);
  },

  async simpleToJSON(rows, filenamePrefix) {
    if (!rows.length) throw new Error('Nothing to export');
    download(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), `my-wallet-${filenamePrefix}-${Date.now()}.json`);
  },

  async simpleToPDF({ title, subtitle, rows, filenamePrefix, landscape = false }) {
    if (typeof window.jspdf === 'undefined') {
      throw new Error('PDF export needs an internet connection the first time (library not cached yet).');
    }
    if (!rows.length) throw new Error('Nothing to export');
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF(landscape ? { orientation: 'landscape' } : {});
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    doc.setFontSize(16);
    doc.setTextColor(20);
    doc.text(title, 14, 16);
    doc.setFontSize(9);
    doc.setTextColor(120);
    if (subtitle) doc.text(subtitle, 14, 23);
    doc.text(`Generated: ${new Date().toLocaleString()}`, 14, subtitle ? 29 : 23);

    let y = subtitle ? 38 : 32;
    const headers = Object.keys(rows[0]);
    doc.setTextColor(20);
    doc.setFont(undefined, 'bold');
    doc.text(headers.join('   |   '), 14, y);
    doc.setFont(undefined, 'normal');
    y += 6;
    doc.setDrawColor(220);
    doc.line(14, y - 4, pageWidth - 14, y - 4);

    rows.forEach((r) => {
      if (y > pageHeight - 15) { doc.addPage(); y = 16; }
      doc.text(headers.map((h) => String(r[h] ?? '-')).join('   |   '), 14, y);
      y += 6;
    });

    doc.save(`my-wallet-${filenamePrefix}-${Date.now()}.pdf`);
  },

  /* ------------------------------------------------------------------
     Summary — multi-section export covering overview, categories,
     accounts, loans and savings for the selected date range.
     ------------------------------------------------------------------ */
  async summaryToCSV(data) {
    const blocks = [];
    blocks.push(`My Wallet Summary Report,${data.range.from} to ${data.range.to} (${data.range.totalDays} days)`);
    blocks.push('');
    blocks.push('OVERVIEW');
    blocks.push('Metric,Value');
    blocks.push(`Total Income,${data.overview.income}`);
    blocks.push(`Total Expenses,${data.overview.expense}`);
    blocks.push(`Net Balance,${data.overview.net}`);
    blocks.push(`Total Transactions,${data.overview.totalTransactions}`);
    blocks.push('');
    blocks.push('CATEGORY SUMMARY');
    blocks.push('Category,Total,Percent of Expenses');
    data.categories.forEach((c) => blocks.push(`${csvEscape(c.name)},${c.total},${c.pct}%`));
    blocks.push('');
    blocks.push('BANK ACCOUNTS SUMMARY');
    blocks.push('Account,Type,Opening Balance,Closing Balance,Transactions');
    data.accounts.forEach((a) => blocks.push(`${csvEscape(a.name)},${csvEscape(a.type)},${a.opening},${a.closing},${a.txnCount}`));
    blocks.push('');
    blocks.push('LOAN & LEND SUMMARY');
    blocks.push('Metric,Value');
    blocks.push(`Total Lend Amount,${data.loans.lend}`);
    blocks.push(`Total Loan Amount,${data.loans.loan}`);
    blocks.push('');
    blocks.push('SAVINGS & INVESTMENTS SUMMARY');
    blocks.push('Metric,Value');
    blocks.push(`Total Savings,${data.savings.totalSaved}`);
    blocks.push(`Total Investments,${data.savings.totalInvested}`);
    download(new Blob([blocks.join('\n')], { type: 'text/csv;charset=utf-8;' }), `my-wallet-summary-${Date.now()}.csv`);
  },

  async summaryToXLSX(data) {
    if (typeof window.XLSX === 'undefined') {
      throw new Error('XLSX export needs an internet connection the first time (library not cached yet).');
    }
    const wb = window.XLSX.utils.book_new();
    const overviewRows = [
      { Metric: 'Date Range', Value: `${data.range.from} to ${data.range.to}` },
      { Metric: 'Total Days', Value: data.range.totalDays },
      { Metric: 'Total Income', Value: data.overview.income },
      { Metric: 'Total Expenses', Value: data.overview.expense },
      { Metric: 'Net Balance', Value: data.overview.net },
      { Metric: 'Total Transactions', Value: data.overview.totalTransactions },
    ];
    window.XLSX.utils.book_append_sheet(wb, window.XLSX.utils.json_to_sheet(overviewRows), 'Overview');
    window.XLSX.utils.book_append_sheet(
      wb,
      window.XLSX.utils.json_to_sheet(data.categories.map((c) => ({ Category: c.name, Total: c.total, 'Percent of Expenses': `${c.pct}%` }))),
      'Categories'
    );
    window.XLSX.utils.book_append_sheet(
      wb,
      window.XLSX.utils.json_to_sheet(data.accounts.map((a) => ({ Account: a.name, Type: a.type, 'Opening Balance': a.opening, 'Closing Balance': a.closing, Transactions: a.txnCount }))),
      'Accounts'
    );
    window.XLSX.utils.book_append_sheet(
      wb,
      window.XLSX.utils.json_to_sheet([{ 'Total Lend Amount': data.loans.lend, 'Total Loan Amount': data.loans.loan }]),
      'Loan & Lend'
    );
    window.XLSX.utils.book_append_sheet(
      wb,
      window.XLSX.utils.json_to_sheet([{ 'Total Savings': data.savings.totalSaved, 'Total Investments': data.savings.totalInvested }]),
      'Savings & Investments'
    );
    window.XLSX.writeFile(wb, `my-wallet-summary-${Date.now()}.xlsx`);
  },

  async summaryToJSON(data) {
    download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), `my-wallet-summary-${Date.now()}.json`);
  },

  /** Full landscape, multi-section financial dashboard report (item 9). */
  async summaryToPDF(data) {
    if (typeof window.jspdf === 'undefined') {
      throw new Error('PDF export needs an internet connection the first time (library not cached yet).');
    }
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ orientation: 'landscape' });
    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();
    const marginX = 14;
    let colWidth = (pageWidth - marginX * 3) / 2;

    doc.setFontSize(18);
    doc.setTextColor(20);
    doc.text('My Wallet — Financial Summary Report', marginX, 16);
    doc.setFontSize(10);
    doc.setTextColor(120);
    doc.text(`Period: ${data.range.from} to ${data.range.to} (${data.range.totalDays} days)  ·  Generated: ${new Date().toLocaleString()}`, marginX, 23);

    // Overview strip
    let y = 33;
    doc.setDrawColor(220);
    doc.line(marginX, y - 6, pageWidth - marginX, y - 6);
    const overviewItems = [
      ['Total Income', data.overview.income],
      ['Total Expenses', data.overview.expense],
      ['Net Balance', data.overview.net],
      ['Total Transactions', String(data.overview.totalTransactions)],
    ];
    const stripW = (pageWidth - marginX * 2) / overviewItems.length;
    overviewItems.forEach(([label, value], i) => {
      const x = marginX + i * stripW;
      doc.setFontSize(8);
      doc.setTextColor(120);
      doc.text(label, x, y);
      doc.setFontSize(13);
      doc.setTextColor(20);
      doc.setFont(undefined, 'bold');
      doc.text(String(value), x, y + 7);
      doc.setFont(undefined, 'normal');
    });

    y += 16;
    doc.line(marginX, y, pageWidth - marginX, y);
    y += 8;

    // Left column: Category Summary (chart + table)
    let leftY = y;
    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text('Category Summary', marginX, leftY);
    doc.setFont(undefined, 'normal');
    leftY += 5;
    if (data.categoryChartDataUrl) {
      doc.addImage(data.categoryChartDataUrl, 'PNG', marginX, leftY, colWidth, 45);
      leftY += 49;
    }
    doc.setFontSize(9);
    data.categories.slice(0, 10).forEach((c) => {
      doc.setTextColor(20);
      doc.text(c.name, marginX, leftY);
      doc.text(`${c.total}  (${c.pct}%)`, marginX + colWidth - 30, leftY);
      leftY += 5.5;
    });

    // Right column: Bank Accounts Summary
    let rightX = marginX * 2 + colWidth;
    let rightY = y;
    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text('Bank Accounts Summary', rightX, rightY);
    doc.setFont(undefined, 'normal');
    rightY += 7;
    doc.setFontSize(8.5);
    doc.setTextColor(120);
    doc.text('Account   |   Opening   |   Closing   |   Txns', rightX, rightY);
    rightY += 5;
    doc.setTextColor(20);
    data.accounts.forEach((a) => {
      doc.text(`${a.name}   |   ${a.opening}   |   ${a.closing}   |   ${a.txnCount}`, rightX, rightY);
      rightY += 5.5;
    });

    // Loan & Lend + Savings sections below, side by side
    let sectionY = Math.max(leftY, rightY) + 12;
    if (sectionY > pageHeight - 60) { doc.addPage('landscape'); sectionY = 20; }

    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text('Loan & Lend Summary', marginX, sectionY);
    doc.setFont(undefined, 'normal');
    let loanY = sectionY + 6;
    if (data.loanChartDataUrl) {
      doc.addImage(data.loanChartDataUrl, 'PNG', marginX, loanY, colWidth, 35);
    }
    doc.setFontSize(9);
    doc.text(`Total Lend: ${data.loans.lend}`, marginX, loanY + 40);
    doc.text(`Total Loan: ${data.loans.loan}`, marginX, loanY + 46);

    doc.setFontSize(12);
    doc.setFont(undefined, 'bold');
    doc.text('Savings & Investments Summary', rightX, sectionY);
    doc.setFont(undefined, 'normal');
    doc.setFontSize(9);
    doc.text(`Total Savings: ${data.savings.totalSaved}`, rightX, sectionY + 8);
    doc.text(`Total Investments: ${data.savings.totalInvested}`, rightX, sectionY + 14);

    doc.save(`my-wallet-summary-${Date.now()}.pdf`);
  },

  /* ------------------------------------------------------------------
     Budget — simple table: Category, Budgeted, Actual, Remaining,
     Progress, with the selected month shown at the top of PDF/JPG.
     ------------------------------------------------------------------ */
  async budgetToPDF(rows, monthLabel) {
    return exportService.simpleToPDF({
      title: 'My Wallet — Budget Report',
      subtitle: `Month: ${monthLabel}`,
      rows,
      filenamePrefix: 'budget',
    });
  },

  /* ------------------------------------------------------------------
     Loan & Lend — simple table export of every record.
     ------------------------------------------------------------------ */
  async loansToPDF(rows) {
    return exportService.simpleToPDF({
      title: 'My Wallet — Loan & Lend Report',
      subtitle: null,
      rows,
      filenamePrefix: 'loans',
      landscape: true,
    });
  },

  /* ------------------------------------------------------------------
     Savings & Investments — simple table export of every goal.
     ------------------------------------------------------------------ */
  async savingsToPDF(rows) {
    return exportService.simpleToPDF({
      title: 'My Wallet — Savings & Investments Report',
      subtitle: null,
      rows,
      filenamePrefix: 'savings',
      landscape: true,
    });
  },
};



/* ---------- from services/seedService.js ---------- */
/* ==========================================================================
   services/seedService.js — populates sensible defaults on first launch
   so the app is immediately useful instead of an empty shell.
   ========================================================================== */

const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Food & Dining', icon: '🍔', color: '#EF4444', subcategories: ['Groceries', 'Restaurant', 'Tea/Snacks'] },
  { name: 'Transport', icon: '🚗', color: '#3B82F6', subcategories: ['Fuel', 'Rickshaw/Taxi', 'Bus/Metro'] },
  { name: 'Bills & Utilities', icon: '💡', color: '#F59E0B', subcategories: ['Electricity', 'Internet', 'Mobile Load'] },
  { name: 'Shopping', icon: '🛍️', color: '#8B5CF6', subcategories: ['Clothes', 'Electronics'] },
  { name: 'Health', icon: '💊', color: '#22C55E', subcategories: ['Medicine', 'Doctor'] },
  { name: 'Education', icon: '📚', color: '#3B82F6', subcategories: ['Fee', 'Books', 'Courses'] },
  { name: 'Rent', icon: '🏠', color: '#B11226', subcategories: [] },
  { name: 'Entertainment', icon: '🎬', color: '#8B5CF6', subcategories: [] },
  { name: 'Other', icon: '🧾', color: '#6B7280', subcategories: [] },
];

const DEFAULT_INCOME_CATEGORIES = [
  { name: 'Salary', icon: '💼', color: '#22C55E', subcategories: [] },
  { name: 'Freelancing', icon: '💻', color: '#3B82F6', subcategories: [] },
  { name: 'Business', icon: '🏪', color: '#8B5CF6', subcategories: [] },
  { name: 'Gift', icon: '🎁', color: '#F59E0B', subcategories: [] },
  { name: 'Other Income', icon: '➕', color: '#6B7280', subcategories: [] },
];

const seedService = {
  async ensureSeeded() {
    const [accCount, catCount] = await Promise.all([db.count('accounts'), db.count('categories')]);

    if (accCount === 0) {
      await accountService.create({ name: 'Cash', type: 'cash', openingBalance: 0 });
      await accountService.create({ name: 'Bank Account', type: 'bank', openingBalance: 0 });
    }

    if (catCount === 0) {
      for (const c of DEFAULT_EXPENSE_CATEGORIES) {
        await categoryService.create({
          name: c.name,
          type: 'expense',
          icon: c.icon,
          color: c.color,
          subcategories: c.subcategories.map((s) => ({ id: `sub_${Math.random().toString(36).slice(2, 8)}`, name: s })),
        });
      }
      for (const c of DEFAULT_INCOME_CATEGORIES) {
        await categoryService.create({
          name: c.name,
          type: 'income',
          icon: c.icon,
          color: c.color,
          subcategories: [],
        });
      }
    }
  },
};



/* ---------- from components/icons.js ---------- */
/* ==========================================================================
   components/icons.js — shared outline icon set (Feather/Lucide-style,
   stroke-based, 24x24 viewBox) used across bottom nav, quick actions and
   the "More" sheet so every navigational icon shares one consistent,
   premium look instead of mixed emoji.
   ========================================================================== */

const ICONS = {
  home: '<path d="M3 11.5 12 4l9 7.5"/><path d="M5 10v10h14V10"/>',
  more: '<circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  bank: '<path d="M3 10.5 12 4l9 6.5"/><path d="M4.5 10.5V19M9 10.5V19M15 10.5V19M19.5 10.5V19"/><path d="M3 19h18"/><path d="M3 10.5h18"/>',
  tag: '<path d="M20.59 13.41 12.83 21.17a2 2 0 01-2.83 0L3 14.17V4a1 1 0 011-1h10.17a2 2 0 011.41.59l5 5a2 2 0 010 2.82z"/><circle cx="8" cy="8" r="1.4"/>',
  pie: '<path d="M12 2v10l7 7"/><circle cx="12" cy="12" r="10"/>',
  clock: '<circle cx="12" cy="12" r="9.5"/><path d="M12 7v5.2l3.3 2"/>',
  piggy: '<path d="M4.5 11a5.5 5.5 0 015.5-5.5h3A5.5 5.5 0 0118.3 9H19a1.5 1.5 0 011.5 1.5V13A1.5 1.5 0 0119 14.5h-.7v1.3A2.2 2.2 0 0116.1 18h-1.3v2.5H10V18H9a5.5 5.5 0 01-4.5-2.3z"/><circle cx="15.6" cy="10.2" r=".6" fill="currentColor" stroke="none"/><path d="M4.5 12.5 2.5 11"/>',
  handshake: '<path d="M7.5 12.5 10 15l5.5-5.5"/><path d="M2 12l4.5-4.5L11 10l4.5-2.5L20 12"/><path d="M8.5 15.5 6 18l-4-4"/><path d="M15.5 15.5 18 18l4-4"/>',
  fileText: '<path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><path d="M14 2v6h6"/><path d="M9 13.5h6M9 17h6"/>',
  note: '<path d="M5 3h14v18l-3.5-2.3L12 21l-3.5-2.3L5 21z"/><path d="M8.5 8h7M8.5 12h4.5"/>',
  receipt: '<path d="M6 2h12v20l-3-2-3 2-3-2-3 2z"/><path d="M9 7h6M9 11h6M9 15h4"/>',
  settings: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 11-2.83 2.83l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 11-2.83-2.83l.06-.06A1.65 1.65 0 004.6 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 112.83-2.83l.06.06A1.65 1.65 0 009 4.6a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 112.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/>',
  chevronLeft: '<path d="M15 18l-6-6 6-6"/>',
  chevronRight: '<path d="M9 18l6-6-6-6"/>',
  arrowUp: '<path d="M12 19V5"/><path d="M5 12l7-7 7 7"/>',
  arrowDown: '<path d="M12 5v14"/><path d="M5 12l7 7 7-7"/>',
  filter: '<path d="M4 5h16"/><path d="M7 12h10"/><path d="M10 19h4"/>',
  download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>',
};

function svgIcon(key, { size = 22, strokeWidth = 2, color = 'currentColor' } = {}) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${ICONS[key] || ''}</svg>`;
}



/* ---------- from components/topbarActions.js ---------- */
/* ==========================================================================
   components/topbarActions.js — safe helper for screens that add their own
   buttons (Filter, Export, ...) into the shared app topbar.
   Screens often re-render themselves directly (e.g. after a search input
   change or applying a filter) without going through the router's
   navigate() function, which is the only place that normally resets the
   topbar. Without this helper, calling insertAdjacentHTML on every render
   would keep stacking duplicate buttons. resetTopbarActions() always clears
   back to a clean slate (preserving the live online/offline badge state)
   before a screen inserts its own buttons.
   ========================================================================== */

function resetTopbarActions() {
  const topbarActions = document.getElementById('topbar-actions');
  if (!topbarActions) return null;
  const wasOffline = document.getElementById('offline-badge') && !document.getElementById('offline-badge').classList.contains('hidden');
  topbarActions.innerHTML = `<span class="offline-badge ${wasOffline ? '' : 'hidden'}" id="offline-badge">Offline</span>`;
  return topbarActions;
}



/* ---------- from components/toast.js ---------- */
/* ==========================================================================
   components/toast.js — lightweight toast notifications
   ========================================================================== */

let wrap = null;

function ensureWrap() {
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'toast-wrap';
    document.body.appendChild(wrap);
  }
  return wrap;
}

function showToast(message, type = 'default', duration = 2400) {
  const container = ensureWrap();
  const el = document.createElement('div');
  el.className = `toast ${type !== 'default' ? `toast--${type}` : ''}`;
  el.textContent = message;
  container.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, duration);
}

eventBus.on('toast:show', ({ message, type }) => showToast(message, type));



/* ---------- from components/modal.js ---------- */
/* ==========================================================================
   components/modal.js — reusable bottom sheet ("modal") component
   ========================================================================== */

let activeOverlay = null;

/**
 * Opens a bottom sheet with the given inner HTML.
 * @param {string|HTMLElement} content
 * @param {{ title?: string, onClose?: Function }} opts
 * @returns {{ overlay: HTMLElement, sheet: HTMLElement, close: Function }}
 */
function openSheet(content, opts = {}) {
  closeSheet(); // only one at a time

  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true">
      <div class="sheet__handle"></div>
      ${opts.title ? `<h3 class="sheet__title">${opts.title}</h3>` : ''}
      <div class="sheet__body"></div>
    </div>
  `;
  const body = overlay.querySelector('.sheet__body');
  if (typeof content === 'string') body.innerHTML = content;
  else body.appendChild(content);

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeSheet();
  });

  document.body.appendChild(overlay);
  requestAnimationFrame(() => overlay.classList.add('open'));
  activeOverlay = overlay;

  function close() {
    overlay.classList.remove('open');
    setTimeout(() => overlay.remove(), 300);
    if (activeOverlay === overlay) activeOverlay = null;
    opts.onClose?.();
  }

  overlay._close = close;
  return { overlay, sheet: overlay.querySelector('.sheet'), close };
}

function closeSheet() {
  activeOverlay?._close?.();
}

/** Simple confirm dialog built on top of the sheet. */
function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Delete', danger = true } = {}) {
  return new Promise((resolve) => {
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="color:var(--color-text-secondary);margin-bottom:20px;">${message}</p>
      <div style="display:flex;gap:12px;">
        <button class="btn btn--ghost btn--block" data-act="cancel">Cancel</button>
        <button class="btn ${danger ? 'btn--danger' : 'btn--primary'} btn--block" data-act="confirm">${confirmLabel}</button>
      </div>
    `;
    const { close } = openSheet(content, { title });
    content.querySelector('[data-act="cancel"]').onclick = () => { close(); resolve(false); };
    content.querySelector('[data-act="confirm"]').onclick = () => { close(); resolve(true); };
  });
}



/* ---------- from components/bottomNav.js ---------- */
/* ==========================================================================
   components/bottomNav.js — primary bottom navigation (Home + More) with a
   center gap for the floating "+" Add Transaction button, plus a "more"
   sheet that surfaces every other screen (including History, Budget and
   Summary, which used to live directly in the tab bar).
   ========================================================================== */

const PRIMARY_TABS = [{ screen: 'dashboard', label: 'Home', icon: 'home' }];

const MORE_ITEMS = [
  { screen: 'accounts', label: 'Accounts', icon: 'bank' },
  { screen: 'categories', label: 'Categories', icon: 'tag' },
  { screen: 'budget', label: 'Budget', icon: 'pie' },
  { screen: 'history', label: 'History', icon: 'clock' },
  { screen: 'savings', label: 'Savings', icon: 'piggy' },
  { screen: 'loans', label: 'Loan & Lend', icon: 'handshake' },
  { screen: 'summary', label: 'Summary', icon: 'fileText' },
  { screen: 'todayReceipt', label: "Today's Receipt", icon: 'receipt' },
  { screen: 'notes', label: 'Special Notes', icon: 'note' },
  { screen: 'settings', label: 'Settings', icon: 'settings' },
];

function renderBottomNav(activeScreen) {
  const nav = document.createElement('nav');
  nav.className = 'bottom-nav';
  nav.innerHTML =
    PRIMARY_TABS.map(
      (tab) => `
      <button class="nav-item ${activeScreen === tab.screen ? 'active' : ''}" data-screen="${tab.screen}">
        ${svgIcon(tab.icon)}
        <span>${tab.label}</span>
      </button>`
    ).join('') +
    `<button class="nav-item nav-item--more ${MORE_ITEMS.some((m) => m.screen === activeScreen) ? 'active' : ''}" data-more="1">
      ${svgIcon('more')}
      <span>More</span>
    </button>`;

  nav.querySelectorAll('[data-screen]').forEach((btn) => {
    btn.addEventListener('click', () => eventBus.emit('navigate', { screen: btn.dataset.screen }));
  });

  nav.querySelector('[data-more]').addEventListener('click', () => openMoreSheet());

  return nav;
}

function openMoreSheet() {
  const content = document.createElement('div');
  content.className = 'more-grid';
  content.innerHTML = MORE_ITEMS.map(
    (item) => `
    <button class="more-item" data-screen="${item.screen}">
      ${svgIcon(item.icon, { size: 22 })}
      <span>${item.label}</span>
    </button>`
  ).join('');
  const { close } = openSheet(content, { title: 'More' });
  content.querySelectorAll('[data-screen]').forEach((btn) => {
    btn.addEventListener('click', () => {
      close();
      eventBus.emit('navigate', { screen: btn.dataset.screen });
    });
  });
}



/* ---------- from components/fab.js ---------- */
/* ==========================================================================
   components/fab.js — floating action button for quick "Add Transaction"
   ========================================================================== */

function renderFab() {
  const btn = document.createElement('button');
  btn.className = 'fab';
  btn.setAttribute('aria-label', 'Add transaction');
  btn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`;
  btn.addEventListener('click', () => eventBus.emit('navigate', { screen: 'addTransaction' }));
  return btn;
}



/* ---------- from components/card.js ---------- */
/* ==========================================================================
   components/card.js — small reusable HTML-string builders for cards and
   list rows, shared across screens to keep markup consistent.
   ========================================================================== */

function transactionRow(txn, opts = {}) {
  const {
    accountName = '', toAccountName = '', categoryName = '', subcategoryName = '',
    categoryIcon = '💰', categoryColor = '#B11226', detailed = false,
  } = opts;
  const sign = txn.type === 'income' ? '+' : txn.type === 'expense' ? '-' : '';
  const colorClass = txn.type === 'income' ? 'text-success' : txn.type === 'expense' ? 'text-danger' : 'text-info';
  const title = txn.type === 'transfer' ? `Transfer · ${accountName}` : categoryName || 'Uncategorized';

  if (!detailed) {
    const sub = [txn.note, formatDisplayTime(txn.date)].filter(Boolean).join(' · ');
    return `
      <div class="list-item" data-id="${txn.id}" data-action="open-transaction">
        <div class="list-item__icon" style="background:${categoryColor}22;">${categoryIcon}</div>
        <div class="list-item__body">
          <div class="list-item__title">${title}</div>
          <div class="list-item__sub">${sub}</div>
        </div>
        <div class="list-item__amount ${colorClass}">${sign}${formatCurrency(txn.amount)}</div>
      </div>`;
  }

  // Detailed view (Transaction History): shows every field captured in the
  // Add Transaction form — category + sub-category, account (or account →
  // destination for transfers), full date & time, type badge, description.
  const detailTitle = txn.type === 'transfer'
    ? `${accountName || 'Account'} → ${toAccountName || 'Account'}`
    : `${categoryName || 'Uncategorized'}${subcategoryName ? ' · ' + subcategoryName : ''}`;
  const metaBits = [];
  if (txn.type !== 'transfer' && accountName) metaBits.push(accountName);
  metaBits.push(`${formatDisplayDate(txn.date)} · ${formatDisplayTime(txn.date)}`);
  return `
    <div class="list-item list-item--detailed" data-id="${txn.id}" data-action="open-transaction">
      <div class="list-item__icon" style="background:${categoryColor}22;">${categoryIcon}</div>
      <div class="list-item__body">
        <div class="list-item__title-row">
          <span class="list-item__title">${detailTitle}</span>
          <span class="list-item__type-badge list-item__type-badge--${txn.type}">${txn.type}</span>
        </div>
        <div class="list-item__sub">${metaBits.join(' · ')}</div>
        ${txn.note ? `<div class="list-item__desc">${txn.note}</div>` : ''}
      </div>
      <div class="list-item__amount ${colorClass}">${sign}${formatCurrency(txn.amount)}</div>
    </div>`;
}

function accountCard(account) {
  return `
    <div class="account-card" style="--accent:${account.color}" data-id="${account.id}" data-action="open-account">
      <div class="account-card__name">${account.icon} ${account.name}</div>
      <div class="account-card__type">${account.type.replace('_', ' ')}</div>
      <div class="account-card__balance">${formatCurrency(account.balance)}</div>
    </div>`;
}

function statCard({ label, value, icon, bg, color }) {
  return `
    <div class="stat-card">
      <div class="stat-card__icon" style="background:${bg};">${icon}</div>
      <div class="stat-card__label">${label}</div>
      <div class="stat-card__value" style="color:${color || 'inherit'}">${value}</div>
    </div>`;
}

function emptyState(message, iconSvg = '') {
  return `
    <div class="empty-state">
      ${iconSvg || '<svg viewBox="0 0 24 24" fill="none" stroke-width="1.5"><circle cx="12" cy="12" r="9"/><path d="M9 10h.01M15 10h.01M9 16c1-1 5-1 6 0"/></svg>'}
      <p>${message}</p>
    </div>`;
}


/* ---------- from components/formField.js ---------- */
/* ==========================================================================
   components/formField.js — small helpers to render consistent form fields
   ========================================================================== */

function textField({ id, label, type = 'text', value = '', placeholder = '', hint = '' }) {
  return `
    <div class="field">
      <label class="field__label" for="${id}">${label}</label>
      <input class="field__control" id="${id}" type="${type}" value="${value ?? ''}" placeholder="${placeholder}" />
      ${hint ? `<div class="field__hint">${hint}</div>` : ''}
      <div class="field__error hidden" id="${id}-error"></div>
    </div>`;
}

function textareaField({ id, label, value = '', placeholder = '', rows = 3 }) {
  return `
    <div class="field">
      <label class="field__label" for="${id}">${label}</label>
      <textarea class="field__control" id="${id}" rows="${rows}" placeholder="${placeholder}">${value ?? ''}</textarea>
    </div>`;
}

function selectField({ id, label, options = [], value = '' }) {
  return `
    <div class="field">
      <label class="field__label" for="${id}">${label}</label>
      <select class="field__control" id="${id}">
        ${options.map((o) => `<option value="${o.value}" ${o.value === value ? 'selected' : ''}>${o.label}</option>`).join('')}
      </select>
    </div>`;
}

function showFieldError(id, message) {
  const el = document.getElementById(`${id}-error`);
  const control = document.getElementById(id);
  if (el) { el.textContent = message; el.classList.remove('hidden'); }
  if (control) control.style.borderColor = 'var(--color-danger)';
}

function clearFieldErrors(root) {
  root.querySelectorAll('.field__error').forEach((el) => { el.textContent = ''; el.classList.add('hidden'); });
  root.querySelectorAll('.field__control').forEach((el) => { el.style.borderColor = ''; });
}


/* ---------- from charts/chartEngine.js ---------- */
/* ==========================================================================
   charts/chartEngine.js — dependency-free canvas charts (line, bar, donut).
   Kept intentionally small: no chart library is loaded over the network,
   so charts always render even on the very first offline launch.
   ========================================================================== */

function setupCanvas(canvas, height) {
  const dpr = window.devicePixelRatio || 1;
  const width = canvas.clientWidth || canvas.parentElement.clientWidth;
  canvas.width = width * dpr;
  canvas.height = height * dpr;
  canvas.style.height = `${height}px`;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);
  return { ctx, width, height };
}

function drawLineChart(canvas, series, { labels = [], color = '#B11226', height = 160, fill = true } = {}) {
  const { ctx, width } = setupCanvas(canvas, height);
  ctx.clearRect(0, 0, width, height);
  if (!series.length) return;

  const max = Math.max(...series, 1);
  const min = Math.min(...series, 0);
  const range = max - min || 1;
  const padX = 8, padY = 16;
  const stepX = (width - padX * 2) / Math.max(series.length - 1, 1);

  const points = series.map((v, i) => ({
    x: padX + i * stepX,
    y: height - padY - ((v - min) / range) * (height - padY * 2),
  }));

  // gradient fill
  if (fill) {
    const grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, `${color}33`);
    grad.addColorStop(1, `${color}00`);
    ctx.beginPath();
    ctx.moveTo(points[0].x, height - padY);
    points.forEach((p) => ctx.lineTo(p.x, p.y));
    ctx.lineTo(points[points.length - 1].x, height - padY);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }

  ctx.beginPath();
  points.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)));
  ctx.strokeStyle = color;
  ctx.lineWidth = 2.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  points.forEach((p) => {
    ctx.beginPath();
    ctx.arc(p.x, p.y, 3, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  });

  if (labels.length) {
    ctx.fillStyle = '#9CA3AF';
    ctx.font = '10px Inter, sans-serif';
    ctx.textAlign = 'center';
    labels.forEach((l, i) => {
      if (points[i]) ctx.fillText(l, points[i].x, height - 2);
    });
  }
}

function drawBarChart(canvas, series, { labels = [], colors = [], height = 180, positiveColor = '#22C55E', negativeColor = '#EF4444' } = {}) {
  const { ctx, width } = setupCanvas(canvas, height);
  ctx.clearRect(0, 0, width, height);
  if (!series.length) return;

  const max = Math.max(...series.map(Math.abs), 1);
  const padX = 6, padY = 18;
  const barGap = 10;
  const barWidth = (width - padX * 2) / series.length - barGap;

  series.forEach((v, i) => {
    const barHeight = (Math.abs(v) / max) * (height - padY * 2);
    const x = padX + i * ((width - padX * 2) / series.length) + barGap / 2;
    const y = height - padY - barHeight;
    ctx.fillStyle = colors[i] || (v >= 0 ? positiveColor : negativeColor);
    roundRect(ctx, x, y, barWidth, barHeight, 5);
    ctx.fill();

    if (labels[i]) {
      ctx.fillStyle = '#9CA3AF';
      ctx.font = '10px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(labels[i], x + barWidth / 2, height - 4);
    }
  });
}

function drawDonutChart(canvas, segments, { height = 200, thickness = 22 } = {}) {
  const { ctx, width } = setupCanvas(canvas, height);
  ctx.clearRect(0, 0, width, height);
  const total = segments.reduce((s, seg) => s + seg.value, 0);
  const cx = width / 2, cy = height / 2;
  const radius = Math.min(width, height) / 2 - 4;

  if (!total) {
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#E7E9F0';
    ctx.lineWidth = thickness;
    ctx.stroke();
    return;
  }

  let start = -Math.PI / 2;
  segments.forEach((seg) => {
    const angle = (seg.value / total) * Math.PI * 2;
    ctx.beginPath();
    ctx.arc(cx, cy, radius, start, start + angle);
    ctx.strokeStyle = seg.color;
    ctx.lineWidth = thickness;
    ctx.lineCap = 'butt';
    ctx.stroke();
    start += angle;
  });
}

function roundRect(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, Math.abs(h) || 1);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}



const Screens = {};

Screens.dashboard = (() => {
  /* ==========================================================================
     screens/dashboard.js — home screen: net balance, accounts, quick stats,
     spending trend chart, recent transactions.
     ========================================================================== */

  const meta = { title: 'My Wallet', screen: 'dashboard' };

  // Each Quick Action gets its own tinted icon tile so the 4x2 grid reads as
  // distinct, premium-feeling shortcuts rather than a flat icon list.
  const QUICK_ACTIONS = [
    { screen: 'accounts', icon: 'bank', label: 'Accounts', bg: 'rgba(177,18,38,0.1)', fg: '#B11226' },
    { screen: 'categories', icon: 'tag', label: 'Categories', bg: 'rgba(59,130,246,0.1)', fg: '#3B82F6' },
    { screen: 'budget', icon: 'pie', label: 'Budget', bg: 'rgba(245,158,11,0.12)', fg: '#F59E0B' },
    { screen: 'history', icon: 'clock', label: 'History', bg: 'rgba(107,114,128,0.12)', fg: '#6B7280' },
    { screen: 'savings', icon: 'piggy', label: 'Savings', bg: 'rgba(139,92,246,0.1)', fg: '#8B5CF6' },
    { screen: 'loans', icon: 'handshake', label: 'Loan & Lend', bg: 'rgba(34,197,94,0.1)', fg: '#22C55E' },
    { screen: 'summary', icon: 'fileText', label: 'Summary', bg: 'rgba(59,130,246,0.1)', fg: '#3B82F6' },
    { screen: 'todayReceipt', icon: 'receipt', label: "Today's Receipt", bg: 'rgba(177,18,38,0.1)', fg: '#B11226' },
  ];

  async function render(container) {
    const [accounts, monthTxns, allTxns, categories] = await Promise.all([
      accountService.list(),
      transactionService.listThisMonth(),
      transactionService.list(),
      categoryService.list(),
    ]);

    const totalBalance = accounts.filter((a) => a.includeInTotal).reduce((s, a) => s + a.balance, 0);
    const { income, expense } = transactionService.totals(monthTxns);
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
    const accMap = Object.fromEntries(accounts.map((a) => [a.id, a]));
    const recent = allTxns.slice(0, 6);

    container.innerHTML = `
      <div class="glass-card anim-pop">
        <div class="glass-card__label">Remaining Balance</div>
        <div class="glass-card__amount">${formatCurrency(totalBalance)}</div>
        <div class="glass-card__row">
          <div class="glass-chip">
            <div class="glass-chip__icon" style="background:rgba(34,197,94,0.35);">${svgIcon('arrowUp', { size: 16, strokeWidth: 2.2, color: '#fff' })}</div>
            <div>
              <div class="glass-chip__meta">Income</div>
              <div class="glass-chip__value" style="color:#86EFAC;">${formatCurrency(income)}</div>
            </div>
          </div>
          <div class="glass-chip">
            <div class="glass-chip__icon" style="background:rgba(239,68,68,0.35);">${svgIcon('arrowDown', { size: 16, strokeWidth: 2.2, color: '#fff' })}</div>
            <div>
              <div class="glass-chip__meta">Expenses</div>
              <div class="glass-chip__value" style="color:#FCA5A5;">${formatCurrency(expense)}</div>
            </div>
          </div>
        </div>
        <div style="text-align:center;font-size:11px;opacity:0.75;margin-top:14px;">Developed by AK Zindagi</div>
      </div>

      <div class="section-head" style="margin-top:20px;"><h3>Quick Actions</h3></div>
      <div class="qa-grid" id="quick-actions">
        ${QUICK_ACTIONS.map(
          (a) => `
          <button class="qa-card" data-nav="${a.screen}">
            <div class="qa-card__icon" style="background:${a.bg};color:${a.fg};">${svgIcon(a.icon, { size: 22 })}</div>
            <span class="qa-card__label">${a.label}</span>
          </button>`
        ).join('')}
      </div>

      <div class="section-head">
        <h3>Accounts</h3>
        <button class="link" data-nav="accounts">Manage</button>
      </div>
      <div class="accounts-scroll stagger" id="accounts-scroll">
        ${accounts.length ? accounts.map(accountCard).join('') : emptyState('No accounts yet — add one to get started.')}
      </div>

      <div class="section-head"><h3>Last 7 Days</h3></div>
      <div class="card chart-card">
        <canvas id="trend-chart" height="150"></canvas>
      </div>

      <div class="section-head">
        <h3>Recent Transactions</h3>
        <button class="link" data-nav="history">See all</button>
      </div>
      <div class="card" id="recent-list">
        ${recent.length ? recent.map((t) => transactionRow(t, {
          accountName: accMap[t.toAccountId]?.name || accMap[t.accountId]?.name || '',
          categoryName: catMap[t.categoryId]?.name,
          categoryIcon: catMap[t.categoryId]?.icon || (t.type === 'transfer' ? '🔁' : '💰'),
          categoryColor: catMap[t.categoryId]?.color || '#3B82F6',
        })).join('') : emptyState('No transactions yet. Tap + to add your first one.')}
      </div>
    `;

    container.querySelectorAll('[data-nav]').forEach((el) => {
      el.addEventListener('click', () => eventBus.emit('navigate', { screen: el.dataset.nav }));
    });

    // 7-day net trend
    const days = last7Days();
    const series = days.map((d) => {
      const dayTxns = allTxns.filter((t) => isSameDay(t.date, d));
      const { income: i, expense: e } = transactionService.totals(dayTxns);
      return i - e;
    });
    const labels = days.map((d) => d.toLocaleDateString('en-US', { weekday: 'short' })[0]);
    const canvas = container.querySelector('#trend-chart');
    if (canvas) drawLineChart(canvas, series, { labels, color: '#B11226' });
  }


  return { meta, render };
})();

Screens.addTransaction = (() => {
  /* ==========================================================================
     screens/addTransaction.js — add / edit income, expense or transfer.
     Field order: Type → Account → Amount → Date → Category → Sub-category →
     Description. Category selection uses a searchable dropdown instead of an
     icon grid. All business logic (validation, create/update/delete) is
     unchanged from the previous version — only layout, ordering and the
     category picker's presentation changed.
     ========================================================================== */

  const meta = { title: 'Add Transaction', screen: 'addTransaction' };

  let state = { type: 'expense', accountId: '', toAccountId: '', categoryId: '', subcategoryId: '' };

  async function render(container, params = {}) {
    const editingId = params.id || null;
    const [accounts, categories] = await Promise.all([accountService.list(), categoryService.list()]);

    let editing = null;
    if (editingId) {
      editing = await transactionService.get(editingId);
      if (editing) {
        state = {
          type: editing.type,
          accountId: editing.accountId,
          toAccountId: editing.toAccountId || '',
          categoryId: editing.categoryId || '',
          subcategoryId: editing.subcategoryId || '',
        };
      }
    } else {
      state = {
        type: 'expense',
        accountId: accounts[0]?.id || '',
        toAccountId: accounts[1]?.id || accounts[0]?.id || '',
        categoryId: '',
        subcategoryId: '',
      };
    }

    container.innerHTML = `
      <!-- 1. Transaction Type -->
      <div class="type-toggle" id="type-toggle">
        <button class="type-toggle__opt" data-type="expense">Expense</button>
        <button class="type-toggle__opt" data-type="income">Income</button>
        <button class="type-toggle__opt" data-type="transfer">Transfer</button>
      </div>

      <div class="card">
        <!-- 2. Bank Account -->
        <div class="field">
          <label class="field__label">Bank Account</label>
          <select class="field__control" id="account-select">
            ${accounts.map((a) => `<option value="${a.id}">${a.icon} ${a.name}</option>`).join('')}
          </select>
        </div>

        <div class="field hidden" id="to-account-field">
          <label class="field__label">To Account</label>
          <select class="field__control" id="to-account-select">
            ${accounts.map((a) => `<option value="${a.id}">${a.icon} ${a.name}</option>`).join('')}
          </select>
        </div>

        <!-- 3. Amount -->
        <div class="field">
          <label class="field__label">Amount</label>
          <input type="number" inputmode="decimal" id="amount-input" class="field__control field__control--amount"
            placeholder="0" value="${editing ? editing.amount : ''}" />
          <div class="field__error hidden" id="amount-input-error"></div>
        </div>

        <!-- 4. Date -->
        <div class="field">
          <label class="field__label">Date</label>
          <input class="field__control" type="date" id="date-input" value="${toDateInputValue(editing?.date || new Date())}" />
        </div>

        <!-- 5. Category — searchable dropdown -->
        <div class="field" id="category-field">
          <label class="field__label">Category</label>
          <div class="searchable-select" id="category-select-wrap">
            <input type="text" class="field__control" id="category-search" placeholder="Search or select category" autocomplete="off" />
            <svg class="searchable-select__chevron" viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9l6 6 6-6"/></svg>
            <div class="searchable-select__panel hidden" id="category-panel">
              <div class="searchable-select__list" id="category-list"></div>
            </div>
          </div>
          <div class="field__error hidden" id="categoryId-error"></div>
        </div>

        <!-- 6. Sub-category — dependent dropdown, directly below Category -->
        <div class="field hidden" id="subcategory-field">
          <label class="field__label">Sub-category</label>
          <select class="field__control" id="subcategory-select"></select>
        </div>

        <!-- 7. Description -->
        <div class="field">
          <label class="field__label">Description (optional)</label>
          <input class="field__control" type="text" id="note-input" placeholder="e.g. Grocery shopping" value="${editing?.note || ''}" />
          <div class="chip-row" style="margin-top:8px;">
            <div class="chip" data-quicktag="Pending to pay">Pending to pay</div>
            <div class="chip" data-quicktag="Pending to receive">Pending to receive</div>
          </div>
        </div>
      </div>

      <div style="display:flex; gap:12px; margin-top:20px;">
        ${editing ? `<button class="btn btn--danger" id="delete-btn">Delete</button>` : ''}
        <button class="btn btn--primary btn--block" id="save-btn">${editing ? 'Update' : 'Save'} Transaction</button>
      </div>
    `;

    /* ---- Category searchable dropdown ---- */
    const categorySearch = container.querySelector('#category-search');
    const categoryPanel = container.querySelector('#category-panel');
    const categoryList = container.querySelector('#category-list');

    function currentCategoryOptions() {
      return categories.filter((c) => c.type === (state.type === 'expense' ? 'expense' : 'income'));
    }

    function setCategoryInputLabel() {
      const cat = categories.find((c) => c.id === state.categoryId);
      categorySearch.value = cat ? `${cat.icon}  ${cat.name}` : '';
    }

    function renderCategoryList(filterText = '') {
      const q = filterText.trim().toLowerCase();
      const list = currentCategoryOptions().filter((c) => !q || c.name.toLowerCase().includes(q));
      categoryList.innerHTML = list.length
        ? list
            .map(
              (c) => `
          <button type="button" class="searchable-select__item ${state.categoryId === c.id ? 'active' : ''}" data-cat="${c.id}">
            <span class="searchable-select__item-icon" style="background:${c.color}22;">${c.icon}</span>
            <span>${c.name}</span>
          </button>`
            )
            .join('')
        : `<div class="searchable-select__empty">No matching categories</div>`;

      categoryList.querySelectorAll('[data-cat]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.categoryId = btn.dataset.cat;
          state.subcategoryId = '';
          setCategoryInputLabel();
          closeCategoryPanel();
          renderSubcategorySelect();
        });
      });
    }

    function openCategoryPanel() {
      categoryPanel.classList.remove('hidden');
      container.querySelector('#category-select-wrap').classList.add('open');
    }

    function closeCategoryPanel() {
      categoryPanel.classList.add('hidden');
      container.querySelector('#category-select-wrap').classList.remove('open');
    }

    categorySearch.addEventListener('focus', () => {
      categorySearch.value = '';
      renderCategoryList('');
      openCategoryPanel();
    });
    categorySearch.addEventListener('input', () => renderCategoryList(categorySearch.value));
    categorySearch.addEventListener('blur', () => {
      // slight delay so a tap on a list item registers before the panel closes
      setTimeout(() => {
        closeCategoryPanel();
        setCategoryInputLabel();
      }, 150);
    });

    function renderSubcategorySelect() {
      const field = container.querySelector('#subcategory-field');
      const select = container.querySelector('#subcategory-select');
      const cat = categories.find((c) => c.id === state.categoryId);
      if (cat && cat.subcategories?.length) {
        field.classList.remove('hidden');
        select.innerHTML =
          `<option value="">None</option>` +
          cat.subcategories.map((s) => `<option value="${s.id}" ${s.id === state.subcategoryId ? 'selected' : ''}>${s.name}</option>`).join('');
      } else {
        field.classList.add('hidden');
      }
    }

    function syncTypeUI() {
      container.querySelectorAll('.type-toggle__opt').forEach((btn) => btn.classList.toggle('active', btn.dataset.type === state.type));
      container.querySelector('#to-account-field').classList.toggle('hidden', state.type !== 'transfer');
      container.querySelector('#category-field').classList.toggle('hidden', state.type === 'transfer');
      if (state.type !== 'transfer') {
        setCategoryInputLabel();
        renderCategoryList('');
      }
    }

    container.querySelectorAll('.type-toggle__opt').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.type = btn.dataset.type;
        state.categoryId = '';
        state.subcategoryId = '';
        syncTypeUI();
        renderSubcategorySelect();
      });
    });

    container.querySelector('#account-select').value = state.accountId;
    container.querySelector('#account-select').addEventListener('change', (e) => (state.accountId = e.target.value));
    container.querySelector('#to-account-select').value = state.toAccountId;
    container.querySelector('#to-account-select').addEventListener('change', (e) => (state.toAccountId = e.target.value));
    container.querySelector('#subcategory-select').addEventListener('change', (e) => (state.subcategoryId = e.target.value));

    if (editing) state.categoryId = editing.categoryId || '';
    syncTypeUI();
    renderSubcategorySelect();

    container.querySelectorAll('[data-quicktag]').forEach((chip) => {
      chip.addEventListener('click', () => {
        const noteInput = container.querySelector('#note-input');
        noteInput.value = chip.dataset.quicktag;
        container.querySelectorAll('[data-quicktag]').forEach((c) => c.classList.toggle('active', c === chip));
      });
    });

    container.querySelector('#save-btn').addEventListener('click', async () => {
      clearFieldErrors(container);
      const payload = {
        type: state.type,
        amount: Number(container.querySelector('#amount-input').value),
        accountId: state.accountId,
        toAccountId: state.toAccountId,
        categoryId: state.categoryId,
        subcategoryId: state.subcategoryId,
        note: container.querySelector('#note-input').value,
        date: new Date(container.querySelector('#date-input').value).toISOString(),
      };
      try {
        if (editing) {
          await transactionService.update(editing.id, payload);
          showToast('Transaction updated', 'success');
        } else {
          await transactionService.create(payload);
          showToast('Transaction saved', 'success');
        }
        eventBus.emit('navigate', { screen: 'dashboard' });
      } catch (err) {
        if (err.errors) {
          Object.entries(err.errors).forEach(([field, msg]) => {
            if (field === 'amount') showFieldError('amount-input', msg);
            else {
              const el = document.getElementById(`${field}-error`);
              if (el) { el.textContent = msg; el.classList.remove('hidden'); }
            }
          });
        } else {
          showToast(err.message, 'danger');
        }
      }
    });

    if (editing) {
      container.querySelector('#delete-btn').addEventListener('click', async () => {
        await transactionService.remove(editing.id);
        showToast('Transaction deleted', 'info');
        eventBus.emit('navigate', { screen: 'dashboard' });
      });
    }
  }


  return { meta, render };
})();

Screens.accounts = (() => {
  /* ==========================================================================
     screens/accounts.js — manage bank accounts / wallets
     ========================================================================== */

  const meta = { title: 'Bank Accounts', screen: 'accounts' };

  async function render(container) {
    const accounts = await accountService.list();
    const total = accounts.filter((a) => a.includeInTotal).reduce((s, a) => s + a.balance, 0);

    container.innerHTML = `
      <div class="card" style="text-align:center;">
        <div class="stat-card__label">Total across accounts</div>
        <div style="font-family:var(--font-display);font-weight:800;font-size:28px;margin-top:4px;">${formatCurrency(total)}</div>
      </div>
      <div class="section-head"><h3>Your Accounts</h3></div>
      <div id="account-list" class="stagger">
        ${accounts.length ? accounts.map(accountRowHTML).join('') : emptyState('No accounts yet.')}
      </div>
      <button class="btn btn--secondary btn--block" id="add-account-btn" style="margin-top:16px;">+ Add Account</button>
    `;

    container.querySelectorAll('[data-edit]').forEach((el) => {
      el.addEventListener('click', () => openAccountForm(container, accounts.find((a) => a.id === el.dataset.edit)));
    });
    container.querySelector('#add-account-btn').addEventListener('click', () => openAccountForm(container));
  }

  function accountRowHTML(a) {
    return `
      <div class="account-row" data-edit="${a.id}">
        <div class="account-row__icon" style="background:${a.color}22;">${a.icon}</div>
        <div class="account-row__body">
          <div class="account-row__name">${a.name}</div>
          <div class="account-row__type">${a.type.replace('_', ' ')}</div>
        </div>
        <div class="account-row__balance">${formatCurrency(a.balance)}</div>
      </div>`;
  }

  function openAccountForm(container, account = null) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Account Name</label>
        <input class="field__control" id="acc-name" value="${account?.name || ''}" placeholder="e.g. Meezan Bank" />
      </div>
      <div class="field">
        <label class="field__label">Type</label>
        <select class="field__control" id="acc-type">
          ${ACCOUNT_TYPES.map((t) => `<option value="${t.id}" ${account?.type === t.id ? 'selected' : ''}>${t.icon} ${t.label}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label">${account ? 'Current Balance' : 'Opening Balance'}</label>
        <input class="field__control" id="acc-balance" type="number" value="${account?.balance ?? 0}" />
      </div>
      ${!account ? `
      <div class="field">
        <label class="field__label">Opening Balance Date</label>
        <input class="field__control" id="acc-balance-date" type="date" value="${toDateInputValue(new Date())}" />
      </div>` : ''}
      <div class="field" style="display:flex;align-items:center;justify-content:space-between;">
        <label class="field__label" style="margin:0;">Include in total balance</label>
        <div class="switch ${account?.includeInTotal !== false ? 'on' : ''}" id="acc-include"></div>
      </div>
      <button class="btn btn--primary btn--block" id="acc-save">Save Account</button>
      ${account ? '<button class="btn btn--danger btn--block" id="acc-delete" style="margin-top:10px;">Delete Account</button>' : ''}
    `;
    const { close } = openSheet(content, { title: account ? 'Edit Account' : 'New Account' });

    const includeSwitch = content.querySelector('#acc-include');
    includeSwitch.addEventListener('click', () => includeSwitch.classList.toggle('on'));

    content.querySelector('#acc-save').addEventListener('click', async () => {
      const name = content.querySelector('#acc-name').value.trim();
      const type = content.querySelector('#acc-type').value;
      const balance = Number(content.querySelector('#acc-balance').value) || 0;
      const includeInTotal = includeSwitch.classList.contains('on');
      try {
        if (account) {
          await accountService.update(account.id, { name, type, balance, includeInTotal });
          showToast('Account updated', 'success');
        } else {
          const openingBalanceDate = content.querySelector('#acc-balance-date')?.value
            ? new Date(content.querySelector('#acc-balance-date').value).toISOString()
            : undefined;
          await accountService.create({ name, type, openingBalance: balance, includeInTotal, openingBalanceDate });
          showToast('Account added', 'success');
        }
        close();
        render(container);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });

    if (account) {
      content.querySelector('#acc-delete').addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete account?', message: `"${account.name}" and its balance will be removed. Transactions stay in history.` });
        if (ok) {
          await accountService.remove(account.id);
          showToast('Account deleted', 'info');
          close();
          render(container);
        }
      });
    }
  }


  return { meta, render };
})();

Screens.categories = (() => {
  /* ==========================================================================
     screens/categories.js — manage categories & sub-categories
     ========================================================================== */

  const meta = { title: 'Categories', screen: 'categories' };

  const ICON_CHOICES = ['🍔','🚗','💡','🛍️','💊','📚','🏠','🎬','🧾','💼','💻','🏪','🎁','➕','🐖','🎯','🤝','✈️','🐾','📱'];
  const COLOR_CHOICES = ['#B11226','#3B82F6','#22C55E','#8B5CF6','#F59E0B','#EF4444','#6B7280'];

  let activeTab = 'expense';

  async function render(container) {
    const categories = await categoryService.list(activeTab);

    container.innerHTML = `
      <div class="segmented" id="type-tabs">
        <div class="segmented__opt ${activeTab === 'expense' ? 'active' : ''}" data-type="expense">Expense</div>
        <div class="segmented__opt ${activeTab === 'income' ? 'active' : ''}" data-type="income">Income</div>
      </div>
      <div id="cat-list" style="margin-top:16px;">
        ${categories.length ? `<div class="card">${categories.map(catRowHTML).join('')}</div>` : emptyState('No categories yet.')}
      </div>
      <button class="btn btn--secondary btn--block" id="add-cat-btn" style="margin-top:16px;">+ Add Category</button>
    `;

    container.querySelectorAll('#type-tabs .segmented__opt').forEach((el) => {
      el.addEventListener('click', () => {
        activeTab = el.dataset.type;
        render(container);
      });
    });

    container.querySelectorAll('[data-cat-edit]').forEach((el) => {
      el.addEventListener('click', () => openCategoryForm(container, categories.find((c) => c.id === el.dataset.catEdit)));
    });
    container.querySelectorAll('[data-add-sub]').forEach((el) => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        openSubcategoryForm(container, el.dataset.addSub);
      });
    });
    container.querySelectorAll('[data-remove-sub]').forEach((el) => {
      el.addEventListener('click', async (e) => {
        e.stopPropagation();
        const [categoryId, subId] = el.dataset.removeSub.split(':');
        const cat = categories.find((c) => c.id === categoryId);
        const sub = cat?.subcategories.find((s) => s.id === subId);
        const ok = await confirmDialog({
          title: 'Delete sub-category?',
          message: `"${sub?.name || 'This sub-category'}" will be permanently removed. This cannot be undone.`,
        });
        if (ok) {
          await categoryService.removeSubcategory(categoryId, subId);
          showToast('Sub-category deleted', 'info');
          render(container);
        }
      });
    });

    container.querySelector('#add-cat-btn').addEventListener('click', () => openCategoryForm(container));
  }

  function catRowHTML(c) {
    const subs = (c.subcategories || [])
      .map((s) => `<span class="subcat-chip">${s.name}<button type="button" class="subcat-chip__remove" data-remove-sub="${c.id}:${s.id}" title="Delete sub-category" aria-label="Delete sub-category">×</button></span>`)
      .join('');
    return `
      <div class="cat-row" data-cat-edit="${c.id}">
        <div class="cat-row__icon" style="background:${c.color}22;">${c.icon}</div>
        <div class="cat-row__body">
          <div class="cat-row__name">${c.name}</div>
          <div class="cat-row__sub">${(c.subcategories || []).length} sub-categories</div>
          ${subs ? `<div class="subcat-list">${subs}</div>` : ''}
        </div>
        <button class="icon-btn" data-add-sub="${c.id}" title="Add sub-category">
          <svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        </button>
      </div>`;
  }

  function openCategoryForm(container, category = null) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Category Name</label>
        <input class="field__control" id="cat-name" value="${category?.name || ''}" placeholder="e.g. Groceries" />
      </div>
      <div class="field">
        <label class="field__label">Type</label>
        <select class="field__control" id="cat-type">
          <option value="expense" ${category?.type !== 'income' ? 'selected' : ''}>Expense</option>
          <option value="income" ${category?.type === 'income' ? 'selected' : ''}>Income</option>
        </select>
      </div>
      <div class="field">
        <label class="field__label">Icon</label>
        <div class="category-grid" id="icon-grid">
          ${ICON_CHOICES.map((i) => `<button type="button" class="category-tile ${category?.icon === i ? 'active' : ''}" data-icon="${i}"><div class="category-tile__icon" style="background:#F2F4F8;">${i}</div></button>`).join('')}
        </div>
      </div>
      <div class="field">
        <label class="field__label">Color</label>
        <div style="display:flex;gap:10px;">
          ${COLOR_CHOICES.map((c) => `<button type="button" data-color="${c}" style="width:32px;height:32px;border-radius:50%;background:${c};border:2px solid ${category?.color === c ? '#000' : 'transparent'};"></button>`).join('')}
        </div>
      </div>
      <button class="btn btn--primary btn--block" id="cat-save">Save Category</button>
      ${category ? '<button class="btn btn--danger btn--block" id="cat-delete" style="margin-top:10px;">Delete Category</button>' : ''}
    `;
    const { close } = openSheet(content, { title: category ? 'Edit Category' : 'New Category' });

    let icon = category?.icon || ICON_CHOICES[0];
    let color = category?.color || COLOR_CHOICES[0];
    content.querySelectorAll('[data-icon]').forEach((btn) => {
      btn.addEventListener('click', () => {
        icon = btn.dataset.icon;
        content.querySelectorAll('[data-icon]').forEach((b) => b.classList.toggle('active', b.dataset.icon === icon));
      });
    });
    content.querySelectorAll('[data-color]').forEach((btn) => {
      btn.addEventListener('click', () => {
        color = btn.dataset.color;
        content.querySelectorAll('[data-color]').forEach((b) => (b.style.borderColor = b.dataset.color === color ? '#000' : 'transparent'));
      });
    });

    content.querySelector('#cat-save').addEventListener('click', async () => {
      const name = content.querySelector('#cat-name').value.trim();
      const type = content.querySelector('#cat-type').value;
      if (!name) { showToast('Enter a category name', 'danger'); return; }
      try {
        if (category) {
          await categoryService.update(category.id, { name, type, icon, color });
          showToast('Category updated', 'success');
        } else {
          await categoryService.create({ name, type, icon, color });
          showToast('Category added', 'success');
        }
        activeTab = type;
        close();
        render(container);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });

    if (category) {
      content.querySelector('#cat-delete').addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete category?', message: `"${category.name}" will be removed.` });
        if (ok) {
          await categoryService.remove(category.id);
          showToast('Category deleted', 'info');
          close();
          render(container);
        }
      });
    }
  }

  function openSubcategoryForm(container, categoryId) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Sub-category Name</label>
        <input class="field__control" id="sub-name" placeholder="e.g. Vegetables" />
      </div>
      <button class="btn btn--primary btn--block" id="sub-save">Add Sub-category</button>
    `;
    const { close } = openSheet(content, { title: 'New Sub-category' });
    content.querySelector('#sub-save').addEventListener('click', async () => {
      const name = content.querySelector('#sub-name').value.trim();
      if (!name) return;
      await categoryService.addSubcategory(categoryId, name);
      showToast('Sub-category added', 'success');
      close();
      render(container);
    });
  }


  return { meta, render };
})();

Screens.budget = (() => {
  /* ==========================================================================
     screens/budget.js — monthly per-category budget management
     ========================================================================== */

  const meta = { title: 'Budget', screen: 'budget' };

  let month = currentMonthKey();

  async function render(container) {
    const [budgets, categories] = await Promise.all([budgetService.listWithProgress(month), categoryService.list('expense')]);
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
    const totalBudget = budgets.reduce((s, b) => s + b.amount, 0);
    const totalSpent = budgets.reduce((s, b) => s + b.spent, 0);

    /* ---- Topbar: single Export button (top-right) ---- */
    const topbarActions = resetTopbarActions();
    if (topbarActions) {
      topbarActions.insertAdjacentHTML('afterbegin', `<button class="icon-btn" id="export-btn" aria-label="Export">${svgIcon('download', { size: 20 })}</button>`);
      topbarActions.querySelector('#export-btn').addEventListener('click', () => openExportSheet(budgets, catMap));
    }

    container.innerHTML = `
      <div class="topbar" style="position:static;padding:0;background:none;border:none;margin-bottom:16px;">
        <div class="topbar__title">${monthLabel(month)}</div>
        <div class="topbar__actions">
          <button class="icon-btn" id="prev-month">${chevron('left')}</button>
          <button class="icon-btn" id="next-month">${chevron('right')}</button>
        </div>
      </div>

      <div class="card" style="text-align:center;">
        <div class="stat-card__label">Total Budgeted vs Spent</div>
        <div style="font-family:var(--font-display);font-weight:800;font-size:26px;margin:6px 0;">
          ${formatCurrency(totalSpent)} <span style="font-size:15px;color:var(--color-text-muted);font-weight:600;">/ ${formatCurrency(totalBudget)}</span>
        </div>
        <div class="progress" style="margin-top:8px;">
          <div class="progress__fill" style="width:${totalBudget ? Math.min(100, (totalSpent / totalBudget) * 100) : 0}%; background:${totalSpent > totalBudget ? 'var(--color-danger)' : 'var(--color-primary)'};"></div>
        </div>
      </div>

      <div class="section-head"><h3>Category Budgets</h3></div>
      <div id="budget-list">
        ${budgets.length ? budgets.map((b) => budgetCardHTML(b, catMap[b.categoryId])).join('') : emptyState('No budgets set for this month yet.')}
      </div>

      <button class="btn btn--secondary btn--block" id="add-budget-btn" style="margin-top:8px;">+ Set a Budget</button>
    `;

    container.querySelector('#prev-month').addEventListener('click', () => { month = shiftMonth(month, -1); render(container); });
    container.querySelector('#next-month').addEventListener('click', () => { month = shiftMonth(month, 1); render(container); });

    container.querySelectorAll('[data-budget-edit]').forEach((el) => {
      el.addEventListener('click', () => openBudgetForm(container, budgets.find((b) => b.id === el.dataset.budgetEdit), categories));
    });
    container.querySelector('#add-budget-btn').addEventListener('click', () => openBudgetForm(container, null, categories));
  }

  function budgetCardHTML(b, cat) {
    if (!cat) return '';
    const barColor = b.overBudget ? 'var(--color-danger)' : b.pct > 80 ? 'var(--color-warning)' : 'var(--color-success)';
    return `
      <div class="card budget-card" data-budget-edit="${b.id}">
        <div class="budget-card__head">
          <div class="budget-card__name"><span>${cat.icon}</span> ${cat.name}</div>
          <div style="font-weight:800;">${b.pct}%</div>
        </div>
        <div class="progress"><div class="progress__fill" style="width:${b.pct}%;background:${barColor};"></div></div>
        <div class="budget-card__amounts">
          <span>${formatCurrency(b.spent)} spent</span>
          <span>${formatCurrency(b.amount)} budget</span>
        </div>
      </div>`;
  }

  function shiftMonth(m, delta) {
    const [y, mo] = m.split('-').map(Number);
    const d = new Date(y, mo - 1 + delta, 1);
    return currentMonthKey(d);
  }

  function chevron(dir) {
    const path = dir === 'left' ? 'M15 18l-6-6 6-6' : 'M9 18l6-6-6-6';
    return `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
  }

  function openBudgetForm(container, budget, categories) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Category</label>
        <select class="field__control" id="bud-cat">
          ${categories.map((c) => `<option value="${c.id}" ${budget?.categoryId === c.id ? 'selected' : ''}>${c.icon} ${c.name}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label">Monthly Budget Amount</label>
        <input class="field__control" id="bud-amount" type="number" value="${budget?.amount || ''}" placeholder="e.g. 15000" />
      </div>
      <button class="btn btn--primary btn--block" id="bud-save">Save Budget</button>
      ${budget ? '<button class="btn btn--danger btn--block" id="bud-delete" style="margin-top:10px;">Remove Budget</button>' : ''}
    `;
    const { close } = openSheet(content, { title: budget ? 'Edit Budget' : 'Set Budget' });

    content.querySelector('#bud-save').addEventListener('click', async () => {
      const categoryId = content.querySelector('#bud-cat').value;
      const amount = Number(content.querySelector('#bud-amount').value);
      try {
        if (budget) await budgetService.update(budget.id, { categoryId, amount });
        else await budgetService.create({ categoryId, amount, month });
        showToast('Budget saved', 'success');
        close();
        render(container);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });

    if (budget) {
      content.querySelector('#bud-delete').addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Remove budget?', message: 'This will delete the budget for this category.' });
        if (ok) {
          await budgetService.remove(budget.id);
          showToast('Budget removed', 'info');
          close();
          render(container);
        }
      });
    }
  }


  /* ==========================================================================
     Export sheet — simple table: Category, Budgeted, Actual, Remaining,
     Progress — with the selected month shown at the top (PDF/JPG).
     ========================================================================== */
  function openExportSheet(budgets, catMap) {
    const FORMATS = [
      { fmt: 'pdf', label: 'PDF', desc: 'Printable table' },
      { fmt: 'jpg', label: 'JPG', desc: 'Report image' },
      { fmt: 'xlsx', label: 'XLSX', desc: 'Excel workbook' },
      { fmt: 'csv', label: 'CSV', desc: 'Spreadsheet-friendly' },
      { fmt: 'json', label: 'JSON', desc: 'Raw data' },
    ];
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);margin-bottom:12px;">Exporting budget for ${monthLabel(month)}.</p>
      <div class="export-grid">
        ${FORMATS.map((f) => `
          <button class="export-opt" data-fmt="${f.fmt}">
            ${svgIcon('fileText', { size: 22 })}
            <span>${f.label}</span>
            <span style="font-weight:500;color:var(--color-text-muted);font-size:10px;">${f.desc}</span>
          </button>`).join('')}
      </div>
    `;
    const { close } = openSheet(content, { title: 'Export Budget' });

    function buildRows() {
      return budgets
        .filter((b) => catMap[b.categoryId])
        .map((b) => ({
          Category: catMap[b.categoryId].name,
          'Budgeted Amount': b.amount,
          'Actual Amount': b.spent,
          'Remaining Amount': b.remaining,
          Progress: `${b.pct}%`,
        }));
    }

    content.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const rows = buildRows();
        if (!rows.length) { showToast('No budgets set for this month', 'danger'); return; }
        try {
          const fmt = btn.dataset.fmt;
          if (fmt === 'csv') await exportService.simpleToCSV(rows, `budget-${month}`);
          else if (fmt === 'xlsx') await exportService.simpleToXLSX(rows, `Budget ${monthLabel(month)}`, `budget-${month}`);
          else if (fmt === 'json') await exportService.simpleToJSON(rows, `budget-${month}`);
          else if (fmt === 'pdf') await exportService.budgetToPDF(rows, monthLabel(month));
          else if (fmt === 'jpg') await exportBudgetImage(rows);
          showToast('Export ready — check your downloads', 'success');
          close();
        } catch (err) {
          showToast(err.message, 'danger');
        }
      });
    });
  }

  async function exportBudgetImage(rows) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:400px; padding:16px; background:var(--color-bg);';
    wrap.innerHTML = `
      <div class="receipt-paper" id="budget-report">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Budget Report</div>
          <div style="font-size:12px;font-weight:700;margin-top:6px;">${monthLabel(month)}</div>
        </div>
        ${rows.map((r) => `
          <div class="receipt-row"><span>${r.Category}</span><span>${formatCurrency(r['Actual Amount'])} / ${formatCurrency(r['Budgeted Amount'])}</span></div>
          <div class="receipt-row__desc" style="text-align:right;">${r.Progress} used · ${formatCurrency(r['Remaining Amount'])} remaining</div>
        `).join('')}
        <div class="receipt-footnote">★ MY WALLET · BUDGET ★</div>
      </div>
    `;
    document.body.appendChild(wrap);
    try {
      await exportService.toJPEG('budget-report');
    } finally {
      wrap.remove();
    }
  }

  return { meta, render };
})();

Screens.history = (() => {
  /* ==========================================================================
     screens/history.js — full transaction history.
     Adds topbar Filter + Export buttons (item 1), an expandable filter sheet
     covering Date From/To, Type, Bank Account, Category and Sub-Category
     (item 2), and an export sheet (JPG/PDF/XLSX/CSV/JSON) that only ever
     operates on the currently-filtered transaction set (items 3-6). The
     existing text search and row-tap-to-edit behaviour are unchanged.
     ========================================================================== */

  const meta = { title: 'Transaction History', screen: 'history' };

  let searchTerm = '';
  let filters = { type: 'all', accountId: '', categoryId: '', subcategoryId: '', dateFrom: '', dateTo: '' };

  function hasActiveFilters() {
    return filters.type !== 'all' || filters.accountId || filters.categoryId || filters.subcategoryId || filters.dateFrom || filters.dateTo;
  }

  function applyFilters(txns, catMap) {
    return txns.filter((t) => {
      if (filters.type !== 'all' && t.type !== filters.type) return false;
      if (filters.accountId && t.accountId !== filters.accountId && t.toAccountId !== filters.accountId) return false;
      if (filters.categoryId && t.categoryId !== filters.categoryId) return false;
      if (filters.subcategoryId && t.subcategoryId !== filters.subcategoryId) return false;
      if (filters.dateFrom && new Date(t.date) < new Date(filters.dateFrom)) return false;
      if (filters.dateTo) {
        const end = new Date(filters.dateTo);
        end.setHours(23, 59, 59, 999);
        if (new Date(t.date) > end) return false;
      }
      if (searchTerm) {
        const cat = catMap[t.categoryId]?.name || '';
        const hay = `${t.note} ${cat}`.toLowerCase();
        if (!hay.includes(searchTerm.toLowerCase())) return false;
      }
      return true;
    });
  }

  function filterSummaryText(accounts, categories) {
    const parts = [];
    if (filters.type !== 'all') parts.push(`Type: ${filters.type[0].toUpperCase()}${filters.type.slice(1)}`);
    if (filters.accountId) parts.push(`Account: ${accounts.find((a) => a.id === filters.accountId)?.name || ''}`);
    if (filters.categoryId) parts.push(`Category: ${categories.find((c) => c.id === filters.categoryId)?.name || ''}`);
    if (filters.subcategoryId) {
      const cat = categories.find((c) => c.id === filters.categoryId);
      const sub = cat?.subcategories?.find((s) => s.id === filters.subcategoryId);
      if (sub) parts.push(`Sub-Category: ${sub.name}`);
    }
    if (filters.dateFrom) parts.push(`From: ${filters.dateFrom}`);
    if (filters.dateTo) parts.push(`To: ${filters.dateTo}`);
    if (searchTerm) parts.push(`Search: "${searchTerm}"`);
    return parts.length ? parts.join(' · ') : 'None';
  }

  async function render(container) {
    const [txns, accounts, categories] = await Promise.all([
      transactionService.list(),
      accountService.list(),
      categoryService.list(),
    ]);
    const accMap = Object.fromEntries(accounts.map((a) => [a.id, a]));
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));

    const filtered = applyFilters(txns, catMap);
    const groups = groupByDate(filtered);

    /* ---- Topbar: single Filter + single Export button (top-right) ---- */
    const topbarActions = resetTopbarActions();
    if (topbarActions) {
      topbarActions.insertAdjacentHTML(
        'afterbegin',
        `<button class="icon-btn ${hasActiveFilters() ? 'icon-btn--active' : ''}" id="filter-btn" aria-label="Filter">${svgIcon('filter', { size: 20 })}</button>
         <button class="icon-btn" id="export-btn" aria-label="Export">${svgIcon('download', { size: 20 })}</button>`
      );
      topbarActions.querySelector('#filter-btn').addEventListener('click', () => openFilterSheet(container, accounts, categories));
      topbarActions.querySelector('#export-btn').addEventListener('click', () => openExportSheet(filtered, accounts, categories));
    }

    container.innerHTML = `
      <div class="field">
        <input class="field__control" id="search-input" placeholder="Search notes or category..." value="${searchTerm}" />
      </div>
      ${hasActiveFilters() ? `<div class="chip active" style="margin-bottom:12px;" id="active-filters-chip">${filterSummaryText(accounts, categories)} · Clear</div>` : ''}
      <div id="history-list">
        ${filtered.length ? Object.entries(groups).map(([label, items]) => `
          <div class="date-group-label">${label}</div>
          <div class="card">${items.map((t) => transactionRow(t, {
            accountName: accMap[t.accountId]?.name || '',
            toAccountName: accMap[t.toAccountId]?.name || '',
            categoryName: catMap[t.categoryId]?.name,
            subcategoryName: catMap[t.categoryId]?.subcategories?.find((s) => s.id === t.subcategoryId)?.name || '',
            categoryIcon: catMap[t.categoryId]?.icon || (t.type === 'transfer' ? '🔁' : '💰'),
            categoryColor: catMap[t.categoryId]?.color || '#3B82F6',
            detailed: true,
          })).join('')}</div>
        `).join('') : emptyState('No transactions match your filters.')}
      </div>
    `;

    container.querySelector('#search-input').addEventListener('input', (e) => {
      searchTerm = e.target.value;
      render(container);
    });
    container.querySelector('#active-filters-chip')?.addEventListener('click', () => {
      filters = { type: 'all', accountId: '', categoryId: '', subcategoryId: '', dateFrom: '', dateTo: '' };
      render(container);
    });
    container.querySelectorAll('[data-action="open-transaction"]').forEach((row) => {
      row.addEventListener('click', () => eventBus.emit('navigate', { screen: 'addTransaction', params: { id: row.dataset.id } }));
    });
  }

  function groupByDate(txns) {
    const groups = {};
    txns.forEach((t) => {
      const label = formatRelativeGroup(t.date);
      if (!groups[label]) groups[label] = [];
      groups[label].push(t);
    });
    return groups;
  }

  /* ==========================================================================
     Filter sheet
     ========================================================================== */
  function openFilterSheet(container, accounts, categories) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Date From</label>
        <input class="field__control" type="date" id="f-date-from" value="${filters.dateFrom}" />
      </div>
      <div class="field">
        <label class="field__label">Date To</label>
        <input class="field__control" type="date" id="f-date-to" value="${filters.dateTo}" />
      </div>
      <div class="field">
        <label class="field__label">Transaction Type</label>
        <div class="segmented" id="f-type">
          <div class="segmented__opt ${filters.type === 'all' ? 'active' : ''}" data-type="all">All</div>
          <div class="segmented__opt ${filters.type === 'income' ? 'active' : ''}" data-type="income">Income</div>
          <div class="segmented__opt ${filters.type === 'expense' ? 'active' : ''}" data-type="expense">Expense</div>
        </div>
      </div>
      <div class="field">
        <label class="field__label">Bank Account</label>
        <select class="field__control" id="f-account">
          <option value="">All Accounts</option>
          ${accounts.map((a) => `<option value="${a.id}" ${filters.accountId === a.id ? 'selected' : ''}>${a.icon} ${a.name}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label class="field__label">Category</label>
        <select class="field__control" id="f-category">
          <option value="">All Categories</option>
          ${categories.map((c) => `<option value="${c.id}" ${filters.categoryId === c.id ? 'selected' : ''}>${c.icon} ${c.name}</option>`).join('')}
        </select>
      </div>
      <div class="field" id="f-subcategory-field">
        <label class="field__label">Sub-Category</label>
        <select class="field__control" id="f-subcategory"></select>
      </div>
      <div style="display:flex; gap:12px; margin-top:8px;">
        <button class="btn btn--ghost btn--block" id="f-reset">Reset</button>
        <button class="btn btn--primary btn--block" id="f-apply">Apply Filters</button>
      </div>
    `;
    const { close } = openSheet(content, { title: 'Filter Transactions' });

    function renderSubcatOptions() {
      const cat = categories.find((c) => c.id === content.querySelector('#f-category').value);
      const field = content.querySelector('#f-subcategory-field');
      const select = content.querySelector('#f-subcategory');
      if (cat && cat.subcategories?.length) {
        field.classList.remove('hidden');
        select.innerHTML =
          `<option value="">All Sub-Categories</option>` +
          cat.subcategories.map((s) => `<option value="${s.id}" ${filters.subcategoryId === s.id ? 'selected' : ''}>${s.name}</option>`).join('');
      } else {
        field.classList.add('hidden');
      }
    }
    renderSubcatOptions();
    content.querySelector('#f-category').addEventListener('change', renderSubcatOptions);
    content.querySelectorAll('#f-type .segmented__opt').forEach((opt) => {
      opt.addEventListener('click', () => {
        content.querySelectorAll('#f-type .segmented__opt').forEach((o) => o.classList.toggle('active', o === opt));
      });
    });

    content.querySelector('#f-reset').addEventListener('click', () => {
      filters = { type: 'all', accountId: '', categoryId: '', subcategoryId: '', dateFrom: '', dateTo: '' };
      close();
      render(container);
    });

    content.querySelector('#f-apply').addEventListener('click', () => {
      filters.dateFrom = content.querySelector('#f-date-from').value;
      filters.dateTo = content.querySelector('#f-date-to').value;
      filters.type = content.querySelector('#f-type .segmented__opt.active')?.dataset.type || 'all';
      filters.accountId = content.querySelector('#f-account').value;
      filters.categoryId = content.querySelector('#f-category').value;
      filters.subcategoryId = content.querySelector('#f-subcategory').value;
      close();
      render(container);
    });
  }

  /* ==========================================================================
     Export sheet — operates only on the transactions passed in (i.e. the
     currently filtered set).
     ========================================================================== */
  function openExportSheet(filteredTxns, accounts, categories) {
    const FORMATS = [
      { fmt: 'jpg', label: 'JPG', desc: 'Report image' },
      { fmt: 'pdf', label: 'PDF', desc: 'Printable report' },
      { fmt: 'xlsx', label: 'XLSX', desc: 'Excel workbook' },
      { fmt: 'csv', label: 'CSV', desc: 'Spreadsheet-friendly' },
      { fmt: 'json', label: 'JSON', desc: 'Raw data' },
    ];
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);margin-bottom:12px;">
        Exporting ${filteredTxns.length} filtered transaction${filteredTxns.length === 1 ? '' : 's'}.
      </p>
      <div class="export-grid">
        ${FORMATS.map(
          (f) => `
          <button class="export-opt" data-fmt="${f.fmt}">
            ${svgIcon('fileText', { size: 22 })}
            <span>${f.label}</span>
            <span style="font-weight:500;color:var(--color-text-muted);font-size:10px;">${f.desc}</span>
          </button>`
        ).join('')}
      </div>
    `;
    const { close } = openSheet(content, { title: 'Export History' });

    content.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fmt = btn.dataset.fmt;
        if (!filteredTxns.length) {
          showToast('No transactions match the current filters', 'danger');
          return;
        }
        try {
          if (fmt === 'csv') await exportService.filteredToCSV(filteredTxns, accounts, categories);
          else if (fmt === 'xlsx') await exportService.filteredToXLSX(filteredTxns, accounts, categories);
          else if (fmt === 'json') await exportService.filteredToJSON(filteredTxns, accounts, categories);
          else if (fmt === 'pdf')
            await exportService.filteredToPDF(filteredTxns, accounts, categories, {
              filterSummary: filterSummaryText(accounts, categories),
              totals: totalsForMeta(filteredTxns),
            });
          else if (fmt === 'jpg') await exportFilteredJPEG(filteredTxns, accounts, categories);
          showToast('Export ready — check your downloads', 'success');
          close();
        } catch (err) {
          showToast(err.message, 'danger');
        }
      });
    });
  }

  function totalsForMeta(transactions) {
    const { income, expense } = transactionService.totals(transactions);
    return { income: formatCurrency(income), expense: formatCurrency(expense), net: formatCurrency(income - expense) };
  }

  /** Builds an off-screen, receipt-styled report and captures it as a JPG
   *  via the existing exportService.toJPEG(elementId) mechanism. */
  async function exportFilteredJPEG(transactions, accounts, categories) {
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
    const accMap = Object.fromEntries(accounts.map((a) => [a.id, a]));
    const { income, expense } = transactionService.totals(transactions);
    const net = income - expense;

    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:380px; padding:16px; background:var(--color-bg);';
    wrap.innerHTML = `
      <div class="receipt-paper" id="history-report">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Transaction History Report</div>
          <div style="font-size:11px;color:var(--color-text-muted);margin-top:4px;">Generated: ${new Date().toLocaleString()}</div>
          <div style="font-size:10px;color:var(--color-text-muted);margin-top:6px;">Filters: ${filterSummaryText(accounts, categories)}</div>
        </div>
        ${
          transactions.length
            ? transactions
                .map((t) => {
                  const cat = catMap[t.categoryId];
                  const label = t.type === 'transfer' ? `Transfer → ${accMap[t.toAccountId]?.name || ''}` : cat?.name || 'Uncategorized';
                  const icon = cat?.icon || (t.type === 'transfer' ? '🔁' : '💰');
                  const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '-' : '';
                  const descBits = [accMap[t.accountId]?.name || '', t.note].filter(Boolean).join(' · ');
                  return `
          <div class="receipt-row">
            <span>${icon} ${label} <span style="color:var(--color-text-muted);">(${formatDisplayDate(t.date)})</span>${descBits ? `<div class="receipt-row__desc">${descBits}</div>` : ''}</span>
            <span>${sign}${formatCurrency(t.amount)}</span>
          </div>`;
                })
                .join('')
            : `<p style="text-align:center;color:var(--color-text-muted);font-size:13px;padding:20px 0;">No transactions match the current filters.</p>`
        }
        <div class="receipt-row" style="color:var(--color-success);font-weight:700;margin-top:12px;">
          <span>Total Income</span><span>${formatCurrency(income)}</span>
        </div>
        <div class="receipt-row" style="color:var(--color-danger);font-weight:700;">
          <span>Total Expenses</span><span>${formatCurrency(expense)}</span>
        </div>
        <div class="receipt-grandtotal">
          <span>NET BALANCE</span>
          <span class="${net >= 0 ? 'text-success' : 'text-danger'}">${formatCurrency(net)}</span>
        </div>
        <div class="receipt-footnote">★ MY WALLET · ${transactions.length} TRANSACTION${transactions.length === 1 ? '' : 'S'} ★</div>
      </div>
    `;
    document.body.appendChild(wrap);
    try {
      await exportService.toJPEG('history-report');
    } finally {
      wrap.remove();
    }
  }


  return { meta, render };
})();

Screens.savings = (() => {
  /* ==========================================================================
     screens/savings.js — savings & investment goals.
     A Savings/Investment toggle filters the goal list; a summary card up top
     shows Total Target, Total Saved and Remaining across the selected kind;
     a single Export button (top-right) exports all savings & investment data.
     ========================================================================== */

  const meta = { title: 'Savings & Investment', screen: 'savings' };

  let kind = 'saving'; // saving | investment

  async function render(container) {
    const allGoals = await savingsService.list();
    const goals = allGoals.filter((g) => (g.kind || 'saving') === kind);

    const totalTarget = goals.reduce((s, g) => s + g.targetAmount, 0);
    const totalSaved = goals.reduce((s, g) => s + g.currentAmount, 0);
    const remaining = Math.max(0, totalTarget - totalSaved);

    /* ---- Topbar: single Export button (top-right) ---- */
    const topbarActions = resetTopbarActions();
    if (topbarActions) {
      topbarActions.insertAdjacentHTML('afterbegin', `<button class="icon-btn" id="export-btn" aria-label="Export">${svgIcon('download', { size: 20 })}</button>`);
      topbarActions.querySelector('#export-btn').addEventListener('click', () => openExportSheet(allGoals));
    }

    container.innerHTML = `
      <div class="segmented" id="kind-toggle">
        <div class="segmented__opt ${kind === 'saving' ? 'active' : ''}" data-kind="saving">Savings</div>
        <div class="segmented__opt ${kind === 'investment' ? 'active' : ''}" data-kind="investment">Investment</div>
      </div>

      <div class="glass-card anim-pop" style="margin-top:16px;background:${kind === 'saving' ? 'linear-gradient(135deg,#8B5CF6,#6D28D9)' : 'linear-gradient(135deg,#3B82F6,#1D4ED8)'};">
        <div class="glass-card__label">Total Target ${kind === 'saving' ? 'Savings' : 'Investment'}</div>
        <div class="glass-card__amount">${formatCurrency(totalTarget)}</div>
        <div class="glass-card__row">
          <div class="glass-chip">
            <div>
              <div class="glass-chip__meta">Total Saved</div>
              <div class="glass-chip__value">${formatCurrency(totalSaved)}</div>
            </div>
          </div>
          <div class="glass-chip">
            <div>
              <div class="glass-chip__meta">Remaining</div>
              <div class="glass-chip__value">${formatCurrency(remaining)}</div>
            </div>
          </div>
        </div>
      </div>

      <div class="section-head"><h3>Your ${kind === 'saving' ? 'Savings' : 'Investment'} Goals</h3></div>
      <div id="goal-list">
        ${goals.length ? goals.map(goalCardHTML).join('') : emptyState(`No ${kind === 'saving' ? 'savings' : 'investment'} goals yet.`)}
      </div>
      <button class="btn btn--secondary btn--block" id="add-goal-btn" style="margin-top:8px;">+ New ${kind === 'saving' ? 'Savings' : 'Investment'} Goal</button>
    `;

    container.querySelectorAll('#kind-toggle .segmented__opt').forEach((el) => {
      el.addEventListener('click', () => { kind = el.dataset.kind; render(container); });
    });
    container.querySelectorAll('[data-contribute]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openContributeForm(container, goals.find((g) => g.id === btn.dataset.contribute));
      });
    });
    container.querySelectorAll('[data-goal-edit]').forEach((el) => {
      el.addEventListener('click', () => openGoalForm(container, goals.find((g) => g.id === el.dataset.goalEdit)));
    });
    container.querySelector('#add-goal-btn').addEventListener('click', () => openGoalForm(container));
  }

  function goalCardHTML(g) {
    const pct = g.targetAmount ? Math.min(100, Math.round((g.currentAmount / g.targetAmount) * 100)) : 0;
    return `
      <div class="card goal-card" data-goal-edit="${g.id}">
        <div class="goal-card__head">
          <div>
            <div class="goal-card__title">${g.icon} ${g.title}</div>
            ${g.deadline ? `<div class="goal-card__deadline">Target: ${formatDisplayDate(g.deadline)}</div>` : ''}
          </div>
          <button class="btn btn--sm btn--secondary" data-contribute="${g.id}">Add Funds</button>
        </div>
        <div class="goal-card__amounts">
          <div class="goal-card__current">${formatCurrency(g.currentAmount)}</div>
          <div class="goal-card__target">of ${formatCurrency(g.targetAmount)}</div>
        </div>
        <div class="progress"><div class="progress__fill" style="width:${pct}%;background:${g.color};"></div></div>
      </div>`;
  }

  function openGoalForm(container, goal = null) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Goal Title</label>
        <input class="field__control" id="goal-title" value="${goal?.title || ''}" placeholder="e.g. Emergency Fund" />
      </div>
      <div class="field">
        <label class="field__label">Kind</label>
        <select class="field__control" id="goal-kind">
          <option value="saving" ${(goal?.kind || kind) !== 'investment' ? 'selected' : ''}>Saving</option>
          <option value="investment" ${(goal?.kind || kind) === 'investment' ? 'selected' : ''}>Investment</option>
        </select>
      </div>
      <div class="field">
        <label class="field__label">Target Amount</label>
        <input class="field__control" id="goal-target" type="number" value="${goal?.targetAmount || ''}" />
      </div>
      <div class="field">
        <label class="field__label">Current Amount</label>
        <input class="field__control" id="goal-current" type="number" value="${goal?.currentAmount || 0}" />
      </div>
      <div class="field">
        <label class="field__label">Target Date (optional)</label>
        <input class="field__control" id="goal-deadline" type="date" value="${goal?.deadline ? goal.deadline.slice(0, 10) : ''}" />
      </div>
      <button class="btn btn--primary btn--block" id="goal-save">Save Goal</button>
      ${goal ? '<button class="btn btn--danger btn--block" id="goal-delete" style="margin-top:10px;">Delete Goal</button>' : ''}
    `;
    const { close } = openSheet(content, { title: goal ? 'Edit Goal' : 'New Goal' });

    content.querySelector('#goal-save').addEventListener('click', async () => {
      const payload = {
        title: content.querySelector('#goal-title').value.trim(),
        kind: content.querySelector('#goal-kind').value,
        targetAmount: Number(content.querySelector('#goal-target').value),
        currentAmount: Number(content.querySelector('#goal-current').value) || 0,
        deadline: content.querySelector('#goal-deadline').value || null,
      };
      try {
        if (goal) await savingsService.update(goal.id, payload);
        else await savingsService.create(payload);
        showToast('Goal saved', 'success');
        kind = payload.kind;
        close();
        render(container);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });

    if (goal) {
      content.querySelector('#goal-delete').addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete goal?', message: `"${goal.title}" will be removed.` });
        if (ok) {
          await savingsService.remove(goal.id);
          showToast('Goal deleted', 'info');
          close();
          render(container);
        }
      });
    }
  }

  function openContributeForm(container, goal) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Amount to add</label>
        <input class="field__control" id="contrib-amount" type="number" placeholder="e.g. 5000" />
      </div>
      <button class="btn btn--primary btn--block" id="contrib-save">Add Funds</button>
    `;
    const { close } = openSheet(content, { title: `Add to "${goal.title}"` });
    content.querySelector('#contrib-save').addEventListener('click', async () => {
      const amount = Number(content.querySelector('#contrib-amount').value);
      if (!amount || amount <= 0) { showToast('Enter a valid amount', 'danger'); return; }
      await savingsService.contribute(goal.id, amount);
      showToast('Funds added', 'success');
      close();
      render(container);
    });
  }

  /* ==========================================================================
     Export sheet — PDF / JPG / XLSX / CSV / JSON, covering every savings &
     investment goal (both kinds), in a clean readable table.
     ========================================================================== */
  function openExportSheet(allGoals) {
    const FORMATS = [
      { fmt: 'pdf', label: 'PDF', desc: 'Printable report' },
      { fmt: 'jpg', label: 'JPG', desc: 'Report image' },
      { fmt: 'xlsx', label: 'XLSX', desc: 'Excel workbook' },
      { fmt: 'csv', label: 'CSV', desc: 'Spreadsheet-friendly' },
      { fmt: 'json', label: 'JSON', desc: 'Raw data' },
    ];
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);margin-bottom:12px;">Exporting all ${allGoals.length} savings &amp; investment goal${allGoals.length === 1 ? '' : 's'}.</p>
      <div class="export-grid">
        ${FORMATS.map((f) => `
          <button class="export-opt" data-fmt="${f.fmt}">
            ${svgIcon('fileText', { size: 22 })}
            <span>${f.label}</span>
            <span style="font-weight:500;color:var(--color-text-muted);font-size:10px;">${f.desc}</span>
          </button>`).join('')}
      </div>
    `;
    const { close } = openSheet(content, { title: 'Export Savings & Investment' });

    function buildRows() {
      return allGoals.map((g) => ({
        Title: g.title,
        Kind: g.kind === 'investment' ? 'Investment' : 'Saving',
        'Target Amount': g.targetAmount,
        'Saved Amount': g.currentAmount,
        'Remaining Amount': Math.max(0, g.targetAmount - g.currentAmount),
        Progress: g.targetAmount ? `${Math.min(100, Math.round((g.currentAmount / g.targetAmount) * 100))}%` : '0%',
        'Target Date': g.deadline ? formatDisplayDate(g.deadline) : '',
      }));
    }

    content.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!allGoals.length) { showToast('No savings or investment goals to export', 'danger'); return; }
        try {
          const fmt = btn.dataset.fmt;
          const rows = buildRows();
          if (fmt === 'csv') await exportService.simpleToCSV(rows, 'savings');
          else if (fmt === 'xlsx') await exportService.simpleToXLSX(rows, 'Savings & Investment', 'savings');
          else if (fmt === 'json') await exportService.simpleToJSON(rows, 'savings');
          else if (fmt === 'pdf') await exportService.savingsToPDF(rows);
          else if (fmt === 'jpg') await exportSavingsImage(allGoals);
          showToast('Export ready — check your downloads', 'success');
          close();
        } catch (err) {
          showToast(err.message, 'danger');
        }
      });
    });
  }

  async function exportSavingsImage(allGoals) {
    const savings = allGoals.filter((g) => (g.kind || 'saving') !== 'investment');
    const investments = allGoals.filter((g) => g.kind === 'investment');
    const row = (g) => `<div class="receipt-row"><span>${g.icon} ${g.title}</span><span>${formatCurrency(g.currentAmount)} / ${formatCurrency(g.targetAmount)}</span></div>`;
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:400px; padding:16px; background:var(--color-bg);';
    wrap.innerHTML = `
      <div class="receipt-paper" id="savings-report">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Savings &amp; Investment Report</div>
          <div style="font-size:10px;color:var(--color-text-muted);margin-top:4px;">Generated: ${new Date().toLocaleString()}</div>
        </div>
        <div style="font-weight:800;font-size:13px;margin-top:12px;">Savings</div>
        ${savings.length ? savings.map(row).join('') : `<div style="font-size:11px;color:var(--color-text-muted);">None.</div>`}
        <div style="font-weight:800;font-size:13px;margin-top:16px;">Investments</div>
        ${investments.length ? investments.map(row).join('') : `<div style="font-size:11px;color:var(--color-text-muted);">None.</div>`}
        <div class="receipt-footnote">★ MY WALLET · SAVINGS &amp; INVESTMENT ★</div>
      </div>
    `;
    document.body.appendChild(wrap);
    try {
      await exportService.toJPEG('savings-report');
    } finally {
      wrap.remove();
    }
  }


  return { meta, render };
})();

Screens.loans = (() => {
  /* ==========================================================================
     screens/loans.js — money lent to / borrowed from people.
     The "Add Money Lent" form has a "Given Date" field, "Add Borrowed Money"
     has a "Borrowed Date" field (both stored as loan.date). A single Export
     button (top-right) exports every loan & lend record.
     ========================================================================== */

  const meta = { title: 'Loan & Lend', screen: 'loans' };

  let tab = 'lent';

  async function render(container) {
    const [loans, totals, allLoans] = await Promise.all([loanService.list(tab), loanService.totals(), loanService.list()]);

    /* ---- Topbar: single Export button (top-right) ---- */
    const topbarActions = resetTopbarActions();
    if (topbarActions) {
      topbarActions.insertAdjacentHTML('afterbegin', `<button class="icon-btn" id="export-btn" aria-label="Export">${svgIcon('download', { size: 20 })}</button>`);
      topbarActions.querySelector('#export-btn').addEventListener('click', () => openExportSheet(allLoans));
    }

    container.innerHTML = `
      <div class="summary-grid">
        <div class="stat-card">
          <div class="stat-card__icon" style="background:rgba(34,197,94,0.12);"><svg viewBox="0 0 24 24" fill="none" stroke="#22C55E" stroke-width="2"><path d="M12 19V5M5 12l7-7 7 7"/></svg></div>
          <div class="stat-card__label">You'll receive</div>
          <div class="stat-card__value text-success">${formatCurrency(totals.lent)}</div>
        </div>
        <div class="stat-card">
          <div class="stat-card__icon" style="background:rgba(245,158,11,0.12);"><svg viewBox="0 0 24 24" fill="none" stroke="#F59E0B" stroke-width="2"><path d="M12 5v14M5 12l7 7 7-7"/></svg></div>
          <div class="stat-card__label">You owe</div>
          <div class="stat-card__value text-warning">${formatCurrency(totals.borrowed)}</div>
        </div>
      </div>

      <div class="segmented" id="loan-tabs" style="margin-top:20px;">
        <div class="segmented__opt ${tab === 'lent' ? 'active' : ''}" data-tab="lent">Lent (Given)</div>
        <div class="segmented__opt ${tab === 'borrowed' ? 'active' : ''}" data-tab="borrowed">Borrowed (Taken)</div>
      </div>

      <div id="loan-list" style="margin-top:16px;">
        ${loans.length ? loans.map(loanCardHTML).join('') : emptyState('Nothing here yet.')}
      </div>

      <button class="btn btn--secondary btn--block" id="add-loan-btn" style="margin-top:8px;">+ Add ${tab === 'lent' ? 'Money Lent' : 'Money Borrowed'}</button>
    `;

    container.querySelectorAll('#loan-tabs .segmented__opt').forEach((el) => {
      el.addEventListener('click', () => { tab = el.dataset.tab; render(container); });
    });
    container.querySelectorAll('[data-pay]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        openPaymentForm(container, loans.find((l) => l.id === btn.dataset.pay));
      });
    });
    container.querySelectorAll('[data-loan-edit]').forEach((el) => {
      el.addEventListener('click', () => openLoanDetail(container, loans.find((l) => l.id === el.dataset.loanEdit)));
    });
    container.querySelector('#add-loan-btn').addEventListener('click', () => openLoanForm(container));
  }

  function loanCardHTML(l) {
    const remaining = l.amount - l.paidAmount;
    const dateLabel = l.type === 'lent' ? 'Given' : 'Borrowed';
    return `
      <div class="card" data-loan-edit="${l.id}" style="margin-bottom:12px;">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;">
          <div>
            <div style="font-weight:800;font-size:16px;">${l.person}</div>
            <div style="font-size:12px;color:var(--color-text-muted);">${dateLabel}: ${formatDisplayDate(l.date || l.createdAt)}${l.dueDate ? ` · Due: ${formatDisplayDate(l.dueDate)}` : ''}</div>
          </div>
          <span class="loan-card__badge loan-card__badge--${l.type}">${l.status === 'settled' ? 'Settled' : 'Open'}</span>
        </div>
        <div style="display:flex;justify-content:space-between;align-items:baseline;margin-top:12px;">
          <div style="font-family:var(--font-display);font-weight:800;font-size:20px;">${formatCurrency(remaining)}</div>
          <div style="font-size:12px;color:var(--color-text-muted);">of ${formatCurrency(l.amount)}</div>
        </div>
        ${l.status !== 'settled' ? `<button class="btn btn--sm btn--primary btn--block" data-pay="${l.id}" style="margin-top:12px;">Record Payment</button>` : ''}
      </div>`;
  }

  function openLoanForm(container) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">${tab === 'lent' ? 'Person you lent to' : 'Person you borrowed from'}</label>
        <input class="field__control" id="loan-person" placeholder="Name" />
      </div>
      <div class="field">
        <label class="field__label">Amount</label>
        <input class="field__control" id="loan-amount" type="number" placeholder="e.g. 20000" />
      </div>
      <div class="field">
        <label class="field__label">${tab === 'lent' ? 'Given Date' : 'Borrowed Date'}</label>
        <input class="field__control" id="loan-date" type="date" value="${toDateInputValue(new Date())}" />
      </div>
      <div class="field">
        <label class="field__label">Due Date (optional)</label>
        <input class="field__control" id="loan-due" type="date" />
      </div>
      <div class="field">
        <label class="field__label">Note (optional)</label>
        <input class="field__control" id="loan-note" placeholder="Reason / context" />
      </div>
      <button class="btn btn--primary btn--block" id="loan-save">Save</button>
    `;
    const { close } = openSheet(content, { title: tab === 'lent' ? 'New Lending' : 'New Borrowing' });
    content.querySelector('#loan-save').addEventListener('click', async () => {
      try {
        const dateVal = content.querySelector('#loan-date').value;
        await loanService.create({
          type: tab,
          person: content.querySelector('#loan-person').value,
          amount: Number(content.querySelector('#loan-amount').value),
          date: dateVal ? new Date(dateVal).toISOString() : undefined,
          dueDate: content.querySelector('#loan-due').value || null,
          note: content.querySelector('#loan-note').value,
        });
        showToast('Saved', 'success');
        close();
        render(container);
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }

  function openPaymentForm(container, loan) {
    const content = document.createElement('div');
    const remaining = loan.amount - loan.paidAmount;
    content.innerHTML = `
      <p style="color:var(--color-text-secondary);margin-bottom:12px;">Remaining: ${formatCurrency(remaining)}</p>
      <div class="field">
        <label class="field__label">Payment Amount</label>
        <input class="field__control" id="pay-amount" type="number" value="${remaining}" />
      </div>
      <button class="btn btn--primary btn--block" id="pay-save">Record Payment</button>
    `;
    const { close } = openSheet(content, { title: 'Record Payment' });
    content.querySelector('#pay-save').addEventListener('click', async () => {
      const amount = Number(content.querySelector('#pay-amount').value);
      if (!amount || amount <= 0) { showToast('Enter a valid amount', 'danger'); return; }
      await loanService.recordPayment(loan.id, amount);
      showToast('Payment recorded', 'success');
      close();
      render(container);
    });
  }

  function openLoanDetail(container, loan) {
    const content = document.createElement('div');
    const dateLabel = loan.type === 'lent' ? 'Given Date' : 'Borrowed Date';
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);">${loan.note || 'No note'}</p>
      <p style="font-size:12px;color:var(--color-text-muted);margin-top:6px;">${dateLabel}: ${formatDisplayDate(loan.date || loan.createdAt)}${loan.dueDate ? ` · Due Date: ${formatDisplayDate(loan.dueDate)}` : ''}</p>
      <div class="section-head"><h3>History</h3></div>
      ${loan.history.map((h) => `<div class="list-item"><div class="list-item__body"><div class="list-item__title">${h.note}</div><div class="list-item__sub">${formatDisplayDate(h.date)}</div></div><div class="list-item__amount">${formatCurrency(h.amount)}</div></div>`).join('')}
      <button class="btn btn--danger btn--block" id="loan-delete" style="margin-top:16px;">Delete Record</button>
    `;
    const { close } = openSheet(content, { title: loan.person });
    content.querySelector('#loan-delete').addEventListener('click', async () => {
      const ok = await confirmDialog({ title: 'Delete this record?', message: 'This cannot be undone.' });
      if (ok) {
        await loanService.remove(loan.id);
        showToast('Deleted', 'info');
        close();
        render(container);
      }
    });
  }

  /* ==========================================================================
     Export sheet — PDF / JPG / XLSX / CSV / JSON, covering every loan & lend
     record (both tabs).
     ========================================================================== */
  function openExportSheet(allLoans) {
    const FORMATS = [
      { fmt: 'pdf', label: 'PDF', desc: 'Printable report' },
      { fmt: 'jpg', label: 'JPG', desc: 'Report image' },
      { fmt: 'xlsx', label: 'XLSX', desc: 'Excel workbook' },
      { fmt: 'csv', label: 'CSV', desc: 'Spreadsheet-friendly' },
      { fmt: 'json', label: 'JSON', desc: 'Raw data' },
    ];
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);margin-bottom:12px;">Exporting all ${allLoans.length} loan &amp; lend record${allLoans.length === 1 ? '' : 's'}.</p>
      <div class="export-grid">
        ${FORMATS.map((f) => `
          <button class="export-opt" data-fmt="${f.fmt}">
            ${svgIcon('fileText', { size: 22 })}
            <span>${f.label}</span>
            <span style="font-weight:500;color:var(--color-text-muted);font-size:10px;">${f.desc}</span>
          </button>`).join('')}
      </div>
    `;
    const { close } = openSheet(content, { title: 'Export Loan & Lend' });

    function buildRows() {
      return allLoans.map((l) => ({
        Person: l.person,
        Type: l.type === 'lent' ? 'Lent (Given)' : 'Borrowed (Taken)',
        Amount: l.amount,
        Paid: l.paidAmount,
        Remaining: l.amount - l.paidAmount,
        [l.type === 'lent' ? 'Given Date' : 'Borrowed Date']: formatDisplayDate(l.date || l.createdAt),
        'Due Date': l.dueDate ? formatDisplayDate(l.dueDate) : '',
        Status: l.status === 'settled' ? 'Settled' : 'Open',
        Note: l.note || '',
      }));
    }

    content.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!allLoans.length) { showToast('No loan & lend records to export', 'danger'); return; }
        try {
          const fmt = btn.dataset.fmt;
          const rows = buildRows();
          if (fmt === 'csv') await exportService.simpleToCSV(rows, 'loans');
          else if (fmt === 'xlsx') await exportService.simpleToXLSX(rows, 'Loan & Lend', 'loans');
          else if (fmt === 'json') await exportService.simpleToJSON(rows, 'loans');
          else if (fmt === 'pdf') await exportService.loansToPDF(rows);
          else if (fmt === 'jpg') await exportLoansImage(allLoans);
          showToast('Export ready — check your downloads', 'success');
          close();
        } catch (err) {
          showToast(err.message, 'danger');
        }
      });
    });
  }

  async function exportLoansImage(allLoans) {
    const lent = allLoans.filter((l) => l.type === 'lent');
    const borrowed = allLoans.filter((l) => l.type === 'borrowed');
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:400px; padding:16px; background:var(--color-bg);';
    wrap.innerHTML = `
      <div class="receipt-paper" id="loans-report">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Loan &amp; Lend Report</div>
          <div style="font-size:10px;color:var(--color-text-muted);margin-top:4px;">Generated: ${new Date().toLocaleString()}</div>
        </div>
        <div style="font-weight:800;font-size:13px;margin-top:12px;">Lent (Given)</div>
        ${lent.length ? lent.map((l) => `<div class="receipt-row"><span>${l.person} <span style="color:var(--color-text-muted);">(${formatDisplayDate(l.date || l.createdAt)})</span></span><span>${formatCurrency(l.amount - l.paidAmount)}</span></div>`).join('') : `<div style="font-size:11px;color:var(--color-text-muted);">None.</div>`}
        <div style="font-weight:800;font-size:13px;margin-top:16px;">Borrowed (Taken)</div>
        ${borrowed.length ? borrowed.map((l) => `<div class="receipt-row"><span>${l.person} <span style="color:var(--color-text-muted);">(${formatDisplayDate(l.date || l.createdAt)})</span></span><span>${formatCurrency(l.amount - l.paidAmount)}</span></div>`).join('') : `<div style="font-size:11px;color:var(--color-text-muted);">None.</div>`}
        <div class="receipt-footnote">★ MY WALLET · LOAN &amp; LEND ★</div>
      </div>
    `;
    document.body.appendChild(wrap);
    try {
      await exportService.toJPEG('loans-report');
    } finally {
      wrap.remove();
    }
  }


  return { meta, render };
})();

Screens.todayReceipt = (() => {
  /* ==========================================================================
     screens/todayReceipt.js — a fun, receipt-styled view of today's activity
     ========================================================================== */

  const meta = { title: "Today's Receipt", screen: 'todayReceipt' };

  async function render(container) {
    const [todayTxns, categories, accounts] = await Promise.all([
      transactionService.listToday(),
      categoryService.list(),
      accountService.list(),
    ]);
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
    const accMap = Object.fromEntries(accounts.map((a) => [a.id, a]));
    const { income, expense } = transactionService.totals(todayTxns);
    const net = income - expense;
    const now = new Date();
    const sorted = todayTxns.slice().reverse();

    container.innerHTML = `
      <div class="receipt-paper" id="receipt">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Daily Spending Receipt</div>
          <div style="font-size:11px;color:var(--color-text-muted);margin-top:4px;">${now.toLocaleDateString('en-US', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' })}</div>
        </div>
        ${
          sorted.length
            ? sorted
                .map((t) => {
                  const label = t.type === 'transfer' ? `Transfer → ${accMap[t.toAccountId]?.name || ''}` : catMap[t.categoryId]?.name || 'Uncategorized';
                  const icon = catMap[t.categoryId]?.icon || (t.type === 'transfer' ? '🔁' : '💰');
                  const sign = t.type === 'income' ? '+' : t.type === 'expense' ? '-' : '';
                  return `
          <div class="receipt-row">
            <span>${icon} ${label} <span style="color:var(--color-text-muted);">(${formatDisplayTime(t.date)})</span>${t.note ? `<div class="receipt-row__desc">${t.note}</div>` : ''}</span>
            <span>${sign}${formatCurrency(t.amount)}</span>
          </div>`;
                })
                .join('')
            : `<p style="text-align:center;color:var(--color-text-muted);font-size:13px;padding:20px 0;">No transactions recorded today.</p>`
        }
        <div class="receipt-row" style="color:var(--color-success);font-weight:700;margin-top:12px;">
          <span>Total Income</span><span>${formatCurrency(income)}</span>
        </div>
        <div class="receipt-row" style="color:var(--color-danger);font-weight:700;">
          <span>Total Expenses</span><span>${formatCurrency(expense)}</span>
        </div>
        <div class="receipt-row" style="color:var(--color-text-muted);font-size:12px;">
          <span>Net Balance</span><span>${formatCurrency(net)}</span>
        </div>
        <div class="receipt-grandtotal">
          <span>GRAND TOTAL</span>
          <span class="${net >= 0 ? 'text-success' : 'text-danger'}">${formatCurrency(net)}</span>
        </div>
        <div class="receipt-footnote">★ THANK YOU · GENERATED BY MY WALLET ★</div>
      </div>
      <button class="btn btn--primary btn--block" id="share-receipt" style="margin-top:20px;">Save as JPG Image</button>
    `;

    container.querySelector('#share-receipt').addEventListener('click', async () => {
      try {
        await exportService.toJPEG('receipt');
        showToast('Receipt saved to your gallery', 'success');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });
  }


  return { meta, render };
})();

Screens.summary = (() => {
  /* ==========================================================================
     screens/summary.js — full financial summary dashboard.
     Topbar Date-From/Date-To Filter, an overview stat block, a weekly
     expense trend chart for the current month, an expandable Category
     Summary with a bar chart, a Bank Accounts Summary with opening/closing
     balances, a Loan & Lend Summary and a Savings & Investments Summary
     (both scoped to the selected date range), and a single PDF/JPG/XLSX/
     CSV/JSON export button (top-right) producing a landscape, multi-section
     report.
     ========================================================================== */

  const meta = { title: 'Summary', screen: 'summary' };

  let filters = { dateFrom: '', dateTo: '' };
  let expandedCategories = new Set();

  function ensureDefaultRange() {
    if (!filters.dateFrom && !filters.dateTo) {
      const [y, m] = currentMonthKey().split('-').map(Number);
      filters.dateFrom = toDateInputValue(new Date(y, m - 1, 1));
      filters.dateTo = toDateInputValue(new Date());
    }
  }

  function startOfDayISO(dateStr) {
    const d = new Date(dateStr);
    d.setHours(0, 0, 0, 0);
    return d.toISOString();
  }
  function endOfDayISO(dateStr) {
    const d = new Date(dateStr);
    d.setHours(23, 59, 59, 999);
    return d.toISOString();
  }

  function effectOnAccount(t, accountId) {
    if (t.type === 'income' && t.accountId === accountId) return t.amount;
    if (t.type === 'expense' && t.accountId === accountId) return -t.amount;
    if (t.type === 'transfer') {
      let delta = 0;
      if (t.accountId === accountId) delta -= t.amount;
      if (t.toAccountId === accountId) delta += t.amount;
      return delta;
    }
    return 0;
  }

  /** Reconstructs an account's balance as of a cutoff instant by reversing out
   *  the effect of every transaction dated after that cutoff. Clamped so it
   *  never reaches further back than the account's own opening balance date,
   *  since no reconstructed history exists before that point. */
  function balanceAsOf(account, allTxns, cutoffISO, { onOrAfterExcluded = false } = {}) {
    const cutoff = new Date(cutoffISO).getTime();
    const openingDate = account.openingBalanceDate ? new Date(account.openingBalanceDate).getTime() : -Infinity;
    if (cutoff < openingDate) return account.balance - allTxns.reduce((sum, t) => sum + effectOnAccount(t, account.id), 0);
    let futureEffect = 0;
    allTxns.forEach((t) => {
      const d = new Date(t.date).getTime();
      const isFuture = onOrAfterExcluded ? d >= cutoff : d > cutoff;
      if (isFuture) futureEffect += effectOnAccount(t, account.id);
    });
    return account.balance - futureEffect;
  }

  /** Draws a chart onto a detached, off-screen canvas and returns a PNG data
   *  URL — used to embed charts into the PDF export. */
  async function chartToDataURL(drawFn, series, opts) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:520px;';
    const canvas = document.createElement('canvas');
    wrap.appendChild(canvas);
    document.body.appendChild(wrap);
    drawFn(canvas, series, opts);
    const url = canvas.toDataURL('image/png');
    wrap.remove();
    return url;
  }

  /** Buckets this calendar month's expense transactions into weeks (1-7,
   *  8-14, 15-21, 22-28, 29-end) for the Net Trend chart. Always reflects the
   *  current month, independent of the Filter date range above it. */
  function weeklyExpenseTrend(allTxns) {
    const now = new Date();
    const y = now.getFullYear();
    const m = now.getMonth();
    const daysInMonth = new Date(y, m + 1, 0).getDate();
    const buckets = [];
    for (let start = 1; start <= daysInMonth; start += 7) {
      const end = Math.min(start + 6, daysInMonth);
      buckets.push({ start, end, total: 0 });
    }
    allTxns
      .filter((t) => t.type === 'expense')
      .forEach((t) => {
        const d = new Date(t.date);
        if (d.getFullYear() !== y || d.getMonth() !== m) return;
        const day = d.getDate();
        const bucket = buckets.find((b) => day >= b.start && day <= b.end);
        if (bucket) bucket.total += t.amount;
      });
    return buckets;
  }

  /** Loans whose "given"/"borrowed" date falls within the selected range. */
  function loanTotalsInRange(loans, startISO, endISO) {
    const s = new Date(startISO).getTime();
    const e = new Date(endISO).getTime();
    const inRange = loans.filter((l) => {
      const d = new Date(l.date || l.createdAt).getTime();
      return d >= s && d <= e;
    });
    const lend = inRange.filter((l) => l.type === 'lent').reduce((sum, l) => sum + l.amount, 0);
    const loan = inRange.filter((l) => l.type === 'borrowed').reduce((sum, l) => sum + l.amount, 0);
    return { lend, loan };
  }

  /** Money actually saved/invested within the selected range — the initial
   *  opening amount (counted as of the goal's creation date) plus every
   *  logged contribution whose date falls inside the range. */
  function savingsTotalsInRange(goals, startISO, endISO) {
    const s = new Date(startISO).getTime();
    const e = new Date(endISO).getTime();
    let saved = 0;
    let invested = 0;
    goals.forEach((g) => {
      const contributions = g.contributions || [];
      const contributedSum = contributions.reduce((sum, c) => sum + c.amount, 0);
      const initialAmount = Math.max(0, g.currentAmount - contributedSum);
      const events = [{ amount: initialAmount, date: g.createdAt }, ...contributions];
      events.forEach((ev) => {
        const d = new Date(ev.date).getTime();
        if (d >= s && d <= e) {
          if (g.kind === 'investment') invested += ev.amount;
          else saved += ev.amount;
        }
      });
    });
    return { saved, invested };
  }

  async function render(container) {
    ensureDefaultRange();

    const [accounts, categories, allTxns, allLoans, savingsGoals] = await Promise.all([
      accountService.list(),
      categoryService.list(),
      transactionService.list(),
      loanService.list(),
      savingsService.list(),
    ]);

    const rangeStartISO = startOfDayISO(filters.dateFrom);
    const rangeEndISO = endOfDayISO(filters.dateTo);
    const inRange = allTxns.filter((t) => {
      const time = new Date(t.date).getTime();
      return time >= new Date(rangeStartISO).getTime() && time <= new Date(rangeEndISO).getTime();
    });

    const { income, expense } = transactionService.totals(inRange);
    const net = income - expense;
    const totalDays = Math.max(1, daysBetween(filters.dateTo, filters.dateFrom) + 1);

    /* ---- Category Summary ---- */
    const catMap = Object.fromEntries(categories.map((c) => [c.id, c]));
    const expenseTxns = inRange.filter((t) => t.type === 'expense');
    const byCategory = {};
    expenseTxns.forEach((t) => {
      byCategory[t.categoryId] = (byCategory[t.categoryId] || 0) + t.amount;
    });
    const categoryBreakdown = Object.entries(byCategory)
      .map(([catId, value]) => ({ catId, value, cat: catMap[catId] }))
      .filter((s) => s.cat)
      .sort((a, b) => b.value - a.value)
      .map((s) => {
        const pct = expense > 0 ? Math.round((s.value / expense) * 100) : 0;
        const subTotals = {};
        expenseTxns
          .filter((t) => t.categoryId === s.catId && t.subcategoryId)
          .forEach((t) => { subTotals[t.subcategoryId] = (subTotals[t.subcategoryId] || 0) + t.amount; });
        const subBreakdown = (s.cat.subcategories || [])
          .map((sub) => ({ name: sub.name, value: subTotals[sub.id] || 0 }))
          .filter((sub) => sub.value > 0)
          .sort((a, b) => b.value - a.value);
        return { ...s, pct, subBreakdown };
      });

    /* ---- Bank Accounts Summary (opening/closing scoped to the range) ---- */
    const accountSummaries = accounts.map((a) => {
      const opening = balanceAsOf(a, allTxns, rangeStartISO, { onOrAfterExcluded: true });
      const closing = balanceAsOf(a, allTxns, rangeEndISO, { onOrAfterExcluded: false });
      const txnCount = inRange.filter((t) => t.accountId === a.id || t.toAccountId === a.id).length;
      return { ...a, opening, closing, txnCount };
    });

    /* ---- Loan & Lend Summary (scoped to the range) ---- */
    const loanRangeTotals = loanTotalsInRange(allLoans, rangeStartISO, rangeEndISO);

    /* ---- Savings & Investments Summary (scoped to the range) ---- */
    const { saved: totalSaved, invested: totalInvested } = savingsTotalsInRange(savingsGoals, rangeStartISO, rangeEndISO);
    const targetSaved = savingsGoals.filter((g) => g.kind !== 'investment').reduce((s, g) => s + g.targetAmount, 0);
    const targetInvested = savingsGoals.filter((g) => g.kind === 'investment').reduce((s, g) => s + g.targetAmount, 0);
    const savedPct = targetSaved > 0 ? Math.min(100, Math.round((totalSaved / targetSaved) * 100)) : 0;
    const investedPct = targetInvested > 0 ? Math.min(100, Math.round((totalInvested / targetInvested) * 100)) : 0;

    /* ---- Weekly expense trend for the current month ---- */
    const weeklyBuckets = weeklyExpenseTrend(allTxns);

    /* ---- Topbar: single Filter + single Export button (top-right) ---- */
    const hasActiveFilters = () => {
      const [y, m] = currentMonthKey().split('-').map(Number);
      const defFrom = toDateInputValue(new Date(y, m - 1, 1));
      const defTo = toDateInputValue(new Date());
      return filters.dateFrom !== defFrom || filters.dateTo !== defTo;
    };
    const topbarActions = resetTopbarActions();
    if (topbarActions) {
      topbarActions.insertAdjacentHTML(
        'afterbegin',
        `<button class="icon-btn ${hasActiveFilters() ? 'icon-btn--active' : ''}" id="filter-btn" aria-label="Filter">${svgIcon('filter', { size: 20 })}</button>
         <button class="icon-btn" id="export-btn" aria-label="Export">${svgIcon('download', { size: 20 })}</button>`
      );
      topbarActions.querySelector('#filter-btn').addEventListener('click', () => openFilterSheet(container));
      topbarActions.querySelector('#export-btn').addEventListener('click', () =>
        openExportSheet({
          accounts: accountSummaries,
          categoryBreakdown,
          overview: { income, expense, net, totalDays, totalTransactions: inRange.length },
          loans: loanRangeTotals,
          savings: { totalSaved, totalInvested, targetSaved, targetInvested },
        })
      );
    }

    container.innerHTML = `
      <div style="font-size:12px;color:var(--color-text-muted);font-weight:600;">
        ${filters.dateFrom} → ${filters.dateTo}
      </div>

      <div class="summary-grid" style="margin-top:10px;">
        <div class="stat-card"><div class="stat-card__label">Total Days</div><div class="stat-card__value">${totalDays}</div></div>
        <div class="stat-card"><div class="stat-card__label">Total Transactions</div><div class="stat-card__value">${inRange.length}</div></div>
        <div class="stat-card"><div class="stat-card__label">Total Income</div><div class="stat-card__value text-success">${formatCurrency(income)}</div></div>
        <div class="stat-card"><div class="stat-card__label">Total Expenses</div><div class="stat-card__value text-danger">${formatCurrency(expense)}</div></div>
        <div class="stat-card"><div class="stat-card__label">Net Balance</div><div class="stat-card__value ${net >= 0 ? 'text-success' : 'text-danger'}">${formatCurrency(net)}</div></div>
      </div>

      <div class="section-head"><h3>Net Trend — Weekly Expenses (${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })})</h3></div>
      <div class="card">
        <canvas id="weekly-trend-chart" height="150"></canvas>
      </div>

      <div class="section-head"><h3>Category Summary</h3></div>
      <div class="card">
        ${categoryBreakdown.length
          ? `<canvas id="category-bar-chart" height="150"></canvas>`
          : emptyState('No expenses recorded for this period.')}
      </div>
      <div id="category-rows" class="stagger" style="margin-top:10px;">
        ${categoryBreakdown.map((s) => categoryRowHTML(s)).join('')}
      </div>

      <div class="section-head"><h3>Bank Accounts Summary</h3></div>
      <div class="card">
        ${accountSummaries.length
          ? accountSummaries.map((a) => accountSummaryRowHTML(a)).join('')
          : emptyState('No accounts yet.')}
      </div>

      <div class="section-head"><h3>Loan &amp; Lend Summary</h3></div>
      <div class="card">
        <div class="summary-grid">
          <div class="stat-card"><div class="stat-card__label">Total Lend Amount</div><div class="stat-card__value text-success">${formatCurrency(loanRangeTotals.lend)}</div></div>
          <div class="stat-card"><div class="stat-card__label">Total Loan Amount</div><div class="stat-card__value text-warning">${formatCurrency(loanRangeTotals.loan)}</div></div>
        </div>
        <canvas id="loan-bar-chart" height="110" style="margin-top:14px;"></canvas>
        <div style="text-align:center;font-size:11px;color:var(--color-text-muted);margin-top:6px;">Records given/borrowed within the selected date range</div>
      </div>

      <div class="section-head"><h3>Savings &amp; Investments Summary</h3></div>
      <div class="card">
        <div class="summary-grid">
          <div class="stat-card"><div class="stat-card__label">Total Savings</div><div class="stat-card__value text-purple">${formatCurrency(totalSaved)}</div></div>
          <div class="stat-card"><div class="stat-card__label">Total Investments</div><div class="stat-card__value text-purple">${formatCurrency(totalInvested)}</div></div>
        </div>
        <div style="margin-top:14px;">
          <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:700;margin-bottom:6px;"><span>Savings Progress (all-time, vs. target)</span><span>${savedPct}%</span></div>
          <div class="progress"><div class="progress__fill" style="width:${savedPct}%;background:var(--color-purple);"></div></div>
        </div>
        <div style="margin-top:14px;">
          <div style="display:flex;justify-content:space-between;font-size:12px;font-weight:700;margin-bottom:6px;"><span>Investment Progress (all-time, vs. target)</span><span>${investedPct}%</span></div>
          <div class="progress"><div class="progress__fill" style="width:${investedPct}%;background:var(--color-info);"></div></div>
        </div>
      </div>
    `;

    drawBarChart(container.querySelector('#weekly-trend-chart'), weeklyBuckets.map((b) => b.total), {
      labels: weeklyBuckets.map((b) => `${b.start}-${b.end}`),
      colors: weeklyBuckets.map(() => '#EF4444'),
      height: 150,
    });

    if (categoryBreakdown.length) {
      drawBarChart(container.querySelector('#category-bar-chart'), categoryBreakdown.map((s) => s.value), {
        labels: categoryBreakdown.map((s) => s.cat.name.slice(0, 6)),
        colors: categoryBreakdown.map((s) => s.cat.color),
        height: 150,
      });
    }
    drawBarChart(container.querySelector('#loan-bar-chart'), [loanRangeTotals.lend, loanRangeTotals.loan], {
      labels: ['Lend', 'Loan'],
      colors: ['#22C55E', '#F59E0B'],
      height: 110,
    });

    container.querySelectorAll('[data-toggle-cat]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.toggleCat;
        if (expandedCategories.has(id)) expandedCategories.delete(id);
        else expandedCategories.add(id);
        render(container);
      });
    });
  }

  function categoryRowHTML(s) {
    const expanded = expandedCategories.has(s.catId);
    return `
      <div class="card" style="margin-bottom:10px;padding:0;overflow:hidden;">
        <button type="button" class="cat-summary-row" data-toggle-cat="${s.catId}" style="width:100%;display:flex;align-items:center;gap:12px;padding:14px 16px;text-align:left;">
          <span style="width:38px;height:38px;border-radius:12px;background:${s.cat.color}22;display:flex;align-items:center;justify-content:center;font-size:17px;flex-shrink:0;">${s.cat.icon}</span>
          <span style="flex:1;min-width:0;">
            <span style="display:block;font-weight:700;font-size:14px;">${s.cat.name}</span>
            <span style="display:block;font-size:11px;color:var(--color-text-muted);">${s.pct}% of total expenses</span>
          </span>
          <span style="font-weight:800;font-family:var(--font-display);">${formatCurrency(s.value)}</span>
          <svg class="expand-chevron ${expanded ? 'open' : ''}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;flex-shrink:0;color:var(--color-text-muted);"><path d="M6 9l6 6 6-6"/></svg>
        </button>
        ${expanded ? `<div style="padding:0 16px 14px 66px;">${
          s.subBreakdown?.length
            ? s.subBreakdown.map((sub) => `<div class="receipt-row" style="font-size:12px;"><span>${sub.name}</span><span>${formatCurrency(sub.value)}</span></div>`).join('')
            : `<div style="font-size:12px;color:var(--color-text-muted);">No sub-category breakdown for this category.</div>`
        }</div>` : ''}
      </div>`;
  }

  function accountSummaryRowHTML(a) {
    return `
      <div class="list-item">
        <div class="list-item__icon" style="background:${a.color}22;">${a.icon}</div>
        <div class="list-item__body">
          <div class="list-item__title">${a.name}</div>
          <div class="list-item__sub">Opening: ${formatCurrency(a.opening)} · ${a.txnCount} txn${a.txnCount === 1 ? '' : 's'}</div>
        </div>
        <div class="list-item__amount">${formatCurrency(a.closing)}</div>
      </div>`;
  }

  /* ==========================================================================
     Filter sheet — Date From / Date To only, per spec.
     ========================================================================== */
  function openFilterSheet(container) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Date From</label>
        <input class="field__control" type="date" id="f-date-from" value="${filters.dateFrom}" />
      </div>
      <div class="field">
        <label class="field__label">Date To</label>
        <input class="field__control" type="date" id="f-date-to" value="${filters.dateTo}" />
      </div>
      <div style="display:flex; gap:12px; margin-top:8px;">
        <button class="btn btn--ghost btn--block" id="f-reset">Reset</button>
        <button class="btn btn--primary btn--block" id="f-apply">Apply Filter</button>
      </div>
    `;
    const { close } = openSheet(content, { title: 'Filter by Date Range' });

    content.querySelector('#f-reset').addEventListener('click', () => {
      filters = { dateFrom: '', dateTo: '' };
      ensureDefaultRange();
      close();
      render(container);
    });

    content.querySelector('#f-apply').addEventListener('click', () => {
      const from = content.querySelector('#f-date-from').value;
      const to = content.querySelector('#f-date-to').value;
      if (!from || !to) { showToast('Please select both dates', 'danger'); return; }
      if (new Date(from) > new Date(to)) { showToast('"Date From" must be before "Date To"', 'danger'); return; }
      filters = { dateFrom: from, dateTo: to };
      close();
      render(container);
    });
  }

  /* ==========================================================================
     Export sheet — PDF / JPG / XLSX / CSV / JSON, all scoped to the currently
     selected date range and its computed summary sections.
     ========================================================================== */
  function openExportSheet(data) {
    const FORMATS = [
      { fmt: 'pdf', label: 'PDF', desc: 'Full landscape report' },
      { fmt: 'jpg', label: 'JPG', desc: 'Dashboard image' },
      { fmt: 'xlsx', label: 'XLSX', desc: 'Multi-sheet workbook' },
      { fmt: 'csv', label: 'CSV', desc: 'Multi-section table' },
      { fmt: 'json', label: 'JSON', desc: 'Raw summary data' },
    ];
    const content = document.createElement('div');
    content.innerHTML = `
      <p style="font-size:13px;color:var(--color-text-secondary);margin-bottom:12px;">
        Exporting summary for ${filters.dateFrom} → ${filters.dateTo}.
      </p>
      <div class="export-grid">
        ${FORMATS.map(
          (f) => `
          <button class="export-opt" data-fmt="${f.fmt}">
            ${svgIcon('fileText', { size: 22 })}
            <span>${f.label}</span>
            <span style="font-weight:500;color:var(--color-text-muted);font-size:10px;">${f.desc}</span>
          </button>`
        ).join('')}
      </div>
    `;
    const { close } = openSheet(content, { title: 'Export Summary' });

    content.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const fmt = btn.dataset.fmt;
        const reportData = {
          range: { from: filters.dateFrom, to: filters.dateTo, totalDays: data.overview.totalDays },
          overview: {
            income: formatCurrency(data.overview.income),
            expense: formatCurrency(data.overview.expense),
            net: formatCurrency(data.overview.net),
            totalTransactions: data.overview.totalTransactions,
          },
          categories: data.categoryBreakdown.map((s) => ({ name: s.cat.name, total: s.value, pct: s.pct })),
          accounts: data.accounts.map((a) => ({
            name: a.name, type: a.type,
            opening: formatCurrency(a.opening), closing: formatCurrency(a.closing), txnCount: a.txnCount,
          })),
          loans: { lend: formatCurrency(data.loans.lend), loan: formatCurrency(data.loans.loan) },
          savings: { totalSaved: formatCurrency(data.savings.totalSaved), totalInvested: formatCurrency(data.savings.totalInvested) },
        };
        try {
          if (fmt === 'csv') await exportService.summaryToCSV(reportData);
          else if (fmt === 'xlsx') await exportService.summaryToXLSX(reportData);
          else if (fmt === 'json') await exportService.summaryToJSON(reportData);
          else if (fmt === 'pdf') {
            const categoryChartDataUrl = data.categoryBreakdown.length
              ? await chartToDataURL(drawBarChart, data.categoryBreakdown.map((s) => s.value), {
                  labels: data.categoryBreakdown.map((s) => s.cat.name.slice(0, 6)),
                  colors: data.categoryBreakdown.map((s) => s.cat.color),
                  height: 160,
                })
              : null;
            const loanChartDataUrl = await chartToDataURL(drawBarChart, [data.loans.lend, data.loans.loan], {
              labels: ['Lend', 'Loan'], colors: ['#22C55E', '#F59E0B'], height: 120,
            });
            await exportService.summaryToPDF({ ...reportData, categoryChartDataUrl, loanChartDataUrl });
          } else if (fmt === 'jpg') {
            await exportSummaryImage(reportData);
          }
          showToast('Export ready — check your downloads', 'success');
          close();
        } catch (err) {
          showToast(err.message, 'danger');
        }
      });
    });
  }

  /** Builds an off-screen dashboard-style report and captures it as a JPG. */
  async function exportSummaryImage(reportData) {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:fixed; left:-9999px; top:0; width:400px; padding:16px; background:var(--color-bg);';
    wrap.innerHTML = `
      <div class="receipt-paper" id="summary-report">
        <div class="receipt-head">
          <div style="font-weight:800;font-size:18px;">MY WALLET</div>
          <div style="font-size:11px;color:var(--color-text-muted);">Financial Summary Report</div>
          <div style="font-size:11px;color:var(--color-text-muted);margin-top:4px;">${reportData.range.from} → ${reportData.range.to} (${reportData.range.totalDays} days)</div>
          <div style="font-size:10px;color:var(--color-text-muted);margin-top:4px;">Generated: ${new Date().toLocaleString()}</div>
        </div>
        <div class="receipt-row" style="color:var(--color-success);font-weight:700;margin-top:10px;"><span>Total Income</span><span>${reportData.overview.income}</span></div>
        <div class="receipt-row" style="color:var(--color-danger);font-weight:700;"><span>Total Expenses</span><span>${reportData.overview.expense}</span></div>
        <div class="receipt-row"><span>Total Transactions</span><span>${reportData.overview.totalTransactions}</span></div>
        <div class="receipt-grandtotal"><span>NET BALANCE</span><span>${reportData.overview.net}</span></div>

        <div style="font-weight:800;font-size:13px;margin-top:16px;">Category Summary</div>
        ${reportData.categories.length
          ? reportData.categories.map((c) => `<div class="receipt-row"><span>${c.name} (${c.pct}%)</span><span>${formatCurrency(c.total)}</span></div>`).join('')
          : `<div style="font-size:11px;color:var(--color-text-muted);">No expenses in this period.</div>`}

        <div style="font-weight:800;font-size:13px;margin-top:16px;">Bank Accounts</div>
        ${reportData.accounts.map((a) => `<div class="receipt-row"><span>${a.name}</span><span>${a.closing}</span></div>`).join('')}

        <div style="font-weight:800;font-size:13px;margin-top:16px;">Loan &amp; Lend</div>
        <div class="receipt-row"><span>Total Lend</span><span>${reportData.loans.lend}</span></div>
        <div class="receipt-row"><span>Total Loan</span><span>${reportData.loans.loan}</span></div>

        <div style="font-weight:800;font-size:13px;margin-top:16px;">Savings &amp; Investments</div>
        <div class="receipt-row"><span>Total Savings</span><span>${reportData.savings.totalSaved}</span></div>
        <div class="receipt-row"><span>Total Investments</span><span>${reportData.savings.totalInvested}</span></div>

        <div class="receipt-footnote">★ MY WALLET · FINANCIAL SUMMARY ★</div>
      </div>
    `;
    document.body.appendChild(wrap);
    try {
      await exportService.toJPEG('summary-report');
    } finally {
      wrap.remove();
    }
  }


  return { meta, render };
})();

Screens.notes = (() => {
  /* ==========================================================================
     screens/notes.js — Special Notes (financial reminders, plans, etc.)
     ========================================================================== */

  const meta = { title: 'Special Notes', screen: 'notes' };

  async function render(container) {
    const notes = await noteService.list();

    container.innerHTML = `
      <div id="notes-list" class="stagger">
        ${notes.length ? notes.map(noteCardHTML).join('') : emptyState('No notes yet. Jot down reminders, plans, or ideas.')}
      </div>
      <button class="btn btn--secondary btn--block" id="add-note-btn" style="margin-top:16px;">+ New Note</button>
    `;

    container.querySelectorAll('[data-note-edit]').forEach((el) => {
      el.addEventListener('click', () => openNoteForm(container, notes.find((n) => n.id === el.dataset.noteEdit)));
    });
    container.querySelectorAll('[data-pin]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await noteService.togglePin(btn.dataset.pin);
        render(container);
      });
    });
    container.querySelector('#add-note-btn').addEventListener('click', () => openNoteForm(container));
  }

  function noteCardHTML(n) {
    return `
      <div class="card note-card" data-note-edit="${n.id}" style="background:${n.color};margin-bottom:12px;">
        <button class="icon-btn note-card__pin" data-pin="${n.id}" style="background:rgba(255,255,255,0.5);">
          <svg viewBox="0 0 24 24" fill="${n.pinned ? 'currentColor' : 'none'}" stroke-width="2"><path d="M12 2l2 7h7l-5.5 4.5L17 21l-5-4-5 4 1.5-7.5L3 9h7z"/></svg>
        </button>
        ${n.title ? `<div style="font-weight:800;margin-bottom:6px;padding-right:36px;">${n.title}</div>` : ''}
        <div class="note-card__text">${n.text}</div>
        <div class="note-card__meta">${formatDisplayDate(n.updatedAt || n.createdAt)}</div>
      </div>`;
  }

  function openNoteForm(container, note = null) {
    const content = document.createElement('div');
    content.innerHTML = `
      <div class="field">
        <label class="field__label">Title (optional)</label>
        <input class="field__control" id="note-title" value="${note?.title || ''}" placeholder="e.g. Tax deadline" />
      </div>
      <div class="field">
        <label class="field__label">Note</label>
        <textarea class="field__control" id="note-text" rows="5" placeholder="Write your note...">${note?.text || ''}</textarea>
      </div>
      <button class="btn btn--primary btn--block" id="note-save">Save Note</button>
      ${note ? '<button class="btn btn--danger btn--block" id="note-delete" style="margin-top:10px;">Delete Note</button>' : ''}
    `;
    const { close } = openSheet(content, { title: note ? 'Edit Note' : 'New Note' });

    content.querySelector('#note-save').addEventListener('click', async () => {
      const title = content.querySelector('#note-title').value.trim();
      const text = content.querySelector('#note-text').value.trim();
      if (!text) { showToast('Write something first', 'danger'); return; }
      if (note) await noteService.update(note.id, { title, text });
      else await noteService.create({ title, text });
      showToast('Note saved', 'success');
      close();
      render(container);
    });

    if (note) {
      content.querySelector('#note-delete').addEventListener('click', async () => {
        const ok = await confirmDialog({ title: 'Delete note?', message: 'This cannot be undone.' });
        if (ok) {
          await noteService.remove(note.id);
          showToast('Note deleted', 'info');
          close();
          render(container);
        }
      });
    }
  }


  return { meta, render };
})();

Screens.settings = (() => {
  /* ==========================================================================
     screens/settings.js — preferences, data backup/restore, about
     ========================================================================== */

  const meta = { title: 'Settings', screen: 'settings' };

  async function render(container) {
    const prefs = preferences.getAll();

    container.innerHTML = `
      <div class="section-head" style="margin-top:0;"><h3>Appearance</h3></div>
      <div class="card">
        <div class="settings-row">
          <div class="settings-row__icon">${icon('moon')}</div>
          <div class="settings-row__body">
            <div class="settings-row__title">Dark Mode</div>
            <div class="settings-row__sub">Easier on the eyes at night</div>
          </div>
          <div class="switch ${prefs.theme === 'dark' ? 'on' : ''}" id="theme-switch"></div>
        </div>
      </div>

      <div class="section-head"><h3>Data</h3></div>
      <div class="card">
        <div class="settings-row" id="backup-row">
          <div class="settings-row__icon">${icon('download')}</div>
          <div class="settings-row__body">
            <div class="settings-row__title">Backup Data (JSON)</div>
            <div class="settings-row__sub">Save a full backup to your device</div>
          </div>
        </div>
        <div class="settings-row" id="restore-row">
          <div class="settings-row__icon">${icon('upload')}</div>
          <div class="settings-row__body">
            <div class="settings-row__title">Restore Backup</div>
            <div class="settings-row__sub">Import a previously saved backup</div>
          </div>
        </div>
        <input type="file" id="restore-file" accept="application/json" class="hidden" />
        <div class="settings-row" id="clear-row" style="border-bottom:none;">
          <div class="settings-row__icon">${icon('trash')}</div>
          <div class="settings-row__body">
            <div class="settings-row__title text-danger">Erase All Data</div>
            <div class="settings-row__sub">Cannot be undone</div>
          </div>
        </div>
      </div>

      <div class="section-head"><h3>About</h3></div>
      <div class="card">
        <div class="settings-row" style="border-bottom:none;">
          <div class="settings-row__icon">${icon('info')}</div>
          <div class="settings-row__body">
            <div class="settings-row__title">My Wallet</div>
            <div class="settings-row__sub">v1.0.0 — Offline-first, installable PWA. All data stays on your device.</div>
          </div>
        </div>
      </div>
    `;

    const themeSwitch = container.querySelector('#theme-switch');
    themeSwitch.addEventListener('click', () => {
      const isDark = themeSwitch.classList.toggle('on');
      const theme = isDark ? 'dark' : 'light';
      preferences.set('theme', theme);
      document.documentElement.setAttribute('data-theme', theme);
    });

    container.querySelector('#backup-row').addEventListener('click', async () => {
      try {
        await exportService.toJSON();
        showToast('Backup saved', 'success');
      } catch (err) {
        showToast(err.message, 'danger');
      }
    });

    const fileInput = container.querySelector('#restore-file');
    container.querySelector('#restore-row').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const file = fileInput.files[0];
      if (!file) return;
      const ok = await confirmDialog({ title: 'Restore backup?', message: 'This will replace your current data with the backup file.' });
      if (!ok) return;
      try {
        await exportService.fromJSONFile(file);
        showToast('Data restored — reloading', 'success');
        setTimeout(() => location.reload(), 1200);
      } catch (err) {
        showToast('Could not read backup file', 'danger');
      }
    });

    container.querySelector('#clear-row').addEventListener('click', async () => {
      const ok = await confirmDialog({ title: 'Erase all data?', message: 'All accounts, transactions, budgets, and notes will be permanently deleted.', confirmLabel: 'Erase Everything' });
      if (!ok) return;
      for (const store of db.storeNames) await db.clear(store);
      showToast('All data erased', 'info');
      setTimeout(() => location.reload(), 1000);
    });
  }

  function icon(name) {
    const paths = {
      moon: '<path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/>',
      download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>',
      upload: '<path d="M12 21V9"/><path d="M7 14l5-5 5 5"/><path d="M5 3h14"/>',
      trash: '<path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/>',
      info: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    };
    return `<svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[name] || ''}</svg>`;
  }


  return { meta, render };
})();
/* ==========================================================================
   app.js — application shell: router, top bar, bottom nav, FAB, PWA install
   prompt, offline indicator, and service-worker registration.
   Screens are simple modules exporting { meta, render(container, params) }.
   ========================================================================== */


const SCREENS = Screens; // provided by screens.js (concatenated earlier in app.js)

const NO_FAB_SCREENS = new Set(['addTransaction']);

let root, topbarEl, screenEl, navEl, fabEl;
let currentScreen = null;
let deferredInstallPrompt = null;

function buildShell() {
  root = document.getElementById('app-root');
  root.innerHTML = `
    <header class="topbar" id="topbar">
      <button class="icon-btn hidden" id="back-btn" aria-label="Back">
        <svg viewBox="0 0 24 24" fill="none" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>
      </button>
      <div class="topbar__title" id="topbar-title">My Wallet</div>
      <div class="topbar__actions" id="topbar-actions">
        <span class="offline-badge hidden" id="offline-badge">Offline</span>
      </div>
    </header>
    <main class="screen" id="screen"></main>
  `;
  topbarEl = document.getElementById('topbar');
  screenEl = document.getElementById('screen');

  document.getElementById('back-btn').addEventListener('click', () => history.back());
}

async function navigate(screenName, params = {}, { replace = false } = {}) {
  const def = SCREENS[screenName];
  if (!def) return;
  currentScreen = screenName;

  document.getElementById('topbar-title').textContent = def.meta.title;
  document.getElementById('back-btn').classList.toggle('hidden', screenName === 'dashboard');

  // Reset topbar actions to the baseline (offline badge only) before the
  // screen renders — screens (e.g. History) may append their own buttons.
  document.getElementById('topbar-actions').innerHTML = '<span class="offline-badge hidden" id="offline-badge">Offline</span>';
  updateOnlineStatus();

  screenEl.classList.remove('anim-slide');
  void screenEl.offsetWidth;
  screenEl.classList.add('anim-slide');

  await def.render(screenEl, params);

  // bottom nav
  navEl?.remove();
  navEl = renderBottomNav(screenName);
  root.appendChild(navEl);

  // FAB
  fabEl?.remove();
  if (!NO_FAB_SCREENS.has(screenName)) {
    fabEl = renderFab();
    root.appendChild(fabEl);
  } else {
    fabEl = null;
  }

  preferences.set('lastScreen', screenName);
  window.scrollTo(0, 0);

  const url = new URL(location.href);
  url.searchParams.set('screen', screenName);
  const state = { screen: screenName, params };
  if (replace) history.replaceState(state, '', url);
  else history.pushState(state, '', url);
}

eventBus.on('navigate', ({ screen, params }) => navigate(screen, params));

window.addEventListener('popstate', (e) => {
  const state = e.state || { screen: 'dashboard', params: {} };
  navigate(state.screen, state.params, { replace: true });
});

/* ---- Offline indicator ---- */
function updateOnlineStatus() {
  document.getElementById('offline-badge')?.classList.toggle('hidden', navigator.onLine);
}
window.addEventListener('online', updateOnlineStatus);
window.addEventListener('offline', updateOnlineStatus);

/* ---- PWA install prompt ---- */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstallPrompt = e;
  if (!preferences.get('installPromptDismissed')) showInstallBanner();
});

function showInstallBanner() {
  const banner = document.createElement('div');
  banner.className = 'install-banner anim-pop';
  banner.innerHTML = `
    <div class="install-banner__icon"><svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="2"><path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/></svg></div>
    <div class="install-banner__text"><strong>Install My Wallet</strong><span>Add to home screen for offline access</span></div>
    <button class="btn btn--primary btn--sm" id="install-btn">Install</button>
  `;
  screenEl.prepend(banner);
  banner.querySelector('#install-btn').addEventListener('click', async () => {
    banner.remove();
    if (!deferredInstallPrompt) return;
    deferredInstallPrompt.prompt();
    await deferredInstallPrompt.userChoice;
    deferredInstallPrompt = null;
  });
}

window.addEventListener('appinstalled', () => {
  showToast('My Wallet installed!', 'success');
});

/* ---- Service worker ---- */
async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  try {
    const reg = await navigator.serviceWorker.register('./sw.js');
    reg.addEventListener('updatefound', () => {
      const newWorker = reg.installing;
      newWorker?.addEventListener('statechange', () => {
        if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
          showToast('Update available — refresh to apply', 'info', 4000);
        }
      });
    });
  } catch (err) {
    console.warn('[sw] registration failed', err);
  }
}

/* ---- Boot ---- */
async function boot() {
  document.documentElement.setAttribute('data-theme', preferences.get('theme') || 'light');
  buildShell();
  updateOnlineStatus();

  await seedService.ensureSeeded();

  const params = new URLSearchParams(location.search);
  const initialScreen = params.get('screen') || preferences.get('lastScreen') || 'dashboard';
  await navigate(SCREENS[initialScreen] ? initialScreen : 'dashboard', {}, { replace: true });

  registerServiceWorker();
}

document.addEventListener('DOMContentLoaded', boot);
})();
