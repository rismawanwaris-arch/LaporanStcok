/**
 * Main Application Controller for Voucher Stock Analytics.
 */

// Global HTML Escaper utility to prevent XSS and reference errors
function escapeHtml(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
window.escapeHtml = escapeHtml;

document.addEventListener('DOMContentLoaded', () => {
  // Virtualized stock table state (see renderTable/renderVisibleRows).
  // VT_ROW_HEIGHT is a fixed estimate matching the row's CSS (4px td padding
  // top/bottom + a 14px item-name line + an 11px code line, both at the
  // page's 1.6 line-height) — exact per-row measurement isn't needed since a
  // buffer of extra rows is rendered above/below the viewport to absorb it.
  const VT_ROW_HEIGHT = 48;
  const VT_BUFFER_ROWS = 8;

  // Column-sort state for every table (tableBodyId -> { key, dir }); see
  // applyColumnSort/initSortableTable below. Declared here (ahead of init())
  // since init() synchronously wires each tab's sortable headers.
  const columnSortState = {};

  let virtualTable = {
    items: [],
    filteredItems: [],
    outlets: [],
    outletTotals: [],
    grandTotal: 0
  };

  // Global State
  let appState = {
    parsedData: null,
    activeMerk: '',
    searchQuery: '',
    itemChart: null,
    outletChart: null,
    sorterInstance: null,
    currentDate: '',
    datesList: [],
    isBackendAvailable: false,
    // item_code -> item_group ("VOUCHER"/"PETSHOP"/etc.), derived from sales
    // history. The stock CSV itself has no category column, so this is
    // fetched once separately and cross-referenced when filtering the table.
    itemGroupMap: {}
  };

  // DOM Elements
  const statusMessage = document.getElementById('status-message');
  const statusText = document.getElementById('status-text');
  
  const statMerks = document.getElementById('stat-merks');
  const statItems = document.getElementById('stat-items');
  const statOutlets = document.getElementById('stat-outlets');
  const statStock = document.getElementById('stat-stock');
  
  const dateSelector = document.getElementById('date-selector');
  const btnDeleteDate = document.getElementById('btn-delete-date');
  const merkSelector = document.getElementById('merk-selector');
  const searchInput = document.getElementById('search-input');
  
  const tableHeaders = document.getElementById('table-headers');
  const tableBody = document.getElementById('stock-table-body');
  
  const btnResetOrder = document.getElementById('btn-reset-order');
  const btnExportCsv = document.getElementById('btn-export-csv');
  const btnExportXlsx = document.getElementById('btn-export-xlsx');
  const btnFullscreen = document.getElementById('btn-fullscreen');

  // Initialize UI components
  init();

  function init() {
    setupSidebar();
    setupTheme();
    setupFilters();
    setupActions();
    setupDatabaseModal();
    setupTabs();
    setupRebalanceControls();
    setupCoverageControls();
    setupPOControls();
    setupStockoutControls();
    setupABCControls();
    setupDeadstockControls();
    setupOutletPerformanceControls();
    setupVendorAnalysisControls();
    setupTrendAnalysisControls();
    setupImportCenter();
    setupMTExpiryControls();
    setupBranchHoldersModalControls();

    // Check backend API and database first, fallback to static CSV
    checkBackendAndLoad();
    loadItemGroupMap();
    loadSiteLabel();
    loadMTExpiryAlert(true);
  }

  // Bandung and Cimahi run the exact same code as two separate deployments
  // (see docker-compose.yml) — the only thing that tells them apart in the
  // UI is a SITE_NAME env var each instance sets, surfaced here so the
  // sidebar and browser tab make it obvious which one you're looking at.
  async function loadSiteLabel() {
    try {
      const res = await fetch('/api/config');
      const json = await res.json();
      if (json.success && json.siteName) {
        const brandTitle = document.getElementById('brand-title');
        if (brandTitle) brandTitle.textContent = json.siteName.toUpperCase();
        document.title = `Voucher Analytics - ${json.siteName}`;
      }
    } catch (e) {
      console.warn('Gagal memuat label wilayah:', e.message);
    }
  }

  // Fetches the item_code -> item_group (category) map derived from sales
  // history, used to filter/label the Matriks Stok Cabang table by category
  // even though the stock CSV itself carries no category column.
  async function loadItemGroupMap() {
    try {
      const res = await fetch('/api/analytics/item-groups');
      const json = await res.json();
      if (json.success) {
        appState.itemGroupMap = json.itemGroupMap || {};
        populateCategoryFilter('stock-category-filter', json.availableItemGroups || []);
      }
    } catch (e) {
      console.warn('Gagal memuat pemetaan kategori item (mode lokal/offline?)', e);
    }
  }

  // 1. Check Backend API and Load Dates History
  async function checkBackendAndLoad() {
    try {
      showStatus("Menghubungkan ke database riwayat...", "info");
      const res = await fetch('/api/dates');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();

      if (data && data.success && Array.isArray(data.dates) && data.dates.length > 0) {
        appState.isBackendAvailable = true;
        appState.datesList = data.dates;
        populateDateSelector(data.dates);
        // Automatically load the latest date
        const latestDate = data.dates[0].report_date;
        await loadStockByDate(latestDate);
        return;
      } else if (data && data.success) {
        // Connected to backend, but database is empty
        appState.isBackendAvailable = true;
        dateSelector.innerHTML = '<option value="">(Database masih kosong)</option>';
        fetchDefaultCSV();
        return;
      }
      throw new Error("Respon server tidak valid");
    } catch (err) {
      console.log('Backend server offline. Berjalan dalam mode lokal:', err.message);
      appState.isBackendAvailable = false;
      if (dateSelector) {
        dateSelector.innerHTML = '<option value="">Mode Lokal (Offline)</option>';
        dateSelector.disabled = true;
      }
      if (btnDeleteDate) btnDeleteDate.style.display = 'none';
      fetchDefaultCSV();
    }
  }

  function populateDateSelector(dates) {
    if (!dateSelector) return;
    dateSelector.innerHTML = '';
    dateSelector.disabled = false;
    dates.forEach(d => {
      const opt = document.createElement('option');
      opt.value = d.report_date;
      const formattedDate = formatDateDisplay(d.report_date);
      const totalFmt = (d.total_stock || 0).toLocaleString('id-ID');
      opt.textContent = `${formattedDate} (${totalFmt} PCS - ${d.filename || 'Laporan'})`;
      dateSelector.appendChild(opt);
    });
  }

  function formatDateDisplay(ymd) {
    if (!ymd || typeof ymd !== 'string') return ymd;
    const parts = ymd.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return ymd;
  }

  // ============================================================
  // LAZY-LOAD HEAVY LIBRARIES
  // SheetJS (xlsx) is ~900KB — instead of a blocking <script> tag paid by
  // every visit, it's only fetched the first time a user actually clicks an
  // "Ekspor .../XLSX" button. Subsequent clicks reuse the already-loaded lib.
  // ============================================================
  const _scriptPromises = {};
  function loadScriptOnce(url) {
    if (!_scriptPromises[url]) {
      _scriptPromises[url] = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = url;
        s.async = true;
        s.onload = resolve;
        s.onerror = () => { delete _scriptPromises[url]; reject(new Error('Gagal memuat skrip: ' + url)); };
        document.head.appendChild(s);
      });
    }
    return _scriptPromises[url];
  }

  const XLSX_CDN_URL = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
  async function ensureXLSX() {
    if (typeof XLSX === 'undefined') {
      await loadScriptOnce(XLSX_CDN_URL);
    }
  }

  // Shared by every tab's "Kategori" filter (Item Group: VOUCHER/PETSHOP/ACC
  // CAMPURAN/etc.) — populates a <select> from the backend's availableItemGroups
  // list, preserving whatever the user already had selected.
  function populateCategoryFilter(selectId, availableItemGroups) {
    const filter = document.getElementById(selectId);
    if (!filter) return;
    const currentVal = filter.value;
    const groups = availableItemGroups || [];

    filter.innerHTML = '<option value="ALL">-- Semua Kategori --</option>';
    groups.forEach(g => {
      const opt = document.createElement('option');
      opt.value = g;
      opt.textContent = g;
      filter.appendChild(opt);
    });
    if (groups.includes(currentVal)) filter.value = currentVal;
  }

  // ============================================================
  // GENERIC COLUMN SORT (click a table header to sort by that column)
  // Shared by every analytics table: each render*Table() function sorts its
  // filtered array with applyColumnSort() right before building row HTML,
  // and each setup*Controls() wires the header clicks once with
  // initSortableTable() (headers are static HTML, so this only runs once
  // per tab — except the virtualized main stock table, whose headers are
  // rebuilt on every render, so it re-wires itself each time instead).
  // ============================================================
  function applyColumnSort(rows, tableBodyId, accessor) {
    const state = columnSortState[tableBodyId];
    if (!state || !state.key) return rows;
    const dir = state.dir === 'desc' ? -1 : 1;
    const getValue = accessor || ((row, key) => row[key]);
    return [...rows].sort((a, b) => {
      let va = getValue(a, state.key);
      let vb = getValue(b, state.key);
      if (va === null || va === undefined) va = typeof vb === 'number' ? -Infinity : '';
      if (vb === null || vb === undefined) vb = typeof va === 'number' ? -Infinity : '';
      if (typeof va === 'string') va = va.toLowerCase();
      if (typeof vb === 'string') vb = vb.toLowerCase();
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  }

  function initSortableTable(tableBodyId, onSortChange) {
    const tbody = document.getElementById(tableBodyId);
    const table = tbody ? tbody.closest('table') : null;
    const headers = table ? Array.from(table.querySelectorAll('thead th[data-sort-key]')) : [];
    if (headers.length === 0) return;

    if (!columnSortState[tableBodyId]) columnSortState[tableBodyId] = { key: null, dir: 'asc' };
    const state = columnSortState[tableBodyId];

    headers.forEach(th => {
      th.classList.add('sortable-col');
      th.classList.remove('sort-asc', 'sort-desc');
      if (state.key === th.dataset.sortKey) th.classList.add(state.dir === 'asc' ? 'sort-asc' : 'sort-desc');

      th.addEventListener('click', () => {
        const key = th.dataset.sortKey;
        if (state.key === key) {
          state.dir = state.dir === 'asc' ? 'desc' : 'asc';
        } else {
          state.key = key;
          state.dir = 'asc';
        }
        headers.forEach(h => h.classList.remove('sort-asc', 'sort-desc'));
        th.classList.add(state.dir === 'asc' ? 'sort-asc' : 'sort-desc');
        onSortChange();
      });
    });
  }

  // ============================================================
  // GENERIC VIRTUAL SCROLL for large non-virtualized analytics tables
  // (Ketahanan Stok, Riwayat Stockout, ABC & Aging can each reach 1000+
  // filtered rows). Same windowed-render technique as the main stock matrix
  // (see VT_ROW_HEIGHT/renderVisibleRows above), generalized to any table
  // whose rows share one fixed height, so only ~20-40 <tr> ever exist in the
  // DOM regardless of how many rows are filtered in.
  // ============================================================
  const ANALYTICS_VT_ROW_HEIGHT = 56; // tallest row here (Ketahanan Stok, up to 2 badge lines) plus padding
  const analyticsVirtualItems = {}; // tableBodyId -> current filtered+sorted array

  function renderVirtualRows(tableBodyId, colCount, rowHtmlFn, resetScroll) {
    const tbody = document.getElementById(tableBodyId);
    const wrapper = tbody ? (tbody.closest('.data-table-container') || tbody.closest('.table-wrapper')) : null;
    if (!tbody || !wrapper) return;

    const items = analyticsVirtualItems[tableBodyId] || [];
    if (resetScroll) wrapper.scrollTop = 0;

    const table = tbody.closest('table');
    const thead = table ? table.querySelector('thead') : null;
    const theadHeight = thead ? thead.offsetHeight : 0;
    const scrollTop = Math.max(0, wrapper.scrollTop - theadHeight);
    const viewportHeight = wrapper.clientHeight || 600;

    const total = items.length;
    const startIndex = Math.max(0, Math.floor(scrollTop / ANALYTICS_VT_ROW_HEIGHT) - VT_BUFFER_ROWS);
    const visibleCount = Math.ceil(viewportHeight / ANALYTICS_VT_ROW_HEIGHT) + VT_BUFFER_ROWS * 2;
    const endIndex = Math.min(total, startIndex + visibleCount);

    const topSpacer = startIndex * ANALYTICS_VT_ROW_HEIGHT;
    const bottomSpacer = Math.max(0, (total - endIndex) * ANALYTICS_VT_ROW_HEIGHT);

    let html = '';
    if (topSpacer > 0) html += `<tr class="v-spacer-row"><td colspan="${colCount}" style="height:${topSpacer}px; padding:0; border:none; background:transparent;"></td></tr>`;
    for (let i = startIndex; i < endIndex; i++) html += rowHtmlFn(items[i], i);
    if (bottomSpacer > 0) html += `<tr class="v-spacer-row"><td colspan="${colCount}" style="height:${bottomSpacer}px; padding:0; border:none; background:transparent;"></td></tr>`;

    tbody.innerHTML = html;
    if (window.lucide) lucide.createIcons();
  }

  // Stores the current filtered+sorted array for a table and (re)renders its
  // visible window. Call this from render*Table() every time filters/sort
  // change instead of building the full rowsHtml string.
  function setVirtualItemsAndRender(tableBodyId, items, colCount, rowHtmlFn) {
    analyticsVirtualItems[tableBodyId] = items;
    renderVirtualRows(tableBodyId, colCount, rowHtmlFn, true);
  }

  // Wires the scroll listener once (call from setup*Controls()); the thead
  // is static HTML so, unlike the main table, this never needs re-wiring.
  function setupVirtualScroll(tableBodyId, colCount, rowHtmlFn) {
    const tbody = document.getElementById(tableBodyId);
    const wrapper = tbody ? (tbody.closest('.data-table-container') || tbody.closest('.table-wrapper')) : null;
    if (!wrapper || wrapper._analyticsVtHandler) return;

    let ticking = false;
    const handler = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        renderVirtualRows(tableBodyId, colCount, rowHtmlFn, false);
        ticking = false;
      });
    };
    wrapper._analyticsVtHandler = handler;
    wrapper.addEventListener('scroll', handler, { passive: true });
  }

  async function loadStockByDate(reportDate) {
    try {
      showStatus(`Memuat data tanggal ${formatDateDisplay(reportDate)}...`, 'info');
      const res = await fetch(`/api/stock?date=${encodeURIComponent(reportDate)}`);
      if (!res.ok) throw new Error('Gagal mengambil data dari server');
      const json = await res.json();
      if (!json.success || !json.report) throw new Error(json.message || 'Data tidak ditemukan');

      appState.currentDate = reportDate;
      appState.parsedData = json.report.data;
      if (dateSelector) dateSelector.value = reportDate;
      if (btnDeleteDate) btnDeleteDate.style.display = 'inline-flex';

      showStatus(`Menampilkan data tanggal ${formatDateDisplay(reportDate)} (${(json.report.total_stock || 0).toLocaleString('id-ID')} PCS) dari Database.`, 'info');

      renderOverview();
      renderMerkSelector();

      // Select 'ALL' by default
      merkSelector.value = 'ALL';
      appState.activeMerk = 'ALL';
      onMerkChanged();

      lucide.createIcons();
    } catch (err) {
      console.error(err);
      showStatus(`Error memuat data tanggal ${reportDate}: ${err.message}`, 'warning');
    }
  }

  // 2. Fetch Default CSV from relative path (Fallback)
  function fetchDefaultCSV() {
    showStatus("Memuat data default...", "info");
    fetch('1308 vcr_new.csv')
      .then(response => {
        if (!response.ok) return fetch('1308 vcr.csv');
        return response;
      })
      .then(response => {
        if (!response.ok) {
          throw new Error("File default tidak ditemukan. Silakan unggah secara manual.");
        }
        const loadedFile = response.url.includes('1308_new') || response.url.includes('1308%20vcr_new') ? '1308 vcr_new.csv' : '1308 vcr.csv';
        return response.text().then(text => ({ text, loadedFile }));
      })
      .then(({ text, loadedFile }) => {
        processCSVContent(text, loadedFile);
      })
      .catch(err => {
        console.warn(err.message);
        showStatus(err.message, "warning");
      });
  }

  function showStatus(msg, type) {
    statusMessage.style.display = 'flex';
    statusMessage.className = `status-msg ${type}`;
    statusText.textContent = msg;
  }

  // 3. Process CSV text content
  function processCSVContent(csvText, sourceName) {
    try {
      const parsed = StockDataParser.parse(csvText);
      
      // Verify parsed output is valid
      const merkKeys = Object.keys(parsed.merks);
      if (merkKeys.length === 0) {
        throw new Error("Format CSV tidak didukung atau data kosong.");
      }

      appState.parsedData = parsed;
      showStatus(`Berhasil memuat ${merkKeys.length} merk dari "${sourceName}"!`, 'info');
      
      // Render components
      renderOverview();
      renderMerkSelector();
      
      // Select 'ALL' by default
      merkSelector.value = 'ALL';
      appState.activeMerk = 'ALL';
      onMerkChanged();

      // Re-initialize icons
      lucide.createIcons();

    } catch (err) {
      console.error(err);
      showStatus(`Error parsing CSV: ${err.message}`, 'warning');
    }
  }

  // 4. Update Overview KPI Cards
  function renderOverview() {
    const overview = StockAnalytics.getOverview(appState.parsedData);
    
    statMerks.textContent = overview.global.totalMerks;
    statItems.textContent = overview.global.totalItems;
    statOutlets.textContent = overview.global.totalOutlets;
    statStock.textContent = overview.global.totalStock.toLocaleString('id-ID');
  }

  // 5. Populate Merk Dropdown
  function renderMerkSelector() {
    // Clear previous options except placeholder
    merkSelector.innerHTML = '<option value="ALL">-- Tampilkan Semua Merk --</option>';
    
    Object.keys(appState.parsedData.merks).forEach(merk => {
      const option = document.createElement('option');
      option.value = merk;
      option.textContent = merk;
      merkSelector.appendChild(option);
    });
  }

  // 6. Setup filters (Selectors & Search)
  function setupFilters() {
    if (dateSelector) {
      dateSelector.addEventListener('change', (e) => {
        const selectedDate = e.target.value;
        if (selectedDate && appState.isBackendAvailable) {
          loadStockByDate(selectedDate);
        }
      });
    }

    merkSelector.addEventListener('change', (e) => {
      appState.activeMerk = e.target.value;
      onMerkChanged();
    });

    searchInput.addEventListener('input', (e) => {
      appState.searchQuery = e.target.value.toLowerCase().trim();
      applyTableAndChartFilters();
    });

    const categoryFilter = document.getElementById('stock-category-filter');
    if (categoryFilter) {
      categoryFilter.addEventListener('change', applyTableAndChartFilters);
    }
  }

  // Re-renders both the table (via filterTableRows) and the two charts above
  // it so Kategori/search stay in sync everywhere — previously only the
  // table respected these filters while the charts kept showing the whole
  // active merk's data regardless of category or search text.
  function applyTableAndChartFilters() {
    filterTableRows();
    const merkData = getActiveMerkData();
    if (!merkData) return;
    const outlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);
    renderCharts(getFilteredMerkDataForCharts(merkData), outlets);
  }

  // Applies the same Kategori + search matching that filterTableRows() uses
  // for the table, but to a merkData-shaped object so renderCharts() (which
  // reads merkData.items directly) shows a consistent picture.
  function getFilteredMerkDataForCharts(merkData) {
    const q = appState.searchQuery;
    const categoryFilter = document.getElementById('stock-category-filter')?.value || 'ALL';
    if (categoryFilter === 'ALL' && !q) return merkData;

    const items = {};
    Object.entries(merkData.items).forEach(([code, item]) => {
      if (categoryFilter !== 'ALL' && (appState.itemGroupMap[code] || 'LAINNYA') !== categoryFilter) return;
      if (q && !code.toLowerCase().includes(q) && !item.name.toLowerCase().includes(q)) return;
      items[code] = item;
    });
    return { ...merkData, items };
  }

  function onMerkChanged() {
    if (!appState.activeMerk) {
      clearUI();
      return;
    }
    renderTableAndCharts();
  }

  // Resolves the currently active merk's item/outlet data (merged across all
  // merks when "ALL" is selected). Shared by renderTable() and renderCharts()
  // so the merge + outlet sort only run once per render instead of twice.
  function getActiveMerkData() {
    if (!appState.parsedData) return null; // merk-selector can fire (e.g. browser form-state restore on reload) before initial data has loaded
    if (appState.activeMerk === 'ALL') {
      const merkData = {
        name: 'SEMUA MERK',
        items: {},
        outlets: appState.parsedData.allOutlets
      };
      Object.values(appState.parsedData.merks).forEach(merkObj => {
        Object.assign(merkData.items, merkObj.items);
      });
      return merkData;
    }
    return appState.parsedData.merks[appState.activeMerk];
  }

  function renderTableAndCharts() {
    const merkData = getActiveMerkData();
    if (!merkData) return;
    const outlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);
    renderTable(merkData, outlets);
    renderCharts(getFilteredMerkDataForCharts(merkData), outlets);
  }

  function clearUI() {
    tableHeaders.innerHTML = '<th>Barang / Item</th><th>TOTAL (PCS)</th>';
    tableBody.innerHTML = `
      <tr>
        <td colspan="2" style="text-align: center; padding: 40px; color: var(--text-muted);">
          Silakan pilih merk atau upload file CSV untuk memuat data tabel.
        </td>
      </tr>
    `;
    if (appState.itemChart) appState.itemChart.destroy();
    if (appState.outletChart) appState.outletChart.destroy();
    virtualTable = { items: [], filteredItems: [], outlets: [], outletTotals: [], grandTotal: 0 };
  }

  // 7. Render Stock Table with columns = Outlets, rows = Items
  // Only the rows currently scrolled into view are ever put in the DOM (see
  // renderVisibleRows below) — with "Semua Merk" selected there can be
  // ~1450 items x 43 outlets (~60k cells), which is what made opening data feel
  // laggy when the whole table was built and inserted into the DOM at once.
  function renderTable(merkData, outlets) {
    if (!merkData) {
      merkData = getActiveMerkData();
      if (!merkData) return;
    }
    if (!outlets) {
      outlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);
    }

    const items = Object.values(merkData.items);

    // Render Table Headers (Columns = Outlets)
    // "Barang / Item" and "TOTAL (PCS)" are click-to-sort (data-sort-key); the
    // per-outlet columns stay drag-only (see OutletSorter below) since a click
    // handler on the same cell used for drag-and-drop would fight the drag
    // gesture.
    let headerHtml = `<th class="non-draggable sortable-col" data-sort-key="name">Barang / Item</th>`;

    outlets.forEach(outlet => {
      headerHtml += `
        <th data-outlet="${escapeHtml(outlet)}" style="cursor: grab; min-width: 42px; max-width: 55px; width: 48px; text-align: center;">
          <div style="display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px;">
            <div class="drag-handle" style="opacity: 0.4; padding: 1px;">
              <i data-lucide="grip-horizontal" style="width: 10px; height: 10px;"></i>
            </div>
            <div style="font-size: 9px; font-weight: 700; text-align: center; line-height: 1.15; white-space: normal; word-break: break-word; max-width: 44px;">${escapeHtml(outlet)}</div>
          </div>
        </th>
      `;
    });
    headerHtml += `<th class="non-draggable sortable-col" style="text-align: center;" data-sort-key="total">TOTAL (PCS)</th>`;
    tableHeaders.innerHTML = headerHtml;
    initSortableTable('stock-table-body', filterTableRows);

    // Outlet/grand totals only need one numeric pass over the full item list
    // (cheap — no HTML string building) and stay fixed regardless of scroll
    // position or the active search filter, matching the previous behavior.
    const outletTotals = new Array(outlets.length).fill(0);
    let grandTotal = 0;
    items.forEach(item => {
      for (let o = 0; o < outlets.length; o++) {
        const stock = item.stocks[outlets[o]] || 0;
        outletTotals[o] += stock;
        grandTotal += stock;
      }
    });

    virtualTable.items = items;
    virtualTable.outlets = outlets;
    virtualTable.outletTotals = outletTotals;
    virtualTable.grandTotal = grandTotal;

    // Setup drag-and-drop on the header row <tr> element
    if (appState.sorterInstance) {
      appState.sorterInstance.destroy();
    }

    appState.sorterInstance = new OutletSorter(tableHeaders, appState.activeMerk, (newOrder) => {
      // Callback triggered when user finishes dragging columns
      console.log('Outlet order updated:', newOrder);
      // Rerender table so that body cells are correctly aligned with headers
      renderTableAndCharts();
    });

    filterTableRows(); // (re)computes the filtered item list and renders the visible window
    setupVirtualScrollListener();
  }

  // Builds one item row's HTML (extracted so renderVisibleRows can call it per visible item only)
  function buildItemRowHtml(item, outlets) {
    let itemTotal = 0;
    let cellsHtml = '';

    for (let o = 0; o < outlets.length; o++) {
      const stock = item.stocks[outlets[o]] || 0;
      itemTotal += stock;

      let heatClass = 'stock-zero';
      if (stock > 0 && stock <= 3) {
        heatClass = 'stock-low';
      } else if (stock > 3 && stock <= 15) {
        heatClass = 'stock-medium';
      } else if (stock > 15) {
        heatClass = 'stock-high';
      }

      cellsHtml += `
        <td class="stock-cell ${heatClass}">
          ${stock > 0 ? stock : '-'}
        </td>
      `;
    }

    const itemGroup = appState.itemGroupMap[item.code];

    return `
      <tr data-item-code="${escapeHtml(item.code)}" data-item-name="${escapeHtml(item.name.toLowerCase())}">
        <td>
          <div style="font-weight: 600; color: var(--text-primary); white-space: normal; min-width: 220px;">${escapeHtml(item.name)}</div>
          <div style="font-size: 11px; color: var(--text-muted);">${escapeHtml(item.code)}${itemGroup ? ` &bull; ${escapeHtml(itemGroup)}` : ''}</div>
        </td>
        ${cellsHtml}
        <td class="outlet-total" style="font-weight: 700; color: var(--accent-cyan); text-align: center;">${itemTotal}</td>
      </tr>
    `;
  }

  // Renders only the rows scrolled into view (plus a small buffer), using two
  // spacer <tr> elements to keep the scrollbar height and column widths correct.
  function renderVisibleRows(resetScroll) {
    const wrapper = tableBody.closest('.table-wrapper');
    if (!wrapper) return;

    if (resetScroll) wrapper.scrollTop = 0;

    const items = virtualTable.filteredItems;
    const outlets = virtualTable.outlets;
    const total = items.length;
    const colCount = outlets.length + 2;

    const thead = tableHeaders.closest('thead');
    const theadHeight = thead ? thead.offsetHeight : 0;
    const scrollTop = Math.max(0, wrapper.scrollTop - theadHeight);
    const viewportHeight = wrapper.clientHeight || 600;

    let startIndex = Math.max(0, Math.floor(scrollTop / VT_ROW_HEIGHT) - VT_BUFFER_ROWS);
    const visibleCount = Math.ceil(viewportHeight / VT_ROW_HEIGHT) + VT_BUFFER_ROWS * 2;
    const endIndex = Math.min(total, startIndex + visibleCount);

    const topSpacerHeight = startIndex * VT_ROW_HEIGHT;
    const bottomSpacerHeight = Math.max(0, (total - endIndex) * VT_ROW_HEIGHT);

    let tbodyHtml = '';
    if (topSpacerHeight > 0) {
      tbodyHtml += `<tr class="v-spacer-row"><td colspan="${colCount}" style="height:${topSpacerHeight}px; padding:0; border:none; background:transparent;"></td></tr>`;
    }

    for (let i = startIndex; i < endIndex; i++) {
      tbodyHtml += buildItemRowHtml(items[i], outlets);
    }

    if (bottomSpacerHeight > 0) {
      tbodyHtml += `<tr class="v-spacer-row"><td colspan="${colCount}" style="height:${bottomSpacerHeight}px; padding:0; border:none; background:transparent;"></td></tr>`;
    }

    // TOTAL summary row: always shown, computed once in renderTable() over the
    // full (unfiltered) item list — matches the previous non-virtualized behavior.
    let totalCellsHtml = '';
    virtualTable.outletTotals.forEach(outletTotal => {
      totalCellsHtml += `<td style="font-weight: 800; color: var(--accent-indigo); text-align: center;">${outletTotal}</td>`;
    });
    tbodyHtml += `
      <tr style="background: rgba(99, 102, 241, 0.05); border-top: 2px solid var(--panel-border);">
        <td>
          <div style="font-weight: 800; color: var(--text-primary); text-transform: uppercase;">TOTAL</div>
        </td>
        ${totalCellsHtml}
        <td style="font-weight: 800; color: var(--accent-cyan); text-align: center;">${virtualTable.grandTotal}</td>
      </tr>
    `;

    tableBody.innerHTML = tbodyHtml;
    lucide.createIcons();
  }

  // Attaches (once) the scroll listener that drives the windowed re-render above.
  function setupVirtualScrollListener() {
    const wrapper = tableBody.closest('.table-wrapper');
    if (!wrapper) return;

    if (wrapper._vtScrollHandler) {
      wrapper.removeEventListener('scroll', wrapper._vtScrollHandler);
    }

    let ticking = false;
    const handler = () => {
      if (ticking) return;
      ticking = true;
      requestAnimationFrame(() => {
        renderVisibleRows(false);
        ticking = false;
      });
    };
    wrapper._vtScrollHandler = handler;
    wrapper.addEventListener('scroll', handler, { passive: true });
  }

  // 8. Filter Table Rows based on Search
  // Filters the in-memory item list (rather than toggling DOM visibility, which
  // doesn't work once rows outside the viewport are no longer in the DOM) and
  // re-renders just the visible window against the filtered list.
  function filterTableRows() {
    const q = appState.searchQuery;
    const categoryFilter = document.getElementById('stock-category-filter')?.value || 'ALL';

    let filtered = virtualTable.items.filter(item => {
      if (categoryFilter !== 'ALL' && (appState.itemGroupMap[item.code] || 'LAINNYA') !== categoryFilter) return false;
      if (q && !item.code.toLowerCase().includes(q) && !item.name.toLowerCase().includes(q)) return false;
      return true;
    });

    filtered = applyColumnSort(filtered, 'stock-table-body', (item, key) => {
      if (key === 'total') {
        const outlets = virtualTable.outlets || [];
        let total = 0;
        for (let i = 0; i < outlets.length; i++) total += item.stocks[outlets[i]] || 0;
        return total;
      }
      return item[key];
    });

    virtualTable.filteredItems = filtered;
    renderVisibleRows(true);
  }

  // 9. Render Chart.js Visualizations
  function renderCharts(merkData, sortedOutlets) {
    if (!merkData) {
      merkData = getActiveMerkData();
      if (!merkData) return;
    }
    if (!sortedOutlets) {
      sortedOutlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);
    }

    // Destory existing charts
    if (appState.itemChart) appState.itemChart.destroy();
    if (appState.outletChart) appState.outletChart.destroy();

    // Gather statistics
    const itemsData = StockAnalytics.getItemStatistics(merkData);

    const outletsStats = sortedOutlets.map(outlet => {
      let total = 0;
      Object.values(merkData.items).forEach(item => {
        total += item.stocks[outlet] || 0;
      });
      return { name: outlet, total: total };
    }).filter(o => o.total > 0); // Only show outlets with stock

    // Read theme variables
    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.05)' : 'rgba(255, 255, 255, 0.04)';
    const tickColor = isLight ? '#475569' : '#9ca3af';
    const tooltipBg = isLight ? 'rgba(255, 255, 255, 0.98)' : 'rgba(17, 25, 40, 0.95)';
    const tooltipBorder = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(6, 182, 212, 0.2)';
    const tooltipTextPrimary = isLight ? '#0f172a' : '#f3f4f6';
    const tooltipTextSecondary = isLight ? '#475569' : '#9ca3af';

    // --- Chart 1: Item Stock Chart (Bar Chart) ---
    const ctxItem = document.getElementById('itemChart').getContext('2d');
    
    // Select top 15 items for readability
    const topItems = itemsData.allItems.slice(0, 15);

    appState.itemChart = new Chart(ctxItem, {
      type: 'bar',
      data: {
        labels: topItems.map(item => item.name.length > 20 ? item.name.substring(0, 20) + '...' : item.name),
        datasets: [{
          label: 'Total Stock (PCS)',
          data: topItems.map(item => item.totalStock),
          backgroundColor: 'rgba(6, 182, 212, 0.4)',
          borderColor: '#06b6d4',
          borderWidth: 1.5,
          borderRadius: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            titleColor: tooltipTextPrimary,
            bodyColor: tooltipTextSecondary
          }
        },
        scales: {
          x: {
            grid: { color: gridColor },
            ticks: { color: tickColor, font: { size: 10 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: { color: tickColor }
          }
        }
      }
    });

    // --- Chart 2: Outlet Contribution (Doughnut Chart) ---
    const ctxOutlet = document.getElementById('outletChart').getContext('2d');
    
    // Select top 8 outlets, bundle rest into "Others"
    let chartOutlets = [...outletsStats];
    if (chartOutlets.length > 8) {
      const top8 = chartOutlets.slice(0, 8);
      const othersSum = chartOutlets.slice(8).reduce((sum, curr) => sum + curr.total, 0);
      chartOutlets = [...top8, { name: 'Lainnya', total: othersSum }];
    }

    const neonColors = [
      '#06b6d4', '#3b82f6', '#6366f1', '#a855f7', 
      '#ec4899', '#f43f5e', '#10b981', '#f59e0b', '#6b7280'
    ];

    appState.outletChart = new Chart(ctxOutlet, {
      type: 'doughnut',
      data: {
        labels: chartOutlets.map(o => o.name),
        datasets: [{
          data: chartOutlets.map(o => o.total),
          backgroundColor: neonColors.slice(0, chartOutlets.length).map(c => c + '33'), // 20% opacity
          borderColor: neonColors.slice(0, chartOutlets.length),
          borderWidth: 1.5,
          hoverOffset: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'right',
            labels: { color: tickColor, boxWidth: 12, font: { size: 10 } }
          },
          tooltip: {
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            titleColor: tooltipTextPrimary,
            bodyColor: tooltipTextSecondary
          }
        }
      }
    });
  }

  // 10. Setup custom buttons actions (Reset, Export)
  function setupActions() {
    // Reset order
    btnResetOrder.addEventListener('click', () => {
      if (!appState.activeMerk) return;
      
      const label = appState.activeMerk === 'ALL' ? 'semua merk' : `merk "${appState.activeMerk}"`;
      const confirmReset = confirm(`Apakah Anda yakin ingin menyetel ulang urutan outlet untuk ${label}?`);
      if (confirmReset) {
        OutletSorter.resetSavedOrder(appState.activeMerk);
        renderTableAndCharts();
        showStatus('Urutan outlet berhasil dikembalikan ke default.', 'info');
      }
    });

    // Export Table Layout back to CSV format
    btnExportCsv.addEventListener('click', () => {
      if (!appState.parsedData || !appState.activeMerk) {
        alert('Tidak ada data yang dapat diekspor. Pilih merk terlebih dahulu.');
        return;
      }

      // Matches whatever's currently on screen — reuses the same Kategori +
      // search filtering as the table and charts, instead of re-deriving an
      // unfiltered item list from scratch (that previously made the export
      // always include every item regardless of active filters).
      const merkData = getFilteredMerkDataForCharts(getActiveMerkData());
      const items = Object.values(merkData.items);
      const outlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);
      
      // Build Transposed CSV content
      let csvContent = `Kode Item,Nama Item,`;
      
      // Headers (Outlets)
      outlets.forEach(outlet => {
        csvContent += `"${outlet}",`;
      });
      csvContent += `TOTAL\n`;

      // Rows (Items)
      items.forEach(item => {
        csvContent += `"${item.code}","${item.name}",`;
        let total = 0;
        outlets.forEach(outlet => {
          const stock = item.stocks[outlet] || 0;
          total += stock;
          csvContent += `"${stock} PCS",`;
        });
        csvContent += `"${total} PCS"\n`;
      });

      // Add TOTAL summary row
      csvContent += `"TOTAL","TOTAL",`;
      let grandTotal = 0;
      outlets.forEach(outlet => {
        let outletTotal = 0;
        items.forEach(item => {
          outletTotal += item.stocks[outlet] || 0;
        });
        grandTotal += outletTotal;
        csvContent += `"${outletTotal} PCS",`;
      });
      csvContent += `"${grandTotal} PCS"\n`;

      // Download Trigger
      const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
      const link = document.createElement('a');
      const url = URL.createObjectURL(blob);
      link.setAttribute('href', url);
      link.setAttribute('download', `Analisa_Stok_${appState.activeMerk.replace(/\s+/g, '_')}.csv`);
      link.style.visibility = 'hidden';
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    });

    // Export Table Layout to Excel format using SheetJS (XLSX)
    btnExportXlsx.addEventListener('click', async () => {
      if (!appState.parsedData || !appState.activeMerk) {
        alert('Tidak ada data yang dapat diekspor. Pilih merk terlebih dahulu.');
        return;
      }

      try {
        await ensureXLSX();
      } catch (e) {
        alert('Pustaka ekspor Excel gagal dimuat. Harap periksa koneksi internet Anda.');
        return;
      }

      const merkData = getFilteredMerkDataForCharts(getActiveMerkData());
      const items = Object.values(merkData.items);
      const outlets = OutletSorter.sortOutlets(merkData.outlets, appState.activeMerk);

      // Create Array of Arrays for SheetJS
      const headerRow = ['Kode Item', 'Nama Item', ...outlets, 'TOTAL'];
      const dataRows = [];

      // Add data rows (convert numbers to float/int so formula functions correctly)
      items.forEach(item => {
        const row = [item.code, item.name];
        let total = 0;
        outlets.forEach(outlet => {
          const stock = item.stocks[outlet] || 0;
          total += stock;
          row.push(stock);
        });
        row.push(total);
        dataRows.push(row);
      });

      // Add TOTAL summary row
      const totalRow = ['TOTAL', 'TOTAL'];
      let grandTotal = 0;
      outlets.forEach(outlet => {
        let outletTotal = 0;
        items.forEach(item => {
          outletTotal += item.stocks[outlet] || 0;
        });
        grandTotal += outletTotal;
        totalRow.push(outletTotal);
      });
      totalRow.push(grandTotal);
      dataRows.push(totalRow);

      const aoaData = [headerRow, ...dataRows];

      // Convert to SheetJS Worksheet
      const worksheet = XLSX.utils.aoa_to_sheet(aoaData);

      // Auto-fit columns based on text length
      const colWidths = headerRow.map((colName, colIdx) => {
        let maxLen = colName.toString().length;
        aoaData.forEach(row => {
          const val = row[colIdx];
          if (val !== undefined && val !== null) {
            const strLen = val.toString().length;
            if (strLen > maxLen) {
              maxLen = strLen;
            }
          }
        });
        // Limit max width to 45 characters, minimum 8 characters
        return { wch: Math.min(Math.max(maxLen + 2, 8), 45) };
      });
      worksheet['!cols'] = colWidths;

      // Set cell styles or formats if needed
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, 'Laporan Stok');

      // Save XLSX file
      const fileName = `Analisa_Stok_${appState.activeMerk.replace(/\s+/g, '_')}.xlsx`;
      XLSX.writeFile(workbook, fileName);
      showStatus(`Tabel berhasil diekspor ke "${fileName}"!`, 'info');
    });

    // Toggle Fullscreen Table Mode
    btnFullscreen.addEventListener('click', () => {
      const tableSection = document.querySelector('.table-section');
      const isFullscreen = tableSection.classList.toggle('fullscreen');
      if (isFullscreen) {
        btnFullscreen.innerHTML = '<i data-lucide="minimize-2" style="width: 14px; height: 14px; display: inline; vertical-align: middle;"></i> Exit Fullscreen';
      } else {
        btnFullscreen.innerHTML = '<i data-lucide="maximize-2" style="width: 14px; height: 14px; display: inline; vertical-align: middle;"></i> Fullscreen';
      }
      lucide.createIcons();
      // Wrapper height just changed — re-render the visible window immediately
      // instead of waiting for the next scroll event.
      if (virtualTable.outlets.length > 0) {
        setTimeout(() => renderVisibleRows(false), 0);
      }
    });

    // Delete Report Date from database
    if (btnDeleteDate) {
      btnDeleteDate.addEventListener('click', async () => {
        if (!appState.currentDate || !appState.isBackendAvailable) return;
        const confirmDelete = confirm(`Apakah Anda yakin ingin menghapus data laporan tanggal ${formatDateDisplay(appState.currentDate)} dari database?`);
        if (!confirmDelete) return;

        try {
          showStatus(`Menghapus data tanggal ${formatDateDisplay(appState.currentDate)}...`, 'info');
          const res = await fetch(`/api/report?date=${encodeURIComponent(appState.currentDate)}`, {
            method: 'DELETE'
          });
          const result = await res.json();
          if (!res.ok || !result.success) throw new Error(result.message || 'Gagal menghapus data');

          showStatus(result.message, 'info');
          // Reload dates
          await checkBackendAndLoad();
        } catch (err) {
          showStatus(`Gagal menghapus: ${err.message}`, 'warning');
        }
      });
    }
  }

  // 11. Toggle Light / Dark Theme
  function setupTheme() {
    const btnThemeToggle = document.getElementById('btn-theme-toggle');
    const themeIconLight = document.getElementById('theme-icon-light');
    const themeIconDark = document.getElementById('theme-icon-dark');
    const themeText = document.getElementById('theme-text');

    // Retrieve saved theme from localStorage, default is dark theme
    const savedTheme = localStorage.getItem('app-theme') || 'dark';
    setTheme(savedTheme);

    btnThemeToggle.addEventListener('click', () => {
      const currentTheme = document.documentElement.getAttribute('data-theme') || 'dark';
      const newTheme = currentTheme === 'dark' ? 'light' : 'dark';
      setTheme(newTheme);
    });

    function setTheme(theme) {
      if (theme === 'light') {
        document.documentElement.setAttribute('data-theme', 'light');
        themeIconLight.style.display = 'inline-block';
        themeIconDark.style.display = 'none';
        themeText.textContent = 'Mode Terang';
        localStorage.setItem('app-theme', 'light');
      } else {
        document.documentElement.removeAttribute('data-theme');
        themeIconLight.style.display = 'none';
        themeIconDark.style.display = 'inline-block';
        themeText.textContent = 'Mode Gelap';
        localStorage.setItem('app-theme', 'dark');
      }
      
      // Update Chart.js colors if charts are active
      if (appState.parsedData && appState.activeMerk) {
        const merkData = getActiveMerkData();
        if (merkData) renderCharts(getFilteredMerkDataForCharts(merkData));
      }
    }
  }

  // 12. Setup Database Management Page (Tab: Kelola Database)
  function setupDatabaseModal() {
    const btnClearDb = document.getElementById('btn-clear-db');
    const restoreFileInput = document.getElementById('restore-file-input');

    // Clear Database Handler
    if (btnClearDb) {
      btnClearDb.addEventListener('click', async () => {
        const confirmPrompt = prompt('PERINGATAN: Seluruh data laporan harian akan dihapus permanen!\n\nKetik kata "HAPUS" untuk mengonfirmasi:');
        if (confirmPrompt !== 'HAPUS') {
          if (confirmPrompt !== null) alert('Konfirmasi dibatalkan. Kata kunci tidak cocok.');
          return;
        }

        try {
          const res = await fetch('/api/database/clear', { method: 'POST' });
          const json = await res.json();
          if (json.success) {
            alert('Database berhasil dikosongkan!');
            loadDatabaseInfo();
            checkBackendAndLoad();
          } else {
            alert(json.message || 'Gagal mengosongkan database');
          }
        } catch (err) {
          alert('Error: ' + err.message);
        }
      });
    }

    // Restore Database Handler
    if (restoreFileInput) {
      restoreFileInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;

        if (!file.name.endsWith('.db')) {
          alert('Format file tidak didukung! Harap pilih file database SQLite dengan ekstensi .db');
          restoreFileInput.value = '';
          return;
        }

        const confirmRestore = confirm(`Apakah Anda yakin ingin memulihkan database dari "${file.name}"?\nData saat ini akan ditimpa dengan data cadangan ini.`);
        if (!confirmRestore) {
          restoreFileInput.value = '';
          return;
        }

        try {
          showStatus('Memulihkan database dari cadangan...', 'info');
          const buffer = await file.arrayBuffer();
          const res = await fetch('/api/database/restore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: buffer
          });
          const json = await res.json();
          if (res.ok && json.success) {
            alert('Database berhasil dipulihkan!');
            loadDatabaseInfo();
            checkBackendAndLoad();
          } else {
            alert(json.message || 'Gagal memulihkan database');
          }
        } catch (err) {
          alert('Gagal restore: ' + err.message);
        } finally {
          restoreFileInput.value = '';
        }
      });
    }

    // Settings Handler (Dead Stock Days & Sender Protection Configuration)
    const btnSaveSettings = document.getElementById('btn-save-settings');
    const inputDeadStockDays = document.getElementById('input-setting-deadstock-days');
    const inputMinKeepPcs = document.getElementById('input-setting-min-keep-pcs');
    const inputMaxTransferPct = document.getElementById('input-setting-max-transfer-pct');
    const inputMtWarningDays = document.getElementById('input-setting-mt-warning-days');
    const settingsFeedback = document.getElementById('settings-save-feedback');

    if (btnSaveSettings && inputDeadStockDays) {
      btnSaveSettings.addEventListener('click', async () => {
        const deadDays = parseInt(inputDeadStockDays.value, 10);
        const minKeepPcs = inputMinKeepPcs ? parseInt(inputMinKeepPcs.value, 10) : 5;
        const maxTransferPct = inputMaxTransferPct ? parseInt(inputMaxTransferPct.value, 10) : 50;
        const mtWarningDays = inputMtWarningDays ? parseInt(inputMtWarningDays.value, 10) : 60;

        if (isNaN(deadDays) || deadDays < 1 || deadDays > 365) {
          alert('Harap masukkan angka batas hari antara 1 sampai 365.');
          return;
        }
        if (isNaN(minKeepPcs) || minKeepPcs < 1 || minKeepPcs > 100) {
          alert('Stok minimal wajib tinggal di cabang asal harus antara 1 sampai 100 PCS.');
          return;
        }
        if (isNaN(maxTransferPct) || maxTransferPct < 10 || maxTransferPct > 90) {
          alert('Maksimal persentase stok cabang yang boleh ditarik harus antara 10% sampai 90%.');
          return;
        }

        btnSaveSettings.disabled = true;
        btnSaveSettings.innerHTML = '<i data-lucide="loader-2" class="spin"></i> Menyimpan...';
        if (window.lucide) lucide.createIcons();

        try {
          const res = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              deadStockDays: deadDays,
              minSenderKeepPcs: minKeepPcs,
              maxTransferPct,
              mtWarningDays
            })
          });
          const json = await res.json();
          if (res.ok && json.success) {
            if (settingsFeedback) {
              settingsFeedback.style.display = 'block';
              settingsFeedback.style.color = 'var(--status-success)';
              settingsFeedback.textContent = `✓ Tersimpan: Dead Stock ≥ ${deadDays} hr · Sisa minimal ≥ ${minKeepPcs} PCS · Maks tarik ${maxTransferPct}% · Pengingat MT ≤ ${mtWarningDays} hr.`;
              setTimeout(() => { settingsFeedback.style.display = 'none'; }, 5000);
            }
            // Muat ulang tab analitik aktif jika ada
            if (typeof loadABCAgingData === 'function') loadABCAgingData();
            if (typeof loadRebalanceData === 'function') loadRebalanceData();
            if (typeof loadPOData === 'function') loadPOData();
            if (typeof loadMTExpiryAlert === 'function') loadMTExpiryAlert(false);
          } else {
            alert(json.message || 'Gagal menyimpan pengaturan.');
          }
        } catch (err) {
          alert('Gagal menyimpan: ' + err.message);
        } finally {
          btnSaveSettings.disabled = false;
          btnSaveSettings.innerHTML = '<i data-lucide="save"></i> Simpan Pengaturan';
          if (window.lucide) lucide.createIcons();
        }
      });
    }

    // Outlet Alias / Parsing Controls
    const btnAddAlias = document.getElementById('btn-add-outlet-alias');
    const btnSaveAliases = document.getElementById('btn-save-outlet-aliases');
    const aliasesTbody = document.getElementById('outlet-aliases-tbody');

    if (btnAddAlias) {
      btnAddAlias.addEventListener('click', () => {
        const rawInput = document.getElementById('input-alias-raw');
        const targetInput = document.getElementById('input-alias-target');
        const raw = (rawInput?.value || '').trim();
        const target = (targetInput?.value || '').trim();

        if (!raw || !target) {
          alert('Mohon isi kedua kolom: Nama di File dan Nama Cabang Resmi.');
          return;
        }
        if (raw.toLowerCase() === target.toLowerCase()) {
          alert('Nama asli dan nama tujuan tidak boleh sama persis.');
          return;
        }

        // Remove case-insensitive duplicates if any
        Object.keys(customOutletAliasesState).forEach(k => {
          if (k.toLowerCase() === raw.toLowerCase()) delete customOutletAliasesState[k];
        });
        customOutletAliasesState[raw] = target;

        if (rawInput) rawInput.value = '';
        if (targetInput) targetInput.value = '';
        renderOutletAliasesTable();
      });
    }

    if (aliasesTbody && !aliasesTbody.dataset.wired) {
      aliasesTbody.dataset.wired = 'true';
      aliasesTbody.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="remove-outlet-alias"]');
        if (btn) {
          const key = btn.getAttribute('data-key');
          if (key && customOutletAliasesState[key] !== undefined) {
            delete customOutletAliasesState[key];
            renderOutletAliasesTable();
          }
        }
      });
    }

    if (btnSaveAliases) {
      btnSaveAliases.addEventListener('click', async () => {
        const feedbackEl = document.getElementById('outlet-aliases-feedback');
        btnSaveAliases.disabled = true;
        btnSaveAliases.innerHTML = '<i data-lucide="loader-2" class="spin"></i> Menyimpan &amp; Menggabungkan...';
        if (window.lucide) lucide.createIcons();

        try {
          const res = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ customOutletAliases: customOutletAliasesState })
          });
          const json = await res.json();
          if (res.ok && json.success) {
            customOutletAliasesState = json.settings?.customOutletAliases || {};
            if (window.StockDataParser && typeof window.StockDataParser.setCustomOutletRules === 'function') {
              window.StockDataParser.setCustomOutletRules(customOutletAliasesState);
            }
            populateOutletAliasDatalist(json.distinctOutlets || []);
            renderOutletAliasesTable();

            const r = json.aliasApplyResult || {};
            const summary = `(${r.updatedStockRows || 0} baris stok, ${r.updatedSalesRows || 0} baris jual, ${r.updatedPurchaseRows || 0} baris beli, ${r.updatedReports || 0} laporan digabung)`;
            if (feedbackEl) {
              feedbackEl.style.display = 'block';
              feedbackEl.style.color = 'var(--status-success)';
              feedbackEl.textContent = `✓ Aturan parsing tersimpan & diterapkan ke database! ${summary}`;
              setTimeout(() => { feedbackEl.style.display = 'none'; }, 7000);
            }

            // Refresh active data views so merged outlet shows up immediately
            if (appState.currentDate && typeof loadStockByDate === 'function') loadStockByDate(appState.currentDate);
            if (typeof loadPOData === 'function') loadPOData();
            if (typeof loadRebalanceData === 'function') loadRebalanceData();
            if (typeof loadOutletPerformanceData === 'function') loadOutletPerformanceData();
          } else {
            alert(json.message || 'Gagal menyimpan aturan parsing.');
          }
        } catch (err) {
          alert('Gagal menyimpan aturan parsing: ' + err.message);
        } finally {
          btnSaveAliases.disabled = false;
          btnSaveAliases.innerHTML = '<i data-lucide="save"></i> Simpan &amp; Terapkan ke Database';
          if (window.lucide) lucide.createIcons();
        }
      });
    }
  }

  let customOutletAliasesState = {};

  function populateOutletAliasDatalist(outlets) {
    const dl = document.getElementById('datalist-db-outlets');
    if (!dl) return;
    dl.innerHTML = (outlets || []).map(o => `<option value="${escapeHtml(o)}"></option>`).join('');
  }

  function renderOutletAliasesTable() {
    const tbody = document.getElementById('outlet-aliases-tbody');
    if (!tbody) return;
    const entries = Object.entries(customOutletAliasesState || {});
    if (entries.length === 0) {
      tbody.innerHTML = `<tr><td colspan="5" style="text-align: center; padding: 18px; color: var(--text-muted);">Belum ada aturan parsing kustom.</td></tr>`;
      return;
    }
    tbody.innerHTML = entries.map(([raw, target], idx) => `
      <tr>
        <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
        <td style="font-weight: 700; color: var(--status-warning);">${escapeHtml(raw)}</td>
        <td style="text-align: center; color: var(--accent-cyan); font-weight: 800;">&rarr;</td>
        <td style="font-weight: 700; color: var(--status-success);">${escapeHtml(target)}</td>
        <td style="text-align: center;">
          <button type="button" class="btn btn-danger btn-sm" data-action="remove-outlet-alias" data-key="${escapeHtml(raw)}" style="padding: 3px 8px; font-size: 11px;">
            Hapus
          </button>
        </td>
      </tr>
    `).join('');
  }

  // Loads stats + report history for the "Kelola Database" tab (lazy-loaded on tab click)
  async function loadDatabaseInfo() {
    const dbStatSize = document.getElementById('db-stat-size');
    const dbStatReports = document.getElementById('db-stat-reports');
    const dbStatRecords = document.getElementById('db-stat-records');
    const dbStatRange = document.getElementById('db-stat-range');
    const dbStatAutoBackup = document.getElementById('db-stat-autobackup');
    const dbReportsList = document.getElementById('db-reports-list');
    if (!dbReportsList) return;

    if (!appState.isBackendAvailable) {
      dbReportsList.innerHTML = '<div style="text-align: center; padding: 30px 10px; color: var(--text-muted); font-style: italic;">Fitur manajemen database hanya aktif saat server backend berjalan (port 3000). Silakan jalankan "npm start" atau deploy di ZimaOS.</div>';
      return;
    }

    // 1. Fetch Database Info
    try {
      const res = await fetch('/api/database/info');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.info) {
          dbStatSize.textContent = json.info.fileSizeFormatted;
          dbStatReports.textContent = json.info.totalReports;
          dbStatRecords.textContent = json.info.totalRecords.toLocaleString('id-ID');
          dbStatRange.textContent = json.info.totalReports > 0
            ? `${formatDateDisplay(json.info.stockRange.first)} s/d ${formatDateDisplay(json.info.stockRange.latest)}`
            : '-';
          if (dbStatAutoBackup) {
            const ab = json.info.autoBackup;
            dbStatAutoBackup.textContent = ab && ab.count > 0
              ? `${ab.count}x · ${new Date(ab.latestAt).toLocaleString('id-ID', { dateStyle: 'short', timeStyle: 'short' })}`
              : 'Belum ada';
          }
        }
      }
    } catch (e) {
      console.warn('Gagal memuat info database', e);
    }

    // 1b. Fetch Settings
    try {
      const res = await fetch('/api/settings');
      if (res.ok) {
        const json = await res.json();
        if (json.success && json.settings) {
          const inputDays = document.getElementById('input-setting-deadstock-days');
          const inputMinKeep = document.getElementById('input-setting-min-keep-pcs');
          const inputMaxPct = document.getElementById('input-setting-max-transfer-pct');
          const inputMtDays = document.getElementById('input-setting-mt-warning-days');
          if (inputDays && json.settings.deadStockDays !== undefined) {
            inputDays.value = json.settings.deadStockDays;
          }
          if (inputMinKeep && json.settings.minSenderKeepPcs !== undefined) {
            inputMinKeep.value = json.settings.minSenderKeepPcs;
          }
          if (inputMaxPct && json.settings.maxTransferPct !== undefined) {
            inputMaxPct.value = json.settings.maxTransferPct;
          }
          if (inputMtDays && json.settings.mtWarningDays !== undefined) {
            inputMtDays.value = String(json.settings.mtWarningDays);
          }
          customOutletAliasesState = (json.settings.customOutletAliases && typeof json.settings.customOutletAliases === 'object')
            ? { ...json.settings.customOutletAliases }
            : {};
          if (window.StockDataParser && typeof window.StockDataParser.setCustomOutletRules === 'function') {
            window.StockDataParser.setCustomOutletRules(customOutletAliasesState);
          }
          populateOutletAliasDatalist(json.distinctOutlets || []);
          renderOutletAliasesTable();
        }
      }
    } catch (e) {
      console.warn('Gagal memuat pengaturan', e);
    }

    // 2. Fetch Dates List
    try {
      dbReportsList.innerHTML = '<div style="text-align: center; padding: 25px 10px; color: var(--text-muted);">Memuat riwayat...</div>';
      const res = await fetch('/api/dates');
      if (res.ok) {
        const json = await res.json();
        if (json.success && Array.isArray(json.dates)) {
          if (json.dates.length === 0) {
            dbReportsList.innerHTML = '<div style="text-align: center; padding: 30px 10px; color: var(--text-muted); font-style: italic;">Belum ada laporan yang tersimpan di database. Silakan unggah file CSV.</div>';
            return;
          }

          dbReportsList.innerHTML = '';
          json.dates.forEach(d => {
            const card = document.createElement('div');
            card.className = 'report-item-card';
            const dateDisplay = formatDateDisplay(d.report_date);
            const totalStockFmt = (d.total_stock || 0).toLocaleString('id-ID') + ' PCS';

            card.innerHTML = `
              <div class="report-item-header">
                <div class="report-item-date">
                  <i data-lucide="calendar" style="width: 14px; height: 14px;"></i> ${escapeHtml(dateDisplay)}
                </div>
                <span class="badge-stock">${totalStockFmt}</span>
              </div>
              <div class="report-item-meta">
                <span>${escapeHtml(d.filename || 'Laporan')}</span> &bull; <span>${d.total_merks || 0} merk / ${d.total_items || 0} item</span>
              </div>
              <div class="report-item-actions">
                <button class="btn-mini-primary" data-action="view" data-date="${escapeHtml(d.report_date)}">
                  <i data-lucide="eye" style="width: 13px; height: 13px;"></i> Buka di Tabel
                </button>
                <button class="btn-mini-danger" data-action="delete" data-date="${escapeHtml(d.report_date)}">
                  <i data-lucide="trash-2" style="width: 13px; height: 13px;"></i> Hapus
                </button>
              </div>
            `;
            dbReportsList.appendChild(card);
          });

          lucide.createIcons();

          // Bind action buttons
          dbReportsList.querySelectorAll('button[data-action="view"]').forEach(btn => {
            btn.addEventListener('click', () => {
              const date = btn.getAttribute('data-date');
              const stockTabBtn = document.querySelector('.tab-btn[data-tab="stock-matrix"]');
              if (stockTabBtn) stockTabBtn.click();
              loadStockByDate(date);
            });
          });

          dbReportsList.querySelectorAll('button[data-action="delete"]').forEach(btn => {
            btn.addEventListener('click', async () => {
              const date = btn.getAttribute('data-date');
              if (confirm(`Hapus laporan tanggal ${formatDateDisplay(date)} dari database?`)) {
                try {
                  const delRes = await fetch(`/api/report?date=${encodeURIComponent(date)}`, { method: 'DELETE' });
                  const delJson = await delRes.json();
                  if (delJson.success) {
                    loadDatabaseInfo();
                    checkBackendAndLoad();
                  } else {
                    alert(delJson.message || 'Gagal menghapus');
                  }
                } catch (err) {
                  alert('Error: ' + err.message);
                }
              }
            });
          });
        }
      }
    } catch (e) {
      dbReportsList.innerHTML = '<div style="text-align: center; color: var(--status-danger); padding: 20px;">Gagal memuat daftar riwayat.</div>';
    }
  }

  // ============================================================
  // TAB NAVIGATION & MULTI-MODULE CONTROLLER
  // ============================================================
  function setupTabs() {
    const tabBtns = document.querySelectorAll('.tab-btn');
    const tabPanels = document.querySelectorAll('.tab-panel');
    const titleEl = document.getElementById('active-view-title');
    const appSidebar = document.getElementById('app-sidebar');
    const mobileOverlay = document.getElementById('sidebar-mobile-overlay');

    const tabTitles = {
      'stock-matrix': 'Matriks Stok Cabang',
      'rebalance': 'Saran Transfer Cabang',
      'coverage': 'Ketahanan Stok (DoC)',
      'po-planner': 'Rencana Belanja (PO)',
      'stockout-history': 'Riwayat Stockout',
      'abc-aging': 'ABC & Aging Stok',
      'deadstock-analysis': 'Analisa Deadstock',
      'outlet-performance': 'Performa Cabang',
      'vendor-analysis': 'Supplier / Vendor',
      'trend-analysis': 'Tren Periode',
      'database': 'Kelola Database',
      'import': 'Import Database'
    };

    tabBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const targetTab = btn.getAttribute('data-tab');
        
        tabBtns.forEach(b => b.classList.remove('active'));
        tabPanels.forEach(p => p.classList.remove('active'));

        btn.classList.add('active');
        const activePanel = document.getElementById(`tab-panel-${targetTab}`);
        if (activePanel) activePanel.classList.add('active');

        // Update active page title / breadcrumb
        if (titleEl && tabTitles[targetTab]) {
          titleEl.textContent = tabTitles[targetTab];
        }

        // Close mobile sidebar if open
        if (appSidebar && appSidebar.classList.contains('mobile-open')) {
          appSidebar.classList.remove('mobile-open');
          if (mobileOverlay) {
            mobileOverlay.classList.remove('active');
            setTimeout(() => { mobileOverlay.style.display = 'none'; }, 250);
          }
        }

        // Lazy load data for respective tab
        if (targetTab === 'rebalance') {
          loadRebalanceData();
        } else if (targetTab === 'coverage') {
          loadCoverageData();
        } else if (targetTab === 'po-planner') {
          loadPOData();
        } else if (targetTab === 'stockout-history') {
          loadStockoutHistoryData();
        } else if (targetTab === 'abc-aging') {
          loadABCAgingData();
        } else if (targetTab === 'deadstock-analysis') {
          loadDeadstockAnalysisData();
        } else if (targetTab === 'outlet-performance') {
          loadOutletPerformanceData();
        } else if (targetTab === 'vendor-analysis') {
          loadVendorAnalysisData();
        } else if (targetTab === 'trend-analysis') {
          loadTrendAnalysisData();
        } else if (targetTab === 'database') {
          loadDatabaseInfo();
        } else if (targetTab === 'import') {
          loadImportBatches();
        }

        if (window.lucide) {
          setTimeout(() => lucide.createIcons(), 50);
        }
      });
    });
  }

  // ============================================================
  // LEFT SIDEBAR CONTROLLER (COLLAPSE / EXPAND / MOBILE)
  // ============================================================
  function setupSidebar() {
    const appSidebar = document.getElementById('app-sidebar');
    const btnToggle = document.getElementById('btn-toggle-sidebar');
    const btnMobile = document.getElementById('btn-mobile-sidebar');
    const mobileOverlay = document.getElementById('sidebar-mobile-overlay');
    const iconCollapse = document.getElementById('icon-collapse-sidebar');

    function updateCollapseIcon(isCollapsed) {
      if (!iconCollapse) return;
      if (isCollapsed) {
        iconCollapse.setAttribute('data-lucide', 'panel-left-open');
        if (btnToggle) btnToggle.setAttribute('title', 'Lebarkan Menu');
      } else {
        iconCollapse.setAttribute('data-lucide', 'panel-left-close');
        if (btnToggle) btnToggle.setAttribute('title', 'Ciutkan Menu');
      }
    }

    // 1. Restore collapsed state from localStorage on load
    const savedCollapsed = localStorage.getItem('app_sidebar_collapsed');
    if (savedCollapsed === '1' && appSidebar && window.innerWidth > 1024) {
      appSidebar.classList.add('collapsed');
      updateCollapseIcon(true);
    }

    // 2. Desktop Collapse / Expand toggle
    if (btnToggle && appSidebar) {
      btnToggle.addEventListener('click', () => {
        const isCollapsed = appSidebar.classList.toggle('collapsed');
        updateCollapseIcon(isCollapsed);
        localStorage.setItem('app_sidebar_collapsed', isCollapsed ? '1' : '0');
        if (window.lucide) lucide.createIcons();
      });
    }

    // 3. Mobile Sidebar Drawer toggle
    if (btnMobile && appSidebar) {
      btnMobile.addEventListener('click', () => {
        const isOpen = appSidebar.classList.toggle('mobile-open');
        if (mobileOverlay) {
          mobileOverlay.style.display = isOpen ? 'block' : 'none';
          if (isOpen) {
            setTimeout(() => mobileOverlay.classList.add('active'), 10);
          } else {
            mobileOverlay.classList.remove('active');
          }
        }
      });
    }

    if (mobileOverlay && appSidebar) {
      mobileOverlay.addEventListener('click', () => {
        appSidebar.classList.remove('mobile-open');
        mobileOverlay.classList.remove('active');
        setTimeout(() => {
          mobileOverlay.style.display = 'none';
        }, 250);
      });
    }
  }

  // ============================================================
  // TAB 2: SMART REBALANCING (TRANSFER ANTAR-CABANG)
  // ============================================================
  let rebalanceRecommendations = [];

  async function loadRebalanceData() {
    const tableBody = document.getElementById('rebalance-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat rekomendasi transfer antar-cabang...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('rebalance-days-filter')?.value || '7';
      const url = `/api/analytics/rebalancing?stockDate=${encodeURIComponent(appState.currentDate || '')}&days=${encodeURIComponent(days)}`;
      const res = await fetch(url);
      const json = await res.json();

      if (!json.success || !Array.isArray(json.recommendations)) {
        throw new Error(json.message || 'Gagal mengambil data rekomendasi');
      }

      rebalanceRecommendations = json.recommendations;

      // Update badge in tab button
      const badge = document.getElementById('badge-transfer-count');
      if (badge) badge.textContent = json.count || 0;

      // Update active transfer standards summary bar if settings returned
      if (json.settings) {
        updateActiveRulesSummaryBar(json.settings);
      }

      // Populate merk & category filters
      populateRebalanceMerkFilter(rebalanceRecommendations);
      populateCategoryFilter('rebalance-category-filter', json.availableItemGroups);

      // Render table & KPI
      renderRebalanceTable();
    } catch (err) {
      console.error('Rebalance load error:', err);
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat rekomendasi: ${err.message}</td></tr>`;
    }
  }

  function populateRebalanceMerkFilter(recs) {
    const filter = document.getElementById('rebalance-merk-filter');
    if (!filter) return;
    const currentVal = filter.value;
    const merks = new Set(recs.map(r => r.merk).filter(Boolean));

    filter.innerHTML = '<option value="ALL">-- Semua Merk --</option>';
    Array.from(merks).sort().forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      filter.appendChild(opt);
    });
    if (merks.has(currentVal)) filter.value = currentVal;
  }

  function renderRebalanceTable() {
    const tableBody = document.getElementById('rebalance-table-body');
    if (!tableBody) return;

    const urgencyFilter = document.getElementById('rebalance-urgency-filter')?.value || 'ALL';
    const merkFilter = document.getElementById('rebalance-merk-filter')?.value || 'ALL';
    const categoryFilter = document.getElementById('rebalance-category-filter')?.value || 'ALL';
    const query = (document.getElementById('rebalance-search-input')?.value || '').toLowerCase().trim();

    let filtered = rebalanceRecommendations.filter(r => {
      if (urgencyFilter !== 'ALL' && r.urgency !== urgencyFilter) return false;
      if (merkFilter !== 'ALL' && r.merk !== merkFilter) return false;
      if (categoryFilter !== 'ALL' && r.itemGroup !== categoryFilter) return false;
      if (query) {
        const matchItem = (r.itemName || '').toLowerCase().includes(query) || (r.itemCode || '').includes(query);
        const matchFrom = (r.fromOutlet || '').toLowerCase().includes(query);
        const matchTo = (r.toOutlet || '').toLowerCase().includes(query);
        if (!matchItem && !matchFrom && !matchTo) return false;
      }
      return true;
    });

    filtered = applyColumnSort(filtered, 'rebalance-table-body');

    // Update KPI cards
    const totalQty = filtered.reduce((sum, r) => sum + (r.qty || 0), 0);
    const targetOutlets = new Set(filtered.map(r => r.toOutlet));
    const urgentCount = filtered.filter(r => r.urgency === 'HIGH').length;

    const statRoutes = document.getElementById('stat-rebalance-routes');
    const statQty = document.getElementById('stat-rebalance-qty');
    const statOutlets = document.getElementById('stat-rebalance-outlets');
    const statUrgent = document.getElementById('stat-rebalance-urgent');

    if (statRoutes) statRoutes.textContent = filtered.length;
    if (statQty) statQty.textContent = totalQty.toLocaleString('id-ID');
    if (statOutlets) statOutlets.textContent = targetOutlets.size;
    if (statUrgent) statUrgent.textContent = urgentCount;

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada rekomendasi transfer yang sesuai dengan filter.</td></tr>`;
      return;
    }

    let rowsHtml = '';
    filtered.forEach((r, idx) => {
      const urgencyBadge = r.urgency === 'HIGH'
        ? `<span class="status-badge badge-high-urgency">🔴 MENDESAK</span>`
        : `<span class="status-badge badge-med-urgency">🟡 WASPADA</span>`;
      const mustHaveBadge = r.isMustHave
        ? ` <span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 9.5px; padding: 1px 5px;">🔥 WAJIB ADA</span>`
        : '';
      const catPriorityBadge = r.categoryUrgencyMode === 'PRIORITAS_UTAMA'
        ? `<span style="font-size: 9.5px; color: var(--status-warning); font-weight: 700;">★ Prioritas</span>`
        : (r.categoryUrgencyMode === 'HANYA_KOSONG' ? `<span style="font-size: 9.5px; color: var(--text-muted);">Khusus 0-Stok</span>` : '');

      const senderRemain = r.senderRemainingStock !== undefined ? r.senderRemainingStock : Math.max(0, (r.senderStock || 0) - r.qty);
      const receiverAfter = (r.receiverStock || 0) + r.qty;

      rowsHtml += `
        <tr>
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td>
            <div style="font-weight: 700; color: var(--text-primary);">${escapeHtml(r.itemName)}${mustHaveBadge}</div>
            <div style="font-size: 11px; color: var(--text-secondary); font-family: monospace;">${r.itemCode}</div>
          </td>
          <td>
            <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(r.merk || '-')}</div>
            <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(r.itemGroup || '-')} ${catPriorityBadge}</div>
          </td>
          <td>
            <span class="transfer-from-tag">${escapeHtml(r.fromOutlet)}</span>
            <div style="font-size: 10.5px; color: var(--text-secondary); margin-top: 3px;">
              Stok ${r.senderStock || 0} ➔ <strong style="color: var(--status-success);">Sisa ${senderRemain} PCS</strong>
            </div>
          </td>
          <td>
            <span class="transfer-to-tag">${escapeHtml(r.toOutlet)}</span>
            <div style="font-size: 10.5px; color: var(--text-secondary); margin-top: 3px;">
              Stok ${r.receiverStock || 0} ➔ <strong style="color: var(--accent-cyan);">Jadi ${receiverAfter} PCS</strong>
            </div>
          </td>
          <td style="text-align: right; font-weight: 800; color: var(--accent-cyan); font-size: 14px;">${r.qty} <span style="font-size: 11px; font-weight: 500;">PCS</span></td>
          <td style="text-align: center;">${urgencyBadge}</td>
          <td style="font-size: 11.5px; color: var(--text-secondary);">${escapeHtml(r.reason)}</td>
        </tr>
      `;
    });

    tableBody.innerHTML = rowsHtml;
  }

  function setupRebalanceControls() {
    const daysFilter = document.getElementById('rebalance-days-filter');
    const urgencyFilter = document.getElementById('rebalance-urgency-filter');
    const merkFilter = document.getElementById('rebalance-merk-filter');
    const searchInput = document.getElementById('rebalance-search-input');
    const btnExport = document.getElementById('btn-export-rebalance');

    const categoryFilter = document.getElementById('rebalance-category-filter');

    initSortableTable('rebalance-table-body', renderRebalanceTable);

    if (daysFilter) daysFilter.addEventListener('change', loadRebalanceData);
    if (urgencyFilter) urgencyFilter.addEventListener('change', renderRebalanceTable);
    if (merkFilter) merkFilter.addEventListener('change', renderRebalanceTable);
    if (categoryFilter) categoryFilter.addEventListener('change', renderRebalanceTable);
    if (searchInput) searchInput.addEventListener('input', renderRebalanceTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!rebalanceRecommendations || rebalanceRecommendations.length === 0) {
          alert('Tidak ada data rekomendasi transfer untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }

        const dataToExport = rebalanceRecommendations.map((r, i) => ({
          'No': i + 1,
          'Kode Item': r.itemCode,
          'Nama Barang': r.itemName,
          'Merk': r.merk,
          'Kategori': r.itemGroup,
          'Dari Cabang (Sumber)': r.fromOutlet,
          'Stok Awal Cabang Sumber (PCS)': r.senderStock || 0,
          'Sisa Stok Cabang Sumber (PCS)': r.senderRemainingStock !== undefined ? r.senderRemainingStock : Math.max(0, (r.senderStock || 0) - r.qty),
          'Ke Cabang (Tujuan)': r.toOutlet,
          'Stok Awal Cabang Tujuan (PCS)': r.receiverStock || 0,
          'Qty Transfer (PCS)': r.qty,
          'Tingkat Urgensi': r.urgency === 'HIGH' ? 'Mendesak' : 'Waspada',
          'Alasan Rekomendasi': r.reason
        }));

        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Slip_Transfer');
        const filename = `Rekomendasi_Transfer_Cabang_${appState.currentDate || 'Aktif'}.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }

    setupTransferSettingsDrawer();
  }

  // ============================================================
  // RIGHT SIDEBAR DRAWER: STANDAR & ATURAN TRANSFER KATEGORI
  // ============================================================
  const DEFAULT_CATEGORY_RULES = {
    'VOUCHER': { urgencyMode: 'PRIORITAS_UTAMA', minTransferQty: 3, minSenderKeepPcs: 5, targetDays: 4 },
    'SP': { urgencyMode: 'PRIORITAS_UTAMA', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 4 },
    'PETSHOP': { urgencyMode: 'STANDAR', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 5 },
    'ACC CAMPURAN NEW': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 2, minSenderKeepPcs: 2, targetDays: 5 },
    'ACC CAMPURAN LAMA': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 2, minSenderKeepPcs: 2, targetDays: 4 },
    'ATK': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 3, minSenderKeepPcs: 3, targetDays: 5 },
    'KERTAS STRUK': { urgencyMode: 'HANYA_KOSONG', minTransferQty: 3, minSenderKeepPcs: 3, targetDays: 5 },
    'LAINNYA': { urgencyMode: 'STANDAR', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 4 }
  };

  function updateActiveRulesSummaryBar(settings) {
    const bar = document.getElementById('rebalance-active-rules-summary');
    if (!bar || !settings) return;

    const minQty = settings.minTransferQty ?? 3;
    const minKeep = settings.minSenderKeepPcs ?? 5;
    const maxPct = settings.maxTransferPct ?? 50;
    const targetDays = settings.targetDays ?? 4;
    const rules = settings.categoryTransferRules || DEFAULT_CATEGORY_RULES;

    const catPills = Object.entries(rules).map(([cat, r]) => {
      if (r.urgencyMode === 'NONAKTIF') {
        return `<span class="status-badge" style="background: rgba(107,114,128,0.18); color: var(--text-muted); font-size: 10px;">🚫 ${escapeHtml(cat)}: OFF</span>`;
      }
      const icon = r.urgencyMode === 'PRIORITAS_UTAMA' ? '🔥' : (r.urgencyMode === 'HANYA_KOSONG' ? '🛡️' : '⚡');
      return `<span class="status-badge" style="background: rgba(6,182,212,0.1); color: var(--text-primary); font-size: 10px; border: 1px solid rgba(6,182,212,0.25);">${icon} ${escapeHtml(cat)}: Min Kirim <strong>${r.minTransferQty}</strong> · Sisa <strong>${r.minSenderKeepPcs}</strong></span>`;
    }).join(' ');

    bar.innerHTML = `
      <span><strong style="color: var(--accent-cyan);">Standar Global:</strong> Min Kirim <strong>${minQty} PCS</strong> · Sisa Asal &ge; <strong>${minKeep} PCS</strong> · Maks Tarik <strong>${maxPct}%</strong> · Target <strong>${targetDays} Hr</strong></span>
      <span style="opacity: 0.35;">|</span>
      ${catPills}
    `;
  }

  function renderCategoryRulesInDrawer(categories, rulesMap) {
    const listEl = document.getElementById('drawer-category-rules-list');
    if (!listEl) return;

    const allCats = Array.from(new Set([
      ...Object.keys(DEFAULT_CATEGORY_RULES),
      ...(Array.isArray(categories) ? categories : [])
    ]));

    listEl.innerHTML = allCats.map(cat => {
      const def = DEFAULT_CATEGORY_RULES[cat] || { urgencyMode: 'STANDAR', minTransferQty: 3, minSenderKeepPcs: 4, targetDays: 4 };
      const rule = (rulesMap && rulesMap[cat]) ? { ...def, ...rulesMap[cat] } : def;

      return `
        <div class="category-rule-card" data-category-card="${escapeHtml(cat)}">
          <div class="category-rule-top">
            <span class="category-rule-name">${escapeHtml(cat)}</span>
            <select class="category-rule-select" data-cat-field="urgencyMode">
              <option value="PRIORITAS_UTAMA" ${rule.urgencyMode === 'PRIORITAS_UTAMA' ? 'selected' : ''}>🔥 Prioritas Utama (Wajib Ada)</option>
              <option value="STANDAR" ${rule.urgencyMode === 'STANDAR' ? 'selected' : ''}>⚡ Standar Normal (DoC & ADS)</option>
              <option value="HANYA_KOSONG" ${rule.urgencyMode === 'HANYA_KOSONG' ? 'selected' : ''}>🛡️ Hanya Saat Cabang 0 PCS</option>
              <option value="NONAKTIF" ${rule.urgencyMode === 'NONAKTIF' ? 'selected' : ''}>🚫 Nonaktifkan Transfer</option>
            </select>
          </div>
          <div class="category-rule-inputs">
            <div>
              <label>Min Kirim (PCS)</label>
              <input type="number" min="1" max="100" value="${rule.minTransferQty}" data-cat-field="minTransferQty">
            </div>
            <div>
              <label>Min Sisa Asal (PCS)</label>
              <input type="number" min="1" max="100" value="${rule.minSenderKeepPcs}" data-cat-field="minSenderKeepPcs">
            </div>
            <div>
              <label>Target Tujuan (Hr)</label>
              <input type="number" min="1" max="30" value="${rule.targetDays}" data-cat-field="targetDays">
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  async function openTransferSettingsDrawer() {
    const drawer = document.getElementById('transfer-settings-drawer');
    const backdrop = document.getElementById('transfer-settings-backdrop');
    if (!drawer || !backdrop) return;

    backdrop.style.display = 'block';
    setTimeout(() => {
      backdrop.classList.add('active');
      drawer.classList.add('open');
      drawer.setAttribute('aria-hidden', 'false');
    }, 10);

    try {
      const res = await fetch('/api/settings');
      const json = await res.json();
      if (json.success && json.settings) {
        const s = json.settings;
        const elMinQty = document.getElementById('drawer-min-transfer-qty');
        const elMinKeep = document.getElementById('drawer-min-keep-pcs');
        const elMaxPct = document.getElementById('drawer-max-transfer-pct');
        const elTargetDays = document.getElementById('drawer-target-days');
        const elDeadDays = document.getElementById('drawer-deadstock-days');

        if (elMinQty) elMinQty.value = s.minTransferQty ?? 3;
        if (elMinKeep) elMinKeep.value = s.minSenderKeepPcs ?? 5;
        if (elMaxPct) elMaxPct.value = s.maxTransferPct ?? 50;
        if (elTargetDays) elTargetDays.value = s.targetDays ?? 4;
        if (elDeadDays) elDeadDays.value = s.deadStockDays ?? 30;

        renderCategoryRulesInDrawer(json.availableItemGroups || [], s.categoryTransferRules || DEFAULT_CATEGORY_RULES);
      }
    } catch (e) {
      console.warn('Gagal memuat pengaturan transfer:', e);
      renderCategoryRulesInDrawer([], DEFAULT_CATEGORY_RULES);
    }

    if (window.lucide) lucide.createIcons();
  }

  function closeTransferSettingsDrawer() {
    const drawer = document.getElementById('transfer-settings-drawer');
    const backdrop = document.getElementById('transfer-settings-backdrop');
    if (!drawer || !backdrop) return;

    drawer.classList.remove('open');
    backdrop.classList.remove('active');
    drawer.setAttribute('aria-hidden', 'true');
    setTimeout(() => {
      backdrop.style.display = 'none';
    }, 240);
  }

  function setupTransferSettingsDrawer() {
    const btnOpenTab = document.getElementById('btn-open-transfer-settings');
    const btnOpenInline = document.getElementById('btn-open-transfer-settings-inline');
    const btnOpenSidebar = document.getElementById('btn-open-transfer-settings-sidebar');
    const btnClose = document.getElementById('btn-close-transfer-settings');
    const backdrop = document.getElementById('transfer-settings-backdrop');
    const btnApplyGlobal = document.getElementById('btn-apply-global-to-categories');
    const btnReset = document.getElementById('btn-reset-transfer-settings');
    const btnSave = document.getElementById('btn-save-transfer-settings');
    const feedback = document.getElementById('drawer-settings-feedback');

    [btnOpenTab, btnOpenInline, btnOpenSidebar].forEach(btn => {
      if (!btn || btn.dataset.drawerWired) return;
      btn.dataset.drawerWired = '1';
      btn.addEventListener('click', () => {
        openTransferSettingsDrawer();
      });
    });

    if (btnClose && !btnClose.dataset.drawerWired) {
      btnClose.dataset.drawerWired = '1';
      btnClose.addEventListener('click', closeTransferSettingsDrawer);
    }
    if (backdrop && !backdrop.dataset.drawerWired) {
      backdrop.dataset.drawerWired = '1';
      backdrop.addEventListener('click', closeTransferSettingsDrawer);
    }

    if (btnApplyGlobal && !btnApplyGlobal.dataset.drawerWired) {
      btnApplyGlobal.dataset.drawerWired = '1';
      btnApplyGlobal.addEventListener('click', () => {
        const minQty = parseInt(document.getElementById('drawer-min-transfer-qty')?.value || '3', 10) || 3;
        const minKeep = parseInt(document.getElementById('drawer-min-keep-pcs')?.value || '5', 10) || 5;
        const targetDays = parseInt(document.getElementById('drawer-target-days')?.value || '4', 10) || 4;

        document.querySelectorAll('#drawer-category-rules-list .category-rule-card').forEach(card => {
          const qInput = card.querySelector('[data-cat-field="minTransferQty"]');
          const kInput = card.querySelector('[data-cat-field="minSenderKeepPcs"]');
          const tInput = card.querySelector('[data-cat-field="targetDays"]');
          if (qInput) qInput.value = minQty;
          if (kInput) kInput.value = minKeep;
          if (tInput) tInput.value = targetDays;
        });
      });
    }

    if (btnReset && !btnReset.dataset.drawerWired) {
      btnReset.dataset.drawerWired = '1';
      btnReset.addEventListener('click', () => {
        const elMinQty = document.getElementById('drawer-min-transfer-qty');
        const elMinKeep = document.getElementById('drawer-min-keep-pcs');
        const elMaxPct = document.getElementById('drawer-max-transfer-pct');
        const elTargetDays = document.getElementById('drawer-target-days');
        const elDeadDays = document.getElementById('drawer-deadstock-days');
        if (elMinQty) elMinQty.value = 3;
        if (elMinKeep) elMinKeep.value = 5;
        if (elMaxPct) elMaxPct.value = 50;
        if (elTargetDays) elTargetDays.value = 4;
        if (elDeadDays) elDeadDays.value = 30;
        renderCategoryRulesInDrawer([], DEFAULT_CATEGORY_RULES);
      });
    }

    if (btnSave && !btnSave.dataset.drawerWired) {
      btnSave.dataset.drawerWired = '1';
      btnSave.addEventListener('click', async () => {
        const minTransferQty = parseInt(document.getElementById('drawer-min-transfer-qty')?.value || '3', 10);
        const minSenderKeepPcs = parseInt(document.getElementById('drawer-min-keep-pcs')?.value || '5', 10);
        const maxTransferPct = parseInt(document.getElementById('drawer-max-transfer-pct')?.value || '50', 10);
        const targetDays = parseInt(document.getElementById('drawer-target-days')?.value || '4', 10);
        const deadStockDays = parseInt(document.getElementById('drawer-deadstock-days')?.value || '30', 10);

        const categoryTransferRules = {};
        document.querySelectorAll('#drawer-category-rules-list .category-rule-card').forEach(card => {
          const cat = card.getAttribute('data-category-card');
          if (!cat) return;
          const urgencyMode = card.querySelector('[data-cat-field="urgencyMode"]')?.value || 'STANDAR';
          const catMinQty = parseInt(card.querySelector('[data-cat-field="minTransferQty"]')?.value || String(minTransferQty), 10) || minTransferQty;
          const catMinKeep = parseInt(card.querySelector('[data-cat-field="minSenderKeepPcs"]')?.value || String(minSenderKeepPcs), 10) || minSenderKeepPcs;
          const catTarget = parseInt(card.querySelector('[data-cat-field="targetDays"]')?.value || String(targetDays), 10) || targetDays;
          categoryTransferRules[cat] = {
            urgencyMode,
            minTransferQty: catMinQty,
            minSenderKeepPcs: catMinKeep,
            targetDays: catTarget
          };
        });

        btnSave.disabled = true;
        btnSave.innerHTML = '<i data-lucide="loader-2" class="spin"></i> Menyimpan...';
        if (window.lucide) lucide.createIcons();

        try {
          const res = await fetch('/api/settings', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              minTransferQty,
              minSenderKeepPcs,
              maxTransferPct,
              targetDays,
              deadStockDays,
              categoryTransferRules
            })
          });
          const json = await res.json();
          if (res.ok && json.success) {
            updateActiveRulesSummaryBar(json.settings);
            // Sinkronkan juga input di tab Kelola Database jika ada
            const dbDead = document.getElementById('input-setting-deadstock-days');
            const dbKeep = document.getElementById('input-setting-min-keep-pcs');
            const dbPct = document.getElementById('input-setting-max-transfer-pct');
            if (dbDead) dbDead.value = deadStockDays;
            if (dbKeep) dbKeep.value = minSenderKeepPcs;
            if (dbPct) dbPct.value = maxTransferPct;

            if (feedback) {
              feedback.style.display = 'block';
              feedback.style.color = 'var(--status-success)';
              feedback.textContent = '✓ Standar transfer & aturan per kategori berhasil disimpan dan diterapkan!';
              setTimeout(() => { feedback.style.display = 'none'; }, 3500);
            }

            await loadRebalanceData();
            if (typeof loadPOData === 'function') loadPOData();
            if (typeof loadABCAgingData === 'function') loadABCAgingData();
          } else {
            alert(json.message || 'Gagal menyimpan pengaturan.');
          }
        } catch (err) {
          alert('Gagal menyimpan: ' + err.message);
        } finally {
          btnSave.disabled = false;
          btnSave.innerHTML = '<i data-lucide="save"></i> Simpan & Terapkan Standar';
          if (window.lucide) lucide.createIcons();
        }
      });
    }
  }

  // ============================================================
  // TAB 3: DAYS OF COVERAGE (DoC) ANALYTICS
  // ============================================================
  let coverageData = null;
  const expandedCoverageItems = new Set();
  const expandedStockoutItems = new Set();
  let activeCoverageModalItem = null;

  async function loadCoverageData() {
    const tableBody = document.getElementById('coverage-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat analisa ketahanan stok...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('coverage-days-filter')?.value || '7';
      const url = `/api/analytics/integrated?stockDate=${encodeURIComponent(appState.currentDate || '')}&days=${encodeURIComponent(days)}`;
      const res = await fetch(url);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data ketahanan');
      coverageData = json.data;
      populateCategoryFilter('coverage-category-filter', coverageData.availableItemGroups);
      renderCoverageTable();
    } catch (err) {
      console.error('Coverage load error:', err);
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat ketahanan: ${err.message}</td></tr>`;
    }
  }

  function renderCoverageTable() {
    const tableBody = document.getElementById('coverage-table-body');
    if (!tableBody || !coverageData || !coverageData.items) return;

    const statusFilter = document.getElementById('coverage-status-filter')?.value || 'ALL';
    const categoryFilter = document.getElementById('coverage-category-filter')?.value || 'ALL';
    const query = (document.getElementById('coverage-search-input')?.value || '').toLowerCase().trim();

    let items = Object.values(coverageData.items).filter(item => {
      if (query) {
        const matchNameOrCode = item.name.toLowerCase().includes(query) || item.code.toLowerCase().includes(query);
        const matchOutlet = !matchNameOrCode && Object.entries(item.outlets || {}).some(([out, outData]) => {
          return out.toLowerCase().includes(query) && (outData.status === 'EMPTY' || outData.status === 'CRITICAL' || outData.stock > 0 || outData.ads > 0);
        });
        if (!matchNameOrCode && !matchOutlet) return false;
      }
      if (categoryFilter !== 'ALL' && item.itemGroup !== categoryFilter) return false;

      if (statusFilter === 'MUST_HAVE') {
        if (!item.isMustHave) return false;
      } else if (statusFilter !== 'ALL') {
        const hasMatchingOutlet = Object.values(item.outlets).some(o => o.status === statusFilter);
        if (!hasMatchingOutlet) return false;
      }
      return true;
    });

    items = applyColumnSort(items, 'coverage-table-body');

    if (items.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada data barang yang sesuai filter ketahanan.</td></tr>`;
      return;
    }

    setVirtualItemsAndRender('coverage-table-body', items, 8, buildCoverageRowHtml);
  }

  // Extracted from renderCoverageTable so the virtual scroller can call it
  // per-visible-row instead of building HTML for the entire filtered list.
  function buildCoverageRowHtml(item, idx) {
    const emptyOutlets = [];
    const criticalOutlets = [];
    const overstockOutlets = [];

    Object.entries(item.outlets).forEach(([outlet, out]) => {
      if (outlet === 'GDG') return;
      if (out.status === 'OUT_OF_STOCK') {
        const label = out.isMustHaveStockout && out.ads === 0
          ? `${escapeHtml(outlet)}: WAJIB ADA (0 pcs)`
          : `${escapeHtml(outlet)}: 0 pcs (${out.ads}/hr)`;
        emptyOutlets.push(`<span class="status-badge badge-critical">${label}</span>`);
      } else if (out.status === 'CRITICAL') {
        criticalOutlets.push(`<span class="status-badge badge-med-urgency">${escapeHtml(outlet)}: ${out.stock} pcs (${out.doc >= 999 ? 'Min' : out.doc + ' hr'})</span>`);
      } else if (out.status === 'OVERSTOCK') {
        overstockOutlets.push(`<span class="status-badge badge-overstock">${escapeHtml(outlet)}: ${out.doc} hr (${out.stock} pcs)</span>`);
      }
    });

    const isExpanded = expandedCoverageItems.has(item.code);
    const urgentBadges = [...emptyOutlets, ...criticalOutlets];
    let outletDetails = '';

    if (!isExpanded) {
      // Collapsed view: compact with interactive "+N lainnya" button and detail button
      const lineStyle = 'white-space: nowrap; overflow: hidden; text-overflow: ellipsis; display: flex; align-items: center; gap: 4px;';
      if (urgentBadges.length > 0) {
        const labelPrefix = emptyOutlets.length > 0 ? `Kosong (${emptyOutlets.length}):` : 'Kritis:';
        const visibleBadges = urgentBadges.slice(0, 4).join(' ');
        const extendBtn = urgentBadges.length > 4
          ? `<button type="button" class="btn-extend-badge" data-action="toggle-coverage-expand" data-code="${escapeHtml(item.code)}" title="Klik untuk membuka seluruh ${urgentBadges.length} cabang kritis/kosong">▼ +${urgentBadges.length - 4} lainnya</button>`
          : '';
        outletDetails += `<div style="margin-bottom: 4px; ${lineStyle}"><strong>${labelPrefix}</strong> <div style="display:inline-flex; align-items:center; gap:4px; overflow:hidden;">${visibleBadges}</div> ${extendBtn}</div>`;
      }
      if (overstockOutlets.length > 0) {
        const visibleOverstock = overstockOutlets.slice(0, 4).join(' ');
        const extendBtn = overstockOutlets.length > 4
          ? `<button type="button" class="btn-extend-badge" data-action="toggle-coverage-expand" data-code="${escapeHtml(item.code)}" title="Klik untuk membuka seluruh ${overstockOutlets.length} cabang overstock">▼ +${overstockOutlets.length - 4} lainnya</button>`
          : '';
        outletDetails += `<div style="${lineStyle}"><strong>Overstock:</strong> <div style="display:inline-flex; align-items:center; gap:4px; overflow:hidden;">${visibleOverstock}</div> ${extendBtn}</div>`;
      }
      if (urgentBadges.length > 4 || overstockOutlets.length > 4) {
        outletDetails += `<div style="margin-top: 3px;"><button type="button" class="btn-modal-badge" data-action="open-coverage-modal" data-code="${escapeHtml(item.code)}" title="Buka dialog rincian lengkap seluruh outlet"><i data-lucide="layout-grid" style="width: 10px; height: 10px;"></i> Rincian Cabang</button></div>`;
      }
    } else {
      // Expanded view: fully wraps all branch badges with a collapse button
      if (urgentBadges.length > 0) {
        const labelPrefix = emptyOutlets.length > 0 ? `Kosong (${emptyOutlets.length}):` : 'Kritis:';
        outletDetails += `
          <div style="margin-bottom: 6px;">
            <div style="font-weight: 700; margin-bottom: 3px; font-size: 11px; color: var(--status-danger);">${labelPrefix}</div>
            <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center;">
              ${urgentBadges.join(' ')}
            </div>
          </div>
        `;
      }
      if (overstockOutlets.length > 0) {
        outletDetails += `
          <div style="margin-bottom: 6px;">
            <div style="font-weight: 700; margin-bottom: 3px; font-size: 11px; color: var(--accent-cyan);">Overstock (${overstockOutlets.length}):</div>
            <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center;">
              ${overstockOutlets.join(' ')}
            </div>
          </div>
        `;
      }
      outletDetails += `
        <div style="margin-top: 5px; display: flex; align-items: center; gap: 6px;">
          <button type="button" class="btn-collapse-badge" data-action="toggle-coverage-expand" data-code="${escapeHtml(item.code)}" title="Ciutkan rincian cabang">▲ Ciutkan</button>
          <button type="button" class="btn-modal-badge" data-action="open-coverage-modal" data-code="${escapeHtml(item.code)}" title="Buka dialog rincian lengkap seluruh outlet"><i data-lucide="maximize-2" style="width: 10px; height: 10px;"></i> Jendela Dialog Lengkap</button>
        </div>
      `;
    }

    if (!outletDetails) outletDetails = '<span style="color: var(--text-muted); font-size: 11px;">Kondisi Normal / Seimbang</span>';

    const docDisplay = item.globalDoC >= 999 ? '∞' : `${item.globalDoC} hr`;
    const mustHaveBadge = item.isMustHave
      ? ` <span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 9.5px; padding: 1px 5px;">🔥 WAJIB ADA</span>`
      : '';

    return `
      <tr>
        <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
        <td style="font-family: monospace; font-size: 12px;">${escapeHtml(item.code)}</td>
        <td style="font-weight: 700;">${escapeHtml(item.name)}${mustHaveBadge}</td>
        <td>
          <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(item.merk || '-')}</div>
          <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(item.itemGroup || '-')}</div>
        </td>
        <td style="text-align: right; font-weight: 700;">${item.totalStock.toLocaleString('id-ID')}</td>
        <td style="text-align: right; color: var(--status-warning); font-weight: 700;">${item.totalADS}</td>
        <td style="text-align: right; font-weight: 800; color: ${item.globalDoC < 3 ? 'var(--status-danger)' : 'var(--status-success)'};">${docDisplay}</td>
        <td style="font-size: 11.5px;">${outletDetails}</td>
      </tr>
    `;
  }

  function setupCoverageControls() {
    const daysFilter = document.getElementById('coverage-days-filter');
    const statusFilter = document.getElementById('coverage-status-filter');
    const searchInput = document.getElementById('coverage-search-input');
    const btnExport = document.getElementById('btn-export-coverage');
    const categoryFilter = document.getElementById('coverage-category-filter');
    const coverageTable = document.getElementById('coverage-table');

    initSortableTable('coverage-table-body', renderCoverageTable);
    setupVirtualScroll('coverage-table-body', 8, buildCoverageRowHtml);

    // Event delegation for "+N lainnya" inline expand and "Rincian Cabang" modal buttons
    if (coverageTable && !coverageTable.dataset.expandWired) {
      coverageTable.dataset.expandWired = 'true';
      coverageTable.addEventListener('click', (e) => {
        const extendBtn = e.target.closest('[data-action="toggle-coverage-expand"]');
        if (extendBtn) {
          e.preventDefault();
          const code = extendBtn.getAttribute('data-code');
          if (code) {
            if (expandedCoverageItems.has(code)) {
              expandedCoverageItems.delete(code);
            } else {
              expandedCoverageItems.add(code);
            }
            renderVirtualRows('coverage-table-body', 8, buildCoverageRowHtml, false);
          }
          return;
        }

        const modalBtn = e.target.closest('[data-action="open-coverage-modal"]');
        if (modalBtn) {
          e.preventDefault();
          const code = modalBtn.getAttribute('data-code');
          if (code) openCoverageDetailModal(code);
        }
      });
    }

    // Modal close listeners
    const btnCloseModal = document.getElementById('btn-close-coverage-modal');
    const btnCloseModalBottom = document.getElementById('btn-close-coverage-modal-bottom');
    const modalBackdrop = document.getElementById('coverage-modal-backdrop');
    const modalSearch = document.getElementById('coverage-modal-search');
    const modalFilter = document.getElementById('coverage-modal-status-filter');
    const modalKpiBar = document.getElementById('coverage-modal-kpi-bar');

    if (btnCloseModal) btnCloseModal.addEventListener('click', closeCoverageDetailModal);
    if (btnCloseModalBottom) btnCloseModalBottom.addEventListener('click', closeCoverageDetailModal);
    if (modalBackdrop) {
      modalBackdrop.addEventListener('click', (e) => {
        if (e.target === modalBackdrop) closeCoverageDetailModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalBackdrop && modalBackdrop.style.display !== 'none') {
        closeCoverageDetailModal();
      }
    });

    if (modalSearch) modalSearch.addEventListener('input', renderCoverageModalOutlets);
    if (modalFilter) modalFilter.addEventListener('change', renderCoverageModalOutlets);
    if (modalKpiBar) {
      modalKpiBar.addEventListener('click', (e) => {
        const pill = e.target.closest('[data-filter-status]');
        if (pill && modalFilter) {
          modalFilter.value = pill.getAttribute('data-filter-status');
          renderCoverageModalOutlets();
        }
      });
    }

    if (daysFilter) daysFilter.addEventListener('change', loadCoverageData);
    if (statusFilter) statusFilter.addEventListener('change', renderCoverageTable);
    if (categoryFilter) categoryFilter.addEventListener('change', renderCoverageTable);
    if (searchInput) searchInput.addEventListener('input', renderCoverageTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!coverageData || !coverageData.items) {
          alert('Tidak ada data ketahanan stok untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }

        const dataToExport = Object.values(coverageData.items).map((item, i) => ({
          'No': i + 1,
          'Kode Item': item.code,
          'Nama Barang': item.name,
          'Merk': item.merk,
          'Kategori': item.itemGroup,
          'Total Stok (PCS)': item.totalStock,
          'Penjualan Harian (ADS)': item.totalADS,
          'Ketahanan Jaringan (Hari)': item.globalDoC >= 999 ? 'Tidak Ada Penjualan' : item.globalDoC
        }));

        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Ketahanan_Stok');
        const filename = `Analisa_Ketahanan_Stok_${appState.currentDate || 'Aktif'}.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // MODAL CONTROLLER: RINCIAN LENGKAP CABANG (KETAHANAN STOK)
  // ============================================================
  function openCoverageDetailModal(itemCode) {
    if (!coverageData || !coverageData.items || !coverageData.items[itemCode]) return;
    const item = coverageData.items[itemCode];
    activeCoverageModalItem = item;

    const modalBackdrop = document.getElementById('coverage-modal-backdrop');
    const titleEl = document.getElementById('coverage-modal-title');
    const subtitleEl = document.getElementById('coverage-modal-subtitle');
    const badgeMustHaveEl = document.getElementById('coverage-modal-badge-musthave');
    const searchInput = document.getElementById('coverage-modal-search');
    const statusFilter = document.getElementById('coverage-modal-status-filter');

    if (!modalBackdrop) return;

    if (titleEl) titleEl.textContent = item.name;
    if (subtitleEl) {
      const docFmt = item.globalDoC >= 999 ? '∞ (Tidak Ada Penjualan)' : `${item.globalDoC} Hari`;
      subtitleEl.innerHTML = `Kode: <strong style="color:var(--text-primary); font-family:monospace;">${escapeHtml(item.code)}</strong> · Merk: <strong style="color:var(--accent-cyan);">${escapeHtml(item.merk || '-')}</strong> · Kategori: <strong style="color:var(--text-secondary);">${escapeHtml(item.itemGroup || '-')}</strong> · Total Stok: <strong style="color:var(--text-primary);">${item.totalStock.toLocaleString('id-ID')} PCS</strong> · Penjualan Jaringan (ADS): <strong style="color:var(--status-warning);">${item.totalADS}/hr</strong> · DoC Jaringan: <strong>${docFmt}</strong>`;
    }
    if (badgeMustHaveEl) {
      badgeMustHaveEl.innerHTML = item.isMustHave
        ? `<span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 10px; padding: 2px 7px;">🔥 WAJIB ADA</span>`
        : '';
    }

    if (searchInput) searchInput.value = '';
    if (statusFilter) statusFilter.value = 'ALL';

    renderCoverageModalOutlets();

    modalBackdrop.style.display = 'flex';
    if (window.lucide) lucide.createIcons();
  }

  function closeCoverageDetailModal() {
    const modalBackdrop = document.getElementById('coverage-modal-backdrop');
    if (modalBackdrop) modalBackdrop.style.display = 'none';
    activeCoverageModalItem = null;
  }

  function renderCoverageModalOutlets() {
    if (!activeCoverageModalItem) return;
    const item = activeCoverageModalItem;
    const container = document.getElementById('coverage-modal-outlets-container');
    const kpiBar = document.getElementById('coverage-modal-kpi-bar');
    const footerStats = document.getElementById('coverage-modal-footer-stats');
    const query = (document.getElementById('coverage-modal-search')?.value || '').toLowerCase().trim();
    const statusFilter = document.getElementById('coverage-modal-status-filter')?.value || 'ALL';

    if (!container) return;

    // Tally counts across retail outlets (exclude GDG)
    const outletsList = Object.entries(item.outlets).filter(([outName]) => outName !== 'GDG');
    const counts = { OUT_OF_STOCK: 0, CRITICAL: 0, WARNING: 0, OPTIMAL: 0, OVERSTOCK: 0, IDLE: 0, DEAD_STOCK: 0 };
    outletsList.forEach(([_, o]) => {
      if (counts[o.status] !== undefined) counts[o.status]++;
    });

    if (kpiBar) {
      const activeFilter = statusFilter;
      const chipStyle = (st) => `cursor: pointer; padding: 3px 9px; font-size: 11px; border-radius: 6px; ${activeFilter === st ? 'box-shadow: 0 0 0 2px var(--accent-cyan); font-weight: 800;' : 'opacity: 0.88;'}`;
      kpiBar.innerHTML = `
        <span class="status-badge" style="background: rgba(255,255,255,0.06); color: var(--text-primary); ${chipStyle('ALL')}" data-filter-status="ALL">Semua Cabang (<strong>${outletsList.length}</strong>)</span>
        ${counts.OUT_OF_STOCK > 0 ? `<span class="status-badge badge-critical" style="${chipStyle('OUT_OF_STOCK')}" data-filter-status="OUT_OF_STOCK">🚨 Kosong (<strong>${counts.OUT_OF_STOCK}</strong>)</span>` : ''}
        ${counts.CRITICAL > 0 ? `<span class="status-badge badge-high-urgency" style="${chipStyle('CRITICAL')}" data-filter-status="CRITICAL">🔴 Kritis (<strong>${counts.CRITICAL}</strong>)</span>` : ''}
        ${counts.WARNING > 0 ? `<span class="status-badge badge-warning" style="${chipStyle('WARNING')}" data-filter-status="WARNING">🟡 Waspada (<strong>${counts.WARNING}</strong>)</span>` : ''}
        ${counts.OPTIMAL > 0 ? `<span class="status-badge badge-optimal" style="${chipStyle('OPTIMAL')}" data-filter-status="OPTIMAL">🟢 Optimal (<strong>${counts.OPTIMAL}</strong>)</span>` : ''}
        ${counts.OVERSTOCK > 0 ? `<span class="status-badge badge-overstock" style="${chipStyle('OVERSTOCK')}" data-filter-status="OVERSTOCK">🔵 Overstock (<strong>${counts.OVERSTOCK}</strong>)</span>` : ''}
        ${counts.IDLE > 0 ? `<span class="status-badge badge-deadstock" style="${chipStyle('IDLE')}" data-filter-status="IDLE">⏸️ Pasif (<strong>${counts.IDLE}</strong>)</span>` : ''}
        ${counts.DEAD_STOCK > 0 ? `<span class="status-badge" style="background: rgba(0,0,0,0.3); color: #cbd5e1; border: 1px solid #475569; ${chipStyle('DEAD_STOCK')}" data-filter-status="DEAD_STOCK">⚫ Dead Stock (<strong>${counts.DEAD_STOCK}</strong>)</span>` : ''}
      `;
    }

    const filtered = outletsList.filter(([name, o]) => {
      if (statusFilter !== 'ALL' && o.status !== statusFilter) return false;
      if (query && !name.toLowerCase().includes(query)) return false;
      return true;
    });

    // Sort: Kosong/Kritis first, then highest ADS, then name
    filtered.sort((a, b) => {
      const rank = s => s === 'OUT_OF_STOCK' ? 0 : (s === 'CRITICAL' ? 1 : (s === 'WARNING' ? 2 : (s === 'OVERSTOCK' ? 3 : 4)));
      const diff = rank(a[1].status) - rank(b[1].status);
      if (diff !== 0) return diff;
      if (b[1].ads !== a[1].ads) return b[1].ads - a[1].ads;
      return a[0].localeCompare(b[0]);
    });

    if (footerStats) {
      footerStats.textContent = `Menampilkan ${filtered.length} dari total ${outletsList.length} cabang ritel.`;
    }

    if (filtered.length === 0) {
      container.innerHTML = `<div style="text-align: center; padding: 36px 10px; color: var(--text-muted); font-size: 13px;">Tidak ada cabang yang cocok dengan filter atau pencarian.</div>`;
      return;
    }

    const cardsHtml = filtered.map(([name, o]) => {
      let statusBadge = '';
      if (o.status === 'OUT_OF_STOCK') {
        const txt = o.isMustHaveStockout && o.ads === 0 ? 'KOSONG (WAJIB ADA)' : 'KOSONG (0 PCS)';
        statusBadge = `<span class="status-badge badge-critical">${txt}</span>`;
      } else if (o.status === 'CRITICAL') {
        statusBadge = `<span class="status-badge badge-high-urgency">KRITIS (${o.doc >= 999 ? '0' : o.doc} hr)</span>`;
      } else if (o.status === 'WARNING') {
        statusBadge = `<span class="status-badge badge-warning">WASPADA (${o.doc} hr)</span>`;
      } else if (o.status === 'OPTIMAL') {
        statusBadge = `<span class="status-badge badge-optimal">OPTIMAL (${o.doc} hr)</span>`;
      } else if (o.status === 'OVERSTOCK') {
        statusBadge = `<span class="status-badge badge-overstock">OVERSTOCK (${o.doc} hr)</span>`;
      } else if (o.status === 'DEAD_STOCK') {
        statusBadge = `<span class="status-badge badge-deadstock">DEAD STOCK</span>`;
      } else {
        statusBadge = `<span class="status-badge" style="background: rgba(148,163,184,0.12); color: var(--text-muted);">PASIF / IDLE</span>`;
      }

      const docDisplay = o.doc >= 999 ? '∞' : `${o.doc} hari`;

      return `
        <div class="outlet-detail-card">
          <div class="outlet-detail-card-header">
            <span class="outlet-detail-card-name">${escapeHtml(name)}</span>
            ${statusBadge}
          </div>
          <div class="outlet-detail-card-metrics">
            <span>Stok: <strong>${o.stock.toLocaleString('id-ID')} PCS</strong></span>
            <span>Jual/Hr: <strong>${o.ads}</strong></span>
            <span>DoC: <strong>${docDisplay}</strong></span>
          </div>
        </div>
      `;
    }).join('');

    container.innerHTML = `<div class="outlets-grid-container">${cardsHtml}</div>`;
  }

  // ============================================================
  // TAB 4: PO PLANNER (RENCANA PEMBELIAN BARU)
  // ============================================================
  let poSuggestions = [];

  let poMeta = { stockDate: null, salesDateStart: null, salesDateEnd: null, salesDaysCount: 0 };
  let poManualQtyMap = {};
  let currentPOOutletModalItem = null;

  async function loadPOData() {
    const tableBody = document.getElementById('po-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat rencana belanja &amp; pantauan stok (PO)...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const daysVal = document.getElementById('po-days-filter')?.value || '7';
      let url = `/api/analytics/po?stockDate=${encodeURIComponent(appState.currentDate || '')}&includeAll=1`;

      if (daysVal === 'CUSTOM') {
        const startDate = document.getElementById('po-start-date')?.value;
        const endDate = document.getElementById('po-end-date')?.value;
        if (startDate) url += `&startDate=${encodeURIComponent(startDate)}`;
        if (endDate) url += `&endDate=${encodeURIComponent(endDate)}`;
      } else {
        url += `&days=${encodeURIComponent(daysVal)}`;
      }

      const res = await fetch(url);
      const json = await res.json();

      if (!json.success || !Array.isArray(json.suggestions)) throw new Error(json.message || 'Gagal memuat PO');

      poSuggestions = json.suggestions;
      poMeta = {
        stockDate: json.stockDate,
        salesDateStart: json.salesDateStart,
        salesDateEnd: json.salesDateEnd,
        salesDaysCount: json.salesDaysCount || 0
      };

      // Pre-fill custom date inputs if empty
      const startInput = document.getElementById('po-start-date');
      const endInput = document.getElementById('po-end-date');
      if (startInput && !startInput.value && json.salesDateStart) startInput.value = json.salesDateStart;
      if (endInput && !endInput.value && json.salesDateEnd) endInput.value = json.salesDateEnd;

      const periodInfoEl = document.getElementById('po-period-info');
      if (periodInfoEl) {
        if (json.salesDateStart && json.salesDateEnd) {
          periodInfoEl.textContent = `📅 Jual: ${formatDateDisplay(json.salesDateStart)} – ${formatDateDisplay(json.salesDateEnd)} (${json.salesDaysCount} hr) · Stok: ${formatDateDisplay(json.stockDate)}`;
        } else {
          periodInfoEl.textContent = `Stok per ${formatDateDisplay(json.stockDate)}`;
        }
      }

      const badge = document.getElementById('badge-po-count');
      if (badge) badge.textContent = json.needPoCount ?? 0;

      populatePOMerkFilter(poSuggestions);
      populateCategoryFilter('po-category-filter', json.availableItemGroups);
      renderPOTable();
    } catch (err) {
      console.error('PO load error:', err);
      tableBody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat rencana belanja: ${err.message}</td></tr>`;
    }
  }

  function populatePOMerkFilter(suggestions) {
    const filter = document.getElementById('po-merk-filter');
    if (!filter) return;
    const currentVal = filter.value;
    const merks = new Set(suggestions.map(s => s.merk).filter(Boolean));

    filter.innerHTML = '<option value="ALL">-- Semua Merk --</option>';
    Array.from(merks).sort().forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      filter.appendChild(opt);
    });
    if (merks.has(currentVal)) filter.value = currentVal;
  }

  function getFilteredPOSuggestions() {
    const statusFilter = document.getElementById('po-status-filter')?.value || 'ALL';
    const merkFilter = document.getElementById('po-merk-filter')?.value || 'ALL';
    const categoryFilter = document.getElementById('po-category-filter')?.value || 'ALL';
    const hideDiscontinue = document.getElementById('po-hide-discontinue')?.checked ?? true;
    const query = (document.getElementById('po-search-input')?.value || '').toLowerCase().trim();

    let filtered = poSuggestions.filter(s => {
      if (hideDiscontinue && s.isDiscontinue) return false;
      if (statusFilter === 'NEED_PO' && s.poStatus !== 'URGENT' && s.poStatus !== 'NEED_PO') return false;
      else if (statusFilter === 'URGENT' && s.poStatus !== 'URGENT') return false;
      else if (statusFilter === 'SAFE' && s.poStatus !== 'SAFE') return false;
      else if (statusFilter === 'NO_SALES' && s.poStatus !== 'NO_SALES') return false;
      if (merkFilter !== 'ALL' && s.merk !== merkFilter) return false;
      if (categoryFilter !== 'ALL' && s.itemGroup !== categoryFilter) return false;
      if (query && !s.itemName.toLowerCase().includes(query) && !s.itemCode.toLowerCase().includes(query)) return false;
      return true;
    });

    return applyColumnSort(filtered, 'po-table-body');
  }

  function renderPOTable() {
    const tableBody = document.getElementById('po-table-body');
    if (!tableBody) return;

    const filtered = getFilteredPOSuggestions();

    const needPoItems = filtered.filter(s => s.suggestedQty > 0).length;
    const totalSoldPcs = filtered.reduce((sum, s) => sum + (s.totalSold || 0), 0);
    const totalGdgPcs = filtered.reduce((sum, s) => sum + (s.gdgStock || 0), 0);
    const totalOutletPcs = filtered.reduce((sum, s) => sum + (s.outletStock || 0), 0);
    const totalOrderPcs = filtered.reduce((sum, s) => {
      const val = poManualQtyMap[s.itemCode] !== undefined ? poManualQtyMap[s.itemCode] : (s.suggestedQty || 0);
      return sum + val;
    }, 0);

    const statItems = document.getElementById('stat-po-items');
    const statSold = document.getElementById('stat-po-sold');
    const statStock = document.getElementById('stat-po-stock');
    const statQty = document.getElementById('stat-po-qty');

    if (statItems) statItems.textContent = needPoItems.toLocaleString('id-ID');
    if (statSold) statSold.textContent = `${totalSoldPcs.toLocaleString('id-ID')} PCS`;
    if (statStock) statStock.textContent = `${(totalGdgPcs + totalOutletPcs).toLocaleString('id-ID')} PCS`;
    if (statQty) statQty.textContent = `${totalOrderPcs.toLocaleString('id-ID')} PCS`;

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="12" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada data barang yang sesuai filter.</td></tr>`;
      return;
    }

    let rowsHtml = '';
    filtered.forEach((s, idx) => {
      let statusBadge = '';
      if (s.poStatus === 'DISCONTINUE') {
        statusBadge = `<span class="status-badge" style="background: rgba(148, 163, 184, 0.16); color: var(--text-muted);">⛔ DISCONTINUE</span>`;
      } else if (s.poStatus === 'EXPIRED') {
        statusBadge = `<span class="status-badge badge-high-urgency" title="${escapeHtml(s.poReason || '')}">💀 EXPIRED</span>`;
      } else if (s.poStatus === 'URGENT') {
        statusBadge = `<span class="status-badge badge-high-urgency">🔴 MENDESAK</span>`;
      } else if (s.poStatus === 'NEED_PO') {
        statusBadge = `<span class="status-badge badge-med-urgency">🟡 PERLU PO</span>`;
      } else if (s.poStatus === 'NO_SALES') {
        statusBadge = `<span class="status-badge" style="background: rgba(148, 163, 184, 0.12); color: var(--text-muted);">⚪ 0 TERJUAL</span>`;
      } else {
        statusBadge = `<span class="status-badge" style="background: rgba(16, 185, 129, 0.14); color: var(--status-success);">🟢 AMAN</span>`;
      }

      const mustHaveBadge = s.isMustHave
        ? ` <span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 9.5px; padding: 1px 5px;">🔥 WAJIB ADA</span>`
        : '';
      const expiredNote = s.isExpired
        ? `<div style="font-size: 10px; color: #f87171; margin-top: 2px;">MT lewat (${escapeHtml(s.expiryDate || '')}) · Dikecualikan dari PO (order MT baru)</div>`
        : '';
      const emptyInfo = s.emptyBranchesCount > 0 && !s.isDiscontinue && !s.isExpired
        ? `<div style="font-size: 10px; color: var(--status-danger); margin-top: 2px;">${s.emptyBranchesCount} cabang kosong</div>`
        : '';

      const docDisplay = s.daysLeft >= 999 ? '∞' : `${s.daysLeft} hr`;
      const docColor = s.daysLeft < 3 && s.globalADS > 0 ? 'var(--status-danger)' : (s.daysLeft < 7 && s.globalADS > 0 ? 'var(--status-warning)' : 'var(--status-success)');
      const orderVal = poManualQtyMap[s.itemCode] !== undefined ? poManualQtyMap[s.itemCode] : (s.suggestedQty || 0);

      rowsHtml += `
        <tr>
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td style="font-family: monospace; font-size: 11.5px;">${escapeHtml(s.itemCode)}</td>
          <td>
            <div style="font-weight: 700;">
              <a href="javascript:void(0)" class="outlet-name-link" data-action="open-po-outlets" data-code="${escapeHtml(s.itemCode)}" style="color: var(--text-primary); text-decoration: none; border-bottom: 1px dashed rgba(6, 182, 212, 0.45);" title="Klik untuk lihat penjualan &amp; stok real semua cabang">${escapeHtml(s.itemName)}</a>${mustHaveBadge}
            </div>
            ${expiredNote}${emptyInfo}
          </td>
          <td>
            <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(s.merk || '-')}</div>
            <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(s.itemGroup || '-')}</div>
          </td>
          <td style="text-align: right;">
            <div style="font-weight: 800; color: ${s.totalSold > 0 ? 'var(--status-warning)' : 'var(--text-muted)'}; font-size: 13px;">${(s.totalSold || 0).toLocaleString('id-ID')} <span style="font-size: 10px; font-weight: 500;">PCS</span></div>
            <div style="font-size: 10px; color: var(--text-muted);">ADS: ${s.globalADS}/hr</div>
          </td>
          <td style="text-align: right; font-weight: 700; color: ${(s.gdgStock || 0) === 0 ? 'var(--status-danger)' : 'var(--text-primary)'};">${(s.gdgStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right;">
            <button type="button" data-action="open-po-outlets" data-code="${escapeHtml(s.itemCode)}" style="background: none; border: none; padding: 0; cursor: pointer; text-align: right; color: var(--text-primary);" title="Klik untuk rincian stok &amp; penjualan per cabang">
              <div style="font-weight: 700; color: var(--accent-cyan); text-decoration: underline dotted;">${(s.outletStock || 0).toLocaleString('id-ID')}</div>
              <div style="font-size: 10px; color: var(--text-muted);">${s.outletsWithStockCount || 0} cab ada stok</div>
            </button>
          </td>
          <td style="text-align: right; font-weight: 800;">${(s.globalStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 700; color: ${docColor};">${docDisplay}</td>
          <td style="text-align: right;">
            <div style="display: inline-flex; align-items: center; gap: 4px; justify-content: flex-end;">
              <input type="number" min="0" step="1" class="po-qty-input" data-code="${escapeHtml(s.itemCode)}" value="${orderVal}" style="width: 66px; padding: 4px 6px; text-align: right; font-weight: 800; font-size: 12.5px; border-radius: 5px; border: 1px solid ${orderVal > 0 ? 'var(--accent-cyan)' : 'var(--panel-border)'}; background: var(--input-bg); color: ${orderVal > 0 ? 'var(--accent-cyan)' : 'var(--text-muted)'};">
            </div>
            ${poManualQtyMap[s.itemCode] !== undefined && poManualQtyMap[s.itemCode] !== s.suggestedQty ? `<div style="font-size: 9.5px; color: var(--text-muted);">Saran: ${s.suggestedQty}</div>` : ''}
          </td>
          <td style="text-align: center;">${statusBadge}</td>
          <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm" data-action="open-po-outlets" data-code="${escapeHtml(s.itemCode)}" style="padding: 3px 8px; font-size: 11px; white-space: nowrap;" title="Lihat penjualan &amp; stok real di seluruh cabang">
              📊 Cabang
            </button>
          </td>
        </tr>
      `;
    });

    tableBody.innerHTML = rowsHtml;
  }

  function openPOOutletModal(itemCode) {
    const item = poSuggestions.find(s => s.itemCode === itemCode);
    if (!item) return;

    currentPOOutletModalItem = item;
    const backdrop = document.getElementById('po-outlet-modal-backdrop');
    const titleEl = document.getElementById('po-outlet-modal-title');
    const badgeEl = document.getElementById('po-outlet-modal-badge');
    const subtitleEl = document.getElementById('po-outlet-modal-subtitle');
    const summaryEl = document.getElementById('po-outlet-modal-summary');
    const searchInput = document.getElementById('po-outlet-modal-search');
    const filterSelect = document.getElementById('po-outlet-modal-filter');

    if (searchInput) searchInput.value = '';
    if (filterSelect) filterSelect.value = 'ALL';

    if (titleEl) titleEl.textContent = item.itemName;
    if (badgeEl) {
      badgeEl.innerHTML = `<span style="font-family: monospace; font-size: 11px; padding: 2px 7px; border-radius: 5px; background: rgba(6, 182, 212, 0.14); color: var(--accent-cyan);">${escapeHtml(item.itemCode)}</span>`;
    }
    if (subtitleEl) {
      const periodText = poMeta.salesDateStart && poMeta.salesDateEnd
        ? `${formatDateDisplay(poMeta.salesDateStart)} – ${formatDateDisplay(poMeta.salesDateEnd)} (${poMeta.salesDaysCount} hari)`
        : `${poMeta.salesDaysCount} hari terakhir`;
      subtitleEl.textContent = `${item.merk || '-'} · ${item.itemGroup || '-'} · Periode Penjualan: ${periodText} · Stok per ${formatDateDisplay(poMeta.stockDate)}`;
    }

    if (summaryEl) {
      summaryEl.innerHTML = `
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Total Terjual (Periode)</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--status-warning);">${(item.totalSold || 0).toLocaleString('id-ID')} PCS</div>
        </div>
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Stok Gudang (GDG)</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--status-success);">${(item.gdgStock || 0).toLocaleString('id-ID')} PCS</div>
        </div>
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(6, 182, 212, 0.1); border: 1px solid rgba(6, 182, 212, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Stok Real Outlet</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--accent-cyan);">${(item.outletStock || 0).toLocaleString('id-ID')} PCS</div>
        </div>
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Cabang Stok Kosong</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--status-danger);">${item.emptyBranchesCount || 0} Cabang</div>
        </div>
      `;
    }

    renderPOOutletModalTable();
    if (backdrop) backdrop.style.display = 'flex';
    if (window.lucide) setTimeout(() => lucide.createIcons(), 20);
  }

  function closePOOutletModal() {
    const backdrop = document.getElementById('po-outlet-modal-backdrop');
    if (backdrop) backdrop.style.display = 'none';
    currentPOOutletModalItem = null;
  }

  function renderPOOutletModalTable() {
    const tbody = document.getElementById('po-outlet-modal-tbody');
    const footerEl = document.getElementById('po-outlet-modal-footer-stats');
    if (!tbody || !currentPOOutletModalItem) return;

    const list = currentPOOutletModalItem.outletBreakdown || [];
    const query = (document.getElementById('po-outlet-modal-search')?.value || '').toLowerCase().trim();
    const filterVal = document.getElementById('po-outlet-modal-filter')?.value || 'ALL';

    const filteredRaw = list.filter(o => {
      if (query && !o.outlet.toLowerCase().includes(query)) return false;
      if (filterVal === 'SOLD' && o.sold <= 0) return false;
      if (filterVal === 'HAS_STOCK' && o.stock <= 0) return false;
      if (filterVal === 'EMPTY' && o.stock > 0) return false;
      return true;
    });

    const filtered = applyColumnSort(filteredRaw, 'po-outlet-modal-tbody');

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 24px; color: var(--text-muted);">Tidak ada cabang yang sesuai filter.</td></tr>`;
      if (footerEl) footerEl.textContent = '';
      return;
    }

    let sumSold = 0;
    let sumStock = 0;
    let rowsHtml = '';

    filtered.forEach((o, idx) => {
      sumSold += o.sold || 0;
      sumStock += o.stock || 0;

      const docText = o.doc >= 999 ? '∞' : (o.ads > 0 ? `${o.doc} hr` : '-');
      let badge = '';
      if (o.isGdg) {
        badge = `<span class="status-badge" style="background: rgba(6, 182, 212, 0.14); color: var(--accent-cyan); font-size: 10px;">GUDANG</span>`;
      } else if (o.status === 'OUT_OF_STOCK') {
        badge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">KOSONG</span>`;
      } else if (o.status === 'CRITICAL') {
        badge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">KRITIS</span>`;
      } else if (o.status === 'WARNING') {
        badge = `<span class="status-badge badge-med-urgency" style="font-size: 10px;">MENIPIS</span>`;
      } else if (o.status === 'OVERSTOCK') {
        badge = `<span class="status-badge" style="background: rgba(168, 85, 247, 0.14); color: #c084fc; font-size: 10px;">OVERSTOCK</span>`;
      } else if (o.status === 'DEAD_STOCK') {
        badge = `<span class="status-badge" style="background: rgba(148, 163, 184, 0.15); color: var(--text-muted); font-size: 10px;">DEAD STOCK</span>`;
      } else if (o.stock > 0) {
        badge = `<span class="status-badge" style="background: rgba(16, 185, 129, 0.14); color: var(--status-success); font-size: 10px;">AMAN</span>`;
      } else {
        badge = `<span style="font-size: 10px; color: var(--text-muted);">-</span>`;
      }

      rowsHtml += `
        <tr style="${o.isGdg ? 'background: rgba(6, 182, 212, 0.06); font-weight: 700;' : ''}">
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td style="font-weight: 700;">${escapeHtml(o.outlet)}</td>
          <td style="text-align: right; font-weight: 700; color: ${o.sold > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};">${(o.sold || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; color: var(--text-secondary);">${o.ads || 0}</td>
          <td style="text-align: right; font-weight: 800; color: ${o.stock === 0 ? 'var(--status-danger)' : 'var(--text-primary)'};">${(o.stock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; color: var(--text-secondary);">${docText}</td>
          <td style="text-align: center;">${badge}</td>
        </tr>
      `;
    });

    rowsHtml += `
      <tr style="background: rgba(255,255,255,0.04); font-weight: 800; border-top: 2px solid var(--panel-border);">
        <td colspan="2" style="text-align: right;">TOTAL (${filtered.length} Cabang):</td>
        <td style="text-align: right; color: var(--status-warning);">${sumSold.toLocaleString('id-ID')} PCS</td>
        <td></td>
        <td style="text-align: right; color: var(--accent-cyan);">${sumStock.toLocaleString('id-ID')} PCS</td>
        <td colspan="2"></td>
      </tr>
    `;

    tbody.innerHTML = rowsHtml;
    if (footerEl) {
      footerEl.textContent = `Menampilkan ${filtered.length} dari ${list.length} cabang · Total Terjual: ${sumSold.toLocaleString('id-ID')} PCS · Total Stok: ${sumStock.toLocaleString('id-ID')} PCS`;
    }
  }

  function setupPOControls() {
    const daysFilter = document.getElementById('po-days-filter');
    const customDateGroup = document.getElementById('po-custom-date-group');
    const btnApplyDates = document.getElementById('btn-po-apply-dates');
    const statusFilter = document.getElementById('po-status-filter');
    const merkFilter = document.getElementById('po-merk-filter');
    const categoryFilter = document.getElementById('po-category-filter');
    const hideDiscontinueEl = document.getElementById('po-hide-discontinue');
    const searchInput = document.getElementById('po-search-input');
    const btnExport = document.getElementById('btn-export-po');
    const poTable = document.getElementById('po-table');

    initSortableTable('po-table-body', renderPOTable);

    if (daysFilter) {
      daysFilter.addEventListener('change', () => {
        if (daysFilter.value === 'CUSTOM') {
          if (customDateGroup) customDateGroup.style.display = 'inline-flex';
        } else {
          if (customDateGroup) customDateGroup.style.display = 'none';
          loadPOData();
        }
      });
    }

    if (btnApplyDates) {
      btnApplyDates.addEventListener('click', () => {
        const s = document.getElementById('po-start-date')?.value;
        const e = document.getElementById('po-end-date')?.value;
        if (s && e && s > e) {
          alert('Tanggal mulai tidak boleh lebih besar dari tanggal akhir.');
          return;
        }
        loadPOData();
      });
    }

    if (statusFilter) statusFilter.addEventListener('change', renderPOTable);
    if (merkFilter) merkFilter.addEventListener('change', renderPOTable);
    if (categoryFilter) categoryFilter.addEventListener('change', renderPOTable);
    if (hideDiscontinueEl) hideDiscontinueEl.addEventListener('change', renderPOTable);
    if (searchInput) searchInput.addEventListener('input', renderPOTable);

    if (poTable && !poTable.dataset.wired) {
      poTable.dataset.wired = 'true';
      poTable.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="open-po-outlets"]');
        if (btn) {
          e.preventDefault();
          const code = btn.getAttribute('data-code');
          if (code) openPOOutletModal(code);
        }
      });
      poTable.addEventListener('input', (e) => {
        if (e.target.classList.contains('po-qty-input')) {
          const code = e.target.getAttribute('data-code');
          const val = Math.max(0, parseInt(e.target.value, 10) || 0);
          if (code) poManualQtyMap[code] = val;
          // Refresh total order KPI without rebuilding DOM
          const filtered = getFilteredPOSuggestions();
          const totalOrderPcs = filtered.reduce((sum, s) => {
            const v = poManualQtyMap[s.itemCode] !== undefined ? poManualQtyMap[s.itemCode] : (s.suggestedQty || 0);
            return sum + v;
          }, 0);
          const statQty = document.getElementById('stat-po-qty');
          if (statQty) statQty.textContent = `${totalOrderPcs.toLocaleString('id-ID')} PCS`;
        }
      });
    }

    // Modal controls
    const modalBackdrop = document.getElementById('po-outlet-modal-backdrop');
    const btnCloseModal = document.getElementById('btn-close-po-outlet-modal');
    const btnCloseModalBottom = document.getElementById('btn-close-po-outlet-modal-bottom');
    const modalSearch = document.getElementById('po-outlet-modal-search');
    const modalFilter = document.getElementById('po-outlet-modal-filter');
    const modalSort = document.getElementById('po-outlet-modal-sort');
    const btnExportModal = document.getElementById('btn-export-po-outlet');

    initSortableTable('po-outlet-modal-tbody', () => {
      if (modalSort) {
        const st = columnSortState['po-outlet-modal-tbody'];
        const val = st && st.key ? `${st.key}_${st.dir}` : 'DEFAULT';
        const hasOpt = Array.from(modalSort.options).some(o => o.value === val);
        modalSort.value = hasOpt ? val : 'DEFAULT';
      }
      renderPOOutletModalTable();
    });

    if (modalSort) {
      modalSort.addEventListener('change', () => {
        const val = modalSort.value;
        const tbody = document.getElementById('po-outlet-modal-tbody');
        const table = tbody ? tbody.closest('table') : null;
        const headers = table ? Array.from(table.querySelectorAll('thead th[data-sort-key]')) : [];
        headers.forEach(h => h.classList.remove('sort-asc', 'sort-desc'));

        if (val === 'DEFAULT') {
          columnSortState['po-outlet-modal-tbody'] = { key: null, dir: 'asc' };
        } else {
          const [key, dir] = val.split('_');
          columnSortState['po-outlet-modal-tbody'] = { key, dir: dir || 'asc' };
          const activeTh = headers.find(h => h.dataset.sortKey === key);
          if (activeTh) activeTh.classList.add(dir === 'desc' ? 'sort-desc' : 'sort-asc');
        }
        renderPOOutletModalTable();
      });
    }

    if (btnCloseModal) btnCloseModal.addEventListener('click', closePOOutletModal);
    if (btnCloseModalBottom) btnCloseModalBottom.addEventListener('click', closePOOutletModal);
    if (modalBackdrop) {
      modalBackdrop.addEventListener('click', (e) => {
        if (e.target === modalBackdrop) closePOOutletModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalBackdrop && modalBackdrop.style.display !== 'none') {
        closePOOutletModal();
      }
    });
    if (modalSearch) modalSearch.addEventListener('input', renderPOOutletModalTable);
    if (modalFilter) modalFilter.addEventListener('change', renderPOOutletModalTable);

    if (btnExportModal) {
      btnExportModal.addEventListener('click', async () => {
        if (!currentPOOutletModalItem || !currentPOOutletModalItem.outletBreakdown) return;
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }
        const dataToExport = currentPOOutletModalItem.outletBreakdown.map((o, i) => ({
          'No': i + 1,
          'Cabang': o.outlet,
          'Qty Terjual (Periode)': o.sold,
          'ADS (/Hari)': o.ads,
          'Stok Real (PCS)': o.stock,
          'Ketahanan (Hari)': o.doc >= 999 ? 'Tak Terbatas' : o.doc,
          'Status': o.isGdg ? 'Gudang Pusat' : o.status
        }));
        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Rincian_Cabang');
        const safeName = currentPOOutletModalItem.itemCode.replace(/[^a-zA-Z0-9_-]/g, '_');
        XLSX.writeFile(wb, `Rincian_Cabang_${safeName}.xlsx`);
      });
    }

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        const filtered = getFilteredPOSuggestions();
        if (!filtered || filtered.length === 0) {
          alert('Tidak ada data PO untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }

        const dataToExport = filtered.map((s, i) => {
          const finalOrder = poManualQtyMap[s.itemCode] !== undefined ? poManualQtyMap[s.itemCode] : (s.suggestedQty || 0);
          return {
            'No': i + 1,
            'Kode Item': s.itemCode,
            'Nama Barang': s.itemName,
            'Merk': s.merk,
            'Kategori': s.itemGroup,
            'Terjual (Periode)': s.totalSold,
            'Penjualan/Hari (ADS)': s.globalADS,
            'Stok GDG': s.gdgStock,
            'Stok Real Outlet': s.outletStock,
            'Total Stok Jaringan': s.globalStock,
            'Sisa Ketahanan (Hari)': s.daysLeft >= 999 ? 'Aman' : s.daysLeft,
            'Saran Sistem (PO Qty)': s.suggestedQty,
            'Order Final (PO Qty)': finalOrder,
            'Status': s.poStatus
          };
        });

        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Rencana_PO');
        const filename = `Rencana_Belanja_PO_${poMeta.stockDate || appState.currentDate || 'Aktif'}.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 5: RIWAYAT STOCKOUT (POLA KEBIASAAN & BARANG KRONIS)
  // Tracks, across the daily stock reports uploaded over time, which items
  // are both fast-moving (high ADS) AND frequently out of stock — the
  // "sering laku tapi sering kosong" chronic problem items.
  // ============================================================
  let stockoutData = null;

  async function loadStockoutHistoryData() {
    const tableBody = document.getElementById('stockout-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat riwayat stockout...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('stockout-days-filter')?.value || 30;
      const res = await fetch(`/api/analytics/stockout-history?days=${encodeURIComponent(days)}`);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data riwayat stockout');

      stockoutData = json.data;
      populateStockoutMerkFilter(stockoutData.items);
      populateCategoryFilter('stockout-category-filter', stockoutData.availableItemGroups);
      renderStockoutTable();
    } catch (err) {
      console.error('Stockout history load error:', err);
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat riwayat stockout: ${err.message}</td></tr>`;
    }
  }

  function populateStockoutMerkFilter(items) {
    const filter = document.getElementById('stockout-merk-filter');
    if (!filter) return;
    const currentVal = filter.value;
    const merks = new Set(items.map(i => i.merk).filter(Boolean));

    filter.innerHTML = '<option value="ALL">-- Semua Merk --</option>';
    Array.from(merks).sort().forEach(m => {
      const opt = document.createElement('option');
      opt.value = m;
      opt.textContent = m;
      filter.appendChild(opt);
    });
    if (merks.has(currentVal)) filter.value = currentVal;
  }

  function classifyStockoutStatus(item) {
    if (item.isChronic) return 'CHRONIC';
    if (item.avgStockoutRate >= 10) return 'WATCH';
    return 'SAFE';
  }

  function renderStockoutTable() {
    const tableBody = document.getElementById('stockout-table-body');
    if (!tableBody || !stockoutData || !stockoutData.items) return;

    const items = stockoutData.items;

    // KPI summary always reflects the full (unfiltered) dataset for the selected period
    const chronicCount = items.filter(i => i.isChronic).length;
    const avgRate = items.length > 0
      ? +(items.reduce((s, i) => s + i.avgStockoutRate, 0) / items.length).toFixed(1)
      : 0;
    const worstOutletEntry = stockoutData.outletSummary && stockoutData.outletSummary[0];

    const statItems = document.getElementById('stat-stockout-items');
    const statChronic = document.getElementById('stat-stockout-chronic');
    const statAvgRate = document.getElementById('stat-stockout-avgrate');
    const statWorstOutlet = document.getElementById('stat-stockout-worstoutlet');
    const badge = document.getElementById('badge-stockout-count');

    if (statItems) statItems.textContent = items.length.toLocaleString('id-ID');
    if (statChronic) statChronic.textContent = chronicCount.toLocaleString('id-ID');
    if (statAvgRate) statAvgRate.textContent = `${avgRate}%`;
    if (statWorstOutlet) statWorstOutlet.textContent = worstOutletEntry ? `${worstOutletEntry.outlet} (${worstOutletEntry.totalStockoutDays} hr)` : '-';
    if (badge) badge.textContent = chronicCount;

    const statusFilter = document.getElementById('stockout-status-filter')?.value || 'ALL';
    const merkFilter = document.getElementById('stockout-merk-filter')?.value || 'ALL';
    const categoryFilter = document.getElementById('stockout-category-filter')?.value || 'ALL';
    const query = (document.getElementById('stockout-search-input')?.value || '').toLowerCase().trim();

    let filtered = items.filter(item => {
      if (statusFilter !== 'ALL' && classifyStockoutStatus(item) !== statusFilter) return false;
      if (merkFilter !== 'ALL' && item.merk !== merkFilter) return false;
      if (categoryFilter !== 'ALL' && item.itemGroup !== categoryFilter) return false;
      if (query) {
        const matchNameOrCode = item.name.toLowerCase().includes(query) || item.code.toLowerCase().includes(query);
        const matchWorst = (item.worstOutlet || '').toLowerCase().includes(query);
        const matchOutletList = !matchNameOrCode && !matchWorst && (item.outletDetails || []).some(o => o.outlet.toLowerCase().includes(query) && o.daysOutOfStock > 0);
        if (!matchNameOrCode && !matchWorst && !matchOutletList) return false;
      }
      return true;
    });

    filtered = applyColumnSort(filtered, 'stockout-table-body');

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada data yang sesuai filter riwayat stockout.</td></tr>`;
      return;
    }

    setVirtualItemsAndRender('stockout-table-body', filtered, 10, buildStockoutRowHtml);
  }

  // Extracted from renderStockoutTable so the virtual scroller can call it
  // per-visible-row instead of building HTML for the entire filtered list.
  function buildStockoutRowHtml(item, idx) {
    const status = classifyStockoutStatus(item);
    const statusBadge = status === 'CHRONIC'
      ? `<span class="status-badge badge-high-urgency">🔴 KRONIS</span>`
      : status === 'WATCH'
        ? `<span class="status-badge badge-med-urgency">🟡 WASPADA</span>`
        : `<span class="status-badge" style="background: rgba(16, 185, 129, 0.12); color: var(--status-success);">🟢 AMAN</span>`;

    const rateColor = item.avgStockoutRate >= 20 ? 'var(--status-danger)' : (item.avgStockoutRate >= 10 ? 'var(--status-warning)' : 'var(--status-success)');

    const problemOutlets = item.outletDetails.filter(o => o.daysOutOfStock > 0);
    const isExpanded = expandedStockoutItems.has(item.code);
    let outletBadges = '';

    if (!isExpanded) {
      outletBadges = problemOutlets.slice(0, 4)
        .map(o => `<span class="status-badge badge-critical">${escapeHtml(o.outlet)}: ${o.daysOutOfStock} hr</span>`)
        .join(' ');
      if (problemOutlets.length > 4) {
        outletBadges += ` <button type="button" class="btn-extend-badge" data-action="toggle-stockout-expand" data-code="${escapeHtml(item.code)}" title="Klik untuk membuka seluruh ${problemOutlets.length} cabang kosong">▼ +${problemOutlets.length - 4} cabang</button>`;
      }
    } else {
      outletBadges = `
        <div style="display: flex; flex-wrap: wrap; gap: 4px; align-items: center;">
          ${problemOutlets.map(o => `<span class="status-badge badge-critical">${escapeHtml(o.outlet)}: ${o.daysOutOfStock} hr</span>`).join(' ')}
          <button type="button" class="btn-collapse-badge" data-action="toggle-stockout-expand" data-code="${escapeHtml(item.code)}" title="Ciutkan rincian cabang">▲ Ciutkan</button>
        </div>
      `;
    }
    if (!outletBadges && problemOutlets.length === 0) outletBadges = '<span style="color: var(--text-muted); font-size: 11px;">Tidak pernah kosong</span>';

    const mustHaveBadge = item.isMustHave
      ? ` <span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 9.5px; padding: 1px 5px;">🔥 WAJIB ADA</span>`
      : '';

    const cellStyle = isExpanded ? 'font-size: 11.5px;' : 'font-size: 11.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;';

    return `
      <tr>
        <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
        <td style="font-family: monospace; font-size: 12px;">${escapeHtml(item.code)}</td>
        <td style="font-weight: 700;">${escapeHtml(item.name)}${mustHaveBadge}</td>
        <td>
          <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(item.merk || '-')}</div>
          <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(item.itemGroup || '-')}</div>
        </td>
        <td style="text-align: right; font-weight: 700;">${item.totalSold.toLocaleString('id-ID')}</td>
        <td style="text-align: right; color: var(--status-warning); font-weight: 700;">${item.ads}</td>
        <td style="text-align: right; font-weight: 800; color: ${rateColor};">${item.avgStockoutRate}%</td>
        <td style="font-size: 11.5px;">${escapeHtml(item.worstOutlet)}${item.maxDaysOutOfStock > 0 ? ` (${item.maxDaysOutOfStock} hr)` : ''}</td>
        <td style="text-align: center;">${statusBadge}</td>
        <td style="${cellStyle}">${outletBadges}</td>
      </tr>
    `;
  }

  function setupStockoutControls() {
    const daysFilter = document.getElementById('stockout-days-filter');
    const statusFilter = document.getElementById('stockout-status-filter');
    const merkFilter = document.getElementById('stockout-merk-filter');
    const searchInput = document.getElementById('stockout-search-input');
    const btnExport = document.getElementById('btn-export-stockout');
    const stockoutTable = document.getElementById('stockout-table');

    initSortableTable('stockout-table-body', renderStockoutTable);
    setupVirtualScroll('stockout-table-body', 10, buildStockoutRowHtml);

    if (stockoutTable && !stockoutTable.dataset.expandWired) {
      stockoutTable.dataset.expandWired = 'true';
      stockoutTable.addEventListener('click', (e) => {
        const extendBtn = e.target.closest('[data-action="toggle-stockout-expand"]');
        if (extendBtn) {
          e.preventDefault();
          const code = extendBtn.getAttribute('data-code');
          if (code) {
            if (expandedStockoutItems.has(code)) {
              expandedStockoutItems.delete(code);
            } else {
              expandedStockoutItems.add(code);
            }
            renderVirtualRows('stockout-table-body', 10, buildStockoutRowHtml, false);
          }
        }
      });
    }

    if (daysFilter) daysFilter.addEventListener('change', loadStockoutHistoryData);
    const categoryFilter = document.getElementById('stockout-category-filter');

    if (statusFilter) statusFilter.addEventListener('change', renderStockoutTable);
    if (merkFilter) merkFilter.addEventListener('change', renderStockoutTable);
    if (categoryFilter) categoryFilter.addEventListener('change', renderStockoutTable);
    if (searchInput) searchInput.addEventListener('input', renderStockoutTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!stockoutData || !stockoutData.items || stockoutData.items.length === 0) {
          alert('Tidak ada data riwayat stockout untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }

        const dataToExport = stockoutData.items.map((item, i) => ({
          'No': i + 1,
          'Kode Item': item.code,
          'Nama Barang': item.name,
          'Merk': item.merk,
          'Kategori': item.itemGroup,
          'Total Terjual': item.totalSold,
          'Penjualan/Hari (ADS)': item.ads,
          'Rata-rata Kekosongan (%)': item.avgStockoutRate,
          'Cabang Terparah': item.worstOutlet,
          'Hari Kosong Terparah': item.maxDaysOutOfStock,
          'Status': item.isChronic ? 'Kronis' : (item.avgStockoutRate >= 10 ? 'Waspada' : 'Aman')
        }));

        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Riwayat_Stockout');
        const filename = `Riwayat_Stockout_${stockoutData.days}hari.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 6: ANALISA ABC & AGING STOK
  // ============================================================
  let abcAgingData = null;

  async function loadABCAgingData() {
    const tableBody = document.getElementById('abc-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat analisa ABC & aging stok...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('abc-days-filter')?.value || 90;
      const res = await fetch(`/api/analytics/abc-aging?days=${encodeURIComponent(days)}`);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data ABC & aging');

      abcAgingData = json.data;
      populateCategoryFilter('abc-category-filter', abcAgingData.availableItemGroups);
      renderABCTable();
    } catch (err) {
      console.error('ABC/Aging load error:', err);
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat analisa: ${err.message}</td></tr>`;
    }
  }

  const AGING_BUCKET_BADGES = {
    FRESH: '<span class="status-badge" style="background: rgba(16, 185, 129, 0.12); color: var(--status-success);">🟢 Segar (&le; 7 Hr)</span>',
    SLOW_7_14: '<span class="status-badge badge-med-urgency">🟡 Lambat (8-14 Hr)</span>',
    AGING_15_30: '<span class="status-badge" style="background: rgba(245, 158, 11, 0.15); color: var(--status-warning);">🟠 Macet (15-30 Hr)</span>',
    DEAD_STOCK: '<span class="status-badge badge-high-urgency">🔴 Dead Stock (&gt; 30 Hr)</span>',
    NEVER_SOLD: '<span class="status-badge" style="background: rgba(107, 114, 128, 0.15); color: var(--text-muted);">⚪ Belum Pernah</span>'
  };

  function renderABCTable() {
    const tableBody = document.getElementById('abc-table-body');
    if (!tableBody || !abcAgingData || !abcAgingData.items) return;

    const items = abcAgingData.items;
    const classACount = items.filter(i => i.abcClass === 'A').length;
    const deadStockItems = items.filter(i => i.agingBucket === 'DEAD_STOCK');
    const neverSoldItems = items.filter(i => i.agingBucket === 'NEVER_SOLD');
    const deadValue = deadStockItems.reduce((s, i) => s + i.estimatedValue, 0) + neverSoldItems.reduce((s, i) => s + i.estimatedValue, 0);

    const statDeadValue = document.getElementById('stat-abc-deadvalue');
    const statClassA = document.getElementById('stat-abc-classa');
    const statDeadCount = document.getElementById('stat-abc-deadcount');
    const statNeverSold = document.getElementById('stat-abc-neversold');
    const badge = document.getElementById('badge-deadstock-count');

    if (statDeadValue) statDeadValue.textContent = `Rp ${deadValue.toLocaleString('id-ID')}`;
    if (statClassA) statClassA.textContent = classACount.toLocaleString('id-ID');
    if (statDeadCount) statDeadCount.textContent = deadStockItems.length.toLocaleString('id-ID');
    if (statNeverSold) statNeverSold.textContent = neverSoldItems.length.toLocaleString('id-ID');
    if (badge) badge.textContent = deadStockItems.length + neverSoldItems.length;

    const classFilter = document.getElementById('abc-class-filter')?.value || 'ALL';
    const agingFilter = document.getElementById('abc-aging-filter')?.value || 'ALL';
    const categoryFilter = document.getElementById('abc-category-filter')?.value || 'ALL';
    const query = (document.getElementById('abc-search-input')?.value || '').toLowerCase().trim();

    let filtered = items.filter(item => {
      if (classFilter !== 'ALL' && item.abcClass !== classFilter) return false;
      if (agingFilter !== 'ALL' && item.agingBucket !== agingFilter) return false;
      if (categoryFilter !== 'ALL' && item.itemGroup !== categoryFilter) return false;
      if (query && !item.name.toLowerCase().includes(query) && !item.code.toLowerCase().includes(query)) return false;
      return true;
    });

    filtered = applyColumnSort(filtered, 'abc-table-body');

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada data yang sesuai filter.</td></tr>`;
      return;
    }

    setVirtualItemsAndRender('abc-table-body', filtered, 10, buildABCRowHtml);
  }

  // Extracted from renderABCTable so the virtual scroller can call it
  // per-visible-row instead of building HTML for the entire filtered list.
  function buildABCRowHtml(item, idx) {
    const classColor = item.abcClass === 'A' ? 'var(--status-success)' : item.abcClass === 'B' ? 'var(--status-warning)' : item.abcClass === 'C' ? 'var(--text-secondary)' : 'var(--text-muted)';
    const agingCell = `${AGING_BUCKET_BADGES[item.agingBucket] || ''}${!item.neverSold ? `<div style="margin-top: 3px; color: var(--text-secondary); font-size: 11px;">${item.agingDays} hari</div>` : ''}`;

    const mustHaveBadge = item.isMustHave
      ? ` <span class="status-badge" style="background: rgba(239, 68, 68, 0.16); color: #f87171; font-size: 9.5px; padding: 1px 5px;">🔥 WAJIB ADA</span>`
      : '';

    return `
      <tr>
        <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
        <td style="font-family: monospace; font-size: 12px;">${escapeHtml(item.code)}</td>
        <td style="font-weight: 700;">${escapeHtml(item.name)}${mustHaveBadge}</td>
        <td>
          <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(item.merk || '-')}</div>
          <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(item.itemGroup || '-')}</div>
        </td>
        <td style="text-align: right; font-weight: 700;">${item.currentStock.toLocaleString('id-ID')}</td>
        <td style="text-align: center; font-weight: 800; color: ${classColor};">${item.abcClass}</td>
        <td style="text-align: right; color: var(--status-success);">Rp ${item.revenueInWindow.toLocaleString('id-ID')}</td>
        <td style="font-size: 11.5px;">${item.neverSold ? '-' : formatDateDisplay(item.lastSaleDate)}</td>
        <td style="text-align: right;">${agingCell}</td>
        <td style="text-align: right; font-weight: 800; color: var(--accent-cyan);">Rp ${item.estimatedValue.toLocaleString('id-ID')}</td>
      </tr>
    `;
  }

  function setupABCControls() {
    const daysFilter = document.getElementById('abc-days-filter');
    const classFilter = document.getElementById('abc-class-filter');
    const agingFilter = document.getElementById('abc-aging-filter');
    const searchInput = document.getElementById('abc-search-input');
    const btnExport = document.getElementById('btn-export-abc');

    const categoryFilter = document.getElementById('abc-category-filter');

    initSortableTable('abc-table-body', renderABCTable);
    setupVirtualScroll('abc-table-body', 10, buildABCRowHtml);

    if (daysFilter) daysFilter.addEventListener('change', loadABCAgingData);
    if (classFilter) classFilter.addEventListener('change', renderABCTable);
    if (agingFilter) agingFilter.addEventListener('change', renderABCTable);
    if (categoryFilter) categoryFilter.addEventListener('change', renderABCTable);
    if (searchInput) searchInput.addEventListener('input', renderABCTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!abcAgingData || !abcAgingData.items || abcAgingData.items.length === 0) {
          alert('Tidak ada data ABC & aging untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }
        const dataToExport = abcAgingData.items.map((item, i) => ({
          'No': i + 1,
          'Kode Item': item.code,
          'Nama Barang': item.name,
          'Merk': item.merk,
          'Kategori': item.itemGroup,
          'Stok Saat Ini': item.currentStock,
          'Kelas ABC': item.abcClass,
          'Kontribusi Omzet': item.revenueInWindow,
          'Terakhir Terjual': item.neverSold ? 'Belum Pernah' : item.lastSaleDate,
          'Umur Stok (Hari)': item.neverSold ? '-' : item.agingDays,
          'Status Aging': item.agingBucket,
          'Estimasi Nilai Tertahan': item.estimatedValue
        }));
        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'ABC_Aging_Stok');
        const filename = `Analisa_ABC_Aging_${abcAgingData.days}hari.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 7: PERBANDINGAN PERFORMA ANTAR-CABANG
  // ============================================================
  let outletPerfData = null;

  async function loadOutletPerformanceData() {
    const tableBody = document.getElementById('outlet-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat performa cabang...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('outlet-days-filter')?.value || 30;
      const category = document.getElementById('outlet-category-filter')?.value || 'ALL';
      const categoryParam = category !== 'ALL' ? `&itemGroup=${encodeURIComponent(category)}` : '';
      const res = await fetch(`/api/analytics/outlet-performance?days=${encodeURIComponent(days)}${categoryParam}`);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data performa cabang');

      outletPerfData = json.data;
      populateCategoryFilter('outlet-category-filter', outletPerfData.availableItemGroups);
      renderOutletTable();
    } catch (err) {
      console.error('Outlet performance load error:', err);
      tableBody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat performa cabang: ${err.message}</td></tr>`;
    }
  }

  function renderOutletTable() {
    const tableBody = document.getElementById('outlet-table-body');
    if (!tableBody || !outletPerfData || !outletPerfData.outlets) return;

    const outlets = outletPerfData.outlets;
    const topOutlet = outlets[0];
    const attentionCount = outlets.filter(o => o.needsAttention).length;

    const statTop = document.getElementById('stat-outlet-top');
    const statAttention = document.getElementById('stat-outlet-attention');
    const statRevenue = document.getElementById('stat-outlet-revenue');
    const statAvgStockout = document.getElementById('stat-outlet-avgstockout');

    if (statTop) statTop.textContent = topOutlet ? topOutlet.outlet : '-';
    if (statAttention) statAttention.textContent = attentionCount;
    if (statRevenue) statRevenue.textContent = `Rp ${outletPerfData.totalNetworkRevenue.toLocaleString('id-ID')}`;
    if (statAvgStockout) statAvgStockout.textContent = `${outletPerfData.avgStockoutRate}%`;

    const statusFilter = document.getElementById('outlet-status-filter')?.value || 'ALL';
    const query = (document.getElementById('outlet-search-input')?.value || '').toLowerCase().trim();

    let filtered = outlets.filter(o => {
      if (statusFilter === 'ATTENTION' && !o.needsAttention) return false;
      if (query && !o.outlet.toLowerCase().includes(query)) return false;
      return true;
    });

    filtered = applyColumnSort(filtered, 'outlet-table-body');

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada cabang yang sesuai filter.</td></tr>`;
      return;
    }

    let rowsHtml = '';
    filtered.forEach(o => {
      const statusBadge = o.needsAttention
        ? `<button type="button" class="btn-diagnose-outlet btn-diagnose-attention" data-action="diagnose-outlet" data-outlet="${escapeHtml(o.outlet)}" title="Klik untuk melihat diagnosa detail & tindak lanjut">
             <span>🔴 Perlu Perhatian</span>
             <span style="font-size: 9.5px; opacity: 0.85; margin-left: 2px;">(${o.emptyCount || 0} kosong · ${o.incomingTransferCount || 0} tf)</span>
           </button>`
        : `<button type="button" class="btn-diagnose-outlet btn-diagnose-healthy" data-action="diagnose-outlet" data-outlet="${escapeHtml(o.outlet)}" title="Klik untuk melihat performa detail">
             <span>🟢 Sehat</span>
           </button>`;

      const actionBtn = `
        <button type="button" class="btn btn-secondary btn-sm" data-action="diagnose-outlet" data-outlet="${escapeHtml(o.outlet)}" style="padding: 3px 8px; font-size: 11px; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px;" title="Buka diagnosa & link tindak lanjut">
          <i data-lucide="stethoscope" style="width: 12px; height: 12px; color: var(--accent-cyan);"></i>
          <span>Diagnosa &amp; Aksi</span>
        </button>
      `;

      rowsHtml += `
        <tr>
          <td style="text-align: center; color: var(--text-muted); font-weight: 700;">#${o.rank}</td>
          <td style="font-weight: 700;">
            <a href="javascript:void(0)" class="outlet-name-link" data-action="diagnose-outlet" data-outlet="${escapeHtml(o.outlet)}" style="color: var(--text-primary); text-decoration: none; border-bottom: 1px dashed var(--accent-cyan);" title="Klik untuk diagnosa detail cabang">${escapeHtml(o.outlet)}</a>
          </td>
          <td style="text-align: right; font-weight: 700; color: var(--status-success);">Rp ${o.revenue.toLocaleString('id-ID')}</td>
          <td style="text-align: right;">Rp ${o.profit.toLocaleString('id-ID')}</td>
          <td style="text-align: right;">${o.qty.toLocaleString('id-ID')}</td>
          <td style="text-align: right;">${o.txCount.toLocaleString('id-ID')}</td>
          <td style="text-align: right;">${o.currentStock.toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 700; color: var(--accent-cyan);">${o.revenueSharePct}%</td>
          <td style="text-align: right; font-weight: 700; color: ${o.stockoutRate >= 20 ? 'var(--status-danger)' : 'var(--text-primary)'};">${o.stockoutRate}%</td>
          <td style="text-align: center;">${statusBadge}</td>
          <td style="text-align: center;">${actionBtn}</td>
        </tr>
      `;
    });

    tableBody.innerHTML = rowsHtml;
    if (window.lucide) {
      setTimeout(() => lucide.createIcons(), 20);
    }
  }

  // ============================================================
  // OUTLET DETAIL & ACTIONABLE DIAGNOSTICS MODAL
  // ============================================================
  let currentModalOutlet = null;
  let currentModalItemTab = 'EMPTY'; // 'EMPTY' | 'CRITICAL' | 'DEAD_STOCK' | 'INCOMING_TRANSFER'

  function openOutletDetailModal(outletName) {
    if (!outletPerfData || !outletPerfData.outlets) return;
    const outletData = outletPerfData.outlets.find(o => o.outlet === outletName);
    if (!outletData) return;

    currentModalOutlet = outletData;
    // Default active item tab: choose the first non-empty category
    if (outletData.emptyCount > 0) currentModalItemTab = 'EMPTY';
    else if (outletData.criticalCount > 0) currentModalItemTab = 'CRITICAL';
    else if (outletData.incomingTransferCount > 0) currentModalItemTab = 'INCOMING_TRANSFER';
    else currentModalItemTab = 'DEAD_STOCK';

    const backdrop = document.getElementById('outlet-modal-backdrop');
    const titleEl = document.getElementById('outlet-modal-title');
    const badgeStatusEl = document.getElementById('outlet-modal-badge-status');
    const subtitleEl = document.getElementById('outlet-modal-subtitle');
    const reasonsBoxEl = document.getElementById('outlet-modal-reasons-box');
    const actionsGridEl = document.getElementById('outlet-modal-actions-grid');
    const footerStatsEl = document.getElementById('outlet-modal-footer-stats');

    if (titleEl) titleEl.textContent = `Diagnosa Cabang: ${outletData.outlet}`;
    if (badgeStatusEl) {
      badgeStatusEl.innerHTML = outletData.needsAttention
        ? `<span class="status-badge badge-high-urgency">🔴 Perlu Perhatian</span>`
        : `<span class="status-badge" style="background: rgba(16, 185, 129, 0.12); color: var(--status-success);">🟢 Performa Sehat</span>`;
    }

    if (subtitleEl) {
      subtitleEl.innerHTML = `
        Peringkat <strong>#${outletData.rank}</strong> dari ${outletPerfData.outlets.length} cabang · 
        Omzet <strong>Rp ${outletData.revenue.toLocaleString('id-ID')}</strong> (${outletData.revenueSharePct}% kontribusi) · 
        Total Stok <strong>${outletData.currentStock.toLocaleString('id-ID')} PCS</strong> · 
        Kekosongan <strong>${outletData.stockoutRate}%</strong>
      `;
    }

    // Render Diagnosa Masalah Cabang
    if (reasonsBoxEl) {
      const reasons = outletData.attentionReasons || [];
      if (!outletData.needsAttention) {
        reasonsBoxEl.innerHTML = `
          <div class="outlet-reasons-alert" style="background: rgba(16, 185, 129, 0.08); border-color: rgba(16, 185, 129, 0.3);">
            <div style="color: var(--status-success); font-size: 18px;"><i data-lucide="check-circle-2"></i></div>
            <div style="flex: 1;">
              <div class="outlet-reasons-alert-title" style="color: var(--status-success);">Performa Cabang Baik &amp; Terkendali</div>
              <div style="font-size: 11.5px; color: var(--text-secondary); margin-bottom: 6px;">Tingkat kekosongan stok berada di bawah batas toleransi dan kontribusi omzet kuat. Berikut ringkasan operasional stok:</div>
              ${reasons.length > 0 ? `<ul class="outlet-reasons-list">${reasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}</ul>` : ''}
            </div>
          </div>
        `;
      } else {
        reasonsBoxEl.innerHTML = `
          <div class="outlet-reasons-alert">
            <div style="color: var(--status-danger); font-size: 18px;"><i data-lucide="alert-triangle"></i></div>
            <div style="flex: 1;">
              <div class="outlet-reasons-alert-title">Temuan Diagnosa &amp; Penyebab Perlu Perhatian:</div>
              <ul class="outlet-reasons-list">
                ${reasons.map(r => `<li>${escapeHtml(r)}</li>`).join('')}
              </ul>
            </div>
          </div>
        `;
      }
    }

    // Action Cards: Deep-links to follow up
    if (actionsGridEl) {
      actionsGridEl.innerHTML = `
        <div class="outlet-action-card ${outletData.incomingTransferCount > 0 ? 'primary' : ''}" data-target-action="jump-rebalance" data-outlet="${escapeHtml(outletData.outlet)}">
          <div>
            <div class="outlet-action-card-header">
              <i data-lucide="truck" style="width: 15px; height: 15px; color: var(--status-warning);"></i>
              <span>Transfer Masuk (${outletData.incomingTransferCount} Rekomendasi)</span>
            </div>
            <div class="outlet-action-card-desc">
              Tersedia total ${outletData.incomingTransferQty} PCS dari cabang surplus untuk dikirim ke cabang ini.
            </div>
          </div>
          <div class="outlet-action-card-btn">
            <span>Buka Saran Transfer</span>
            <i data-lucide="arrow-right" style="width: 12px; height: 12px;"></i>
          </div>
        </div>

        <div class="outlet-action-card" data-target-action="jump-coverage" data-outlet="${escapeHtml(outletData.outlet)}">
          <div>
            <div class="outlet-action-card-header">
              <i data-lucide="hourglass" style="width: 15px; height: 15px; color: var(--status-danger);"></i>
              <span>Ketahanan Stok (${outletData.emptyCount} Kosong)</span>
            </div>
            <div class="outlet-action-card-desc">
              Tinjau Days of Coverage (DoC) dan estimasi kehabisan stok per produk di cabang ini.
            </div>
          </div>
          <div class="outlet-action-card-btn">
            <span>Buka Ketahanan (DoC)</span>
            <i data-lucide="arrow-right" style="width: 12px; height: 12px;"></i>
          </div>
        </div>

        <div class="outlet-action-card" data-target-action="jump-stockout" data-outlet="${escapeHtml(outletData.outlet)}">
          <div>
            <div class="outlet-action-card-header">
              <i data-lucide="history" style="width: 15px; height: 15px; color: #a855f7;"></i>
              <span>Riwayat Stockout (${outletData.stockoutRate}%)</span>
            </div>
            <div class="outlet-action-card-desc">
              Evaluasi barang yang sering atau kronis kosong di cabang ini selama periode analisis.
            </div>
          </div>
          <div class="outlet-action-card-btn">
            <span>Buka Riwayat Stockout</span>
            <i data-lucide="arrow-right" style="width: 12px; height: 12px;"></i>
          </div>
        </div>

        <div class="outlet-action-card" data-target-action="jump-matrix" data-outlet="${escapeHtml(outletData.outlet)}">
          <div>
            <div class="outlet-action-card-header">
              <i data-lucide="layout-grid" style="width: 15px; height: 15px; color: var(--accent-cyan);"></i>
              <span>Matriks Stok Cabang</span>
            </div>
            <div class="outlet-action-card-desc">
              Langsung scroll &amp; sorot kolom stok ${escapeHtml(outletData.outlet)} pada matriks utama.
            </div>
          </div>
          <div class="outlet-action-card-btn">
            <span>Lihat Kolom Matriks</span>
            <i data-lucide="arrow-right" style="width: 12px; height: 12px;"></i>
          </div>
        </div>
      `;

      // Wire click handlers for cards
      actionsGridEl.querySelectorAll('[data-target-action]').forEach(card => {
        card.addEventListener('click', () => {
          const act = card.getAttribute('data-target-action');
          const out = card.getAttribute('data-outlet');
          if (act === 'jump-rebalance') jumpToRebalance(out);
          else if (act === 'jump-coverage') jumpToCoverage(out);
          else if (act === 'jump-stockout') jumpToStockoutHistory(out);
          else if (act === 'jump-matrix') jumpToStockMatrix(out);
        });
      });
    }

    if (footerStatsEl) {
      footerStatsEl.textContent = `Menampilkan data cabang ${outletData.outlet} · ${outletData.emptyCount} SKU kosong, ${outletData.criticalCount} kritis, ${outletData.incomingTransferCount} saran transfer masuk.`;
    }

    renderOutletModalItemBreakdown();

    if (backdrop) backdrop.style.display = 'flex';
    if (window.lucide) {
      setTimeout(() => lucide.createIcons(), 30);
    }
  }

  function closeOutletDetailModal() {
    const backdrop = document.getElementById('outlet-modal-backdrop');
    if (backdrop) backdrop.style.display = 'none';
    currentModalOutlet = null;
  }

  function renderOutletModalItemBreakdown() {
    if (!currentModalOutlet) return;
    const outletData = currentModalOutlet;
    const tabsContainer = document.getElementById('outlet-modal-item-tabs');
    const itemsContainer = document.getElementById('outlet-modal-items-container');
    if (!tabsContainer || !itemsContainer) return;

    const prob = outletData.problematicItems || { empty: [], critical: [], deadStock: [] };
    const emptyList = prob.empty || [];
    const criticalList = prob.critical || [];
    const deadStockList = prob.deadStock || [];
    const incomingList = outletData.incomingTransfers || [];

    const tabs = [
      { key: 'EMPTY', label: '🚨 Stok Kosong', count: emptyList.length },
      { key: 'CRITICAL', label: '⚠️ Stok Kritis', count: criticalList.length },
      { key: 'DEAD_STOCK', label: '📦 Dead Stock', count: deadStockList.length },
      { key: 'INCOMING_TRANSFER', label: '🚚 Transfer Masuk', count: incomingList.length }
    ];

    tabsContainer.innerHTML = tabs.map(t => {
      const isActive = currentModalItemTab === t.key;
      return `
        <button type="button" class="btn btn-secondary btn-sm ${isActive ? 'active' : ''}" data-item-tab="${t.key}" style="padding: 3px 9px; font-size: 11px; ${isActive ? 'background: var(--accent-cyan); color: #000; font-weight: 700; border-color: var(--accent-cyan);' : ''}">
          <span>${t.label}</span>
          <span class="badge" style="margin-left: 3px; font-size: 10px; padding: 1px 5px; border-radius: 10px; background: ${isActive ? 'rgba(0,0,0,0.2)' : 'rgba(255,255,255,0.08)'};">${t.count}</span>
        </button>
      `;
    }).join('');

    tabsContainer.querySelectorAll('[data-item-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        currentModalItemTab = btn.getAttribute('data-item-tab');
        renderOutletModalItemBreakdown();
      });
    });

    let currentList = [];
    if (currentModalItemTab === 'EMPTY') currentList = emptyList;
    else if (currentModalItemTab === 'CRITICAL') currentList = criticalList;
    else if (currentModalItemTab === 'DEAD_STOCK') currentList = deadStockList;
    else if (currentModalItemTab === 'INCOMING_TRANSFER') currentList = incomingList;

    if (currentList.length === 0) {
      itemsContainer.innerHTML = `<div style="text-align: center; padding: 25px; color: var(--text-muted); font-size: 12px;">Tidak ada produk dalam kategori ini untuk cabang ${escapeHtml(outletData.outlet)}.</div>`;
      return;
    }

    if (currentModalItemTab === 'INCOMING_TRANSFER') {
      let rows = incomingList.map((item, idx) => `
        <tr>
          <td style="text-align: center; color: var(--text-muted); font-size: 11px;">${idx + 1}</td>
          <td style="font-weight: 700; font-size: 11.5px;">
            <div>${escapeHtml(item.itemName)}</div>
            <div style="font-size: 10px; color: var(--text-muted); font-family: monospace;">${escapeHtml(item.itemCode)}</div>
          </td>
          <td style="font-size: 11px; color: var(--accent-cyan); font-weight: 600;">${escapeHtml(item.fromOutlet)}</td>
          <td style="text-align: right; font-weight: 800; color: var(--status-warning); font-size: 12px;">+${item.qty} PCS</td>
          <td style="text-align: center;">
            <span class="status-badge ${item.urgency === 'HIGH' ? 'badge-high-urgency' : 'badge-normal-urgency'}" style="font-size: 10px; padding: 2px 6px;">
              ${item.urgency === 'HIGH' ? '🔴 KRITIS' : '🟡 NORMAL'}
            </span>
          </td>
          <td style="font-size: 10.5px; color: var(--text-secondary); max-width: 220px;">${escapeHtml(item.reason || '-')}</td>
          <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm" data-action="jump-item-transfer" data-item="${escapeHtml(item.itemCode)}" style="padding: 2px 7px; font-size: 10.5px; white-space: nowrap;">
              Buka Transfer &rarr;
            </button>
          </td>
        </tr>
      `).join('');

      itemsContainer.innerHTML = `
        <table class="analytics-table" style="font-size: 11.5px; width: 100%;">
          <thead>
            <tr>
              <th style="width: 35px; text-align: center;">No</th>
              <th>Nama &amp; Kode Produk</th>
              <th>Dari Cabang Asal</th>
              <th style="text-align: right;">Qty Transfer</th>
              <th style="text-align: center;">Urgensi</th>
              <th>Alasan Saran</th>
              <th style="text-align: center; width: 110px;">Aksi</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    } else {
      let rows = currentList.map((item, idx) => {
        const mustHaveBadge = item.isMustHave
          ? `<span class="must-have-badge" style="font-size: 9px; padding: 1px 4px; margin-left: 4px;">🔥 WAJIB ADA</span>`
          : '';
        const docText = item.status === 'DEAD_STOCK'
          ? `<span style="color: var(--text-muted);">Dead Stock (${item.agingDays || 0} hr)</span>`
          : (item.stock === 0 ? `<span style="color: var(--status-danger); font-weight: 700;">0 Hari (KOSONG)</span>` : `<span style="color: var(--status-warning); font-weight: 700;">${item.doc || 0} Hari</span>`);

        return `
          <tr>
            <td style="text-align: center; color: var(--text-muted); font-size: 11px;">${idx + 1}</td>
            <td style="font-weight: 700; font-size: 11.5px;">
              <div>${escapeHtml(item.name)}${mustHaveBadge}</div>
              <div style="font-size: 10px; color: var(--text-muted); font-family: monospace;">${escapeHtml(item.code)} · ${escapeHtml(item.merk || '-')}</div>
            </td>
            <td style="font-size: 11px; color: var(--text-secondary);">${escapeHtml(item.itemGroup || '-')}</td>
            <td style="text-align: right; font-weight: 700; color: var(--status-warning); font-size: 11.5px;">${item.ads || 0} /hr</td>
            <td style="text-align: right; font-weight: 800; font-size: 11.5px; color: ${item.stock === 0 ? 'var(--status-danger)' : 'var(--text-primary)'};">${(item.stock || 0).toLocaleString('id-ID')} PCS</td>
            <td style="font-size: 11px;">${docText}</td>
            <td style="text-align: center;">
              <button type="button" class="btn btn-secondary btn-sm" data-action="jump-item-transfer" data-item="${escapeHtml(item.code)}" style="padding: 2px 7px; font-size: 10.5px; white-space: nowrap;">
                Cari Transfer &rarr;
              </button>
            </td>
          </tr>
        `;
      }).join('');

      itemsContainer.innerHTML = `
        <table class="analytics-table" style="font-size: 11.5px; width: 100%;">
          <thead>
            <tr>
              <th style="width: 35px; text-align: center;">No</th>
              <th>Nama &amp; Kode Produk</th>
              <th>Kategori</th>
              <th style="text-align: right;">Laju Jual (ADS)</th>
              <th style="text-align: right;">Stok Cabang Ini</th>
              <th>Ketahanan Stok</th>
              <th style="text-align: center; width: 110px;">Aksi</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    }

    // Bind item action buttons inside table
    itemsContainer.querySelectorAll('[data-action="jump-item-transfer"]').forEach(btn => {
      btn.addEventListener('click', () => {
        const itemCode = btn.getAttribute('data-item');
        jumpToRebalance(outletData.outlet, itemCode);
      });
    });
  }

  // ============================================================
  // DEEP-LINK JUMP HELPERS
  // ============================================================
  function jumpToRebalance(outletName, itemCode = null) {
    closeOutletDetailModal();
    const tabBtn = document.querySelector('.tab-btn[data-tab="rebalance"]');
    if (tabBtn) tabBtn.click();

    setTimeout(() => {
      const searchInput = document.getElementById('rebalance-search-input');
      if (searchInput) {
        searchInput.value = itemCode || outletName;
        renderRebalanceTable();
        const panel = document.getElementById('tab-panel-rebalance');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 150);
  }

  function jumpToCoverage(outletName, statusFilter = 'ALL') {
    closeOutletDetailModal();
    const tabBtn = document.querySelector('.tab-btn[data-tab="coverage"]');
    if (tabBtn) tabBtn.click();

    setTimeout(() => {
      const searchInput = document.getElementById('coverage-search-input');
      const statusSelect = document.getElementById('coverage-status-filter');
      if (statusSelect && statusFilter !== 'ALL') statusSelect.value = statusFilter;
      if (searchInput) {
        searchInput.value = outletName;
        renderCoverageTable();
        const panel = document.getElementById('tab-panel-coverage');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 150);
  }

  function jumpToStockoutHistory(outletName) {
    closeOutletDetailModal();
    const tabBtn = document.querySelector('.tab-btn[data-tab="stockout-history"]');
    if (tabBtn) tabBtn.click();

    setTimeout(() => {
      const searchInput = document.getElementById('stockout-search-input');
      if (searchInput) {
        searchInput.value = outletName;
        renderStockoutTable();
        const panel = document.getElementById('tab-panel-stockout-history');
        if (panel) panel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }, 150);
  }

  function jumpToStockMatrix(outletName) {
    closeOutletDetailModal();
    const tabBtn = document.querySelector('.tab-btn[data-tab="stock-matrix"]');
    if (tabBtn) tabBtn.click();

    setTimeout(() => {
      const th = document.querySelector(`#stock-table th[data-outlet="${CSS.escape(outletName)}"]`);
      if (th) {
        th.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
        th.classList.add('column-highlight-pulse');
        setTimeout(() => th.classList.remove('column-highlight-pulse'), 3000);
      }
    }, 200);
  }

  function setupOutletPerformanceControls() {
    const daysFilter = document.getElementById('outlet-days-filter');
    const categoryFilter = document.getElementById('outlet-category-filter');
    const statusFilter = document.getElementById('outlet-status-filter');
    const searchInput = document.getElementById('outlet-search-input');
    const btnExport = document.getElementById('btn-export-outlet');

    initSortableTable('outlet-table-body', renderOutletTable);

    if (daysFilter) daysFilter.addEventListener('change', loadOutletPerformanceData);
    if (categoryFilter) categoryFilter.addEventListener('change', loadOutletPerformanceData);
    if (statusFilter) statusFilter.addEventListener('change', renderOutletTable);
    if (searchInput) searchInput.addEventListener('input', renderOutletTable);

    const outletTable = document.getElementById('outlet-table');
    if (outletTable && !outletTable.dataset.diagnoseWired) {
      outletTable.dataset.diagnoseWired = 'true';
      outletTable.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action="diagnose-outlet"]');
        if (btn) {
          e.preventDefault();
          const outletName = btn.getAttribute('data-outlet');
          if (outletName) openOutletDetailModal(outletName);
        }
      });
    }

    // Modal close listeners
    const modalBackdrop = document.getElementById('outlet-modal-backdrop');
    const btnCloseModal = document.getElementById('btn-close-outlet-modal');
    const btnCloseModalBottom = document.getElementById('btn-close-outlet-modal-bottom');

    if (btnCloseModal) btnCloseModal.addEventListener('click', closeOutletDetailModal);
    if (btnCloseModalBottom) btnCloseModalBottom.addEventListener('click', closeOutletDetailModal);
    if (modalBackdrop) {
      modalBackdrop.addEventListener('click', (e) => {
        if (e.target === modalBackdrop) closeOutletDetailModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && modalBackdrop && modalBackdrop.style.display !== 'none') {
        closeOutletDetailModal();
      }
    });

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!outletPerfData || !outletPerfData.outlets || outletPerfData.outlets.length === 0) {
          alert('Tidak ada data performa cabang untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }
        const dataToExport = outletPerfData.outlets.map(o => ({
          'Rank': o.rank,
          'Cabang': o.outlet,
          'Omzet': o.revenue,
          'Profit': o.profit,
          'Qty Terjual': o.qty,
          'Jumlah Transaksi': o.txCount,
          'Stok Saat Ini': o.currentStock,
          'Kontribusi Omzet (%)': o.revenueSharePct,
          'Tingkat Kekosongan (%)': o.stockoutRate,
          'Status': o.needsAttention ? 'Perlu Perhatian' : 'Sehat'
        }));
        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Performa_Cabang');
        const categorySuffix = outletPerfData.itemGroup ? `_${outletPerfData.itemGroup.replace(/\s+/g, '_')}` : '';
        const filename = `Performa_Cabang_${outletPerfData.days}hari${categorySuffix}.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 8: TRACKING SUPPLIER / VENDOR
  // ============================================================
  let vendorAnalysisData = null;

  async function loadVendorAnalysisData() {
    const tableBody = document.getElementById('vendor-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat rekap vendor...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const days = document.getElementById('vendor-days-filter')?.value || 90;
      const res = await fetch(`/api/analytics/vendor-analysis?days=${encodeURIComponent(days)}`);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data vendor');

      vendorAnalysisData = json.data;
      renderVendorTable();
    } catch (err) {
      console.error('Vendor analysis load error:', err);
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat rekap vendor: ${err.message}</td></tr>`;
    }
  }

  function renderVendorTable() {
    const tableBody = document.getElementById('vendor-table-body');
    const gapTableBody = document.getElementById('vendor-pricegap-table-body');
    if (!tableBody || !vendorAnalysisData) return;

    const vendors = vendorAnalysisData.vendors || [];
    const priceGapItems = vendorAnalysisData.priceGapItems || [];
    const totalSpend = vendors.reduce((s, v) => s + v.totalSpend, 0);
    const biggestVendor = vendors[0];

    const statCount = document.getElementById('stat-vendor-count');
    const statSpend = document.getElementById('stat-vendor-spend');
    const statBiggest = document.getElementById('stat-vendor-biggest');
    const statPriceGap = document.getElementById('stat-vendor-pricegap');

    if (statCount) statCount.textContent = vendors.length;
    if (statSpend) statSpend.textContent = `Rp ${totalSpend.toLocaleString('id-ID')}`;
    if (statBiggest) statBiggest.textContent = biggestVendor ? biggestVendor.vendor : '-';
    if (statPriceGap) statPriceGap.textContent = priceGapItems.length;

    const query = (document.getElementById('vendor-search-input')?.value || '').toLowerCase().trim();
    let filtered = vendors.filter(v => !query || v.vendor.toLowerCase().includes(query));
    filtered = applyColumnSort(filtered, 'vendor-table-body');

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="8" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada vendor yang sesuai filter.</td></tr>`;
    } else {
      let rowsHtml = '';
      filtered.forEach((v, idx) => {
        rowsHtml += `
          <tr>
            <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
            <td style="font-weight: 700;">${escapeHtml(v.vendor)}</td>
            <td style="text-align: right;">${v.itemsSuppliedCount.toLocaleString('id-ID')}</td>
            <td style="text-align: right;">${v.totalQty.toLocaleString('id-ID')}</td>
            <td style="text-align: right; font-weight: 700; color: var(--status-success);">Rp ${v.totalSpend.toLocaleString('id-ID')}</td>
            <td style="text-align: right;">${v.invoiceCount.toLocaleString('id-ID')}</td>
            <td style="font-size: 11.5px;">${formatDateDisplay(v.lastPurchaseDate)}</td>
            <td style="text-align: right; font-weight: 700; color: var(--accent-cyan);">${v.cheapestOnCount}</td>
          </tr>
        `;
      });
      tableBody.innerHTML = rowsHtml;
    }

    if (gapTableBody) {
      if (priceGapItems.length === 0) {
        gapTableBody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 30px; color: var(--text-muted);">Tidak ada selisih harga signifikan antar vendor untuk periode ini.</td></tr>`;
      } else {
        let gapHtml = '';
        applyColumnSort(priceGapItems, 'vendor-pricegap-table-body').forEach(g => {
          gapHtml += `
            <tr>
              <td style="font-family: monospace; font-size: 12px;">${escapeHtml(g.itemCode)}</td>
              <td style="font-weight: 700;">${escapeHtml(g.itemName)}</td>
              <td style="color: var(--status-success);">${escapeHtml(g.cheapestVendor)}</td>
              <td style="text-align: right;">Rp ${g.cheapestPrice.toLocaleString('id-ID')}</td>
              <td style="color: var(--status-danger);">${escapeHtml(g.priciestVendor)}</td>
              <td style="text-align: right;">Rp ${g.priciestPrice.toLocaleString('id-ID')}</td>
              <td style="text-align: right; font-weight: 800; color: var(--status-warning);">+${g.spreadPct}%</td>
            </tr>
          `;
        });
        gapTableBody.innerHTML = gapHtml;
      }
    }
  }

  function setupVendorAnalysisControls() {
    const daysFilter = document.getElementById('vendor-days-filter');
    const searchInput = document.getElementById('vendor-search-input');
    const btnExport = document.getElementById('btn-export-vendor');

    initSortableTable('vendor-table-body', renderVendorTable);
    initSortableTable('vendor-pricegap-table-body', renderVendorTable);

    if (daysFilter) daysFilter.addEventListener('change', loadVendorAnalysisData);
    if (searchInput) searchInput.addEventListener('input', renderVendorTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!vendorAnalysisData || !vendorAnalysisData.vendors || vendorAnalysisData.vendors.length === 0) {
          alert('Tidak ada data vendor untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }
        const dataToExport = vendorAnalysisData.vendors.map((v, i) => ({
          'No': i + 1,
          'Vendor': v.vendor,
          'Item Disuplai': v.itemsSuppliedCount,
          'Total Qty Dibeli': v.totalQty,
          'Total Belanja': v.totalSpend,
          'Jumlah Invoice': v.invoiceCount,
          'Terakhir Beli': v.lastPurchaseDate,
          'Item Termurah (Count)': v.cheapestOnCount
        }));
        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Rekap_Vendor');
        const filename = `Rekap_Vendor_${vendorAnalysisData.days}hari.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 9: TREN PENJUALAN & PEMBELIAN PER PERIODE
  // Buckets the full sales/purchase history into fixed periods (daily, every
  // 3 days, weekly, biweekly, or real calendar months) so patterns across the
  // daily uploads become visible over time, not just a single-window average.
  // ============================================================
  let trendData = null;
  let trendChartInstance = null;

  const TREND_BUCKET_LABELS = {
    day: 'Harian',
    '3day': '3 Harian',
    week: 'Mingguan',
    '2week': '2 Mingguan',
    month: 'Bulanan'
  };

  async function loadTrendAnalysisData() {
    const tableBody = document.getElementById('trend-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat tren periode...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const bucket = document.getElementById('trend-bucket-filter')?.value || 'week';
      const category = document.getElementById('trend-category-filter')?.value || 'ALL';
      const categoryParam = category !== 'ALL' ? `&itemGroup=${encodeURIComponent(category)}` : '';
      const res = await fetch(`/api/analytics/trend?bucket=${encodeURIComponent(bucket)}${categoryParam}`);
      const json = await res.json();

      if (!json.success || !json.data) throw new Error(json.message || 'Gagal mengambil data tren');

      trendData = json.data;
      populateCategoryFilter('trend-category-filter', trendData.availableItemGroups);

      const noteEl = document.getElementById('trend-category-note');
      if (noteEl) noteEl.style.display = trendData.itemGroup ? 'block' : 'none';

      renderTrendChart();
      renderTrendTable();
    } catch (err) {
      console.error('Trend analysis load error:', err);
      tableBody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat tren periode: ${err.message}</td></tr>`;
    }
  }

  function formatTrendBucketLabel(bucket, bucketType) {
    if (bucketType === 'month') {
      const [y, m] = bucket.label.split('-');
      const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
      return `${monthNames[parseInt(m, 10) - 1]} ${y}`;
    }
    if (bucket.startDate === bucket.endDate) return formatDateDisplay(bucket.startDate);
    return `${formatDateDisplay(bucket.startDate)} - ${formatDateDisplay(bucket.endDate)}`;
  }

  function renderTrendChart() {
    const canvas = document.getElementById('trendChart');
    if (!canvas || !trendData) return;

    const buckets = trendData.buckets || [];
    const totalRevenue = buckets.reduce((s, b) => s + b.revenue, 0);
    const totalProfit = buckets.reduce((s, b) => s + b.profit, 0);
    const totalPurchase = buckets.reduce((s, b) => s + b.purchAmount, 0);
    const purchaseAvailable = trendData.purchaseDataAvailable !== false;

    const statRevenue = document.getElementById('stat-trend-revenue');
    const statProfit = document.getElementById('stat-trend-profit');
    const statPurchase = document.getElementById('stat-trend-purchase');
    const statBuckets = document.getElementById('stat-trend-buckets');
    if (statRevenue) statRevenue.textContent = `Rp ${totalRevenue.toLocaleString('id-ID')}`;
    if (statProfit) statProfit.textContent = `Rp ${totalProfit.toLocaleString('id-ID')}`;
    if (statPurchase) statPurchase.textContent = purchaseAvailable ? `Rp ${totalPurchase.toLocaleString('id-ID')}` : 'Tidak tersedia';
    if (statBuckets) statBuckets.textContent = buckets.length;

    if (trendChartInstance) trendChartInstance.destroy();
    if (buckets.length === 0) return;

    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.05)' : 'rgba(255, 255, 255, 0.04)';
    const tickColor = isLight ? '#475569' : '#9ca3af';
    const tooltipBg = isLight ? 'rgba(255, 255, 255, 0.98)' : 'rgba(17, 25, 40, 0.95)';
    const tooltipBorder = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(6, 182, 212, 0.2)';
    const tooltipTextPrimary = isLight ? '#0f172a' : '#f3f4f6';
    const tooltipTextSecondary = isLight ? '#475569' : '#9ca3af';

    const ctx = canvas.getContext('2d');
    trendChartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        labels: buckets.map(b => formatTrendBucketLabel(b, trendData.bucketType)),
        datasets: [
          {
            label: 'Omzet Penjualan',
            data: buckets.map(b => b.revenue),
            borderColor: '#06b6d4',
            backgroundColor: 'rgba(6, 182, 212, 0.12)',
            fill: true,
            tension: 0.3
          },
          {
            label: 'Profit',
            data: buckets.map(b => b.profit),
            borderColor: '#10b981',
            backgroundColor: 'rgba(16, 185, 129, 0.08)',
            fill: true,
            tension: 0.3
          },
          // Purchase data has no category field, so this line is only meaningful
          // (and only included) when no category filter is active.
          ...(purchaseAvailable ? [{
            label: 'Total Pembelian',
            data: buckets.map(b => b.purchAmount),
            borderColor: '#a855f7',
            backgroundColor: 'rgba(168, 85, 247, 0.08)',
            fill: true,
            tension: 0.3
          }] : [])
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { labels: { color: tickColor } },
          tooltip: {
            backgroundColor: tooltipBg,
            borderColor: tooltipBorder,
            borderWidth: 1,
            titleColor: tooltipTextPrimary,
            bodyColor: tooltipTextSecondary,
            callbacks: {
              label: (item) => `${item.dataset.label}: Rp ${item.parsed.y.toLocaleString('id-ID')}`
            }
          }
        },
        scales: {
          x: {
            grid: { color: gridColor },
            ticks: { color: tickColor, font: { size: 10 } }
          },
          y: {
            grid: { color: gridColor },
            ticks: {
              color: tickColor,
              callback: (val) => `${(val / 1000).toLocaleString('id-ID')}rb`
            }
          }
        }
      }
    });
  }

  function renderTrendTable() {
    const tableBody = document.getElementById('trend-table-body');
    if (!tableBody || !trendData) return;

    const buckets = trendData.buckets || [];
    if (buckets.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="7" style="text-align: center; padding: 40px; color: var(--text-muted);">Belum ada data penjualan/pembelian untuk ditampilkan sebagai tren.</td></tr>`;
      return;
    }

    const purchaseAvailable = trendData.purchaseDataAvailable !== false;

    // Most recent period first, easier to spot the latest trend at a glance
    const rows = applyColumnSort([...buckets].reverse(), 'trend-table-body');
    let rowsHtml = '';
    rows.forEach(b => {
      rowsHtml += `
        <tr>
          <td style="font-weight: 700;">${escapeHtml(formatTrendBucketLabel(b, trendData.bucketType))}</td>
          <td style="text-align: right; color: var(--text-muted);">${b.days}</td>
          <td style="text-align: right; font-weight: 700; color: var(--status-success);">Rp ${b.revenue.toLocaleString('id-ID')}</td>
          <td style="text-align: right;">${b.qty.toLocaleString('id-ID')}</td>
          <td style="text-align: right; color: var(--accent-cyan);">Rp ${b.profit.toLocaleString('id-ID')}</td>
          <td style="text-align: right; color: var(--accent-purple);">${purchaseAvailable ? `Rp ${b.purchAmount.toLocaleString('id-ID')}` : '-'}</td>
          <td style="text-align: right;">${purchaseAvailable ? b.purchQty.toLocaleString('id-ID') : '-'}</td>
        </tr>
      `;
    });

    tableBody.innerHTML = rowsHtml;
  }

  function setupTrendAnalysisControls() {
    const bucketFilter = document.getElementById('trend-bucket-filter');
    const categoryFilter = document.getElementById('trend-category-filter');
    const btnExport = document.getElementById('btn-export-trend');

    initSortableTable('trend-table-body', renderTrendTable);

    if (bucketFilter) bucketFilter.addEventListener('change', loadTrendAnalysisData);
    if (categoryFilter) categoryFilter.addEventListener('change', loadTrendAnalysisData);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!trendData || !trendData.buckets || trendData.buckets.length === 0) {
          alert('Tidak ada data tren untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat. Periksa koneksi internet Anda.'); return; }
        const purchaseAvailable = trendData.purchaseDataAvailable !== false;
        const dataToExport = trendData.buckets.map(b => ({
          'Periode': formatTrendBucketLabel(b, trendData.bucketType),
          'Hari Tercatat': b.days,
          'Omzet Penjualan': b.revenue,
          'Qty Terjual': b.qty,
          'Profit': b.profit,
          'Total Pembelian': purchaseAvailable ? b.purchAmount : 'Tidak tersedia (difilter kategori)',
          'Qty Dibeli': purchaseAvailable ? b.purchQty : '-'
        }));
        const ws = XLSX.utils.json_to_sheet(dataToExport);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Tren_Periode');
        const categorySuffix = trendData.itemGroup ? `_${trendData.itemGroup.replace(/\s+/g, '_')}` : '';
        const filename = `Tren_${TREND_BUCKET_LABELS[trendData.bucketType] || trendData.bucketType}${categorySuffix}.xlsx`;
        XLSX.writeFile(wb, filename);
      });
    }
  }

  // ============================================================
  // TAB 10: MULTI-TYPE IMPORT CENTER
  // ============================================================
  function setupImportCenter() {
    setupSpecificDropzone('dropzone-stock', 'input-file-stock', '/api/upload', 'stok');
    setupSpecificDropzone('dropzone-sales', 'input-file-sales', '/api/upload-sales', 'penjualan');
    setupSpecificDropzone('dropzone-purchases', 'input-file-purchases', '/api/upload-purchases', 'pembelian');
    setupSpecificDropzone('dropzone-auto', 'input-file-auto', '/api/upload-auto', 'otomatis');

    const btnClearImportDate = document.getElementById('btn-clear-import-date');
    if (btnClearImportDate) {
      btnClearImportDate.addEventListener('click', () => {
        const dateInput = document.getElementById('import-custom-date');
        if (dateInput) dateInput.value = '';
      });
    }
  }

  function setupSpecificDropzone(dropzoneId, inputId, endpoint, label) {
    const zone = document.getElementById(dropzoneId);
    const input = document.getElementById(inputId);
    if (!zone || !input) return;

    zone.addEventListener('click', () => input.click());

    zone.addEventListener('dragover', (e) => {
      e.preventDefault();
      zone.style.borderColor = 'var(--accent-cyan)';
    });

    zone.addEventListener('dragleave', () => {
      zone.style.borderColor = '';
    });

    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      zone.style.borderColor = '';
      if (e.dataTransfer.files.length > 0) {
        uploadSpecificFile(e.dataTransfer.files[0], endpoint, label);
      }
    });

    input.addEventListener('change', (e) => {
      if (e.target.files.length > 0) {
        uploadSpecificFile(e.target.files[0], endpoint, label);
        input.value = '';
      }
    });
  }

  async function uploadSpecificFile(file, endpoint, label) {
    const customDate = document.getElementById('import-custom-date')?.value || '';
    showStatus(
      customDate
        ? `Mengunggah berkas ${label}: "${file.name}" untuk tanggal ${formatDateDisplay(customDate)}...`
        : `Mengunggah berkas ${label}: "${file.name}"...`,
      'info'
    );

    const reader = new FileReader();
    const isBinaryExcel = file.name.endsWith('.xls') || file.name.endsWith('.xlsx');

    reader.onload = async (e) => {
      try {
        let payload = { filename: file.name };
        if (customDate) payload.customDate = customDate;

        if (isBinaryExcel) {
          payload.fileBase64 = e.target.result;
        } else {
          payload.csvText = e.target.result;
        }

        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        });

        const json = await res.json();
        if (!res.ok || !json.success) {
          throw new Error(json.message || 'Gagal menyimpan ke database');
        }

        showStatus(`Sukses: ${json.message}`, 'success');
        alert(json.message);

        // Refresh all analytics & reports
        checkBackendAndLoad();
        loadImportBatches();
        loadRebalanceData();
        loadPOData();
      } catch (err) {
        console.error('Upload error:', err);
        showStatus(`Gagal unggah berkas: ${err.message}`, 'warning');
        alert('Gagal memproses berkas: ' + err.message);
      }
    };

    if (isBinaryExcel) {
      reader.readAsDataURL(file);
    } else {
      reader.readAsText(file);
    }
  }

  async function loadImportBatches() {
    const stockContainer = document.getElementById('import-history-stock');
    const salesContainer = document.getElementById('import-history-sales');
    const purchContainer = document.getElementById('import-history-purchases');

    // 0. Stock Reports
    if (stockContainer) {
      try {
        const res = await fetch('/api/dates');
        const json = await res.json();
        if (json.success && json.dates.length > 0) {
          stockContainer.innerHTML = json.dates.map(d => `
            <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: rgba(255,255,255,0.03); border-radius: 8px; margin-bottom: 8px; font-size: 12px;">
              <div>
                <strong style="color: var(--text-primary);">${escapeHtml(d.report_date)}</strong>
                <span style="color: var(--text-secondary); margin-left: 8px;">(${d.total_items.toLocaleString('id-ID')} item, ${d.total_stock.toLocaleString('id-ID')} pcs, ${d.total_outlets} outlet)</span>
                <div style="color: var(--text-muted); font-size: 11px;">Berkas: ${escapeHtml(d.filename || '-')}</div>
              </div>
              <button class="btn-mini-danger" style="padding: 4px 8px; font-size: 11px;" data-batch-type="stock" data-batch-date="${escapeHtml(d.report_date)}">
                Hapus
              </button>
            </div>
          `).join('');
        } else {
          stockContainer.innerHTML = '<p style="color: var(--text-muted); font-size: 12px;">Belum ada riwayat stok yang diimpor.</p>';
        }
      } catch (e) {
        stockContainer.innerHTML = `<p style="color: var(--status-danger); font-size: 12px;">Gagal memuat: ${e.message}</p>`;
      }
    }

    // 1. Sales Batches
    if (salesContainer) {
      try {
        const res = await fetch('/api/sales/batches');
        const json = await res.json();
        if (json.success && json.batches.length > 0) {
          salesContainer.innerHTML = json.batches.map(b => `
            <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: rgba(255,255,255,0.03); border-radius: 8px; margin-bottom: 8px; font-size: 12px;">
              <div>
                <strong style="color: var(--text-primary);">${escapeHtml(b.batch_date)}</strong>
                <span style="color: var(--text-secondary); margin-left: 8px;">(${b.total_rows.toLocaleString('id-ID')} transaksi, ${b.total_qty.toLocaleString('id-ID')} pcs)</span>
                <div style="color: var(--text-muted); font-size: 11px;">Berkas: ${escapeHtml(b.filename || '-')}</div>
              </div>
              <button class="btn-mini-danger" style="padding: 4px 8px; font-size: 11px;" data-batch-type="sales" data-batch-date="${escapeHtml(b.batch_date)}">
                Hapus
              </button>
            </div>
          `).join('');
        } else {
          salesContainer.innerHTML = '<p style="color: var(--text-muted); font-size: 12px;">Belum ada riwayat penjualan yang diimpor.</p>';
        }
      } catch (e) {
        salesContainer.innerHTML = `<p style="color: var(--status-danger); font-size: 12px;">Gagal memuat: ${e.message}</p>`;
      }
    }

    // 2. Purchases Batches
    if (purchContainer) {
      try {
        const res = await fetch('/api/purchases/batches');
        const json = await res.json();
        if (json.success && json.batches.length > 0) {
          purchContainer.innerHTML = json.batches.map(b => `
            <div style="display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; background: rgba(255,255,255,0.03); border-radius: 8px; margin-bottom: 8px; font-size: 12px;">
              <div>
                <strong style="color: var(--text-primary);">${escapeHtml(b.batch_date)}</strong>
                <span style="color: var(--text-secondary); margin-left: 8px;">(${b.total_rows.toLocaleString('id-ID')} baris, ${b.total_qty.toLocaleString('id-ID')} pcs)</span>
                <div style="color: var(--text-muted); font-size: 11px;">Berkas: ${escapeHtml(b.filename || '-')}</div>
              </div>
              <button class="btn-mini-danger" style="padding: 4px 8px; font-size: 11px;" data-batch-type="purchases" data-batch-date="${escapeHtml(b.batch_date)}">
                Hapus
              </button>
            </div>
          `).join('');
        } else {
          purchContainer.innerHTML = '<p style="color: var(--text-muted); font-size: 12px;">Belum ada riwayat pembelian yang diimpor.</p>';
        }
      } catch (e) {
        purchContainer.innerHTML = `<p style="color: var(--status-danger); font-size: 12px;">Gagal memuat: ${e.message}</p>`;
      }
    }

    // Delete buttons are rebuilt on every load (innerHTML replaced above), so
    // a delegated listener on the stable container — wired once per container
    // — is used instead of re-attaching one per button, and instead of the
    // inline onclick="..." string-concatenation this used to be (unsafe if a
    // batch's date ever contained a quote character; see isValidDateString
    // on the server for where that's now rejected at upload time too).
    [stockContainer, salesContainer, purchContainer].forEach(container => {
      if (!container || container.dataset.deleteWired) return;
      container.dataset.deleteWired = 'true';
      container.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-batch-type]');
        if (!btn) return;
        window._deleteBatch(btn.dataset.batchType, btn.dataset.batchDate);
      });
    });
  }

  // Global batch deletion helper
  window._deleteBatch = async function(type, date) {
    if (!confirm(`Hapus batch ${type} untuk tanggal ${date}?`)) return;
    try {
      const endpoint = type === 'stock' ? `/api/report?date=${date}`
        : type === 'sales' ? `/api/sales?date=${date}`
        : `/api/purchases?date=${date}`;
      const res = await fetch(endpoint, { method: 'DELETE' });
      const json = await res.json();
      if (json.success) {
        alert(json.message);
        loadImportBatches();
        loadRebalanceData();
        loadPOData();
        if (type === 'stock') checkBackendAndLoad();
      } else {
        alert(json.message || 'Gagal menghapus batch');
      }
    } catch (e) {
      alert('Error: ' + e.message);
    }
  };

  // ============================================================
  // POPUP PENGINGAT MASA TENGGANG / EXPIRED (MT EXPIRY ALERT)
  // ============================================================
  let mtExpiryData = null;

  async function loadMTExpiryAlert(autoOpen = false, daysOverride = null) {
    try {
      let url = '/api/analytics/expiring-items';
      if (daysOverride !== null && !isNaN(daysOverride)) {
        url += `?days=${encodeURIComponent(daysOverride)}`;
      }
      const res = await fetch(url);
      if (!res.ok) return;
      const json = await res.json();
      if (!json.success || !json.data) return;

      mtExpiryData = json.data;
      const totalWithStock = mtExpiryData.summary?.totalWithStock || 0;

      // Update topbar indicator button
      const topbarBtn = document.getElementById('btn-topbar-mt-alert');
      const topbarText = document.getElementById('topbar-mt-alert-text');
      if (topbarBtn && topbarText) {
        if (totalWithStock > 0) {
          topbarBtn.style.display = 'inline-flex';
          topbarText.textContent = `${totalWithStock} Item MT`;
        } else {
          topbarBtn.style.display = 'none';
        }
      }

      // Sync period selector inside modal
      const periodSelect = document.getElementById('mt-expiry-period-select');
      if (periodSelect && mtExpiryData.warningDays) {
        const valStr = String(mtExpiryData.warningDays);
        if (Array.from(periodSelect.options).some(o => o.value === valStr)) {
          periodSelect.value = valStr;
        }
      }

      // Always auto-open popup on entry when there are expiring/expired items with stock > 0
      if (autoOpen && totalWithStock > 0) {
        openMTExpiryModal();
      } else {
        const backdrop = document.getElementById('mt-expiry-modal-backdrop');
        if (backdrop && backdrop.style.display !== 'none') {
          renderMTExpiryModalTable();
        }
      }
    } catch (err) {
      console.warn('MT Expiry check skipped:', err.message);
    }
  }

  function openMTExpiryModal() {
    if (!mtExpiryData) return;
    const backdrop = document.getElementById('mt-expiry-modal-backdrop');
    const badgeEl = document.getElementById('mt-expiry-badge');
    const subtitleEl = document.getElementById('mt-expiry-modal-subtitle');
    const cardsEl = document.getElementById('mt-expiry-summary-cards');
    const s = mtExpiryData.summary || {};

    if (badgeEl) {
      badgeEl.textContent = `${s.totalWithStock || 0} SKU (${(s.totalStockPcs || 0).toLocaleString('id-ID')} PCS)`;
    }
    if (subtitleEl) {
      subtitleEl.textContent = `Stok per ${formatDateDisplay(mtExpiryData.stockDate)} · Batas peringatan: ≤ ${mtExpiryData.warningDays} hari dari hari ini (${formatDateDisplay(mtExpiryData.today)})`;
    }

    if (cardsEl) {
      cardsEl.innerHTML = `
        <div class="outlet-action-card" data-mt-card="EXPIRED" style="border-color: rgba(239, 68, 68, 0.4); background: rgba(239, 68, 68, 0.08);">
          <div class="outlet-action-card-header" style="color: #f87171;">💀 Sudah Expired</div>
          <div style="font-size: 18px; font-weight: 800; color: var(--text-primary);">${s.expiredWithStock || 0} SKU</div>
          <div class="outlet-action-card-desc">Lewat masa tenggang &amp; masih ada stok</div>
        </div>
        <div class="outlet-action-card" data-mt-card="CRITICAL" style="border-color: rgba(245, 158, 11, 0.4); background: rgba(245, 158, 11, 0.08);">
          <div class="outlet-action-card-header" style="color: var(--status-warning);">🔴 Kritis (&le; 30 Hari)</div>
          <div style="font-size: 18px; font-weight: 800; color: var(--text-primary);">${s.criticalWithStock || 0} SKU</div>
          <div class="outlet-action-card-desc">Segera habiskan / pindahkan ke cabang laris</div>
        </div>
        <div class="outlet-action-card" data-mt-card="WARNING" style="border-color: rgba(6, 182, 212, 0.35); background: rgba(6, 182, 212, 0.06);">
          <div class="outlet-action-card-header" style="color: var(--accent-cyan);">🟡 Waspada (31–${mtExpiryData.warningDays} Hari)</div>
          <div style="font-size: 18px; font-weight: 800; color: var(--text-primary);">${s.warningWithStock || 0} SKU</div>
          <div class="outlet-action-card-desc">Pantau pergerakan stok sebelum kritis</div>
        </div>
      `;

      cardsEl.querySelectorAll('[data-mt-card]').forEach(card => {
        card.addEventListener('click', () => {
          const st = card.getAttribute('data-mt-card');
          const statusFilter = document.getElementById('mt-expiry-status-filter');
          if (statusFilter) {
            statusFilter.value = statusFilter.value === st ? 'ALL' : st;
            renderMTExpiryModalTable();
          }
        });
      });
    }

    renderMTExpiryModalTable();
    if (backdrop) backdrop.style.display = 'flex';
    if (window.lucide) setTimeout(() => lucide.createIcons(), 20);
  }

  function closeMTExpiryModal() {
    const backdrop = document.getElementById('mt-expiry-modal-backdrop');
    if (backdrop) backdrop.style.display = 'none';
  }

  function getFilteredMTItems() {
    if (!mtExpiryData || !Array.isArray(mtExpiryData.items)) return [];
    const query = (document.getElementById('mt-expiry-search')?.value || '').toLowerCase().trim();
    const statusFilter = document.getElementById('mt-expiry-status-filter')?.value || 'ALL';
    const showZero = document.getElementById('mt-expiry-show-zero')?.checked || false;

    return mtExpiryData.items.filter(item => {
      if (!showZero && item.totalStock <= 0) return false;
      if (statusFilter !== 'ALL' && item.mtStatus !== statusFilter) return false;
      if (query) {
        const matchItem = item.itemName.toLowerCase().includes(query) || item.itemCode.toLowerCase().includes(query) || (item.merk || '').toLowerCase().includes(query);
        const matchOutlet = (item.outlets || []).some(o => o.outlet.toLowerCase().includes(query));
        if (!matchItem && !matchOutlet) return false;
      }
      return true;
    });
  }

  function renderMTExpiryModalTable() {
    const tbody = document.getElementById('mt-expiry-tbody');
    const footerEl = document.getElementById('mt-expiry-footer-stats');
    if (!tbody || !mtExpiryData) return;

    const filtered = getFilteredMTItems();
    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="10" style="text-align: center; padding: 28px; color: var(--text-muted);">Tidak ada item masa tenggang yang sesuai filter.</td></tr>`;
      if (footerEl) footerEl.textContent = '';
      return;
    }

    let totalPcs = 0;
    const rowsHtml = filtered.map((item, idx) => {
      totalPcs += item.totalStock || 0;
      let sisaBadge = '';
      if (item.daysRemaining < 0) {
        sisaBadge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">💀 Lewat ${Math.abs(item.daysRemaining)} hr</span>`;
      } else if (item.daysRemaining === 0) {
        sisaBadge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">🔴 HARI INI!</span>`;
      } else if (item.daysRemaining <= 30) {
        sisaBadge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">🔴 ${item.daysRemaining} hr lagi</span>`;
      } else {
        sisaBadge = `<span class="status-badge badge-med-urgency" style="font-size: 10px;">🟡 ${item.daysRemaining} hr lagi</span>`;
      }

      const holdersText = (item.topOutlets || []).length > 0
        ? `<button type="button" data-action="mt-view-holders" data-code="${escapeHtml(item.itemCode)}" style="background: none; border: none; padding: 0; text-align: left; cursor: pointer; color: var(--text-secondary); font-size: 10.5px; line-height: 1.4;" title="Klik untuk melihat seluruh cabang pemegang stok">` +
            item.topOutlets.map(o => `<span style="white-space: nowrap;">${escapeHtml(o.outlet)} (<strong style="color: var(--text-primary);">${o.stock}</strong>)</span>`).join(', ') +
            (item.outlets.length > 3
              ? ` <span class="badge" style="background: rgba(6, 182, 212, 0.16); color: var(--accent-cyan); font-weight: 700; padding: 1px 6px; border-radius: 10px; text-decoration: underline;">+${item.outlets.length - 3} cab</span>`
              : ` <span style="color: var(--accent-cyan); font-size: 10px; text-decoration: underline;">(Detail)</span>`) +
          `</button>`
        : '<span style="color: var(--text-muted);">-</span>';

      return `
        <tr>
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td>
            <div style="font-weight: 700;">${escapeHtml(item.itemName)}</div>
            <div style="font-size: 10px; color: var(--text-muted); font-family: monospace;">${escapeHtml(item.itemCode)} · ADS: ${item.ads}/hr</div>
          </td>
          <td style="font-size: 11px; color: var(--accent-cyan);">${escapeHtml(item.merk || '-')}</td>
          <td style="text-align: center; font-weight: 700; white-space: nowrap;">${formatDateDisplay(item.expiryDate)}</td>
          <td style="text-align: center;">${sisaBadge}</td>
          <td style="text-align: right; font-weight: 700;">${(item.gdgStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 700;">${(item.outletStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 800; color: ${item.totalStock > 0 ? 'var(--status-warning)' : 'var(--text-muted)'};">${(item.totalStock || 0).toLocaleString('id-ID')}</td>
          <td style="font-size: 10.5px; color: var(--text-secondary); max-width: 210px;">${holdersText}</td>
          <td style="text-align: center;">
            <button type="button" class="btn btn-secondary btn-sm" data-action="mt-jump-transfer" data-code="${escapeHtml(item.itemCode)}" data-name="${escapeHtml(item.itemName)}" style="padding: 3px 8px; font-size: 10.5px; white-space: nowrap;" title="Cari di Saran Transfer">
              🚚 Transfer
            </button>
          </td>
        </tr>
      `;
    }).join('');

    tbody.innerHTML = rowsHtml;
    if (footerEl) {
      footerEl.textContent = `Menampilkan ${filtered.length} SKU · Total Stok Terancam: ${totalPcs.toLocaleString('id-ID')} PCS`;
    }
  }

  function setupMTExpiryControls() {
    const topbarBtn = document.getElementById('btn-topbar-mt-alert');
    const backdrop = document.getElementById('mt-expiry-modal-backdrop');
    const btnClose = document.getElementById('btn-close-mt-expiry-modal');
    const btnCloseBottom = document.getElementById('btn-close-mt-expiry-modal-bottom');
    const searchInput = document.getElementById('mt-expiry-search');
    const periodSelect = document.getElementById('mt-expiry-period-select');
    const statusFilter = document.getElementById('mt-expiry-status-filter');
    const showZeroCheck = document.getElementById('mt-expiry-show-zero');
    const btnExport = document.getElementById('btn-export-mt-expiry');
    const tbody = document.getElementById('mt-expiry-tbody');

    if (topbarBtn) topbarBtn.addEventListener('click', openMTExpiryModal);
    if (btnClose) btnClose.addEventListener('click', closeMTExpiryModal);
    if (btnCloseBottom) btnCloseBottom.addEventListener('click', closeMTExpiryModal);
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeMTExpiryModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      const holdersBackdrop = document.getElementById('branch-holders-modal-backdrop');
      if (holdersBackdrop && holdersBackdrop.style.display !== 'none') return;
      if (e.key === 'Escape' && backdrop && backdrop.style.display !== 'none') {
        closeMTExpiryModal();
      }
    });

    if (searchInput) searchInput.addEventListener('input', renderMTExpiryModalTable);
    if (statusFilter) statusFilter.addEventListener('change', renderMTExpiryModalTable);
    if (showZeroCheck) showZeroCheck.addEventListener('change', renderMTExpiryModalTable);

    if (periodSelect) {
      periodSelect.addEventListener('change', async () => {
        const days = parseInt(periodSelect.value, 10) || 60;
        await loadMTExpiryAlert(false, days);
        openMTExpiryModal();
      });
    }

    if (tbody) {
      tbody.addEventListener('click', (e) => {
        const viewBtn = e.target.closest('[data-action="mt-view-holders"]');
        if (viewBtn) {
          const code = viewBtn.getAttribute('data-code');
          const item = (mtExpiryData?.items || []).find(i => i.itemCode === code);
          if (item) {
            openBranchHoldersModal({
              code: item.itemCode,
              name: item.itemName,
              merk: item.merk,
              subtitle: `Tanggal MT: ${formatDateDisplay(item.expiryDate)} · Stok per ${formatDateDisplay(mtExpiryData.stockDate)}`,
              gdgStock: item.gdgStock,
              outletStock: item.outletStock,
              totalStock: item.totalStock,
              outlets: item.outlets || []
            });
          }
          return;
        }
        const btn = e.target.closest('[data-action="mt-jump-transfer"]');
        if (btn) {
          const code = btn.getAttribute('data-code');
          const name = btn.getAttribute('data-name');
          closeMTExpiryModal();
          const rebSearch = document.getElementById('rebalance-search-input');
          if (rebSearch) {
            rebSearch.value = name || code || '';
          }
          const tabBtn = document.querySelector('.tab-btn[data-tab="rebalance"]');
          if (tabBtn) tabBtn.click();
          setTimeout(() => {
            if (rebSearch && !rebSearch.value) rebSearch.value = name || code || '';
            renderRebalanceTable();
          }, 200);
        }
      });
    }

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        const filtered = getFilteredMTItems();
        if (!filtered.length) {
          alert('Tidak ada data untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat.'); return; }
        const rows = filtered.map((item, i) => ({
          'No': i + 1,
          'Kode Item': item.itemCode,
          'Nama Produk': item.itemName,
          'Merk': item.merk,
          'Tanggal MT': item.expiryDate,
          'Sisa Hari': item.daysRemaining,
          'Status': item.mtStatus,
          'Stok GDG': item.gdgStock,
          'Stok Outlet': item.outletStock,
          'Total Stok': item.totalStock,
          'ADS (/Hari)': item.ads,
          'Rincian Cabang': (item.outlets || []).map(o => `${o.outlet} (${o.stock})`).join(', ')
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Masa_Tenggang');
        XLSX.writeFile(wb, `Pengingat_MT_Expired_${mtExpiryData.today || 'Aktif'}.xlsx`);
      });
    }
  }

  // ============================================================
  // TAB 6B: ANALISA DEADSTOCK (BARANG TIDAK PERNAH TERJUAL)
  // ============================================================
  let deadstockData = null;

  async function loadDeadstockAnalysisData() {
    const tableBody = document.getElementById('ds-table-body');
    if (!tableBody) return;

    try {
      tableBody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 40px; color: var(--text-muted);"><i data-lucide="loader-2" class="spin"></i> Memuat analisa deadstock...</td></tr>`;
      if (window.lucide) lucide.createIcons();

      const res = await fetch('/api/analytics/deadstock');
      const json = await res.json();
      if (!json.success || !json.data) throw new Error(json.message || 'Gagal memuat analisa deadstock');

      deadstockData = json.data;
      const neverSoldCount = (deadstockData.items || []).filter(i => i.deadstockType === 'NEVER_SOLD').length;
      const badge = document.getElementById('badge-never-sold-count');
      if (badge) badge.textContent = neverSoldCount;

      populateDeadstockFilters(deadstockData);
      renderDeadstockTable();
    } catch (err) {
      console.error('Deadstock analysis load error:', err);
      tableBody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 40px; color: var(--status-danger);">Gagal memuat analisa deadstock: ${err.message}</td></tr>`;
    }
  }

  function populateDeadstockFilters(data) {
    const outletSelect = document.getElementById('ds-outlet-filter');
    if (outletSelect) {
      const cur = outletSelect.value;
      const outlets = data.availableOutlets || [];
      outletSelect.innerHTML = '<option value="ALL">-- Semua Cabang --</option>';
      outlets.forEach(o => {
        const opt = document.createElement('option');
        opt.value = o;
        opt.textContent = o;
        outletSelect.appendChild(opt);
      });
      if (outlets.includes(cur)) outletSelect.value = cur;
    }

    const merkSelect = document.getElementById('ds-merk-filter');
    if (merkSelect) {
      const cur = merkSelect.value;
      const merks = Array.from(new Set((data.items || []).map(i => i.merk).filter(Boolean))).sort();
      merkSelect.innerHTML = '<option value="ALL">-- Semua Merk --</option>';
      merks.forEach(m => {
        const opt = document.createElement('option');
        opt.value = m;
        opt.textContent = m;
        merkSelect.appendChild(opt);
      });
      if (merks.includes(cur)) merkSelect.value = cur;
    }

    populateCategoryFilter('ds-category-filter', data.availableItemGroups);
  }

  function getFilteredDeadstockItems() {
    if (!deadstockData || !Array.isArray(deadstockData.items)) return [];
    const typeFilter = document.getElementById('ds-type-filter')?.value || 'NEVER_SOLD';
    const outletFilter = document.getElementById('ds-outlet-filter')?.value || 'ALL';
    const merkFilter = document.getElementById('ds-merk-filter')?.value || 'ALL';
    const catFilter = document.getElementById('ds-category-filter')?.value || 'ALL';
    const hideDiscontinue = document.getElementById('ds-hide-discontinue')?.checked || false;
    const query = (document.getElementById('ds-search-input')?.value || '').toLowerCase().trim();

    let filtered = deadstockData.items.filter(item => {
      if (hideDiscontinue && item.isDiscontinue) return false;
      if (typeFilter === 'NEVER_SOLD' && item.deadstockType !== 'NEVER_SOLD') return false;
      else if (typeFilter === 'ALL_DEAD' && item.deadstockType === 'NEW_UNSOLD') return false;
      else if (typeFilter === 'DEAD_STOCK' && item.deadstockType !== 'DEAD_STOCK') return false;
      else if (typeFilter === 'NEW_UNSOLD' && item.deadstockType !== 'NEW_UNSOLD') return false;

      if (merkFilter !== 'ALL' && item.merk !== merkFilter) return false;
      if (catFilter !== 'ALL' && item.itemGroup !== catFilter) return false;
      if (outletFilter !== 'ALL') {
        const hasOutlet = (item.outlets || []).some(o => o.outlet === outletFilter && o.stock > 0);
        if (!hasOutlet) return false;
      }
      if (query && !item.name.toLowerCase().includes(query) && !item.code.toLowerCase().includes(query)) return false;
      return true;
    });

    if (outletFilter !== 'ALL') {
      filtered = filtered.map(item => {
        const found = (item.outlets || []).find(o => o.outlet === outletFilter);
        const branchStock = found ? found.stock : 0;
        return {
          ...item,
          displayGdgStock: outletFilter === 'GDG' ? branchStock : 0,
          displayOutletStock: outletFilter === 'GDG' ? 0 : branchStock,
          displayTotalStock: branchStock,
          displayValue: Math.round(branchStock * (item.unitCost || 0))
        };
      });
    } else {
      filtered = filtered.map(item => ({
        ...item,
        displayGdgStock: item.gdgStock,
        displayOutletStock: item.outletStock,
        displayTotalStock: item.totalStock,
        displayValue: item.estimatedValue
      }));
    }

    return applyColumnSort(filtered, 'ds-table-body');
  }

  function renderDeadstockTable() {
    const tableBody = document.getElementById('ds-table-body');
    if (!tableBody || !deadstockData) return;

    const filtered = getFilteredDeadstockItems();
    const totalPcs = filtered.reduce((s, i) => s + (i.displayTotalStock || 0), 0);
    const totalValue = filtered.reduce((s, i) => s + (i.displayValue || 0), 0);

    const statSku = document.getElementById('stat-ds-sku');
    const statPcs = document.getElementById('stat-ds-pcs');
    const statVal = document.getElementById('stat-ds-value');
    const statWorst = document.getElementById('stat-ds-worst');

    if (statSku) statSku.textContent = filtered.length.toLocaleString('id-ID');
    if (statPcs) statPcs.textContent = `${totalPcs.toLocaleString('id-ID')} PCS`;
    if (statVal) statVal.textContent = `Rp ${totalValue.toLocaleString('id-ID')}`;
    if (statWorst) {
      const w = deadstockData.worstOutlet;
      statWorst.textContent = w ? `${w.outlet} (${w.totalPcs.toLocaleString('id-ID')} PCS)` : '-';
    }

    if (filtered.length === 0) {
      tableBody.innerHTML = `<tr><td colspan="11" style="text-align: center; padding: 40px; color: var(--text-muted);">Tidak ada data deadstock yang sesuai filter.</td></tr>`;
      return;
    }

    const rowsHtml = filtered.map((item, idx) => {
      let badge = '';
      if (item.deadstockType === 'NEVER_SOLD') {
        badge = `<span class="status-badge badge-high-urgency" style="font-size: 10px;">⛔ NEVER SOLD</span>`;
      } else if (item.deadstockType === 'DEAD_STOCK') {
        badge = `<span class="status-badge badge-med-urgency" style="font-size: 10px;">💀 DEAD STOCK</span>`;
      } else {
        badge = `<span class="status-badge" style="background: rgba(6, 182, 212, 0.14); color: var(--accent-cyan); font-size: 10px;">🆕 STOK BARU</span>`;
      }

      const extraTags = [];
      if (item.isDiscontinue) extraTags.push(`<span class="status-badge" style="background: rgba(148,163,184,0.16); color: var(--text-muted); font-size: 9.5px; padding: 1px 5px;">DISCONTINUE</span>`);
      if (item.expiryDate) extraTags.push(`<span style="font-size: 10px; color: #f87171;">MT: ${formatDateDisplay(item.expiryDate)}</span>`);

      const historyText = item.lastSaleDate
        ? `Jual terakhir: <strong>${formatDateDisplay(item.lastSaleDate)}</strong> (${item.agingDays} hr lalu)`
        : `<span style="color: #f87171; font-weight: 700;">Belum pernah terjual</span>${item.lastPurchaseDate ? `<div style="font-size: 10px; color: var(--text-muted);">Beli terakhir: ${formatDateDisplay(item.lastPurchaseDate)}</div>` : ''}`;

      const holdersText = (item.topOutlets || []).length > 0
        ? `<button type="button" data-action="ds-view-holders" data-code="${escapeHtml(item.code)}" style="background: none; border: none; padding: 0; text-align: left; cursor: pointer; color: var(--text-secondary); font-size: 10.5px; line-height: 1.4;" title="Klik untuk melihat seluruh cabang pemegang stok">` +
            item.topOutlets.map(o => `${escapeHtml(o.outlet)} (<strong style="color: var(--text-primary);">${o.stock}</strong>)`).join(', ') +
            ((item.outletsCount || 0) > 3
              ? ` <span class="badge" style="background: rgba(6, 182, 212, 0.16); color: var(--accent-cyan); font-weight: 700; padding: 1px 6px; border-radius: 10px; text-decoration: underline;">+${item.outletsCount - 3} cab</span>`
              : ` <span style="color: var(--accent-cyan); font-size: 10px; text-decoration: underline;">(Detail)</span>`) +
          `</button>`
        : '-';

      return `
        <tr>
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td style="font-family: monospace; font-size: 11.5px;">${escapeHtml(item.code)}</td>
          <td>
            <div style="font-weight: 700;">${escapeHtml(item.name)}</div>
            ${extraTags.length ? `<div style="margin-top: 2px; display: flex; gap: 6px; flex-wrap: wrap;">${extraTags.join('')}</div>` : ''}
          </td>
          <td>
            <div style="font-size: 11.5px; color: var(--accent-cyan);">${escapeHtml(item.merk || '-')}</div>
            <div style="font-size: 10px; color: var(--text-muted);">${escapeHtml(item.itemGroup || '-')}</div>
          </td>
          <td style="text-align: right; font-weight: 700;">${(item.displayGdgStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 700;">${(item.displayOutletStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 800; color: var(--status-warning);">${(item.displayTotalStock || 0).toLocaleString('id-ID')}</td>
          <td style="text-align: right; font-weight: 700;">Rp ${(item.displayValue || 0).toLocaleString('id-ID')}</td>
          <td style="font-size: 11px;">${historyText}</td>
          <td style="font-size: 10.5px; color: var(--text-secondary); max-width: 220px;">${holdersText || '-'}</td>
          <td style="text-align: center;">${badge}</td>
        </tr>
      `;
    }).join('');

    tableBody.innerHTML = rowsHtml;
  }

  function setupDeadstockControls() {
    const typeFilter = document.getElementById('ds-type-filter');
    const outletFilter = document.getElementById('ds-outlet-filter');
    const merkFilter = document.getElementById('ds-merk-filter');
    const catFilter = document.getElementById('ds-category-filter');
    const hideDiscontinueEl = document.getElementById('ds-hide-discontinue');
    const searchInput = document.getElementById('ds-search-input');
    const btnExport = document.getElementById('btn-export-ds');
    const dsTable = document.getElementById('ds-table');

    initSortableTable('ds-table-body', renderDeadstockTable);

    if (dsTable && !dsTable.dataset.holdersWired) {
      dsTable.dataset.holdersWired = 'true';
      dsTable.addEventListener('click', (e) => {
        const viewBtn = e.target.closest('[data-action="ds-view-holders"]');
        if (viewBtn) {
          const code = viewBtn.getAttribute('data-code');
          const item = (deadstockData?.items || []).find(i => i.code === code);
          if (item) {
            openBranchHoldersModal({
              code: item.code,
              name: item.name,
              merk: item.merk,
              subtitle: `${item.itemGroup || '-'} · Stok per ${formatDateDisplay(deadstockData.latestStockDate)}`,
              gdgStock: item.gdgStock,
              outletStock: item.outletStock,
              totalStock: item.totalStock,
              outlets: item.outlets || []
            });
          }
        }
      });
    }

    if (typeFilter) typeFilter.addEventListener('change', renderDeadstockTable);
    if (outletFilter) outletFilter.addEventListener('change', renderDeadstockTable);
    if (merkFilter) merkFilter.addEventListener('change', renderDeadstockTable);
    if (catFilter) catFilter.addEventListener('change', renderDeadstockTable);
    if (hideDiscontinueEl) hideDiscontinueEl.addEventListener('change', renderDeadstockTable);
    if (searchInput) searchInput.addEventListener('input', renderDeadstockTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        const filtered = getFilteredDeadstockItems();
        if (!filtered.length) {
          alert('Tidak ada data deadstock untuk diekspor.');
          return;
        }
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat.'); return; }
        const rows = filtered.map((item, i) => ({
          'No': i + 1,
          'Kode Item': item.code,
          'Nama Barang': item.name,
          'Merk': item.merk,
          'Kategori': item.itemGroup,
          'Stok GDG': item.displayGdgStock,
          'Stok Outlet': item.displayOutletStock,
          'Total Stok (PCS)': item.displayTotalStock,
          'Modal Tertahan (Rp)': item.displayValue,
          'Terakhir Terjual': item.lastSaleDate || 'Belum Pernah Terjual',
          'Beli Terakhir': item.lastPurchaseDate || '-',
          'Status': item.deadstockType,
          'Cabang Pemegang Stok': (item.outlets || []).map(o => `${o.outlet} (${o.stock})`).join(', ')
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Analisa_Deadstock');
        XLSX.writeFile(wb, `Analisa_Deadstock_${deadstockData.latestStockDate || 'Aktif'}.xlsx`);
      });
    }
  }

  // ============================================================
  // MODAL: RINCIAN SEMUA CABANG PEMEGANG STOK (DEADSTOCK / MT)
  // ============================================================
  let currentBranchHoldersItem = null;

  function openBranchHoldersModal(payload) {
    if (!payload) return;
    currentBranchHoldersItem = payload;

    const backdrop = document.getElementById('branch-holders-modal-backdrop');
    const titleEl = document.getElementById('branch-holders-modal-title');
    const badgeEl = document.getElementById('branch-holders-modal-badge');
    const subtitleEl = document.getElementById('branch-holders-modal-subtitle');
    const summaryEl = document.getElementById('branch-holders-modal-summary');
    const searchEl = document.getElementById('branch-holders-modal-search');
    const sortEl = document.getElementById('branch-holders-modal-sort');

    if (searchEl) searchEl.value = '';
    if (sortEl) sortEl.value = 'stock_desc';
    if (titleEl) titleEl.textContent = payload.name || 'Rincian Cabang Pemegang Stok';
    if (badgeEl) {
      badgeEl.innerHTML = `<span style="font-family: monospace; font-size: 11px; padding: 2px 7px; border-radius: 5px; background: rgba(6, 182, 212, 0.14); color: var(--accent-cyan);">${escapeHtml(payload.code || '')}</span>`;
    }
    if (subtitleEl) {
      subtitleEl.textContent = `${payload.merk || '-'} · ${payload.subtitle || ''}`;
    }
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Stok Gudang (GDG)</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--status-success);">${(payload.gdgStock || 0).toLocaleString('id-ID')} PCS</div>
        </div>
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(6, 182, 212, 0.1); border: 1px solid rgba(6, 182, 212, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Stok Outlet</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--accent-cyan);">${(payload.outletStock || 0).toLocaleString('id-ID')} PCS</div>
        </div>
        <div style="padding: 8px 12px; border-radius: var(--radius-sm); background: rgba(245, 158, 11, 0.1); border: 1px solid rgba(245, 158, 11, 0.25);">
          <div style="font-size: 10.5px; color: var(--text-secondary);">Total Stok (${(payload.outlets || []).length} Cabang)</div>
          <div style="font-size: 16px; font-weight: 800; color: var(--status-warning);">${(payload.totalStock || 0).toLocaleString('id-ID')} PCS</div>
        </div>
      `;
    }

    renderBranchHoldersModalTable();
    if (backdrop) backdrop.style.display = 'flex';
    if (window.lucide) setTimeout(() => lucide.createIcons(), 20);
  }

  function closeBranchHoldersModal() {
    const backdrop = document.getElementById('branch-holders-modal-backdrop');
    if (backdrop) backdrop.style.display = 'none';
    currentBranchHoldersItem = null;
  }

  function renderBranchHoldersModalTable() {
    const tbody = document.getElementById('branch-holders-modal-tbody');
    const footerEl = document.getElementById('branch-holders-modal-footer-stats');
    if (!tbody || !currentBranchHoldersItem) return;

    const query = (document.getElementById('branch-holders-modal-search')?.value || '').toLowerCase().trim();
    const sortVal = document.getElementById('branch-holders-modal-sort')?.value || 'stock_desc';
    const totalAll = currentBranchHoldersItem.totalStock || 0;

    let list = [...(currentBranchHoldersItem.outlets || [])].filter(o => {
      if (query && !o.outlet.toLowerCase().includes(query)) return false;
      return true;
    });

    if (sortVal === 'stock_asc') list.sort((a, b) => a.stock - b.stock);
    else if (sortVal === 'outlet_asc') list.sort((a, b) => a.outlet.localeCompare(b.outlet));
    else list.sort((a, b) => b.stock - a.stock);

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="4" style="text-align: center; padding: 24px; color: var(--text-muted);">Tidak ada cabang yang sesuai pencarian.</td></tr>`;
      if (footerEl) footerEl.textContent = '';
      return;
    }

    let sumStock = 0;
    let rowsHtml = list.map((o, idx) => {
      sumStock += o.stock || 0;
      const pct = totalAll > 0 ? ((o.stock / totalAll) * 100).toFixed(1) : '0.0';
      return `
        <tr style="${o.outlet === 'GDG' ? 'background: rgba(6, 182, 212, 0.06);' : ''}">
          <td style="text-align: center; color: var(--text-muted);">${idx + 1}</td>
          <td style="font-weight: 700;">${escapeHtml(o.outlet)}${o.outlet === 'GDG' ? ' <span class="status-badge" style="font-size: 9.5px; padding: 1px 5px; background: rgba(6,182,212,0.15); color: var(--accent-cyan);">GUDANG</span>' : ''}</td>
          <td style="text-align: right; font-weight: 800; color: var(--status-warning);">${(o.stock || 0).toLocaleString('id-ID')} PCS</td>
          <td style="text-align: right; color: var(--text-secondary);">${pct}%</td>
        </tr>
      `;
    }).join('');

    rowsHtml += `
      <tr style="background: rgba(255,255,255,0.04); font-weight: 800; border-top: 2px solid var(--panel-border);">
        <td colspan="2" style="text-align: right;">TOTAL (${list.length} Cabang):</td>
        <td style="text-align: right; color: var(--accent-cyan);">${sumStock.toLocaleString('id-ID')} PCS</td>
        <td style="text-align: right;">${totalAll > 0 ? ((sumStock / totalAll) * 100).toFixed(1) : '100.0'}%</td>
      </tr>
    `;

    tbody.innerHTML = rowsHtml;
    if (footerEl) {
      footerEl.textContent = `Menampilkan ${list.length} cabang pemegang stok · Total: ${sumStock.toLocaleString('id-ID')} PCS`;
    }
  }

  function setupBranchHoldersModalControls() {
    const backdrop = document.getElementById('branch-holders-modal-backdrop');
    const btnClose = document.getElementById('btn-close-branch-holders-modal');
    const btnCloseBottom = document.getElementById('btn-close-branch-holders-modal-bottom');
    const searchEl = document.getElementById('branch-holders-modal-search');
    const sortEl = document.getElementById('branch-holders-modal-sort');
    const btnExport = document.getElementById('btn-export-branch-holders');

    if (btnClose) btnClose.addEventListener('click', closeBranchHoldersModal);
    if (btnCloseBottom) btnCloseBottom.addEventListener('click', closeBranchHoldersModal);
    if (backdrop) {
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) closeBranchHoldersModal();
      });
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && backdrop && backdrop.style.display !== 'none') {
        closeBranchHoldersModal();
      }
    });
    if (searchEl) searchEl.addEventListener('input', renderBranchHoldersModalTable);
    if (sortEl) sortEl.addEventListener('change', renderBranchHoldersModalTable);

    if (btnExport) {
      btnExport.addEventListener('click', async () => {
        if (!currentBranchHoldersItem || !currentBranchHoldersItem.outlets) return;
        try { await ensureXLSX(); } catch (e) { alert('Pustaka ekspor Excel gagal dimuat.'); return; }
        const rows = currentBranchHoldersItem.outlets.map((o, i) => ({
          'No': i + 1,
          'Kode Item': currentBranchHoldersItem.code,
          'Nama Produk': currentBranchHoldersItem.name,
          'Cabang / Outlet': o.outlet,
          'Stok (PCS)': o.stock
        }));
        const ws = XLSX.utils.json_to_sheet(rows);
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, 'Cabang_Pemegang_Stok');
        const safeCode = (currentBranchHoldersItem.code || 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
        XLSX.writeFile(wb, `Cabang_Pemegang_Stok_${safeCode}.xlsx`);
      });
    }
  }
});

