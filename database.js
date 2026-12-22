/**
 * Database Module for Voucher Stock, Sales, and Purchase History.
 * Uses Node.js built-in `node:sqlite` (DatabaseSync).
 */

const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');
const StockDataParser = require('./data/stock-data');

/**
 * Delegates to StockDataParser's outlet alias dictionary (already reused by
 * both the stock CSV parser and TransactionParser for sales/purchase), so
 * there is one canonical mapping instead of a second one drifting out of
 * sync here.
 */
function normalizeOutletName(raw) {
  if (raw === null || raw === undefined) return raw;
  const cleaned = String(raw).trim();
  if (!cleaned) return cleaned;
  return StockDataParser.normalizeOutletName(cleaned) || cleaned;
}

/**
 * Extracts Masa Tenggang (MT / Expiry Date) from item names like:
 * "SP TELKOMSEL 3 GB SEGEL MT 12-12-26 P", "SP SMART 3 GB ON MT 01/08/26",
 * "V. TELKOMSEL KOSONG 30/09/26", "SP ... (30/04/26) P".
 * Strictly validates DD (1-31), MM (1-12), YY (24-35) / YYYY (2024-2035)
 * so phone models like "IPHONE 7/8" or "REALME 5/5I" never match.
 */
function extractExpiryFromName(itemName) {
  if (!itemName || typeof itemName !== 'string') return null;
  const m = itemName.match(/(?:^|[\s(])(\d{2})[\/\-](\d{2})[\/\-](20\d{2}|2[4-9]|3[0-5])(?=$|[\s)])/);
  if (!m) return null;
  const dd = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  const yyyy = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  if (dd < 1 || dd > 31 || mm < 1 || mm > 12) return null;
  const dt = new Date(Date.UTC(yyyy, mm - 1, dd));
  if (dt.getUTCFullYear() !== yyyy || dt.getUTCMonth() !== mm - 1 || dt.getUTCDate() !== dd) return null;
  const isoDate = `${yyyy}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  return { isoDate, rawDate: `${m[1]}/${m[2]}/${m[3]}` };
}

/**
 * Outlet-name corrections added to StockDataParser's map after some reports
 * had already been uploaded under the old spelling (Bee Accounting's stock
 * export uses "CL 1"-"CL 4" for the Cilengkrang branches while the
 * sales/purchase export spells them "CILENGKRANG"/"CILENGKRANG 2-4"; "BK6
 * PANGARITAN"/"BK7 NAGROG" in the sales export were missing the space stock
 * uses). Listed explicitly (rather than derived live from the parser map) so
 * this one-time backfill keeps working even as that map gains new entries
 * that don't need migrating.
 */
const OUTLET_NAME_MIGRATIONS = {
  'CL 1': 'CILENGKRANG',
  'CL 2': 'CILENGKRANG 2',
  'CL 3': 'CILENGKRANG 3',
  'CL 4': 'CILENGKRANG 4',
  'BK6 PANGARITAN': 'BK 6 PANGARITAN',
  'BK7 NAGROG': 'BK 7 NAGROG',
  'TANIMULYA': 'Tanimulya Cell',
  'TANIMULYA (C)': 'Tanimulya Cell',
  'TANIMULYA CELL': 'Tanimulya Cell',
  'Tanimulya': 'Tanimulya Cell',
  'Tanimulya (C)': 'Tanimulya Cell',
};

class StockDatabase {
  constructor(dbPath) {
    this.dbPath = dbPath || process.env.DB_PATH || path.join(__dirname, 'data', 'stock_history.db');

    // Ensure directory exists
    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
    const customAliases = this.getCustomOutletAliases();
    StockDataParser.setCustomOutletRules(customAliases);
    this.migrateOutletNames(customAliases);
  }

  getCustomOutletAliases() {
    try {
      const raw = this.getSetting('customOutletAliases', '{}');
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_) {
      return {};
    }
  }

  getDistinctOutlets() {
    const rows = this.db.prepare(`
      SELECT outlet FROM stock_records WHERE outlet IS NOT NULL AND outlet != ''
      UNION
      SELECT outlet FROM sales_records WHERE outlet IS NOT NULL AND outlet != ''
      UNION
      SELECT outlet FROM purchase_records WHERE outlet IS NOT NULL AND outlet != ''
      ORDER BY outlet ASC
    `).all();
    return rows.map(r => r.outlet);
  }

  /**
   * One-time (idempotent, runs on every startup) cleanup of outlet names
   * already stored from before OUTLET_NAME_MIGRATIONS existed, so previously
   * uploaded reports get fixed without needing to re-upload. Covers both the
   * per-record tables and the raw_json snapshot each stock report keeps
   * (that's what the Matriks Stok Cabang tab renders from).
   */
  migrateOutletNames(extraMigrations = {}) {
    const merged = { ...OUTLET_NAME_MIGRATIONS, ...(extraMigrations || {}) };
    const tables = ['stock_records', 'sales_records', 'purchase_records'];
    tables.forEach(table => {
      Object.entries(merged).forEach(([raw, canonical]) => {
        if (!raw || !canonical || raw === canonical) return;
        this.db.prepare(`UPDATE ${table} SET outlet = ? WHERE LOWER(outlet) = LOWER(?)`).run(canonical, raw);
      });
    });
    this.migrateRawJsonOutletNames(merged);
  }

  applyOutletAliasesToDatabase(aliasesMap) {
    const merged = { ...OUTLET_NAME_MIGRATIONS, ...(aliasesMap || {}) };
    let updatedStockRows = 0;
    let updatedSalesRows = 0;
    let updatedPurchaseRows = 0;

    Object.entries(merged).forEach(([raw, canonical]) => {
      if (!raw || !canonical || raw === canonical) return;
      updatedStockRows += this.db.prepare(`UPDATE stock_records SET outlet = ? WHERE LOWER(outlet) = LOWER(?) AND outlet != ?`).run(canonical, raw, canonical).changes || 0;
      updatedSalesRows += this.db.prepare(`UPDATE sales_records SET outlet = ? WHERE LOWER(outlet) = LOWER(?) AND outlet != ?`).run(canonical, raw, canonical).changes || 0;
      updatedPurchaseRows += this.db.prepare(`UPDATE purchase_records SET outlet = ? WHERE LOWER(outlet) = LOWER(?) AND outlet != ?`).run(canonical, raw, canonical).changes || 0;
    });

    const updatedReports = this.migrateRawJsonOutletNames(merged);
    return { updatedStockRows, updatedSalesRows, updatedPurchaseRows, updatedReports };
  }

  /**
   * Renames outlet keys inside each stored report's raw_json (merks[].outlets,
   * merks[].items[].stocks, allOutlets), merging stock quantities when a
   * rename collides with an already-canonical entry.
   */
  migrateRawJsonOutletNames(extraMigrations = {}) {
    const merged = { ...OUTLET_NAME_MIGRATIONS, ...(extraMigrations || {}) };
    const upperLookup = {};
    Object.entries(merged).forEach(([raw, canonical]) => {
      if (raw && canonical) upperLookup[raw.trim().toUpperCase()] = canonical.trim();
    });
    const resolveOutlet = (o) => {
      if (!o) return o;
      return merged[o] || upperLookup[String(o).trim().toUpperCase()] || o;
    };

    const rows = this.db.prepare(`SELECT id, raw_json FROM reports`).all();
    let updatedCount = 0;
    rows.forEach(row => {
      let data;
      try {
        data = JSON.parse(row.raw_json);
      } catch (e) {
        return;
      }

      let changed = false;
      const renameList = (list) => {
        const renamed = list.map(o => resolveOutlet(o));
        const deduped = [...new Set(renamed)];
        if (JSON.stringify(deduped) !== JSON.stringify(list)) changed = true;
        return deduped;
      };

      Object.values(data.merks || {}).forEach(merkObj => {
        if (Array.isArray(merkObj.outlets)) {
          merkObj.outlets = renameList(merkObj.outlets);
        }
        Object.values(merkObj.items || {}).forEach(item => {
          if (!item.stocks) return;
          const newStocks = {};
          Object.entries(item.stocks).forEach(([outlet, qty]) => {
            const canonical = resolveOutlet(outlet);
            if (canonical !== outlet) changed = true;
            newStocks[canonical] = (newStocks[canonical] || 0) + qty;
          });
          item.stocks = newStocks;
        });
      });
      if (Array.isArray(data.allOutlets)) {
        data.allOutlets = renameList(data.allOutlets);
      }

      if (changed) {
        this.db.prepare(`UPDATE reports SET raw_json = ? WHERE id = ?`).run(JSON.stringify(data), row.id);
        updatedCount++;
      }
    });
    return updatedCount;
  }

  /**
   * Initializes SQLite tables and indexes.
   */
  initSchema() {
    // WAL (not MEMORY/OFF — this project has already lost a database once to
    // an unsafe-durability setting on container restart) lets reads run
    // concurrently with writes and avoids fsync-ing on every single insert
    // during a bulk upload, while still surviving a crash/SIGKILL with at
    // most the last uncommitted transaction lost.
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -20000;
      PRAGMA temp_store = MEMORY;
      PRAGMA busy_timeout = 5000;
      PRAGMA foreign_keys = ON;

      -- 1. Daily Stock Reports
      CREATE TABLE IF NOT EXISTS reports (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_date TEXT UNIQUE NOT NULL,
        filename TEXT,
        total_stock INTEGER DEFAULT 0,
        total_items INTEGER DEFAULT 0,
        total_outlets INTEGER DEFAULT 0,
        total_merks INTEGER DEFAULT 0,
        raw_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stock_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        report_id INTEGER NOT NULL,
        report_date TEXT NOT NULL,
        merk TEXT NOT NULL,
        item_code TEXT NOT NULL,
        item_name TEXT NOT NULL,
        outlet TEXT NOT NULL,
        stock INTEGER NOT NULL,
        FOREIGN KEY (report_id) REFERENCES reports(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_records_date ON stock_records(report_date);
      CREATE INDEX IF NOT EXISTS idx_records_item ON stock_records(item_code);
      CREATE INDEX IF NOT EXISTS idx_records_outlet ON stock_records(outlet);
      -- Composite: lets "WHERE report_date = ? GROUP BY outlet" (outlet
      -- performance, coverage, PO) read straight off the index instead of
      -- spilling to a temp B-tree to satisfy the GROUP BY.
      CREATE INDEX IF NOT EXISTS idx_records_date_outlet ON stock_records(report_date, outlet);

      -- 2. Daily Sales Batches & Granular Records
      CREATE TABLE IF NOT EXISTS sales_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_date TEXT UNIQUE NOT NULL,
        filename TEXT,
        total_rows INTEGER DEFAULT 0,
        total_qty INTEGER DEFAULT 0,
        total_amount REAL DEFAULT 0,
        total_profit REAL DEFAULT 0,
        total_outlets INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sales_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id INTEGER NOT NULL,
        transaction_no TEXT,
        transaction_date TEXT NOT NULL,
        transaction_time TEXT,
        outlet TEXT NOT NULL,
        customer TEXT,
        item_code TEXT NOT NULL,
        item_name TEXT NOT NULL,
        item_group TEXT,
        qty INTEGER NOT NULL,
        unit TEXT DEFAULT 'PCS',
        sell_price REAL DEFAULT 0,
        discount REAL DEFAULT 0,
        subtotal REAL DEFAULT 0,
        cogs REAL DEFAULT 0,
        profit_loss REAL DEFAULT 0,
        cashier TEXT,
        FOREIGN KEY (batch_id) REFERENCES sales_batches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sales_date ON sales_records(transaction_date);
      CREATE INDEX IF NOT EXISTS idx_sales_outlet ON sales_records(outlet);
      CREATE INDEX IF NOT EXISTS idx_sales_item ON sales_records(item_code);
      -- Composite: outlet performance / trend / rebalancing all filter by a
      -- date window then GROUP BY outlet — same temp-B-tree elimination as
      -- idx_records_date_outlet above.
      CREATE INDEX IF NOT EXISTS idx_sales_date_outlet ON sales_records(transaction_date, outlet);
      -- item_group has no index at all today, so every category filter and
      -- every getDistinctItemGroups()/getItemGroupByCode() call (run on
      -- almost every analytics tab load) does a full table scan.
      CREATE INDEX IF NOT EXISTS idx_sales_itemgroup ON sales_records(item_group);

      -- 3. Daily Purchase Batches & Granular Records
      CREATE TABLE IF NOT EXISTS purchase_batches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_date TEXT UNIQUE NOT NULL,
        filename TEXT,
        total_rows INTEGER DEFAULT 0,
        total_qty INTEGER DEFAULT 0,
        total_amount REAL DEFAULT 0,
        total_outlets INTEGER DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS purchase_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        batch_id INTEGER NOT NULL,
        invoice_no TEXT,
        purchase_date TEXT NOT NULL,
        ref_invoice TEXT,
        outlet TEXT NOT NULL,
        vendor TEXT,
        item_code TEXT NOT NULL,
        item_name TEXT NOT NULL,
        qty INTEGER NOT NULL,
        unit TEXT DEFAULT 'PCS',
        unit_price REAL DEFAULT 0,
        subtotal REAL DEFAULT 0,
        total_invoice REAL DEFAULT 0,
        FOREIGN KEY (batch_id) REFERENCES purchase_batches(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_purch_date ON purchase_records(purchase_date);
      CREATE INDEX IF NOT EXISTS idx_purch_outlet ON purchase_records(outlet);
      CREATE INDEX IF NOT EXISTS idx_purch_item ON purchase_records(item_code);

      -- 4. Application Configuration & Analytics Settings
      CREATE TABLE IF NOT EXISTS app_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  // ==========================================
  // STOCK REPORTS
  // ==========================================

  saveReport(reportDate, filename, parsedData, overview) {
    const now = new Date().toISOString();
    const rawJson = JSON.stringify(parsedData);
    
    const totalStock = overview.global.totalStock || 0;
    const totalItems = overview.global.totalItems || 0;
    const totalOutlets = overview.global.totalOutlets || 0;
    const totalMerks = overview.global.totalMerks || 0;

    const existing = this.db.prepare(`SELECT id FROM reports WHERE report_date = ?`).get(reportDate);

    let reportId;
    if (existing) {
      reportId = existing.id;
      this.db.prepare(`
        UPDATE reports 
        SET filename = ?, total_stock = ?, total_items = ?, total_outlets = ?, total_merks = ?, raw_json = ?, created_at = ?
        WHERE id = ?
      `).run(filename, totalStock, totalItems, totalOutlets, totalMerks, rawJson, now, reportId);

      this.db.prepare(`DELETE FROM stock_records WHERE report_id = ?`).run(reportId);
    } else {
      const insertReport = this.db.prepare(`
        INSERT INTO reports (report_date, filename, total_stock, total_items, total_outlets, total_merks, raw_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertReport.run(reportDate, filename, totalStock, totalItems, totalOutlets, totalMerks, rawJson, now);
      
      const newRow = this.db.prepare(`SELECT id FROM reports WHERE report_date = ?`).get(reportDate);
      reportId = newRow.id;
    }

    this.db.exec('BEGIN TRANSACTION;');
    try {
      const insertRecord = this.db.prepare(`
        INSERT INTO stock_records (report_id, report_date, merk, item_code, item_name, outlet, stock)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      Object.entries(parsedData.merks).forEach(([merkName, merkObj]) => {
        Object.values(merkObj.items).forEach(item => {
          Object.entries(item.stocks).forEach(([outlet, stockQty]) => {
            if (stockQty > 0) {
              insertRecord.run(reportId, reportDate, merkName, item.code, item.name, normalizeOutletName(outlet), stockQty);
            }
          });
        });
      });
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    this.backupDatabase();

    return {
      id: reportId,
      reportDate,
      filename,
      totalStock,
      totalItems,
      totalOutlets,
      totalMerks,
      updated: !!existing
    };
  }

  getAllDates() {
    const stmt = this.db.prepare(`
      SELECT id, report_date, filename, total_stock, total_items, total_outlets, total_merks, created_at
      FROM reports
      ORDER BY report_date DESC
    `);
    return stmt.all();
  }

  getReportByDate(reportDate) {
    const stmt = this.db.prepare(`
      SELECT id, report_date, filename, total_stock, total_items, total_outlets, total_merks, raw_json, created_at
      FROM reports
      WHERE report_date = ?
    `);
    const row = stmt.get(reportDate);
    if (!row) return null;

    try {
      row.data = JSON.parse(row.raw_json);
      delete row.raw_json;
      return row;
    } catch (e) {
      console.error("Failed to parse report JSON", e);
      return null;
    }
  }

  deleteReportByDate(reportDate) {
    const row = this.db.prepare(`SELECT id FROM reports WHERE report_date = ?`).get(reportDate);
    if (!row) return false;

    this.db.prepare(`DELETE FROM stock_records WHERE report_id = ?`).run(row.id);
    this.db.prepare(`DELETE FROM reports WHERE id = ?`).run(row.id);
    return true;
  }

  // ==========================================
  // SALES BATCHES & RECORDS
  // ==========================================

  saveSalesBatch(batchDate, filename, parsedSales) {
    const now = new Date().toISOString();
    const existing = this.db.prepare(`SELECT id FROM sales_batches WHERE batch_date = ?`).get(batchDate);

    let batchId;
    if (existing) {
      batchId = existing.id;
      this.db.prepare(`
        UPDATE sales_batches
        SET filename = ?, total_rows = ?, total_qty = ?, total_amount = ?, total_profit = ?, total_outlets = ?, created_at = ?
        WHERE id = ?
      `).run(filename, parsedSales.totalRows, parsedSales.totalQty, parsedSales.totalAmount, parsedSales.totalProfit, parsedSales.uniqueOutlets.length, now, batchId);

      this.db.prepare(`DELETE FROM sales_records WHERE batch_id = ?`).run(batchId);
    } else {
      const insertBatch = this.db.prepare(`
        INSERT INTO sales_batches (batch_date, filename, total_rows, total_qty, total_amount, total_profit, total_outlets, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      insertBatch.run(batchDate, filename, parsedSales.totalRows, parsedSales.totalQty, parsedSales.totalAmount, parsedSales.totalProfit, parsedSales.uniqueOutlets.length, now);

      const newRow = this.db.prepare(`SELECT id FROM sales_batches WHERE batch_date = ?`).get(batchDate);
      batchId = newRow.id;
    }

    // Fast transaction insert for sales records
    this.db.exec('BEGIN TRANSACTION;');
    try {
      const insertRecord = this.db.prepare(`
        INSERT INTO sales_records (
          batch_id, transaction_no, transaction_date, transaction_time,
          outlet, customer, item_code, item_name, item_group,
          qty, unit, sell_price, discount, subtotal, cogs, profit_loss, cashier
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      parsedSales.records.forEach(r => {
        insertRecord.run(
          batchId, r.transactionNo, r.transactionDate, r.transactionTime,
          normalizeOutletName(r.outlet), r.customer, r.itemCode, r.itemName, r.itemGroup,
          r.qty, r.unit, r.sellPrice, r.discount, r.subtotal, r.cogs, r.profitLoss, r.cashier
        );
      });
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    this.backupDatabase();

    return {
      id: batchId,
      batchDate,
      filename,
      totalRows: parsedSales.totalRows,
      totalQty: parsedSales.totalQty,
      totalAmount: parsedSales.totalAmount,
      totalProfit: parsedSales.totalProfit,
      totalOutlets: parsedSales.uniqueOutlets.length,
      updated: !!existing
    };
  }

  getAllSalesBatches() {
    const stmt = this.db.prepare(`
      SELECT id, batch_date, filename, total_rows, total_qty, total_amount, total_profit, total_outlets, created_at
      FROM sales_batches
      ORDER BY batch_date DESC
    `);
    return stmt.all();
  }

  deleteSalesBatch(batchDate) {
    const row = this.db.prepare(`SELECT id FROM sales_batches WHERE batch_date = ?`).get(batchDate);
    if (!row) return false;

    this.db.prepare(`DELETE FROM sales_records WHERE batch_id = ?`).run(row.id);
    this.db.prepare(`DELETE FROM sales_batches WHERE id = ?`).run(row.id);
    return true;
  }

  // ==========================================
  // PURCHASE BATCHES & RECORDS
  // ==========================================

  savePurchaseBatch(batchDate, filename, parsedPurchases) {
    const now = new Date().toISOString();
    const existing = this.db.prepare(`SELECT id FROM purchase_batches WHERE batch_date = ?`).get(batchDate);

    let batchId;
    if (existing) {
      batchId = existing.id;
      this.db.prepare(`
        UPDATE purchase_batches
        SET filename = ?, total_rows = ?, total_qty = ?, total_amount = ?, total_outlets = ?, created_at = ?
        WHERE id = ?
      `).run(filename, parsedPurchases.totalRows, parsedPurchases.totalQty, parsedPurchases.totalAmount, parsedPurchases.uniqueOutlets.length, now, batchId);

      this.db.prepare(`DELETE FROM purchase_records WHERE batch_id = ?`).run(batchId);
    } else {
      const insertBatch = this.db.prepare(`
        INSERT INTO purchase_batches (batch_date, filename, total_rows, total_qty, total_amount, total_outlets, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertBatch.run(batchDate, filename, parsedPurchases.totalRows, parsedPurchases.totalQty, parsedPurchases.totalAmount, parsedPurchases.uniqueOutlets.length, now);

      const newRow = this.db.prepare(`SELECT id FROM purchase_batches WHERE batch_date = ?`).get(batchDate);
      batchId = newRow.id;
    }

    this.db.exec('BEGIN TRANSACTION;');
    try {
      const insertRecord = this.db.prepare(`
        INSERT INTO purchase_records (
          batch_id, invoice_no, purchase_date, ref_invoice,
          outlet, vendor, item_code, item_name,
          qty, unit, unit_price, subtotal, total_invoice
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      parsedPurchases.records.forEach(r => {
        insertRecord.run(
          batchId, r.invoiceNo, r.purchaseDate, r.refInvoice,
          normalizeOutletName(r.outlet), r.vendor, r.itemCode, r.itemName,
          r.qty, r.unit, r.unitPrice, r.subtotal, r.totalInvoice
        );
      });
      this.db.exec('COMMIT;');
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }

    this.backupDatabase();

    return {
      id: batchId,
      batchDate,
      filename,
      totalRows: parsedPurchases.totalRows,
      totalQty: parsedPurchases.totalQty,
      totalAmount: parsedPurchases.totalAmount,
      totalOutlets: parsedPurchases.uniqueOutlets.length,
      updated: !!existing
    };
  }

  getAllPurchaseBatches() {
    const stmt = this.db.prepare(`
      SELECT id, batch_date, filename, total_rows, total_qty, total_amount, total_outlets, created_at
      FROM purchase_batches
      ORDER BY batch_date DESC
    `);
    return stmt.all();
  }

  deletePurchaseBatch(batchDate) {
    const row = this.db.prepare(`SELECT id FROM purchase_batches WHERE batch_date = ?`).get(batchDate);
    if (!row) return false;

    this.db.prepare(`DELETE FROM purchase_records WHERE batch_id = ?`).run(row.id);
    this.db.prepare(`DELETE FROM purchase_batches WHERE id = ?`).run(row.id);
    return true;
  }

  // ==========================================
  // INTEGRATED ANALYTICS ENGINE QUERIES
  // ==========================================

  /**
   * Generates integrated data combining Current Stock, Sales, and Purchases.
   * @param {string} [stockDate] - Specific stock date or latest
   * @param {number} [daysWindow=7] - Days of sales to consider for ADS
   * @param {Object} [options] - Optional { startDate, endDate } for custom sales range
   */
  getIntegratedData(stockDate, daysWindow = 7, options = {}) {
    const itemGroupMap = this.getItemGroupByCode();

    function daysBetween(a, b) {
      if (!a || !b) return null;
      const d1 = new Date(a + 'T00:00:00Z').getTime();
      const d2 = new Date(b + 'T00:00:00Z').getTime();
      return Math.round((d1 - d2) / 86400000);
    }

    // 1. Pick stock date
    let targetStockDate = stockDate;
    if (!targetStockDate) {
      const latest = this.db.prepare(`SELECT report_date FROM reports ORDER BY report_date DESC LIMIT 1`).get();
      if (latest) targetStockDate = latest.report_date;
    }

    // 2. Fetch stock rows for target date
    const stockRows = targetStockDate
      ? this.db.prepare(`
          SELECT merk, item_code, item_name, outlet, stock 
          FROM stock_records 
          WHERE report_date = ?
        `).all(targetStockDate)
      : [];

    // 3. Fetch sales aggregation in the selected window or custom date range
    const salesDates = this.db.prepare(`SELECT DISTINCT transaction_date FROM sales_records ORDER BY transaction_date DESC`).all().map(r => r.transaction_date);
    let activeSalesDates;
    if (options && (options.startDate || options.endDate)) {
      activeSalesDates = salesDates.filter(d => {
        if (options.startDate && d < options.startDate) return false;
        if (options.endDate && d > options.endDate) return false;
        return true;
      });
    } else {
      activeSalesDates = salesDates.slice(0, Math.max(1, daysWindow));
    }
    const totalHistoricalSalesDays = Math.max(1, salesDates.length);

    // Determine the calendar span of historical data in the DB
    const earliestStockRow = this.db.prepare(`SELECT MIN(report_date) as min_date FROM reports`).get();
    const earliestSaleDate = salesDates.length > 0 ? salesDates[salesDates.length - 1] : null;
    const earliestStockDate = earliestStockRow ? earliestStockRow.min_date : null;
    let earliestHistoryDate = earliestSaleDate || earliestStockDate;
    if (earliestSaleDate && earliestStockDate) {
      earliestHistoryDate = earliestSaleDate < earliestStockDate ? earliestSaleDate : earliestStockDate;
    }
    const historySpanDays = (targetStockDate && earliestHistoryDate)
      ? Math.max(1, daysBetween(targetStockDate, earliestHistoryDate) + 1)
      : totalHistoricalSalesDays;

    let salesAgg = [];
    if (activeSalesDates.length > 0) {
      const placeholders = activeSalesDates.map(() => '?').join(',');
      salesAgg = this.db.prepare(`
        SELECT item_code, item_name, outlet, SUM(qty) as total_sold, SUM(subtotal) as total_amount, COUNT(DISTINCT transaction_date) as days_active
        FROM sales_records
        WHERE transaction_date IN (${placeholders})
        GROUP BY item_code, outlet
      `).all(...activeSalesDates);
    }

    // 4. Fetch purchase aggregation & latest purchase date per item+outlet and per item globally
    const purchAgg = this.db.prepare(`
      SELECT item_code, item_name, outlet, SUM(qty) as total_purchased, SUM(subtotal) as total_cost,
             MAX(purchase_date) as last_purchase_date
      FROM purchase_records
      GROUP BY item_code, outlet
    `).all();

    const itemPurchaseMap = {};
    this.db.prepare(`
      SELECT item_code,
             MAX(purchase_date) as last_purchase_date,
             AVG(CASE WHEN unit_price > 0 THEN unit_price ELSE NULL END) as avg_unit_cost,
             SUM(qty) as total_purchased_global
      FROM purchase_records
      GROUP BY item_code
    `).all().forEach(r => {
      itemPurchaseMap[r.item_code] = r;
    });

    // 4b. Fetch all-time historical sales per item per outlet (catches branches that are 0-stock & 0-sale in short window!)
    const historicalOutletSalesRows = this.db.prepare(`
      SELECT item_code, item_name, outlet,
             MAX(transaction_date) as last_sale_date,
             SUM(qty) as all_time_sold,
             SUM(subtotal) as all_time_revenue,
             COUNT(DISTINCT transaction_date) as active_sale_days
      FROM sales_records
      GROUP BY item_code, outlet
    `).all();
    const lastSalePerOutletMap = {};
    const historicalOutletSalesMap = {};
    historicalOutletSalesRows.forEach(r => {
      const key = `${r.item_code}|${r.outlet}`;
      lastSalePerOutletMap[key] = r.last_sale_date;
      historicalOutletSalesMap[key] = r;
    });

    // 4c. Fetch unit cost (COGS) & sell price from sales_records per item
    const itemCostFromSalesMap = {};
    this.db.prepare(`
      SELECT item_code,
             AVG(CASE WHEN cogs > 0 THEN cogs ELSE NULL END) as avg_cogs,
             AVG(CASE WHEN sell_price > 0 THEN sell_price ELSE NULL END) as avg_sell_price,
             SUM(subtotal) as all_time_revenue,
             SUM(qty) as all_time_qty,
             COUNT(DISTINCT CASE WHEN outlet != 'GDG' THEN outlet ELSE NULL END) as outlets_selling_count
      FROM sales_records
      GROUP BY item_code
    `).all().forEach(r => {
      itemCostFromSalesMap[r.item_code] = r;
    });

    // 4d. Track which merks/categories each retail outlet actively carries so "Must-Have" items
    // are only enforced on outlets that actually sell that merk/category (e.g. don't force VOUCHER on PETSHOP).
    const outletMerksMap = {}; // outlet -> Set(merk)
    const outletGroupsMap = {}; // outlet -> Set(itemGroup)
    const itemMerkLookup = {};
    this.db.prepare(`SELECT DISTINCT item_code, merk, outlet FROM stock_records WHERE outlet != 'GDG'`).all().forEach(r => {
      itemMerkLookup[r.item_code] = r.merk;
      if (!outletMerksMap[r.outlet]) outletMerksMap[r.outlet] = new Set();
      outletMerksMap[r.outlet].add(r.merk);
    });
    historicalOutletSalesRows.forEach(r => {
      if (r.outlet === 'GDG') return;
      const grp = itemGroupMap[r.item_code];
      if (grp) {
        if (!outletGroupsMap[r.outlet]) outletGroupsMap[r.outlet] = new Set();
        outletGroupsMap[r.outlet].add(grp);
      }
      const mrk = itemMerkLookup[r.item_code];
      if (mrk) {
        if (!outletMerksMap[r.outlet]) outletMerksMap[r.outlet] = new Set();
        outletMerksMap[r.outlet].add(mrk);
      }
    });

    // 5. Build merged map of items and outlets
    const itemsMap = {};
    const outletsSet = new Set();
    const lastPurchPerOutletMap = {};

    function ensureItem(code, name, merk) {
      const resolvedMerk = merk || itemMerkLookup[code] || 'LAINNYA';
      if (!itemsMap[code]) {
        const pInfo = itemPurchaseMap[code];
        const sInfo = itemCostFromSalesMap[code];
        const unitCost = (pInfo && pInfo.avg_unit_cost) || (sInfo && sInfo.avg_cogs) || (sInfo && sInfo.avg_sell_price ? sInfo.avg_sell_price * 0.85 : 0);
        itemsMap[code] = {
          code,
          name: name || '',
          merk: resolvedMerk,
          itemGroup: itemGroupMap[code] || 'LAINNYA',
          totalStock: 0,
          gdgStock: 0,
          totalSold: 0,
          totalPurchased: 0,
          unitCost: Math.round(unitCost || 0),
          sellPrice: Math.round((sInfo && sInfo.avg_sell_price) || 0),
          lastPurchaseDate: (pInfo && pInfo.last_purchase_date) || null,
          outletsSellingCount: (sInfo && sInfo.outlets_selling_count) || 0,
          isMustHave: false,
          abcClass: '-',
          outlets: {}
        };
      } else {
        if (!itemsMap[code].name && name) itemsMap[code].name = name;
        if (itemsMap[code].merk === 'LAINNYA' && resolvedMerk !== 'LAINNYA') itemsMap[code].merk = resolvedMerk;
      }
      return itemsMap[code];
    }

    function ensureOutlet(itemObj, outlet) {
      outletsSet.add(outlet);
      if (!itemObj.outlets[outlet]) {
        itemObj.outlets[outlet] = {
          stock: 0,
          sold: 0,
          daysActive: 0,
          purchased: 0,
          ads: 0,
          rawADS: 0,
          historicalADS: 0,
          isHistoricalDemand: false,
          isMustHaveStockout: false,
          doc: Infinity,
          status: 'NO_DATA',
          lastSaleDate: null,
          lastPurchaseDate: null,
          agingDays: null,
          purchaseAgeDays: null,
          isNewStock: false,
          neverSold: true
        };
      }
      return itemObj.outlets[outlet];
    }

    // Populate current stock
    stockRows.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name, r.merk);
      const out = ensureOutlet(item, r.outlet);
      out.stock = r.stock;
      item.totalStock += r.stock;
      if (r.outlet === 'GDG') item.gdgStock += r.stock;
    });

    // Populate sales in window
    const numSalesDays = Math.max(1, activeSalesDates.length);
    salesAgg.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name);
      const out = ensureOutlet(item, r.outlet);
      out.sold = r.total_sold;
      out.daysActive = r.days_active || 1;
      item.totalSold += r.total_sold;
      out.rawADS = +(r.total_sold / numSalesDays).toFixed(2);
      out.ads = out.rawADS;
    });

    // Populate historical sales outlets even if 0 stock today & 0 sold in short window
    // This solves the "Zero-Stock / Zero-Sale Paradox" where an already-empty branch was invisible!
    historicalOutletSalesRows.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name);
      const out = ensureOutlet(item, r.outlet);
      out.historicalADS = +(r.all_time_sold / totalHistoricalSalesDays).toFixed(2);
    });

    // Populate purchases
    purchAgg.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name);
      const out = ensureOutlet(item, r.outlet);
      out.purchased = r.total_purchased;
      out.lastPurchaseDate = r.last_purchase_date || null;
      lastPurchPerOutletMap[`${r.item_code}|${r.outlet}`] = r.last_purchase_date;
      item.totalPurchased += r.total_purchased;
    });

    // 5b. Compute Pareto ABC Class & "Must-Have (Tidak Boleh Kosong)" status across the network
    let totalNetworkRevenue = 0;
    const revenueRankedItems = Object.values(itemsMap).map(item => {
      const sInfo = itemCostFromSalesMap[item.code];
      const rev = (sInfo && sInfo.all_time_revenue) || (item.totalSold * item.sellPrice) || 0;
      totalNetworkRevenue += rev;
      return { code: item.code, rev };
    }).filter(x => x.rev > 0).sort((a, b) => b.rev - a.rev);

    let cumRev = 0;
    revenueRankedItems.forEach(x => {
      cumRev += x.rev;
      const pct = totalNetworkRevenue > 0 ? (cumRev / totalNetworkRevenue) * 100 : 100;
      itemsMap[x.code].abcClass = pct <= 80 ? 'A' : (pct <= 95 ? 'B' : 'C');
    });

    const retailOutletsList = Array.from(outletsSet).filter(o => o !== 'GDG');
    const minOutletsForMustHave = Math.max(3, Math.ceil(retailOutletsList.length * 0.2));

    Object.values(itemsMap).forEach(item => {
      const rawGlobalADS = +(item.totalSold / numSalesDays).toFixed(2);
      const sInfo = itemCostFromSalesMap[item.code];
      const historicalGlobalADS = sInfo ? +(sInfo.all_time_qty / totalHistoricalSalesDays).toFixed(2) : 0;
      item.periodADS = rawGlobalADS;
      item.totalADS = Math.max(rawGlobalADS, historicalGlobalADS);

      // An item is "Must-Have / Tidak Boleh Kosong" if it's Class A (or fast-moving >= 2 pcs/day)
      // AND demanded across >= 20% of retail branches (min 3 branches)
      item.isMustHave = (item.abcClass === 'A' || item.totalADS >= 2) && item.outletsSellingCount >= minOutletsForMustHave;

      // For Must-Have items, ensure all retail outlets that carry this merk & itemGroup are tracked
      // so if any matching branch has 0 stock, it gets flagged!
      if (item.isMustHave) {
        retailOutletsList.forEach(outlet => {
          const carriesMerk = outletMerksMap[outlet] && outletMerksMap[outlet].has(item.merk);
          const carriesGroup = item.itemGroup === 'LAINNYA' || (outletGroupsMap[outlet] && outletGroupsMap[outlet].has(item.itemGroup));
          if (carriesMerk && carriesGroup) {
            ensureOutlet(item, outlet);
          }
        });
      }
    });

    // 6. Compute Days of Coverage, True Velocity, Outlet Aging & Status for every item-outlet combo
    const deadStockDaysSetting = parseInt(this.getSetting('deadStockDays', '30'), 10) || 30;

    Object.values(itemsMap).forEach(item => {
      item.globalDoC = item.totalADS > 0 ? +(item.totalStock / item.totalADS).toFixed(1) : (item.totalStock > 0 ? 999 : 0);
      item.emptyOutletsCount = 0;
      item.criticalOutletsCount = 0;

      Object.entries(item.outlets).forEach(([outlet, out]) => {
        const lastSaleDate = lastSalePerOutletMap[`${item.code}|${outlet}`] || null;
        const lastPurchDate = lastPurchPerOutletMap[`${item.code}|${outlet}`] || item.lastPurchaseDate || null;
        out.lastSaleDate = lastSaleDate;
        out.lastPurchaseDate = lastPurchDate;
        out.neverSold = !lastSaleDate;
        out.agingDays = lastSaleDate && targetStockDate ? Math.max(0, daysBetween(targetStockDate, lastSaleDate)) : null;
        out.purchaseAgeDays = lastPurchDate && targetStockDate ? Math.max(0, daysBetween(targetStockDate, lastPurchDate)) : null;
        out.isNewStock = out.purchaseAgeDays !== null && out.purchaseAgeDays < deadStockDaysSetting;

        // Censored Demand Correction:
        // 1) If branch sold out during a multi-day window (stock === 0 today, sold > 0 on fewer days than numSalesDays),
        //    blend in-stock sale days with window days so ADS isn't artificially depressed by stockout days.
        if (out.sold > 0 && out.stock === 0 && numSalesDays > 1 && out.daysActive < numSalesDays) {
          const effectiveDays = Math.max(1, (out.daysActive + numSalesDays) / 2);
          out.ads = +(out.sold / effectiveDays).toFixed(2);
        }
        // 2) If branch had 0 sales in current short window AND has 0 stock today,
        //    check if this branch historically sells this item (or if it's a Must-Have item for this branch)!
        else if (out.sold === 0 && out.stock === 0 && outlet !== 'GDG') {
          if (out.historicalADS > 0) {
            out.ads = out.historicalADS;
            out.isHistoricalDemand = true;
          } else if (item.isMustHave) {
            out.ads = Math.max(0.5, +(item.totalADS / Math.max(1, item.outletsSellingCount)).toFixed(2));
            out.isMustHaveStockout = true;
          }
        }

        if (outlet === 'GDG') {
          out.doc = item.totalADS > 0 ? +(out.stock / item.totalADS).toFixed(1) : (out.stock > 0 ? 999 : 0);
          out.status = out.stock > 0 ? 'GUDANG_READY' : 'EMPTY';
          return;
        }

        if (out.ads > 0) {
          out.doc = +(out.stock / out.ads).toFixed(1);
          if (out.stock === 0) {
            out.status = 'OUT_OF_STOCK'; // 0 stock on an item demanded at this branch!
            item.emptyOutletsCount += 1;
          } else if (out.doc < 2 || (item.isMustHave && out.stock <= 1)) {
            out.status = 'CRITICAL';
            item.criticalOutletsCount += 1;
          } else if (out.doc < 5 || (item.isMustHave && out.stock <= 2)) {
            out.status = 'WARNING';
          } else if (out.doc <= 14) {
            out.status = 'OPTIMAL';
          } else {
            out.status = 'OVERSTOCK';
          }
        } else {
          // No active/historical sales demand at this branch
          if (out.stock > 0) {
            out.doc = 999;
            // Verified Dead Stock Logic:
            // - Never mark as DEAD_STOCK if newly purchased within < deadStockDaysSetting
            // - If it has a past sale date, require agingDays >= deadStockDaysSetting
            // - If neverSold at this branch, require historySpanDays >= deadStockDaysSetting
            //   (or if DB history is still short, only flag as DEAD_STOCK if global sales = 0 across all 42 branches
            //    and stock >= 3; otherwise classify as IDLE so 1-2 pcs display stock isn't falsely called Dead Stock!)
            const isConfirmedOldUnsold = !out.isNewStock && (
              (out.agingDays !== null && out.agingDays >= deadStockDaysSetting) ||
              (out.neverSold && historySpanDays >= deadStockDaysSetting) ||
              (out.neverSold && item.totalADS === 0 && out.stock >= 5)
            );
            if (isConfirmedOldUnsold) {
              out.status = 'DEAD_STOCK';
            } else {
              out.status = 'IDLE'; // Stagnan jangka pendek / stok pajangan / stok baru masuk
            }
          } else {
            out.doc = 0;
            out.status = 'EMPTY';
          }
        }
      });
    });

    const sortedActiveDates = [...activeSalesDates].sort();

    return {
      stockDate: targetStockDate,
      salesDates: activeSalesDates,
      salesDateStart: sortedActiveDates[0] || null,
      salesDateEnd: sortedActiveDates[sortedActiveDates.length - 1] || null,
      salesDaysCount: activeSalesDates.length,
      totalHistoricalSalesDays,
      historySpanDays,
      totalItemsCount: Object.keys(itemsMap).length,
      allOutlets: Array.from(outletsSet),
      items: itemsMap,
      availableItemGroups: this.getDistinctItemGroups(),
      deadStockDaysSetting,
      settings: this.getAllSettings()
    };
  }

  /**
   * Maps item_code -> item_group ("VOUCHER", "PETSHOP", "ACC CAMPURAN NEW",
   * etc.) from sales history. Only sales_records carries this category field
   * (stock/purchase imports don't), so items never sold have no known group.
   */
  getItemGroupByCode() {
    const rows = this.db.prepare(`
      SELECT item_code, item_group FROM sales_records
      WHERE item_group IS NOT NULL AND item_group != ''
      GROUP BY item_code
    `).all();
    const map = {};
    rows.forEach(r => { map[r.item_code] = r.item_group; });
    return map;
  }

  /** Distinct item_group values seen in sales history, for populating category filters. */
  getDistinctItemGroups() {
    return this.db.prepare(`
      SELECT DISTINCT item_group FROM sales_records
      WHERE item_group IS NOT NULL AND item_group != ''
      ORDER BY item_group
    `).all().map(r => r.item_group);
  }

  /**
   * Analyzes recurring stockouts over a rolling window of daily stock reports,
   * cross-referenced with sales velocity, to surface items that sell well but
   * are chronically out of stock ("habit" tracking across daily uploads).
   *
   * Excludes GDG (central warehouse) from retail branch stockout counts and
   * includes branches that historically sell an item even if they had 0 stock
   * across the entire window (solving the Zero-Stock / Zero-Sale blind spot).
   *
   * @param {number} [days=30] - How many of the most recent daily stock reports to include
   * @param {number} [chronicThresholdPct=20] - Min avg stockout rate (%) to flag an item as "chronic"
   */
  getStockoutHistory(days = 30, chronicThresholdPct = 20) {
    const reportDates = this.db.prepare(`
      SELECT report_date FROM reports ORDER BY report_date DESC LIMIT ?
    `).all(days).map(r => r.report_date).sort();

    if (reportDates.length === 0) {
      return { days, reportDatesCount: 0, dateRange: null, chronicThresholdPct, items: [], outletSummary: [], availableItemGroups: this.getDistinctItemGroups() };
    }

    const latestReportDate = reportDates[reportDates.length - 1];
    const stockPlaceholders = reportDates.map(() => '?').join(',');

    // Exclude GDG from retail stockout tracking (GDG is a supply warehouse, not a retail counter)
    const stockRows = this.db.prepare(`
      SELECT report_date, merk, item_code, item_name, outlet, stock
      FROM stock_records
      WHERE report_date IN (${stockPlaceholders}) AND outlet != 'GDG'
    `).all(...reportDates);

    const salesDates = this.db.prepare(`
      SELECT DISTINCT transaction_date FROM sales_records ORDER BY transaction_date DESC LIMIT ?
    `).all(days).map(r => r.transaction_date);
    const numSalesDays = Math.max(1, salesDates.length);

    let salesRows = [];
    if (salesDates.length > 0) {
      const salesPlaceholders = salesDates.map(() => '?').join(',');
      salesRows = this.db.prepare(`
        SELECT item_code, item_name, outlet, SUM(qty) as total_sold
        FROM sales_records
        WHERE transaction_date IN (${salesPlaceholders}) AND outlet != 'GDG'
        GROUP BY item_code, outlet
      `).all(...salesDates);
    }

    // Also fetch all-time historical assortment per (item_code, outlet) so a branch
    // that was 100% out of stock during the entire window (0 stock & therefore 0 sales in window)
    // is still caught as 100% stockout!
    const historicalAssortmentRows = this.db.prepare(`
      SELECT DISTINCT item_code, item_name, outlet FROM sales_records WHERE outlet != 'GDG'
      UNION
      SELECT DISTINCT item_code, item_name, outlet FROM stock_records WHERE outlet != 'GDG'
    `).all();

    const itemGroupMap = this.getItemGroupByCode();
    const totalWindowDays = reportDates.length;
    const itemMap = {};

    function ensureItem(code, name, merk) {
      if (!itemMap[code]) {
        itemMap[code] = { code, name: name || code, merk: merk || 'LAINNYA', outlets: {}, totalSold: 0 };
      } else {
        if ((!itemMap[code].name || itemMap[code].name === code) && name) itemMap[code].name = name;
        if (itemMap[code].merk === 'LAINNYA' && merk) itemMap[code].merk = merk;
      }
      return itemMap[code];
    }

    stockRows.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name, r.merk);
      if (!item.outlets[r.outlet]) item.outlets[r.outlet] = new Set();
      item.outlets[r.outlet].add(r.report_date);
    });

    salesRows.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name, null);
      item.totalSold += r.total_sold;
      if (!item.outlets[r.outlet]) item.outlets[r.outlet] = new Set();
    });

    historicalAssortmentRows.forEach(r => {
      const item = ensureItem(r.item_code, r.item_name, null);
      if (!item.outlets[r.outlet]) item.outlets[r.outlet] = new Set();
    });

    const outletTotals = {}; // outlet -> { totalStockoutDays, itemsAffected }

    const items = Object.values(itemMap).map(item => {
      let currentlyEmptyCount = 0;
      const outletDetails = Object.entries(item.outlets).map(([outlet, dateSet]) => {
        const daysInStock = dateSet.size;
        const daysOutOfStock = totalWindowDays - daysInStock;
        const stockoutRate = +(daysOutOfStock / totalWindowDays * 100).toFixed(1);
        const isCurrentlyEmpty = !dateSet.has(latestReportDate);
        if (isCurrentlyEmpty) currentlyEmptyCount += 1;

        if (daysOutOfStock > 0 && item.totalSold > 0) {
          if (!outletTotals[outlet]) outletTotals[outlet] = { outlet, totalStockoutDays: 0, itemsAffected: 0 };
          outletTotals[outlet].totalStockoutDays += daysOutOfStock;
          outletTotals[outlet].itemsAffected += 1;
        }

        return { outlet, daysInStock, daysOutOfStock, stockoutRate, isCurrentlyEmpty };
      }).sort((a, b) => {
        if (b.daysOutOfStock !== a.daysOutOfStock) return b.daysOutOfStock - a.daysOutOfStock;
        return (b.isCurrentlyEmpty ? 1 : 0) - (a.isCurrentlyEmpty ? 1 : 0);
      });

      const worstOutlet = outletDetails[0] || null;
      const avgStockoutRate = outletDetails.length > 0
        ? +(outletDetails.reduce((s, o) => s + o.stockoutRate, 0) / outletDetails.length).toFixed(1)
        : 0;
      const ads = +(item.totalSold / numSalesDays).toFixed(2);
      const isMustHave = ads >= 2 && outletDetails.length >= 4;
      // Problem score rewards high velocity, high stockout frequency, and currently empty branches
      const problemScore = +(ads * avgStockoutRate * (1 + Math.min(0.5, currentlyEmptyCount * 0.05))).toFixed(2);
      const isChronic = ads > 0 && (avgStockoutRate >= chronicThresholdPct || (isMustHave && currentlyEmptyCount >= 2));

      return {
        code: item.code,
        name: item.name,
        merk: item.merk,
        itemGroup: itemGroupMap[item.code] || 'LAINNYA',
        totalSold: item.totalSold,
        ads,
        avgStockoutRate,
        currentlyEmptyCount,
        isMustHave,
        maxDaysOutOfStock: worstOutlet ? worstOutlet.daysOutOfStock : 0,
        worstOutlet: worstOutlet ? worstOutlet.outlet : '-',
        outletDetails,
        problemScore,
        isChronic
      };
    });

    items.sort((a, b) => b.problemScore - a.problemScore);

    const outletSummary = Object.values(outletTotals).sort((a, b) => b.totalStockoutDays - a.totalStockoutDays);

    return {
      days,
      reportDatesCount: totalWindowDays,
      salesDatesCount: salesDates.length,
      dateRange: { first: reportDates[0], latest: reportDates[reportDates.length - 1] },
      chronicThresholdPct,
      items,
      outletSummary,
      availableItemGroups: this.getDistinctItemGroups()
    };
  }

  /**
   * ABC classification (revenue Pareto: A ≈ top 80% cumulative, B ≈ next 15%,
   * C ≈ last 5%) crossed with stock aging (days since last sale or last purchase)
   * and real HPP / unit cost valuation for every item that currently has stock on hand.
   *
   * @param {number} [days=90] - Sales window used to rank items for ABC classification
   */
  getABCAgingAnalysis(days = 90) {
    const latest = this.db.prepare(`SELECT report_date FROM reports ORDER BY report_date DESC LIMIT 1`).get();
    if (!latest) {
      return { days, latestStockDate: null, items: [], availableItemGroups: this.getDistinctItemGroups() };
    }
    const latestStockDate = latest.report_date;
    const itemGroupMap = this.getItemGroupByCode();

    const currentStockRows = this.db.prepare(`
      SELECT merk, item_code, item_name, SUM(stock) as total_stock
      FROM stock_records
      WHERE report_date = ?
      GROUP BY item_code
      HAVING total_stock > 0
    `).all(latestStockDate);

    const salesDates = this.db.prepare(`
      SELECT DISTINCT transaction_date FROM sales_records ORDER BY transaction_date DESC LIMIT ?
    `).all(days).map(r => r.transaction_date);

    let salesInWindow = [];
    if (salesDates.length > 0) {
      const placeholders = salesDates.map(() => '?').join(',');
      salesInWindow = this.db.prepare(`
        SELECT item_code, SUM(subtotal) as revenue, SUM(qty) as qty
        FROM sales_records
        WHERE transaction_date IN (${placeholders})
        GROUP BY item_code
      `).all(...salesDates);
    }

    const lastSaleRows = this.db.prepare(`
      SELECT item_code,
             MAX(transaction_date) as last_sale_date,
             AVG(CASE WHEN sell_price > 0 THEN sell_price ELSE NULL END) as avg_sell_price,
             AVG(CASE WHEN cogs > 0 THEN cogs ELSE NULL END) as avg_cogs
      FROM sales_records
      GROUP BY item_code
    `).all();
    const lastSaleMap = {};
    lastSaleRows.forEach(r => { lastSaleMap[r.item_code] = r; });

    const purchaseInfoMap = {};
    this.db.prepare(`
      SELECT item_code,
             MAX(purchase_date) as last_purchase_date,
             AVG(CASE WHEN unit_price > 0 THEN unit_price ELSE NULL END) as avg_unit_cost
      FROM purchase_records
      GROUP BY item_code
    `).all().forEach(r => { purchaseInfoMap[r.item_code] = r; });

    const revenueMap = {};
    let totalRevenue = 0;
    salesInWindow.forEach(r => {
      revenueMap[r.item_code] = { revenue: r.revenue || 0, qty: r.qty || 0 };
      totalRevenue += (r.revenue || 0);
    });

    // Rank only items that actually generated revenue in the window, for a proper Pareto split
    const ranked = currentStockRows
      .map(r => ({ code: r.item_code, revenue: (revenueMap[r.item_code] || {}).revenue || 0 }))
      .filter(r => r.revenue > 0)
      .sort((a, b) => b.revenue - a.revenue);

    const abcClassMap = {};
    let cumulative = 0;
    ranked.forEach(r => {
      cumulative += r.revenue;
      const cumPct = totalRevenue > 0 ? (cumulative / totalRevenue) * 100 : 0;
      abcClassMap[r.code] = cumPct <= 80 ? 'A' : (cumPct <= 95 ? 'B' : 'C');
    });

    const deadStockDaysSetting = parseInt(this.getSetting('deadStockDays', '30'), 10) || 30;
    const threshold1 = Math.max(3, Math.round(deadStockDaysSetting * 0.25)); // misal 7 hari jika dead=30
    const threshold2 = Math.max(7, Math.round(deadStockDaysSetting * 0.5));  // misal 14 hari jika dead=30

    function daysBetween(a, b) {
      const d1 = new Date(a + 'T00:00:00Z').getTime();
      const d2 = new Date(b + 'T00:00:00Z').getTime();
      return Math.round((d1 - d2) / 86400000);
    }

    function agingBucketFor(agingDays, neverSold, purchaseAgeDays) {
      // Jika belum pernah terjual TAPI baru dibeli dalam <= deadStockDaysSetting hari,
      // gunakan umur sejak tanggal pembelian agar barang baru masuk tidak divonis NEVER_SOLD/Dead Stock
      if (neverSold) {
        if (purchaseAgeDays !== null && purchaseAgeDays <= deadStockDaysSetting) {
          if (purchaseAgeDays <= threshold1) return 'FRESH';
          if (purchaseAgeDays <= threshold2) return 'SLOW_7_14';
          return 'AGING_15_30';
        }
        return 'NEVER_SOLD';
      }
      if (agingDays <= threshold1) return 'FRESH';
      if (agingDays <= threshold2) return 'SLOW_7_14';
      if (agingDays <= deadStockDaysSetting) return 'AGING_15_30';
      return 'DEAD_STOCK'; // > deadStockDaysSetting
    }

    const items = currentStockRows.map(r => {
      const saleInfo = lastSaleMap[r.item_code];
      const purchInfo = purchaseInfoMap[r.item_code];
      const neverSold = !saleInfo || !saleInfo.last_sale_date;
      const agingDays = neverSold ? null : Math.max(0, daysBetween(latestStockDate, saleInfo.last_sale_date));
      const purchaseAgeDays = (purchInfo && purchInfo.last_purchase_date)
        ? Math.max(0, daysBetween(latestStockDate, purchInfo.last_purchase_date))
        : null;

      // Valuasi HPP riil: prioritaskan Harga Beli (purchase_records) -> HPP (sales_records.cogs) -> Harga Jual
      const avgSellPrice = saleInfo && saleInfo.avg_sell_price ? saleInfo.avg_sell_price : 0;
      const unitCost = (purchInfo && purchInfo.avg_unit_cost)
        || (saleInfo && saleInfo.avg_cogs)
        || avgSellPrice;

      const revenueInWindow = (revenueMap[r.item_code] || {}).revenue || 0;
      const qtyInWindow = (revenueMap[r.item_code] || {}).qty || 0;

      return {
        code: r.item_code,
        name: r.item_name,
        merk: r.merk,
        itemGroup: itemGroupMap[r.item_code] || 'LAINNYA',
        currentStock: r.total_stock,
        abcClass: abcClassMap[r.item_code] || '-',
        revenueInWindow: Math.round(revenueInWindow),
        qtyInWindow,
        lastSaleDate: neverSold ? null : saleInfo.last_sale_date,
        lastPurchaseDate: purchInfo ? purchInfo.last_purchase_date : null,
        neverSold,
        agingDays: neverSold ? purchaseAgeDays : agingDays,
        agingBucket: agingBucketFor(agingDays, neverSold, purchaseAgeDays),
        unitCost: Math.round(unitCost || 0),
        estimatedValue: Math.round(r.total_stock * (unitCost || 0))
      };
    });

    // Worst-first: dead stock dan never-sold items dengan modal macet tertinggi muncul paling atas
    items.sort((a, b) => {
      const rank = { NEVER_SOLD: 0, DEAD_STOCK: 1, AGING_15_30: 2, SLOW_7_14: 3, FRESH: 4 };
      if (rank[a.agingBucket] !== rank[b.agingBucket]) return rank[a.agingBucket] - rank[b.agingBucket];
      return b.estimatedValue - a.estimatedValue;
    });

    return { days, latestStockDate, totalRevenue: Math.round(totalRevenue), items, availableItemGroups: this.getDistinctItemGroups() };
  }

  /**
   * Dedicated Deadstock Analysis:
   * Surfaces items with stock > 0 that have NEVER sold at all in database history
   * (NEVER_SOLD) or have not sold beyond `deadStockDaysSetting` days (DEAD_STOCK),
   * complete with per-branch stock breakdown and trapped capital valuation.
   */
  getDeadstockAnalysis() {
    const latest = this.db.prepare(`SELECT report_date FROM reports ORDER BY report_date DESC LIMIT 1`).get();
    if (!latest) {
      return {
        latestStockDate: null,
        deadStockDaysSetting: 30,
        items: [],
        availableOutlets: [],
        availableItemGroups: this.getDistinctItemGroups(),
        worstOutlet: null
      };
    }
    const latestStockDate = latest.report_date;
    const itemGroupMap = this.getItemGroupByCode();
    const deadStockDaysSetting = parseInt(this.getSetting('deadStockDays', '30'), 10) || 30;

    const stockRows = this.db.prepare(`
      SELECT merk, item_code, item_name, outlet, stock
      FROM stock_records
      WHERE report_date = ? AND stock > 0
    `).all(latestStockDate);

    const lastSaleMap = {};
    this.db.prepare(`
      SELECT item_code,
             MAX(transaction_date) as last_sale_date,
             SUM(qty) as all_time_sold,
             AVG(CASE WHEN sell_price > 0 THEN sell_price ELSE NULL END) as avg_sell_price,
             AVG(CASE WHEN cogs > 0 THEN cogs ELSE NULL END) as avg_cogs
      FROM sales_records
      GROUP BY item_code
    `).all().forEach(r => { lastSaleMap[r.item_code] = r; });

    const purchaseInfoMap = {};
    this.db.prepare(`
      SELECT item_code,
             MAX(purchase_date) as last_purchase_date,
             AVG(CASE WHEN unit_price > 0 THEN unit_price ELSE NULL END) as avg_unit_cost,
             SUM(qty) as total_purchased
      FROM purchase_records
      GROUP BY item_code
    `).all().forEach(r => { purchaseInfoMap[r.item_code] = r; });

    function daysBetween(a, b) {
      if (!a || !b) return null;
      const d1 = new Date(a + 'T00:00:00Z').getTime();
      const d2 = new Date(b + 'T00:00:00Z').getTime();
      return Math.round((d1 - d2) / 86400000);
    }

    const byItem = {};
    stockRows.forEach(r => {
      if (!byItem[r.item_code]) {
        byItem[r.item_code] = {
          code: r.item_code,
          name: r.item_name,
          merk: r.merk || '-',
          totalStock: 0,
          gdgStock: 0,
          outletStock: 0,
          outlets: []
        };
      }
      const entry = byItem[r.item_code];
      entry.totalStock += r.stock;
      if (r.outlet === 'GDG') entry.gdgStock += r.stock;
      else entry.outletStock += r.stock;
      entry.outlets.push({ outlet: r.outlet, stock: r.stock });
    });

    const items = [];
    const outletTotalsMap = {}; // outlet -> { outlet, totalPcs, skuCount }
    const outletsSet = new Set();

    Object.values(byItem).forEach(entry => {
      const saleInfo = lastSaleMap[entry.code];
      const purchInfo = purchaseInfoMap[entry.code];
      const neverSold = !saleInfo || !saleInfo.last_sale_date;
      const daysSinceLastSale = neverSold ? null : Math.max(0, daysBetween(latestStockDate, saleInfo.last_sale_date));
      const purchaseAgeDays = (purchInfo && purchInfo.last_purchase_date)
        ? Math.max(0, daysBetween(latestStockDate, purchInfo.last_purchase_date))
        : null;
      const isNewStock = neverSold && purchaseAgeDays !== null && purchaseAgeDays <= deadStockDaysSetting;

      let deadstockType = null;
      if (neverSold && !isNewStock) deadstockType = 'NEVER_SOLD';
      else if (neverSold && isNewStock) deadstockType = 'NEW_UNSOLD';
      else if (!neverSold && daysSinceLastSale > deadStockDaysSetting) deadstockType = 'DEAD_STOCK';

      if (!deadstockType) return;

      const avgSellPrice = saleInfo && saleInfo.avg_sell_price ? saleInfo.avg_sell_price : 0;
      const unitCost = (purchInfo && purchInfo.avg_unit_cost)
        || (saleInfo && saleInfo.avg_cogs)
        || avgSellPrice
        || 0;
      const estimatedValue = Math.round(entry.totalStock * unitCost);
      const isDiscontinue = /\bdiscontinue\b|\(discontinue\)/i.test(entry.name || '');
      const expiryInfo = extractExpiryFromName(entry.name || '');

      entry.outlets.sort((a, b) => b.stock - a.stock);
      entry.outlets.forEach(o => {
        outletsSet.add(o.outlet);
        if (deadstockType !== 'NEW_UNSOLD') {
          if (!outletTotalsMap[o.outlet]) outletTotalsMap[o.outlet] = { outlet: o.outlet, totalPcs: 0, skuCount: 0 };
          outletTotalsMap[o.outlet].totalPcs += o.stock;
          outletTotalsMap[o.outlet].skuCount += 1;
        }
      });

      items.push({
        code: entry.code,
        name: entry.name,
        merk: entry.merk,
        itemGroup: itemGroupMap[entry.code] || 'LAINNYA',
        deadstockType,
        isNewStock,
        isDiscontinue,
        expiryDate: expiryInfo ? expiryInfo.isoDate : null,
        totalStock: entry.totalStock,
        gdgStock: entry.gdgStock,
        outletStock: entry.outletStock,
        outletsCount: entry.outlets.length,
        outlets: entry.outlets,
        topOutlets: entry.outlets.slice(0, 3),
        lastSaleDate: neverSold ? null : saleInfo.last_sale_date,
        allTimeSold: saleInfo ? (saleInfo.all_time_sold || 0) : 0,
        lastPurchaseDate: purchInfo ? purchInfo.last_purchase_date : null,
        agingDays: neverSold ? purchaseAgeDays : daysSinceLastSale,
        unitCost: Math.round(unitCost),
        estimatedValue
      });
    });

    const typeRank = { NEVER_SOLD: 0, DEAD_STOCK: 1, NEW_UNSOLD: 2 };
    items.sort((a, b) => {
      if (typeRank[a.deadstockType] !== typeRank[b.deadstockType]) return typeRank[a.deadstockType] - typeRank[b.deadstockType];
      if (b.estimatedValue !== a.estimatedValue) return b.estimatedValue - a.estimatedValue;
      return b.totalStock - a.totalStock;
    });

    const outletSummary = Object.values(outletTotalsMap).sort((a, b) => b.totalPcs - a.totalPcs);

    return {
      latestStockDate,
      deadStockDaysSetting,
      items,
      availableOutlets: Array.from(outletsSet).sort(),
      availableItemGroups: this.getDistinctItemGroups(),
      worstOutlet: outletSummary[0] || null
    };
  }

  /**
   * Ranks outlets by sales performance over a window, cross-referenced with
   * current stock levels and how often their assortment was out of stock in
   * the same window — surfaces both top performers and branches needing help.
   *
   * @param {number} [days=30]
   * @param {string} [itemGroup] - Optional category filter (e.g. "VOUCHER", "PETSHOP").
   */
  getOutletPerformance(days = 30, itemGroup = null) {
    const salesDates = this.db.prepare(`
      SELECT DISTINCT transaction_date FROM sales_records ORDER BY transaction_date DESC LIMIT ?
    `).all(days).map(r => r.transaction_date);

    let salesRows = [];
    if (salesDates.length > 0) {
      const placeholders = salesDates.map(() => '?').join(',');
      const groupClause = itemGroup ? 'AND item_group = ?' : '';
      const params = itemGroup ? [...salesDates, itemGroup] : salesDates;
      salesRows = this.db.prepare(`
        SELECT outlet, SUM(subtotal) as revenue, SUM(profit_loss) as profit, SUM(qty) as qty,
               COUNT(DISTINCT transaction_no) as tx_count
        FROM sales_records
        WHERE transaction_date IN (${placeholders}) AND outlet != 'GDG' ${groupClause}
        GROUP BY outlet
      `).all(...params);
    }

    const latest = this.db.prepare(`SELECT report_date FROM reports ORDER BY report_date DESC LIMIT 1`).get();
    let stockRows = [];
    if (latest) {
      stockRows = this.db.prepare(`
        SELECT outlet, SUM(stock) as total_stock, COUNT(DISTINCT item_code) as item_count
        FROM stock_records
        WHERE report_date = ? AND outlet != 'GDG'
        GROUP BY outlet
      `).all(latest.report_date);
    }

    const reportDates = this.db.prepare(`
      SELECT report_date FROM reports ORDER BY report_date DESC LIMIT ?
    `).all(days).map(r => r.report_date);
    let stockoutRows = [];
    if (reportDates.length > 0) {
      const placeholders = reportDates.map(() => '?').join(',');
      stockoutRows = this.db.prepare(`
        SELECT report_date, outlet, item_code FROM stock_records WHERE report_date IN (${placeholders}) AND outlet != 'GDG'
      `).all(...reportDates);
    }
    const historicalOutletItems = this.db.prepare(`
      SELECT DISTINCT outlet, item_code FROM sales_records WHERE outlet != 'GDG'
    `).all();

    const outletItemDays = {}; // outlet -> item_code -> Set(reportDatesInStock)
    historicalOutletItems.forEach(r => {
      if (!outletItemDays[r.outlet]) outletItemDays[r.outlet] = {};
      if (!outletItemDays[r.outlet][r.item_code]) outletItemDays[r.outlet][r.item_code] = new Set();
    });
    stockoutRows.forEach(r => {
      if (!outletItemDays[r.outlet]) outletItemDays[r.outlet] = {};
      if (!outletItemDays[r.outlet][r.item_code]) outletItemDays[r.outlet][r.item_code] = new Set();
      outletItemDays[r.outlet][r.item_code].add(r.report_date);
    });
    const totalWindowDays = Math.max(1, reportDates.length);
    const stockoutRateByOutlet = {};
    Object.entries(outletItemDays).forEach(([outlet, items]) => {
      const rates = Object.values(items).map(dateSet => (totalWindowDays - dateSet.size) / totalWindowDays * 100);
      stockoutRateByOutlet[outlet] = rates.length > 0 ? +(rates.reduce((s, v) => s + v, 0) / rates.length).toFixed(1) : 0;
    });

    const outletMap = {};
    function ensureOutlet(name) {
      if (!outletMap[name]) {
        outletMap[name] = { outlet: name, revenue: 0, profit: 0, qty: 0, txCount: 0, currentStock: 0, itemCount: 0, stockoutRate: 0 };
      }
      return outletMap[name];
    }
    salesRows.forEach(r => {
      const o = ensureOutlet(r.outlet);
      o.revenue = r.revenue || 0;
      o.profit = r.profit || 0;
      o.qty = r.qty || 0;
      o.txCount = r.tx_count || 0;
    });
    stockRows.forEach(r => {
      const o = ensureOutlet(r.outlet);
      o.currentStock = r.total_stock || 0;
      o.itemCount = r.item_count || 0;
    });
    Object.entries(stockoutRateByOutlet).forEach(([outlet, rate]) => {
      ensureOutlet(outlet).stockoutRate = rate;
    });

    const totalNetworkRevenue = Object.values(outletMap).reduce((s, o) => s + o.revenue, 0);

    const outlets = Object.values(outletMap).map(o => ({
      ...o,
      revenueSharePct: totalNetworkRevenue > 0 ? +((o.revenue / totalNetworkRevenue) * 100).toFixed(1) : 0
    }));

    outlets.sort((a, b) => b.revenue - a.revenue);
    outlets.forEach((o, idx) => { o.rank = idx + 1; });

    // "Perlu Perhatian": bottom half of the network by revenue AND above-average stockout rate
    const avgStockoutRate = outlets.length > 0 ? outlets.reduce((s, o) => s + o.stockoutRate, 0) / outlets.length : 0;
    const medianRank = outlets.length / 2;

    // Cross-reference with current integrated stock & transfer recommendations for rich diagnostics
    let integrated = null;
    let transferRecs = [];
    try {
      integrated = this.getIntegratedData(undefined, 7);
      const Rebalancer = require('./js/inventory-rebalancer.js');
      transferRecs = Rebalancer.generateTransferRecommendations(integrated);
    } catch (e) {
      console.warn('[OutletPerf] Cross-reference rebalancer error:', e.message);
    }

    outlets.forEach(o => {
      o.needsAttention = o.rank > medianRank && o.stockoutRate > avgStockoutRate;

      const emptyItems = [];
      const criticalItems = [];
      const deadStockItems = [];

      if (integrated && integrated.items) {
        Object.values(integrated.items).forEach(item => {
          if (itemGroup && item.itemGroup !== itemGroup) return;
          const out = item.outlets[o.outlet];
          if (!out) return;
          if (out.status === 'OUT_OF_STOCK') {
            emptyItems.push({
              code: item.code,
              name: item.name,
              merk: item.merk,
              itemGroup: item.itemGroup,
              ads: out.ads,
              isMustHave: !!item.isMustHave,
              status: 'OUT_OF_STOCK',
              stock: out.stock
            });
          } else if (out.status === 'CRITICAL') {
            criticalItems.push({
              code: item.code,
              name: item.name,
              merk: item.merk,
              itemGroup: item.itemGroup,
              ads: out.ads,
              isMustHave: !!item.isMustHave,
              status: 'CRITICAL',
              stock: out.stock,
              doc: out.doc
            });
          } else if (out.status === 'DEAD_STOCK') {
            deadStockItems.push({
              code: item.code,
              name: item.name,
              merk: item.merk,
              itemGroup: item.itemGroup,
              ads: 0,
              status: 'DEAD_STOCK',
              stock: out.stock,
              agingDays: out.agingDays
            });
          }
        });
      }

      emptyItems.sort((a, b) => {
        if (a.isMustHave !== b.isMustHave) return a.isMustHave ? -1 : 1;
        return b.ads - a.ads;
      });
      criticalItems.sort((a, b) => {
        if (a.isMustHave !== b.isMustHave) return a.isMustHave ? -1 : 1;
        return b.ads - a.ads;
      });
      deadStockItems.sort((a, b) => b.stock - a.stock);

      const incoming = transferRecs.filter(r => r.toOutlet === o.outlet);
      const outgoing = transferRecs.filter(r => r.fromOutlet === o.outlet);

      o.emptyCount = emptyItems.length;
      o.mustHaveEmptyCount = emptyItems.filter(i => i.isMustHave).length;
      o.criticalCount = criticalItems.length;
      o.deadStockCount = deadStockItems.length;

      o.incomingTransferCount = incoming.length;
      o.incomingTransferQty = incoming.reduce((s, r) => s + r.qty, 0);
      o.outgoingTransferCount = outgoing.length;
      o.outgoingTransferQty = outgoing.reduce((s, r) => s + r.qty, 0);

      o.incomingTransfers = incoming.map(r => ({
        itemCode: r.itemCode,
        itemName: r.itemName,
        merk: r.merk,
        itemGroup: r.itemGroup,
        fromOutlet: r.fromOutlet,
        qty: r.qty,
        urgency: r.urgency,
        isMustHave: !!r.isMustHave,
        reason: r.reason
      }));

      o.problematicItems = {
        empty: emptyItems,
        critical: criticalItems,
        deadStock: deadStockItems.slice(0, 40)
      };

      const reasons = [];
      if (o.stockoutRate > avgStockoutRate) {
        reasons.push(`Tingkat kekosongan stok ${o.stockoutRate}% di atas rata-rata jaringan (${avgStockoutRate.toFixed(1)}%).`);
      }
      if (o.rank > medianRank) {
        reasons.push(`Peringkat omzet #${o.rank} berada di paruh bawah jaringan (kontribusi ${o.revenueSharePct}%).`);
      }
      if (o.emptyCount > 0) {
        const mustHaveNote = o.mustHaveEmptyCount > 0 ? ` (termasuk ${o.mustHaveEmptyCount} SKU Wajib Ada!)` : '';
        reasons.push(`Terdapat ${o.emptyCount} produk mengalami stok 0 PCS di cabang ini${mustHaveNote}.`);
      }
      if (o.criticalCount > 0) {
        reasons.push(`Terdapat ${o.criticalCount} produk berstatus Kritis (< 2 hari ketahanan stok).`);
      }
      if (o.deadStockCount > 10) {
        reasons.push(`Terdapat ${o.deadStockCount} produk menumpuk pasif tanpa penjualan (Dead Stock).`);
      }
      if (o.incomingTransferCount > 0) {
        reasons.push(`Tersedia ${o.incomingTransferCount} rekomendasi transfer masuk (${o.incomingTransferQty} PCS) untuk menyelamatkan stok cabang ini.`);
      }

      o.attentionReasons = reasons;
    });

    return {
      days,
      itemGroup: itemGroup || null,
      salesDatesCount: salesDates.length,
      totalNetworkRevenue: Math.round(totalNetworkRevenue),
      avgStockoutRate: +avgStockoutRate.toFixed(1),
      outlets,
      availableItemGroups: this.getDistinctItemGroups()
    };
  }

  /**
   * Summarizes vendor spend and cross-vendor price competitiveness from
   * purchase history. Delivery lead time isn't tracked in the source data
   * (only an invoice/purchase date is recorded), so "fastest vendor" isn't
   * derivable — this focuses on what the data actually supports: spend,
   * purchase frequency, and per-item price comparison across vendors.
   *
   * @param {number} [days=90]
   */
  getVendorAnalysis(days = 90) {
    const purchDates = this.db.prepare(`
      SELECT DISTINCT purchase_date FROM purchase_records ORDER BY purchase_date DESC LIMIT ?
    `).all(days).map(r => r.purchase_date);

    if (purchDates.length === 0) {
      return { days, vendors: [] };
    }

    const placeholders = purchDates.map(() => '?').join(',');
    const rows = this.db.prepare(`
      SELECT vendor, item_code, item_name, invoice_no, purchase_date, qty, unit_price, subtotal
      FROM purchase_records
      WHERE purchase_date IN (${placeholders}) AND vendor IS NOT NULL AND vendor != ''
    `).all(...purchDates);

    const vendorMap = {};
    // itemVendorPrices: item_code -> vendor -> { totalQty, totalSpend } (for avg unit price per vendor per item)
    const itemVendorPrices = {};

    rows.forEach(r => {
      if (!vendorMap[r.vendor]) {
        vendorMap[r.vendor] = { vendor: r.vendor, totalSpend: 0, totalQty: 0, invoices: new Set(), items: new Set(), lastPurchaseDate: r.purchase_date };
      }
      const v = vendorMap[r.vendor];
      v.totalSpend += r.subtotal || 0;
      v.totalQty += r.qty || 0;
      if (r.invoice_no) v.invoices.add(r.invoice_no);
      v.items.add(r.item_code);
      if (r.purchase_date > v.lastPurchaseDate) v.lastPurchaseDate = r.purchase_date;

      if (!itemVendorPrices[r.item_code]) itemVendorPrices[r.item_code] = {};
      if (!itemVendorPrices[r.item_code][r.vendor]) {
        itemVendorPrices[r.item_code][r.vendor] = { totalQty: 0, totalSpend: 0, itemName: r.item_name };
      }
      itemVendorPrices[r.item_code][r.vendor].totalQty += r.qty || 0;
      itemVendorPrices[r.item_code][r.vendor].totalSpend += r.subtotal || 0;
    });

    // For each item purchased from 2+ vendors, find the cheapest vendor by avg unit price
    const cheapestVendorCountByVendor = {}; // vendor -> count of items where they're the cheapest
    const priceGapItems = []; // items where price spread between vendors is significant
    Object.entries(itemVendorPrices).forEach(([itemCode, vendorPrices]) => {
      const entries = Object.entries(vendorPrices).map(([vendor, v]) => ({
        vendor,
        itemName: v.itemName,
        avgUnitPrice: v.totalQty > 0 ? v.totalSpend / v.totalQty : 0
      })).filter(e => e.avgUnitPrice > 0);

      if (entries.length < 2) return; // only one vendor supplies this item — no comparison possible

      entries.sort((a, b) => a.avgUnitPrice - b.avgUnitPrice);
      const cheapest = entries[0];
      const priciest = entries[entries.length - 1];
      cheapestVendorCountByVendor[cheapest.vendor] = (cheapestVendorCountByVendor[cheapest.vendor] || 0) + 1;

      const spreadPct = cheapest.avgUnitPrice > 0 ? ((priciest.avgUnitPrice - cheapest.avgUnitPrice) / cheapest.avgUnitPrice) * 100 : 0;
      if (spreadPct >= 10) {
        priceGapItems.push({
          itemCode, itemName: cheapest.itemName,
          cheapestVendor: cheapest.vendor, cheapestPrice: Math.round(cheapest.avgUnitPrice),
          priciestVendor: priciest.vendor, priciestPrice: Math.round(priciest.avgUnitPrice),
          spreadPct: Math.round(spreadPct)
        });
      }
    });

    const vendors = Object.values(vendorMap).map(v => ({
      vendor: v.vendor,
      totalSpend: Math.round(v.totalSpend),
      totalQty: v.totalQty,
      invoiceCount: v.invoices.size,
      itemsSuppliedCount: v.items.size,
      lastPurchaseDate: v.lastPurchaseDate,
      cheapestOnCount: cheapestVendorCountByVendor[v.vendor] || 0
    }));

    vendors.sort((a, b) => b.totalSpend - a.totalSpend);
    priceGapItems.sort((a, b) => b.spreadPct - a.spreadPct);

    return { days, vendors, priceGapItems: priceGapItems.slice(0, 50) };
  }

  /**
   * Groups the full sales + purchase history into fixed-size day buckets
   * (or real calendar months) so trends across the daily uploads become
   * visible — e.g. "is this week's revenue up or down from last week".
   *
   * @param {string} [bucketType='week'] - 'day' | '3day' | 'week' | '2week' | 'month'
   * @param {string} [itemGroup] - Optional category filter (e.g. "VOUCHER"). Only
   *   applies to the sales side — purchase_records has no category field, so
   *   purchase totals are omitted entirely (not just left unfiltered, which
   *   would misleadingly compare "this category's sales" to "all purchases").
   */
  getTrendAnalysis(bucketType = 'week', itemGroup = null) {
    const salesGroupClause = itemGroup ? 'WHERE item_group = ?' : '';
    const salesByDay = this.db.prepare(`
      SELECT transaction_date as date, SUM(subtotal) as revenue, SUM(qty) as qty, SUM(profit_loss) as profit
      FROM sales_records ${salesGroupClause} GROUP BY transaction_date
    `).all(...(itemGroup ? [itemGroup] : []));

    const purchByDay = itemGroup ? [] : this.db.prepare(`
      SELECT purchase_date as date, SUM(subtotal) as amount, SUM(qty) as qty
      FROM purchase_records GROUP BY purchase_date
    `).all();

    const dayMap = {};
    function ensureDay(date) {
      if (!dayMap[date]) dayMap[date] = { revenue: 0, qty: 0, profit: 0, purchAmount: 0, purchQty: 0 };
      return dayMap[date];
    }
    salesByDay.forEach(r => {
      const d = ensureDay(r.date);
      d.revenue += r.revenue || 0;
      d.qty += r.qty || 0;
      d.profit += r.profit || 0;
    });
    purchByDay.forEach(r => {
      const d = ensureDay(r.date);
      d.purchAmount += r.amount || 0;
      d.purchQty += r.qty || 0;
    });

    const allDates = Object.keys(dayMap).sort();
    if (allDates.length === 0) {
      return { bucketType, itemGroup: itemGroup || null, purchaseDataAvailable: !itemGroup, buckets: [], availableItemGroups: this.getDistinctItemGroups() };
    }

    function newBucket(startDate) {
      return { startDate, endDate: startDate, days: 0, revenue: 0, qty: 0, profit: 0, purchAmount: 0, purchQty: 0 };
    }
    function addDayToBucket(bucket, date) {
      const d = dayMap[date];
      bucket.endDate = date;
      bucket.days += 1;
      bucket.revenue += d.revenue;
      bucket.qty += d.qty;
      bucket.profit += d.profit;
      bucket.purchAmount += d.purchAmount;
      bucket.purchQty += d.purchQty;
    }

    const buckets = [];
    if (bucketType === 'month') {
      const monthMap = {};
      const monthOrder = [];
      allDates.forEach(date => {
        const monthKey = date.slice(0, 7); // YYYY-MM
        if (!monthMap[monthKey]) {
          monthMap[monthKey] = newBucket(date);
          monthMap[monthKey].label = monthKey;
          monthOrder.push(monthKey);
        }
        addDayToBucket(monthMap[monthKey], date);
      });
      monthOrder.forEach(k => buckets.push(monthMap[k]));
    } else {
      const bucketSizeDays = { day: 1, '3day': 3, week: 7, '2week': 14 }[bucketType] || 7;
      const firstDateMs = new Date(allDates[0] + 'T00:00:00Z').getTime();
      const bucketByIndex = {};
      const indexOrder = [];
      allDates.forEach(date => {
        const daysSinceStart = Math.floor((new Date(date + 'T00:00:00Z').getTime() - firstDateMs) / 86400000);
        const idx = Math.floor(daysSinceStart / bucketSizeDays);
        if (!bucketByIndex[idx]) {
          bucketByIndex[idx] = newBucket(date);
          indexOrder.push(idx);
        }
        addDayToBucket(bucketByIndex[idx], date);
      });
      indexOrder.sort((a, b) => a - b).forEach(idx => {
        const b = bucketByIndex[idx];
        b.label = b.startDate === b.endDate ? b.startDate : `${b.startDate} s/d ${b.endDate}`;
        buckets.push(b);
      });
    }

    buckets.forEach(b => {
      b.revenue = Math.round(b.revenue);
      b.profit = Math.round(b.profit);
      b.purchAmount = Math.round(b.purchAmount);
    });

    return {
      bucketType,
      itemGroup: itemGroup || null,
      purchaseDataAvailable: !itemGroup,
      dateRange: { first: allDates[0], last: allDates[allDates.length - 1] },
      buckets,
      availableItemGroups: this.getDistinctItemGroups()
    };
  }

  // ==========================================
  // SYSTEM & MAINTENANCE
  // ==========================================

  getDatabaseInfo() {
    let fileSize = 0;
    try {
      if (fs.existsSync(this.dbPath)) {
        fileSize = fs.statSync(this.dbPath).size;
      }
    } catch (e) {
      console.warn("Could not read file size", e);
    }

    const totalReports = this.db.prepare(`SELECT COUNT(*) as count FROM reports`).get().count;
    const totalStockRecords = this.db.prepare(`SELECT COUNT(*) as count FROM stock_records`).get().count;
    const totalSalesBatches = this.db.prepare(`SELECT COUNT(*) as count FROM sales_batches`).get().count;
    const totalSalesRecords = this.db.prepare(`SELECT COUNT(*) as count FROM sales_records`).get().count;
    const totalPurchBatches = this.db.prepare(`SELECT COUNT(*) as count FROM purchase_batches`).get().count;
    const totalPurchRecords = this.db.prepare(`SELECT COUNT(*) as count FROM purchase_records`).get().count;

    const stockRange = this.db.prepare(`SELECT MIN(report_date) as firstDate, MAX(report_date) as latestDate FROM reports`).get();
    const salesRange = this.db.prepare(`SELECT MIN(batch_date) as firstDate, MAX(batch_date) as latestDate FROM sales_batches`).get();

    let backupCount = 0;
    let latestBackupAt = null;
    try {
      const backupDir = path.join(path.dirname(this.dbPath), 'backups');
      if (fs.existsSync(backupDir)) {
        const files = fs.readdirSync(backupDir).filter(f => f.startsWith('stock_history_') && f.endsWith('.db')).sort();
        backupCount = files.length;
        if (files.length > 0) {
          latestBackupAt = fs.statSync(path.join(backupDir, files[files.length - 1])).mtime.toISOString();
        }
      }
    } catch (e) {
      console.warn('Could not read backup folder info', e);
    }

    return {
      fileSizeBytes: fileSize,
      fileSizeFormatted: fileSize >= 1024 * 1024 ? (fileSize / (1024 * 1024)).toFixed(2) + ' MB' : (fileSize / 1024).toFixed(1) + ' KB',
      totalReports,
      totalStockRecords,
      totalSalesBatches,
      totalSalesRecords,
      totalPurchBatches,
      totalPurchRecords,
      totalRecords: totalStockRecords + totalSalesRecords + totalPurchRecords,
      stockRange: {
        first: stockRange.firstDate || '-',
        latest: stockRange.latestDate || '-'
      },
      salesRange: {
        first: salesRange.firstDate || '-',
        latest: salesRange.latestDate || '-'
      },
      dbPath: this.dbPath,
      autoBackup: {
        count: backupCount,
        latestAt: latestBackupAt
      }
    };
  }

  /**
   * Copies the live .db file into a `backups/` subfolder next to it, keeping
   * only the most recent MAX_BACKUPS copies. Runs after every successful
   * upload (and before a destructive clear) so a recent restore point always
   * sits inside the same persistent volume as the live database — this
   * guards against accidental deletion/corruption, not against the volume
   * itself being unmounted or missing (see README for the ZimaOS volume
   * mapping that persistence actually depends on).
   */
  backupDatabase() {
    const MAX_BACKUPS = 14;
    try {
      if (!fs.existsSync(this.dbPath)) return;

      const backupDir = path.join(path.dirname(this.dbPath), 'backups');
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
      }

      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupPath = path.join(backupDir, `stock_history_${timestamp}.db`);
      fs.copyFileSync(this.dbPath, backupPath);

      const files = fs.readdirSync(backupDir)
        .filter(f => f.startsWith('stock_history_') && f.endsWith('.db'))
        .sort(); // ISO-formatted names sort chronologically
      if (files.length > MAX_BACKUPS) {
        files.slice(0, files.length - MAX_BACKUPS).forEach(f => {
          fs.unlinkSync(path.join(backupDir, f));
        });
      }
    } catch (err) {
      // Never let a backup failure break the actual save that triggered it
      console.warn('[Backup] Gagal membuat cadangan otomatis:', err.message);
    }
  }

  clearAllData() {
    this.backupDatabase(); // safety snapshot right before a destructive wipe
    this.db.exec(`
      DELETE FROM stock_records;
      DELETE FROM reports;
      DELETE FROM sales_records;
      DELETE FROM sales_batches;
      DELETE FROM purchase_records;
      DELETE FROM purchase_batches;
      VACUUM;
    `);
    return true;
  }

  getSetting(key, defaultValue = null) {
    const row = this.db.prepare(`SELECT value FROM app_settings WHERE key = ?`).get(key);
    if (!row) return defaultValue;
    return row.value;
  }

  setSetting(key, value) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, String(value), now);
    return true;
  }

  getAllSettings() {
    const rows = this.db.prepare(`SELECT key, value FROM app_settings`).all();
    const defaultCategoryRules = {
      'VOUCHER': { urgencyMode: 'PRIORITAS_UTAMA', minTransferQty: 3, minSenderKeepPcs: 5, targetDays: 4 },
      'SP': { urgencyMode: 'PRIORITAS_UTAMA', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 4 },
      'PETSHOP': { urgencyMode: 'STANDAR', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 5 },
      'ACC CAMPURAN NEW': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 2, minSenderKeepPcs: 2, targetDays: 5 },
      'ACC CAMPURAN LAMA': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 2, minSenderKeepPcs: 2, targetDays: 4 },
      'ATK': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 3, minSenderKeepPcs: 3, targetDays: 5 },
      'KERTAS STRUK': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 3, minSenderKeepPcs: 3, targetDays: 5 },
      'LAINNYA': { urgencyMode: 'STANDAR', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 4 }
    };
    const map = {
      deadStockDays: 30,     // default konter pulsa: 30 hari
      minTransferQty: 3,     // default minimal qty yang dikirim per rute: 3 PCS
      minSenderKeepPcs: 5,   // default stok pajangan minimal wajib tinggal di cabang asal: 5 PCS
      maxTransferPct: 50,    // default maksimal % stok cabang asal yang boleh ditarik: 50%
      targetDays: 4,         // default target hari ketahanan cabang tujuan: 4 hari
      mtWarningDays: 60,     // default batas hari pengingat Masa Tenggang (30/60/90 hari)
      categoryTransferRules: defaultCategoryRules,
      customOutletAliases: {}
    };
    rows.forEach(r => {
      if (r.key === 'categoryTransferRules') {
        try {
          const parsed = JSON.parse(r.value);
          if (parsed && typeof parsed === 'object') {
            map.categoryTransferRules = { ...defaultCategoryRules, ...parsed };
          }
        } catch (_) {}
        return;
      }
      if (r.key === 'customOutletAliases') {
        try {
          const parsed = JSON.parse(r.value);
          if (parsed && typeof parsed === 'object') {
            map.customOutletAliases = parsed;
          }
        } catch (_) {}
        return;
      }
      const num = parseInt(r.value, 10);
      map[r.key] = isNaN(num) ? r.value : num;
    });
    return map;
  }

  /**
   * Returns all items whose item_name contains an expiry/Masa Tenggang (MT) date
   * that is already expired or within `warningDays` days from today.
   */
  getExpiringItems(stockDate, warningDaysOverride = null) {
    const settings = this.getAllSettings();
    const warningDays = warningDaysOverride !== null && !isNaN(warningDaysOverride)
      ? Math.max(1, Math.min(365, parseInt(warningDaysOverride, 10)))
      : (parseInt(settings.mtWarningDays, 10) || 60);

    let targetStockDate = stockDate;
    if (!targetStockDate) {
      const latest = this.db.prepare(`SELECT report_date FROM reports ORDER BY report_date DESC LIMIT 1`).get();
      if (latest) targetStockDate = latest.report_date;
    }

    const stockRows = targetStockDate
      ? this.db.prepare(`
          SELECT merk, item_code, item_name, outlet, stock
          FROM stock_records
          WHERE report_date = ?
        `).all(targetStockDate)
      : [];

    // Also pull 7-day sales ADS for these items so user sees how fast they sell
    const salesDates = this.db.prepare(`SELECT DISTINCT transaction_date FROM sales_records ORDER BY transaction_date DESC LIMIT 7`).all().map(r => r.transaction_date);
    const numSalesDays = Math.max(1, salesDates.length);
    const salesMap = {};
    if (salesDates.length > 0) {
      const ph = salesDates.map(() => '?').join(',');
      this.db.prepare(`
        SELECT item_code, SUM(qty) as total_sold
        FROM sales_records
        WHERE transaction_date IN (${ph})
        GROUP BY item_code
      `).all(...salesDates).forEach(r => {
        salesMap[r.item_code] = r.total_sold || 0;
      });
    }

    const itemsByCode = {};
    stockRows.forEach(r => {
      const expiry = extractExpiryFromName(r.item_name);
      if (!expiry) return;
      if (!itemsByCode[r.item_code]) {
        itemsByCode[r.item_code] = {
          itemCode: r.item_code,
          itemName: r.item_name,
          merk: r.merk || '-',
          expiryDate: expiry.isoDate,
          totalStock: 0,
          gdgStock: 0,
          outletStock: 0,
          outlets: []
        };
      }
      const qty = r.stock || 0;
      itemsByCode[r.item_code].totalStock += qty;
      if (r.outlet === 'GDG') {
        itemsByCode[r.item_code].gdgStock += qty;
      } else {
        itemsByCode[r.item_code].outletStock += qty;
      }
      if (qty > 0) {
        itemsByCode[r.item_code].outlets.push({ outlet: r.outlet, stock: qty });
      }
    });

    const todayStr = new Date().toISOString().split('T')[0];
    const todayMs = new Date(todayStr + 'T00:00:00Z').getTime();

    const results = [];
    Object.values(itemsByCode).forEach(item => {
      const expMs = new Date(item.expiryDate + 'T00:00:00Z').getTime();
      const daysRemaining = Math.round((expMs - todayMs) / 86400000);
      if (daysRemaining > warningDays) return;

      let mtStatus = 'WARNING';
      if (daysRemaining < 0) mtStatus = 'EXPIRED';
      else if (daysRemaining <= 30) mtStatus = 'CRITICAL';

      item.outlets.sort((a, b) => b.stock - a.stock);
      const totalSold7d = salesMap[item.itemCode] || 0;
      const ads = +(totalSold7d / numSalesDays).toFixed(2);

      results.push({
        ...item,
        daysRemaining,
        mtStatus,
        isExpired: daysRemaining < 0,
        ads,
        totalSold7d,
        topOutlets: item.outlets.slice(0, 3)
      });
    });

    results.sort((a, b) => {
      if (a.daysRemaining !== b.daysRemaining) return a.daysRemaining - b.daysRemaining;
      return b.totalStock - a.totalStock;
    });

    const withStock = results.filter(i => i.totalStock > 0);
    return {
      stockDate: targetStockDate,
      today: todayStr,
      warningDays,
      summary: {
        totalWithStock: withStock.length,
        expiredWithStock: withStock.filter(i => i.mtStatus === 'EXPIRED').length,
        criticalWithStock: withStock.filter(i => i.mtStatus === 'CRITICAL').length,
        warningWithStock: withStock.filter(i => i.mtStatus === 'WARNING').length,
        totalStockPcs: withStock.reduce((s, i) => s + i.totalStock, 0),
        zeroStockCount: results.length - withStock.length
      },
      items: results
    };
  }

  close() {
    this.db.close();
  }
}

module.exports = StockDatabase;
