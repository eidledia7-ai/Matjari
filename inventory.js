/* ============ المخزون والمنتجات ============ */
let _selectedProductIds = new Set();
async function saveProduct() {
  if (window.isReadOnlyMode) return showNotification(tr('renew_sub_first'), 'error');
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');

  const id = document.getElementById('productId').value;
  if (!id) {
    const lim = checkLimit('products', state.products.length);
    if (!lim.allowed) {
      return showNotification(tr('product_limit_reached'), 'warning');
    }
  }

  const name = document.getElementById('productName').value.trim();
  const barcode = document.getElementById('productBarcode').value.trim();
  const category = document.getElementById('productCategory').value.trim();
  const price = parseFloat(document.getElementById('productPrice').value) || 0;
  const cost = parseFloat(document.getElementById('productCost').value) || 0;
  const stock = parseInt(document.getElementById('productStock').value) || 0;
  const minStock = parseInt(document.getElementById('productMin').value) || 5;

  if (!name) return showNotification(tr('product_name_req'), 'error');

  const dup = state.products.find(p => p.id !== id && barcode && normalizeBarcode(p.barcode) === normalizeBarcode(barcode));
  if (dup) return showNotification(tr('barcode_used') + dup.name, 'error');

  const ownerId = (state.role === 'employee' && state.ownerId) ? state.ownerId : state.currentUser.id;
  const productId = id || uid('PRD');

  // ═══════════════════════════════════════════════════════════
  // المرحلة 1: بناء productData (بدون state mutation)
  // ═══════════════════════════════════════════════════════════
  const productData = {
    id: productId, user_id: ownerId, name, barcode, category, price, cost, stock, min_stock: minStock
  };

  // edit path: edit لا يغيّر stock — نستخدم stock الحالي (زي الأصل)
  if (id) {
    const prod = state.products.find(function(p) { return p.id === id; });
    if (prod) productData.stock = prod.stock;
  }

  // ═══════════════════════════════════════════════════════════
  // المرحلة 2: enqueue أولاً (Half-Commit Precondition)
  // ═══════════════════════════════════════════════════════════
  const opId = enqueueSyncOperation('insert_product', productData, productId);
  if (opId === null) return; // queue full — صفر state mutation

  // ═══════════════════════════════════════════════════════════
  // المرحلة 3: state mutations (بعد نجاح enqueue)
  // ═══════════════════════════════════════════════════════════
  if (id) {
    // edit: المنتج موجود — flag marking اتعمل جوّه enqueueSyncOperation
    // (على نفس الـ reference)، والـ mutation بعدين بيحافظ على الـ flag.
    const prod = state.products.find(function(p) { return p.id === id; });
    if (prod) {
      prod.name = name; prod.barcode = barcode; prod.category = category;
      prod.price = price; prod.cost = cost; prod.minStock = minStock; prod.min_stock = minStock;
      prod.stock = productData.stock;
    }
  } else {
    // create: المنتج مش موجود وقت الـ enqueue → flag يدوي
    state.products.push({
      id: productId, name, barcode, category, price, cost, stock,
      minStock, min_stock: minStock,
      _pendingUpload: true
    });
  }

  // ═══════════════════════════════════════════════════════════
  // المرحلة 4: audit + save + UI (نفس السلوك القديم)
  // ═══════════════════════════════════════════════════════════
  if (typeof addAuditLog === 'function') {
    addAuditLog(id ? 'edit_product' : 'add_product', { productId: productData.id, name }, productData.id);
  }

  saveData();
  clearProductForm();
  switchProductTab('list');
  refreshCurrentPage();
  showNotification(tr('product_saved'));
}

async function togglePinProduct(id) {
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  const prod = state.products.find(p => p.id === id);
  if (!prod) return;
  const newVal = !(prod.is_pinned === true || prod.isPinned === true);
  prod.is_pinned = newVal;
  prod.isPinned = newVal;
  
  if (navigator.onLine && supabaseClient) {
    await supabaseClient.from('products').update({ is_pinned: newVal }).eq('id', id);
  }
  saveData();
  renderProducts();
  showNotification(newVal ? tr('pin_product') : tr('unpin_product'), 'success');
}

function clearProductForm() {
  ['productId', 'productName', 'productBarcode', 'productCategory', 'productPrice', 'productCost', 'productStock'].forEach(function(id) {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const min = document.getElementById('productMin');
  if (min) min.value = 5;
  const title = document.getElementById('productFormTitle');
  if (title) title.innerText = tr('add_product_title');
}

let _activeProductCategory = '';

function switchProductTab(tabId) {
  document.querySelectorAll('.tab-content').forEach(el => { el.style.display = 'none'; el.classList.remove('active'); });
  document.querySelectorAll('.tab-btn').forEach(el => el.classList.remove('active'));
  
  const content = document.getElementById('tab-' + tabId);
  if (content) { content.style.display = 'block'; content.classList.add('active'); }
  
  const btn = document.querySelector('.tab-btn[data-tab="' + tabId + '"]');
  if (btn) btn.classList.add('active');

  if (tabId === 'list') {
    renderProducts();
  } else if (tabId === 'form') {
    if (!document.getElementById('productId').value) clearProductForm();
  }
}

/* ============ v7.20 — Lazy Inventory Grid ============ */
let _invGridState = { filtered: [], rendered: 0, batchSize: 60, observer: null };

function renderProducts() {
  renderInvSummary();
  const container = document.getElementById('productsTable');
  if (!container) return;

  const searchEl = document.getElementById('productSearch');
  const search = (searchEl ? searchEl.value : '').toLowerCase();

  const categories = [...new Set(state.products.map(p => p.category).filter(Boolean))];
  
  let chipsHtml = '<div class="prod-cats-bar" style="display:flex; gap:8px; overflow-x:auto; padding-bottom:10px; margin-bottom:10px;">';
  chipsHtml += '<button class="cat-chip ' + (_activeProductCategory === '' ? 'active' : '') + '" onclick="filterProductCat(\'\')">' + tr('cat_all') + '</button>';
  categories.forEach(cat => {
    chipsHtml += '<button class="cat-chip ' + (_activeProductCategory === cat ? 'active' : '') + '" onclick="filterProductCat(\'' + cat + '\')">' + escapeHTML(cat) + '</button>';
  });
  chipsHtml += '</div>';

  const filtered = state.products.filter(function(p) {
    const matchCat = _activeProductCategory === '' || p.category === _activeProductCategory;
    const matchSearch = (p.name || '').toLowerCase().includes(search) || (p.barcode && String(p.barcode).includes(search));
    return matchCat && matchSearch;
  });

  if (filtered.length === 0) {
    container.innerHTML = chipsHtml + '<p class="text-muted text-center" style="padding:20px;">' + tr('no_matching_products') + '</p>';
    return;
  }

  if (_invGridState.observer) { _invGridState.observer.disconnect(); _invGridState.observer = null; }
  _invGridState.filtered = filtered;
  _invGridState.rendered = 0;

  container.innerHTML = chipsHtml + '<div class="products-grid" id="invProductsGrid"></div>';
  _renderInvBatch();
  _setupInvObserver();
}

function _renderInvBatch() {
  const grid = document.getElementById('invProductsGrid');
  if (!grid) return;
  const start = _invGridState.rendered;
  const end = Math.min(start + _invGridState.batchSize, _invGridState.filtered.length);
  const batch = _invGridState.filtered.slice(start, end);
  const cur = state.storeSettings.currency || 'ج.م';

  const sentinel = grid.querySelector('#invGridSentinel');
  if (sentinel) sentinel.remove();

  let html = '';
  batch.forEach(function(p) {
    const isLow = Number(p.stock) <= Number(p.minStock || p.min_stock || 5);
    const isPinned = p.is_pinned === true || p.isPinned === true;
    const pinTitle = isPinned ? tr('unpin_product') : tr('pin_product');
    const isChecked = _selectedProductIds.has(p.id) ? 'checked' : ''; // ✅ الجديد

    html += '<div class="product-item-card">' +
      '<div class="pic-header">' +
        // ✅ ضفنا الـ Checkbox والاسم في div عشان يظبطوا جنب بعض
        '<div style="display:flex; align-items:center; gap:8px;">' +
          '<input type="checkbox" class="product-select-cb" value="' + p.id + '" ' + isChecked + ' onchange="toggleProductSelection(this)" style="width:18px;height:18px;cursor:pointer;">' +
          '<span class="pic-name">' + escapeHTML(p.name) + '</span>' +
        '</div>' +
        '<button class="small-btn ' + (isPinned ? 'orange' : 'grey') + '" style="padding:4px 8px;" onclick="togglePinProduct(\'' + p.id + '\')" title="' + pinTitle + '">' + (isPinned ? '📌' : '📍') + '</button>' +
      '</div>' +
      '<div class="pic-details">' +
        '<span class="pic-price" onclick="quickEditPrice(\'' + p.id + '\', ' + p.price + ')" style="cursor:pointer; border-bottom:1px dashed #999;">' + Number(p.price) + ' ' + cur + ' ✏️</span>' +
        '<span class="pic-stock ' + (isLow ? 'text-danger' : '') + '">' + (isLow ? '⚠️ ' : '') + tr('th_stock') + ': ' + Number(p.stock) + '</span>' +
      '</div>' +
      '<div class="pic-actions">' +
        // ✅ ضفنا زرار الطباعة الفردي هنا
        '<button class="btn orange" style="padding:6px 8px; font-size:12px;" onclick="printSingleProductBarcode(\'' + p.id + '\')" title="طباعة باركود">🏷️</button>' +
        '<button class="btn primary" style="padding:6px 12px; font-size:12px;" onclick="editProduct(\'' + p.id + '\')">' + tr('edit_btn') + '</button>' +
        '<button class="btn red" style="padding:6px 12px; font-size:12px;" onclick="deleteProduct(\'' + p.id + '\')">' + tr('delete_btn') + '</button>' +
      '</div>' +
    '</div>';
  });

  grid.insertAdjacentHTML('beforeend', html);
  _invGridState.rendered = end;

  if (_invGridState.rendered < _invGridState.filtered.length) {
    grid.insertAdjacentHTML('beforeend', '<div id="invGridSentinel" style="height:20px;grid-column:1/-1;"></div>');
  }
}

function _setupInvObserver() {
  if (typeof IntersectionObserver === 'undefined') return;
  const sentinel = document.getElementById('invGridSentinel');
  if (!sentinel) return;
  _invGridState.observer = new IntersectionObserver(function(entries) {
    if (entries[0].isIntersecting) {
      _renderInvBatch();
      const newSentinel = document.getElementById('invGridSentinel');
      if (_invGridState.observer && newSentinel) {
        _invGridState.observer.disconnect();
        _invGridState.observer.observe(newSentinel);
      }
    }
  }, { rootMargin: '300px' });
  _invGridState.observer.observe(sentinel);
}

function filterProductCat(cat) {
  _activeProductCategory = cat;
  renderProducts();
}

function quickEditPrice(id, oldPrice) {
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  const newPrice = prompt(tr('enter_new_price'), oldPrice);
  if (newPrice === null || newPrice === '') return;
  const priceNum = parseFloat(newPrice);
  if (isNaN(priceNum) || priceNum < 0) return showNotification(tr('invalid_price'), 'error');

  const prod = state.products.find(p => p.id === id);
  if (prod) {
    prod.price = priceNum;
    if (navigator.onLine && supabaseClient) {
      supabaseClient.from('products').update({ price: priceNum }).eq('id', id).then(() => {});
    }
    saveData();
    renderProducts();
    showNotification(tr('price_updated'), 'success');
  }
}

function editProduct(id) {
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  const p = state.products.find(function(item) { return item.id === id; });
  if (!p) return;
  document.getElementById('productId').value = p.id;
  document.getElementById('productName').value = p.name || '';
  document.getElementById('productBarcode').value = p.barcode || '';
  document.getElementById('productCategory').value = p.category || '';
  document.getElementById('productPrice').value = p.price || 0;
  document.getElementById('productCost').value = p.cost || 0;
  document.getElementById('productStock').value = p.stock || 0;
  document.getElementById('productMin').value = p.minStock || p.min_stock || 5;
  const title = document.getElementById('productFormTitle');
  if (title) title.innerText = tr('edit_btn') + ': ' + p.name;
  switchProductTab('form');
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

async function deleteProduct(id) {
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  const prod = state.products.find(function(p) { return p.id === id; });
  if (!prod) return;

  const salesCount = state.sales.reduce(function (count, s) {
    if (!s.items) return count;
    return count + (s.items.some(function (i) { return i.id === id; }) ? 1 : 0);
  }, 0);

  if (salesCount > 0) {
    const msg = tr('product_in_invoices_1') + salesCount + tr('product_in_invoices_2');
    if (!confirm(msg)) return;
  } else {
    if (!confirm(tr('msg_delete_product'))) return;
  }

  if (navigator.onLine && supabaseClient) {
    await supabaseClient.from('products').delete().eq('id', id);
  }

  if (typeof addAuditLog === 'function') {
    addAuditLog('delete_product', { productId: prod.id, name: prod.name }, prod.id);
  }

  state.products = state.products.filter(function(p) { return p.id !== id; });
saveData();
refreshCurrentPage();
showNotification(tr('product_deleted'));
}
function populateAdjustDropdown() {
  const sel = document.getElementById('adjustProduct');
  if (!sel) return;
  const availableLabel = tr('opt_available_label');
  
  // ✅ v7.21 — بناء النص مرة واحدة (بدل innerHTML += في كل لفة)
  let html = '<option value="">' + tr('opt_select_product') + '</option>';
  state.products.forEach(function(p) {
    html += '<option value="' + p.id + '">' + escapeHTML(p.name) + ' (' + availableLabel + ' ' + (Number(p.stock) || 0) + ')</option>';
  });
  sel.innerHTML = html;
}

/* ============ v7.21 — Lazy Stock Moves ============ */
let _movesState = { filtered: [], rendered: 0, batchSize: 60, observer: null };

async function saveStockAdjustment() {
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  if (window.isReadOnlyMode) return showNotification(tr('renew_sub_expense'), 'error');

  const prodId = document.getElementById('adjustProduct').value;
  const type = document.getElementById('adjustType').value;
  const qty = parseInt(document.getElementById('adjustQty').value) || 0;
  const reason = document.getElementById('adjustReason').value.trim();

  if (!prodId) return showNotification(tr('notify_select_product'), 'error');
  if (qty <= 0) return showNotification(tr('invalid_qty'), 'error');

  const prod = state.products.find(p => p.id === prodId);
  if (!prod) return;

  // ═══════════════════════════════════════════════════════════
  // المرحلة 1: حساب newStock + moveQty (بدون state mutation)
  // ═══════════════════════════════════════════════════════════
  const oldStock = Number(prod.stock) || 0;
  let newStock = oldStock;
  let moveQty = qty;

  if (type === 'in') {
    newStock += qty;
  } else if (type === 'out') {
    if (qty > oldStock) return showNotification(tr('qty_exceeds_stock_1') + oldStock + tr('qty_exceeds_stock_2'), 'error');
    newStock -= qty;
    moveQty = -qty;
  } else if (type === 'set') {
    newStock = qty;
    moveQty = qty - oldStock;
  }

  const ownerId = (state.role === 'employee' && state.ownerId) ? state.ownerId : state.currentUser.id;
  const moveId = uid('SM');
  const moveDate = new Date().toISOString();

  // ═══════════════════════════════════════════════════════════
  // المرحلة 2: enqueue أولاً (Half-Commit Precondition)
  // ═══════════════════════════════════════════════════════════
  const opId = enqueueSyncOperation('adjust_stock', {
    id: moveId, product_id: prod.id, product_name: prod.name,
    type: type, qty: moveQty, old_stock: oldStock, new_stock: newStock,
    reason: reason, date: moveDate
  }, moveId);
  if (opId === null) return; // queue full — صفر state mutation

  // ═══════════════════════════════════════════════════════════
  // المرحلة 3: state mutations (بعد نجاح enqueue)
  // ═══════════════════════════════════════════════════════════
  prod.stock = newStock;
  state.stockMoves.unshift({
    id: moveId, date: moveDate,
    product_id: prod.id, productId: prod.id,
    product_name: prod.name, productName: prod.name,
    type: type, qty: moveQty,
    old_stock: oldStock, oldStock: oldStock,
    new_stock: newStock, newStock: newStock,
    reason: reason
  });

  // ═══════════════════════════════════════════════════════════
  // المرحلة 4: audit + save + UI (نفس السلوك القديم)
  // ═══════════════════════════════════════════════════════════
  if (typeof addAuditLog === 'function') {
    addAuditLog('adjust_stock', { productId: prod.id, productName: prod.name, type: type, qty: moveQty, oldStock, newStock, reason }, moveId);
  }

  saveData();
  refreshCurrentPage();
  document.getElementById('adjustQty').value = 10;
  document.getElementById('adjustReason').value = '';
  showNotification('تم تسجيل حركة المخزون بنجاح', 'success');
}

function renderStockMoves() {
  const container = document.getElementById('stockMovesTable');
  if (!container) return;

  const searchEl = document.getElementById('moveSearch');
  const search = (searchEl ? searchEl.value : '').toLowerCase();

  const filtered = state.stockMoves.filter(function(m) {
    return (m.productName || m.product_name || '').toLowerCase().indexOf(search) !== -1 ||
           (m.reason || '').toLowerCase().indexOf(search) !== -1;
  });

  if (filtered.length === 0) {
    container.innerHTML = '<p class="text-muted">' + tr('empty_stock_moves') + '</p>';
    return;
  }

  if (_movesState.observer) { _movesState.observer.disconnect(); _movesState.observer = null; }
  _movesState.filtered = filtered;
  _movesState.rendered = 0;

  const typeLabels = {
    'in': tr('stock_movement_in'), 'out': tr('stock_movement_out'), 'set': tr('stock_movement_set'),
    'sale': tr('stock_movement_sale'), 'sale_cancel': tr('stock_movement_sale_cancel'),
    'return': tr('stock_movement_return'), 'purchase': tr('stock_movement_purchase')
  };

  container.innerHTML = '<div class="table-wrap"><table class="data-table"><thead><tr>' +
  '<th>' + tr('th_date') + '</th><th>' + tr('th_product') + '</th><th>' + tr('th_movement') + '</th>' +
  '<th>' + tr('th_quantity') + '</th><th>' + tr('th_before_after') + '</th><th>' + tr('th_reason') + '</th>' +
  '</tr></thead><tbody id="stockMovesBody"></tbody></table></div>' +
  '<div style="text-align:center; padding:15px 0 5px;">' +
    '<button type="button" class="btn secondary" onclick="openMovesFullLog()" style="padding:10px 24px; font-size:14px;">' +
      tr('moves_full_log_btn') +
    '</button>' +
  '</div>';

  _renderMovesBatch(typeLabels);
  _setupMovesObserver(typeLabels);
}

function _renderMovesBatch(typeLabels) {
  const tbody = document.getElementById('stockMovesBody');
  if (!tbody) return;
  const start = _movesState.rendered;
  const end = Math.min(start + _movesState.batchSize, _movesState.filtered.length);
  const batch = _movesState.filtered.slice(start, end);

  let html = '';
  batch.forEach(function(m) {
    const label = typeLabels[m.type] || m.type;
    const productName = m.productName || m.product_name || '-';
    const oldS = m.oldStock ?? m.old_stock ?? 0;
    const newS = m.newStock ?? m.new_stock ?? 0;
    html += '<tr>' +
      '<td>' + new Date(m.date).toLocaleString(currentLang === 'en' ? 'en-US' : 'ar-EG') + '</td>' +
      '<td>' + escapeHTML(productName) + '</td>' +
      '<td>' + label + '</td>' +
      '<td>' + m.qty + '</td>' +
      '<td>' + oldS + ' ➔ ' + newS + '</td>' +
      '<td>' + escapeHTML(m.reason || '') + '</td>' +
      '</tr>';
  });
  tbody.insertAdjacentHTML('beforeend', html);
  _movesState.rendered = end;

  if (_movesState.rendered < _movesState.filtered.length) {
    tbody.insertAdjacentHTML('beforeend', '<tr id="movesSentinel"><td colspan="6" style="height:10px;padding:0;border:none;"></td></tr>');
  }
}

function _setupMovesObserver(typeLabels) {
  if (typeof IntersectionObserver === 'undefined') return;
  const sentinel = document.getElementById('movesSentinel');
  if (!sentinel) return;
  _movesState.observer = new IntersectionObserver(function(entries) {
    if (entries[0].isIntersecting) {
      _renderMovesBatch(typeLabels);
      const newSentinel = document.getElementById('movesSentinel');
      if (_movesState.observer && newSentinel) {
        _movesState.observer.disconnect();
        _movesState.observer.observe(newSentinel);
      }
    }
  }, { rootMargin: '200px' });
  _movesState.observer.observe(sentinel);
}

/* ============ المرتجعات ============ */
function populateReturnDropdowns() {
  const saleSel = document.getElementById('returnSale');
  if (!saleSel) return;
  saleSel.innerHTML = '<option value="">' + tr('opt_select_invoice') + '</option>';
  const invLabel = tr('opt_invoice_label');
  state.sales.forEach(function(s) {
    saleSel.innerHTML += '<option value="' + s.id + '">' + invLabel + ' ' + s.id + ' (' + (Number(s.total) || 0).toFixed(2) + ' ' + state.storeSettings.currency + ')</option>';
  });
}

function updateReturnProducts() {
  const saleId = document.getElementById('returnSale').value;
  const prodSel = document.getElementById('returnProduct');
  if (!prodSel) return;
  prodSel.innerHTML = '<option value="">' + tr('opt_select_item') + '</option>';
  const sale = state.sales.find(function(s) { return s.id === saleId; });
  if (!sale || !sale.items) return;

  sale.items.forEach(function(i) {
    const alreadyReturned = state.returns
      .filter(function(r) {
        const rSale = r.saleId || r.sale_id;
        const rProd = r.productId || r.product_id;
        return rSale === saleId && rProd === i.id;
      })
      .reduce(function(sum, r) { return sum + (Number(r.qty) || 0); }, 0);
    const remaining = i.qty - alreadyReturned;
    if (remaining > 0) {
      const remLabel = tr('opt_remaining_label');
prodSel.innerHTML += '<option value="' + i.id + '">' + escapeHTML(i.name) + ' (' + remLabel + ' ' + remaining + ')</option>';
    }
  });
}

async function saveReturn() {
  if (state.role === 'employee') {
    const perms = state.storeSettings.permissions || {};
    if (!perms.canReturn) return showNotification(tr('manager_only'), 'warning');
  }
  if (window.isReadOnlyMode) return showNotification(tr('renew_sub_first'), 'error');

  const saleId = document.getElementById('returnSale').value;
  const prodId = document.getElementById('returnProduct').value;
  const qty = parseInt(document.getElementById('returnQty').value) || 1;
  const reason = document.getElementById('returnReason').value.trim();

  if (!saleId || !prodId) return showNotification(tr('notify_select_sale_item'), 'error');
  if (qty < 1) return showNotification(tr('invalid_qty'), 'error');

  const sale = state.sales.find(function(s) { return s.id === saleId; });
  const item = sale ? sale.items.find(function(i) { return i.id === prodId; }) : null;
  if (!item) return showNotification(tr('item_not_found'), 'error');

  const alreadyReturned = state.returns
    .filter(function(r) {
      const rSale = r.saleId || r.sale_id;
      const rProd = r.productId || r.product_id;
      return rSale === saleId && rProd === prodId;
    })
    .reduce(function(sum, r) { return sum + (Number(r.qty) || 0); }, 0);

  if (qty > item.qty - alreadyReturned) return showNotification(tr('qty_exceeds_remaining'), 'error');

  let shiftId;
  try {
    shiftId = await ensureOpenShift();
  } catch (e) {
    return showNotification(tr('shift_open_failed_prefix') + (e.message || ''), 'error');
  }

  if (!shiftId) return showNotification(tr('shift_create_fail'), 'error');

  const refundMethod = askRefundMethod(sale, item, qty);
  if (refundMethod === null) return;

  const unitPrice = Number(item.price) || 0;
  const baseReturn = unitPrice * qty;
  const saleVatRate = Number(sale.vat_rate) || 0;
  const saleVatMode = sale.vat_mode || 'inclusive';
  const vatSnap = financeCore.calcVatFromSnapshot(baseReturn, saleVatRate, saleVatMode);
  const returnValue = vatSnap.total;
  const returnVat   = vatSnap.vat_amount;

  const ownerId = (state.role === 'employee' && state.ownerId) ? state.ownerId : state.currentUser.id;
  const customerId = sale.customer_id || sale.customerId || null;

  const newReturn = {
    id: uid('RET'), user_id: ownerId, sale_id: saleId, saleId: saleId,
    product_id: prodId, productId: prodId, product_name: item.name, productName: item.name,
    qty: qty, price: unitPrice, total: returnValue, vat_amount: returnVat,
    refund_method: refundMethod, refundMethod: refundMethod,
    shift_id: shiftId, shiftId: shiftId, customer_id: customerId, customerId: customerId,
    reason: reason || tr('return_reason_default'), date: new Date().toISOString()
  };

// ✅ X5: عبر queue (يدعم offline)
enqueueSyncOperation('insert_return', {
  id: newReturn.id, user_id: ownerId, sale_id: newReturn.sale_id,
  product_id: newReturn.product_id, product_name: newReturn.product_name,
  qty: newReturn.qty, price: newReturn.price, total: newReturn.total,
  vat_amount: newReturn.vat_amount, refund_method: newReturn.refund_method,
  shift_id: newReturn.shift_id, customer_id: newReturn.customer_id,
  reason: newReturn.reason, date: newReturn.date
}, newReturn.id);

  state.returns.unshift(newReturn);

  if (sale) {
    sale.returned_total = (Number(sale.returned_total) || 0) + returnValue;
    sale.returnedTotal = sale.returned_total;
    sale.net_total = (Number(sale.total) || 0) - sale.returned_total;
    sale.netTotal = sale.net_total;
  }

  if (refundMethod === 'credit' && customerId) {
    state.customerBalances = state.customerBalances || {};
    state.customerBalances[customerId] = (Number(state.customerBalances[customerId]) || 0) - returnValue;
  }

  const prod = state.products.find(function(p) { return p.id === prodId; });
  if (prod) {
    const before = Number(prod.stock) || 0;
    prod.stock = before + qty;
    state.stockMoves.unshift({
      id: uid('SM'), date: new Date().toISOString(),
      product_id: prod.id, productId: prod.id, product_name: prod.name, productName: prod.name,
      type: 'return', qty: qty, old_stock: before, oldStock: before,
      new_stock: prod.stock, newStock: prod.stock, reason: tr('return_for_invoice_prefix') + saleId
    });
  }

  if (typeof addAuditLog === 'function') {
    addAuditLog('add_return', { returnId: newReturn.id, saleId, qty, refundMethod, returnValue, vatAmount: returnVat }, newReturn.id);
  }

  saveData();
document.getElementById('returnQty').value = 1;
document.getElementById('returnReason').value = '';
refreshCurrentPage();

  const methodText = refundMethod === 'credit' ? tr('refund_credit') : tr('refund_cash');
  showNotification(tr('return_success_1') + methodText + tr('return_success_2'), 'success');
}

function renderReturns() {
  const container = document.getElementById('returnsTable');
  if (!container) return;
  if (state.returns.length === 0) {
    container.innerHTML = '<p class="text-muted">' + tr('no_returns') + '</p>';
    return;
  }

  const methodLabels = { 'cash': tr('cash_method'), 'credit': tr('credit_method'), 'none': tr('none_method') };

  let html = '<div class="table-wrap"><table class="data-table"><thead><tr><th data-i18n="th_date">' + tr('th_date') + '</th><th data-i18n="th_invoice_number">' + tr('th_invoice_number') + '</th><th data-i18n="th_item">' + tr('th_item') + '</th><th data-i18n="th_quantity">' + tr('th_quantity') + '</th><th>' + tr('th_value') + '</th><th>' + tr('return_method') + '</th><th data-i18n="th_reason">' + tr('th_reason') + '</th></tr></thead><tbody>';
  state.returns.forEach(function(r) {
    const saleId = r.saleId || r.sale_id;
    const productName = r.productName || r.product_name;
    const total = Number(r.total) || 0;
    const method = r.refundMethod || r.refund_method || 'none';
    html += '<tr>' +
      '<td>' + new Date(r.date).toLocaleString(currentLang === 'en' ? 'en-US' : 'ar-EG') + '</td>' +
      '<td>' + escapeHTML(saleId) + '</td>' +
      '<td>' + escapeHTML(productName) + '</td>' +
      '<td>' + r.qty + '</td>' +
      '<td>' + total.toFixed(2) + ' ' + state.storeSettings.currency + '</td>' +
      '<td>' + (methodLabels[method] || method) + '</td>' +
      '<td>' + escapeHTML(r.reason) + '</td>' +
      '</tr>';
  });
  html += '</tbody></table></div>';
  container.innerHTML = html;
}

/* ============ v7.11a — Excel/CSV/JSON Import (Professional) ============ */
let _importState = { rows: [], valid: 0, skipped: 0, errors: 0, fileName: '' };

async function importProductsFile(event) {
  if (window.isReadOnlyMode) return showNotification(tr('renew_sub_expense'), 'error');
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  const file = event.target.files[0]; if (!file) return;
  event.target.value = '';

  const ext = (file.name.split('.').pop() || '').toLowerCase();
  const allowed = ['xlsx','xls','xlsm','xlsb','ods','fods','csv','tsv','txt','json'];
  if (!allowed.includes(ext)) return showNotification(tr('import_unsupported_ext'), 'error');
  if (file.size > 5 * 1024 * 1024) return showNotification(tr('import_file_too_large'), 'error');

  showLoading(tr('import_reading'));
  try {
    const rows = await _readImportFile(file, ext);
    if (!rows || !rows.length) { hideLoading(); return showNotification(tr('import_no_data'), 'warning'); }
    if (rows.length > 1000) { hideLoading(); return showNotification(tr('import_too_many_rows'), 'error'); }
    _importState = { rows, valid: 0, skipped: 0, errors: 0, fileName: file.name };
    _validateImportRows();
    hideLoading();
    _openImportModal();
  } catch (e) { hideLoading(); showNotification(tr('import_read_fail') + ' ' + e.message, 'error'); }
}

async function _readImportFile(file, ext) {
  if (ext === 'json') {
    const txt = await file.text();
    const parsed = JSON.parse(txt);
    if (!Array.isArray(parsed)) throw new Error(tr('import_json_not_array'));
    return parsed.map((o, i) => _sanitizeJsonRow(o, i));
  }
  if (ext === 'csv' || ext === 'tsv' || ext === 'txt') {
    const txt = await file.text();
    const delim = ext === 'tsv' ? '\t' : ',';
    const res = Papa.parse(txt, { header: true, skipEmptyLines: true, delimiter: delim });
    return res.data || [];
  }
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const ws = wb.Sheets[wb.SheetNames[0]];
  return XLSX.utils.sheet_to_json(ws, { defval: '' });
}

function _sanitizeJsonRow(obj, idx) {
  const allowed = ['name','barcode','category','price','cost','stock','min_stock'];
  const out = {};
  allowed.forEach(k => { if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k]; });
  return out;
}

function _validateImportRows() {
  const seen = new Set();
  const existing = new Set((state.products || []).map(p => normalizeBarcode(p.barcode)).filter(Boolean));
  _importState.valid = 0; _importState.skipped = 0; _importState.errors = 0;
  _importState.rows = _importState.rows.map((raw, i) => {
    const name = String(raw.name || '').trim();
    const barcode = String(raw.barcode || '').trim();
    const category = String(raw.category || '').trim() || tr('general_cat');
    const price = Number(raw.price) || 0;
    const cost = Number(raw.cost) || 0;
    const stock = Number(raw.stock) || 0;
    const min_stock = Number(raw.min_stock) || 5;
    const nb = normalizeBarcode(barcode);
    let status = 'new', reason = '';

    if (!name || name.length < 2 || name.length > 100) { status = 'error'; reason = tr('import_err_name'); }
    else if (price < 0 || cost < 0 || stock < 0 || min_stock < 0) { status = 'error'; reason = tr('import_err_negative'); }
    else if (nb && existing.has(nb)) { status = 'skipped'; reason = tr('import_err_dup_db'); }
    else if (nb && seen.has(nb)) { status = 'skipped'; reason = tr('import_err_dup_file'); }
    else { seen.add(nb); }

    if (status === 'new') _importState.valid++;
    else if (status === 'skipped') _importState.skipped++;
    else _importState.errors++;

    return { rowNum: i + 2, name, barcode, category, price, cost, stock, min_stock, status, reason };
  });
}

function _openImportModal() {
  const m = document.getElementById('excelImportModal');
  const body = document.getElementById('importPreviewBody');
  const summary = document.getElementById('importSummary');
  if (!m || !body || !summary) return;

  summary.innerHTML =
    '<div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:12px;">' +
      '<span class="badge" style="background:#dcfce7;color:#166534;">✅ ' + _importState.valid + ' ' + tr('import_new') + '</span>' +
      '<span class="badge" style="background:#fef3c7;color:#92400e;">⏭️ ' + _importState.skipped + ' ' + tr('import_skipped') + '</span>' +
      '<span class="badge" style="background:#fee2e2;color:#991b1b;">❌ ' + _importState.errors + ' ' + tr('import_errors') + '</span>' +
    '</div>';

  const rowsToShow = _importState.rows.slice(0, 200);
  let html = '<div class="table-wrap" style="max-height:400px;overflow:auto;"><table class="data-table"><thead><tr>' +
    '<th>#</th><th>' + tr('th_name') + '</th><th>' + tr('th_barcode') + '</th><th>' + tr('th_price') + '</th><th>' + tr('th_stock') + '</th><th>' + tr('th_status') + '</th></tr></thead><tbody>';
  rowsToShow.forEach(r => {
    const color = r.status === 'new' ? '#dcfce7' : r.status === 'skipped' ? '#fef3c7' : '#fee2e2';
    const icon = r.status === 'new' ? '✅' : r.status === 'skipped' ? '⏭️' : '❌';
    html += '<tr style="background:' + color + '20;"><td>' + r.rowNum + '</td><td>' + escapeHTML(r.name || '—') + '</td><td>' + escapeHTML(r.barcode || '—') + '</td><td>' + r.price + '</td><td>' + r.stock + '</td><td>' + icon + ' ' + (r.reason ? escapeHTML(r.reason) : tr('import_' + r.status)) + '</td></tr>';
  });
  html += '</tbody></table></div>';
  if (_importState.rows.length > 200) html += '<p class="text-muted" style="text-align:center;padding:8px;">' + tr('import_showing_200') + '</p>';
  body.innerHTML = html;

  const btn = document.getElementById('importExecuteBtn');
  if (btn) btn.disabled = _importState.valid === 0;
  m.style.display = 'flex';
}

function closeImportModal() { const m = document.getElementById('excelImportModal'); if (m) m.style.display = 'none'; }

async function executeImport() {
  if (_importState.valid === 0) return;
  if (state.role !== 'manager') return showNotification(tr('manager_only'), 'warning');
  if (window.isReadOnlyMode) return showNotification(tr('renew_sub_expense'), 'error');

  const lim = checkLimit('products', (state.products.length || 0) + _importState.valid);
  if (!lim.allowed) { closeImportModal(); return showNotification(tr('import_limit_exceeded'), 'error'); }

  const toInsert = _importState.rows.filter(r => r.status === 'new');
  const ownerId = state.currentUser.id;
  const productsBatch = toInsert.map(r => ({
    id: uid('PRD'), user_id: ownerId, name: r.name, barcode: r.barcode,
    category: r.category, price: r.price, cost: r.cost, stock: r.stock, min_stock: r.min_stock
  }));
  const movesBatch = productsBatch.filter(p => Number(p.stock) > 0).map(p => ({
    id: uid('SM'), user_id: ownerId, product_id: p.id, product_name: p.name,
    type: 'in', qty: p.stock, old_stock: 0, new_stock: p.stock,
    reason: tr('import_reason_excel'), date: new Date().toISOString()
  }));

  const rollback = () => { state.products = state.products.filter(p => !productsBatch.find(b => b.id === p.id)); };

  try {
    productsBatch.forEach(p => state.products.push({ id: p.id, name: p.name, barcode: p.barcode, category: p.category, price: p.price, cost: p.cost, stock: p.stock, min_stock: p.min_stock, minStock: p.min_stock }));
    movesBatch.forEach(m => state.stockMoves.unshift({ ...m, productId: m.product_id, productName: m.product_name, oldStock: 0, newStock: m.new_stock }));

    if (navigator.onLine && supabaseClient) {
      const { error: e1 } = await supabaseClient.from('products').insert(productsBatch);
      if (e1) throw e1;
      if (movesBatch.length) {
        const { error: e2 } = await supabaseClient.from('stock_moves').insert(movesBatch);
        if (e2) throw e2;
      }
    }

    if (typeof addAuditLog === 'function') addAuditLog('import_products_excel', { count: productsBatch.length, skipped: _importState.skipped, errors: _importState.errors, file: _importState.fileName });

    saveData();
    renderProducts(); renderStockMoves(); renderDashboard(); updateStockBadge();
    closeImportModal();
    showNotification(tr('import_success').replace('{n}', productsBatch.length), 'success');
    _importState = { rows: [], valid: 0, skipped: 0, errors: 0, fileName: '' };
  } catch (err) {
    rollback();
    closeImportModal();
    showNotification(tr('import_fail') + ' ' + (err.message || ''), 'error');
  }
}

function downloadImportErrors() {
  const bad = _importState.rows.filter(r => r.status !== 'new');
  if (!bad.length) return showNotification(tr('import_no_errors'), 'info');
  let csv = '\uFEFF' + '"' + tr('import_errors_report') + '"\r\n\r\n';
  csv += ['#','Name','Barcode','Reason'].map(h => '"' + h + '"').join(',') + '\r\n';
  bad.forEach(r => { csv += [r.rowNum, '"' + (r.name||'').replace(/"/g,'""') + '"', '"' + (r.barcode||'').replace(/"/g,'""') + '"', '"' + (r.reason||'').replace(/"/g,'""') + '"'].join(',') + '\r\n'; });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'import-errors-' + today() + '.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function downloadImportTemplate() {
  const csv = '\uFEFF' + '"name","barcode","category","price","cost","stock","min_stock"\r\n' +
    '"منتج نموذج 1","6221030101010","عام","15.00","10.00","50","5"\r\n' +
    '"منتج نموذج 2","","مشروبات","8.00","5.00","100","10"\r\n';
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'products-template.csv';
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
/* ============ v7.21/v7.22 — Inventory Summary (uses SSoT) ============ */
function renderInvSummary() {
  const el = document.getElementById('invSummary');
  if (!el) return;

  const v = window.financeCore.calcInventoryValuation(state.products);
  const cur = state.storeSettings.currency || 'ج.م';
  const fmt = function(n) {
    return Number(n).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  };

  el.innerHTML = `
    <div class="inv-sum-item">
      <span>${tr('inv_sum_count')}</span>
      <b>${v.count}</b>
    </div>
    <div class="inv-sum-item">
      <span>${tr('inv_sum_cost')}</span>
      <b>${fmt(v.totalCost)} ${cur}</b>
    </div>
    <div class="inv-sum-item">
      <span>${tr('inv_sum_sale')}</span>
      <b>${fmt(v.totalSale)} ${cur}</b>
    </div>
    <div class="inv-sum-item">
      <span>${tr('inv_sum_profit')}</span>
      <b style="color:${v.expectedProfit >= 0 ? '#2e7d32' : '#c0392b'}">${fmt(v.expectedProfit)} ${cur}</b>
    </div>
  `;
}
/* ============ v7.23 — Load Older Stock Moves ============ */

/* ═══════════════════════════════════════════════════════════ */
/* v7.23.1 — Moves Full Log Modal (Server-side Pagination)    */
/* ═══════════════════════════════════════════════════════════ */

const _movesLogState = {
  page: 1,
  pageSize: 25,
  totalCount: 0,
  stats: { total: 0, in: 0, out: 0 },
  filterType: '',
  filterSearch: '',
  filterFrom: '',
  filterTo: '',
  loading: false,
  lastFetchRows: []
};

let _movesLogFetchTimer = null;

function openMovesFullLog() {
  const modal = document.getElementById('movesFullLogModal');
  if (!modal) return;
  modal.style.display = 'flex';
  document.body.style.overflow = 'hidden';

  // Reset state
  _movesLogState.page = 1;
  _movesLogState.pageSize = 25;
  _movesLogState.filterType = '';
  _movesLogState.filterSearch = '';
  _movesLogState.filterFrom = '';
  _movesLogState.filterTo = '';

  const searchEl = document.getElementById('movesLogSearch');
  const typeEl = document.getElementById('movesLogType');
  const fromEl = document.getElementById('movesLogFrom');
  const toEl = document.getElementById('movesLogTo');
  const pageSizeEl = document.getElementById('movesLogPageSize');
  if (searchEl) searchEl.value = '';
  if (typeEl) typeEl.value = '';
  if (fromEl) fromEl.value = '';
  if (toEl) toEl.value = '';
  if (pageSizeEl) pageSizeEl.value = '25';

  _movesLogFetch();
}

function closeMovesFullLog() {
  const modal = document.getElementById('movesFullLogModal');
  if (modal) modal.style.display = 'none';
  document.body.style.overflow = '';
  _movesLogState.lastFetchRows = [];
}

function _movesLogDebouncedFetch() {
  clearTimeout(_movesLogFetchTimer);
  _movesLogFetchTimer = setTimeout(() => {
    _movesLogState.page = 1;
    _movesLogState.filterSearch = (document.getElementById('movesLogSearch')?.value || '').trim();
    _movesLogState.filterType = document.getElementById('movesLogType')?.value || '';
    _movesLogState.filterFrom = document.getElementById('movesLogFrom')?.value || '';
    _movesLogState.filterTo = document.getElementById('movesLogTo')?.value || '';
    _movesLogFetch();
  }, 350);
}

function _resetMovesLogFilters() {
  _movesLogState.filterType = '';
  _movesLogState.filterSearch = '';
  _movesLogState.filterFrom = '';
  _movesLogState.filterTo = '';
  _movesLogState.page = 1;

  const searchEl = document.getElementById('movesLogSearch');
  const typeEl = document.getElementById('movesLogType');
  const fromEl = document.getElementById('movesLogFrom');
  const toEl = document.getElementById('movesLogTo');
  if (searchEl) searchEl.value = '';
  if (typeEl) typeEl.value = '';
  if (fromEl) fromEl.value = '';
  if (toEl) toEl.value = '';

  _movesLogFetch();
}

async function _movesLogFetch() {
  if (_movesLogState.loading) return;

  if (!navigator.onLine || !supabaseClient) {
    _movesLogRenderError(tr('moves_log_offline_msg'), false);
    return;
  }

  _movesLogState.loading = true;
  _movesLogRenderLoading();

  const ownerId = (state.role === 'employee' && state.ownerId) ? state.ownerId : state.currentUser?.id;
  if (!ownerId) {
    _movesLogState.loading = false;
    _movesLogRenderError('No user', true);
    return;
  }

  const from = _movesLogState.filterFrom;
  const to = _movesLogState.filterTo;
  const search = _movesLogState.filterSearch;
  const type = _movesLogState.filterType;
  const offset = (_movesLogState.page - 1) * _movesLogState.pageSize;
  const limit = _movesLogState.pageSize;

  try {
    // Build base query
    const buildQuery = (isCount) => {
      let q = isCount
        ? supabaseClient.from('stock_moves').select('*', { count: 'exact', head: true })
        : supabaseClient.from('stock_moves').select('*');

      q = q.eq('user_id', ownerId);
      if (type) q = q.eq('type', type);
      if (search) q = q.or(`product_name.ilike.%${search}%,reason.ilike.%${search}%`);
      if (from) q = q.gte('date', from + 'T00:00:00');
      if (to) q = q.lte('date', to + 'T23:59:59');

      if (!isCount) {
        q = q.order('date', { ascending: false }).range(offset, offset + limit - 1);
      }
      return q;
    };

    // 3 parallel queries
    const [rowsRes, countRes, statsRes] = await Promise.all([
      buildQuery(false),
      buildQuery(true),
      supabaseClient.rpc('get_stock_moves_stats', {
        p_user_id: ownerId,
        p_from: from ? from + 'T00:00:00' : null,
        p_to: to ? to + 'T23:59:59' : null,
        p_type: type || null,
        p_search: search || null
      }).then(r => r).catch(() => ({ data: null, error: null })) // RPC optional — fallback to local stats
    ]);

    if (rowsRes.error) throw rowsRes.error;

    const rows = rowsRes.data || [];
    const totalCount = countRes.count || 0;

    // Stats — try RPC first, fallback to computing from current page
    let stats = { total: totalCount, in: 0, out: 0 };
    if (statsRes && statsRes.data && typeof statsRes.data === 'object') {
      stats.in = Number(statsRes.data.total_in) || 0;
      stats.out = Number(statsRes.data.total_out) || 0;
      stats.total = Number(statsRes.data.total_count) || totalCount;
    } else {
      // Fallback: compute from rows (approximate — only current page)
      rows.forEach(r => {
        const qty = Number(r.qty) || 0;
        if (r.type === 'in' || r.type === 'purchase' || r.type === 'return' || r.type === 'sale_cancel') stats.in += qty;
        else if (r.type === 'out' || r.type === 'sale') stats.out += qty;
      });
    }

    _movesLogState.totalCount = stats.total;
    _movesLogState.stats = stats;
    _movesLogState.lastFetchRows = rows;
    _movesLogState.loading = false;

    _movesLogRenderStats();
    _movesLogRenderTable(rows);
    _movesLogRenderPagination();

  } catch (err) {
    _movesLogState.loading = false;
    console.error('_movesLogFetch failed:', err);
    _movesLogRenderError(tr('moves_log_error') + ' ' + (err.message || ''), true);
  }
}

function _movesLogRenderLoading() {
  const c = document.getElementById('movesLogTableContainer');
  if (c) c.innerHTML = '<p class="moves-log-loading">' + tr('moves_log_loading') + '</p>';
}

function _movesLogRenderError(msg, showRetry) {
  const c = document.getElementById('movesLogTableContainer');
  if (!c) return;
  c.innerHTML = '<div class="moves-log-error">' + escapeHTML(msg) +
    (showRetry ? '<br><button class="moves-log-retry-btn" onclick="_movesLogFetch()">' + tr('moves_log_retry') + '</button>' : '') +
    '</div>';
}

function _movesLogRenderStats() {
  const el = document.getElementById('movesLogStats');
  if (!el) return;
  const s = _movesLogState.stats;
  el.innerHTML =
    '<div class="moves-log-stat-card">' +
      '<span class="moves-log-stat-label">' + tr('moves_log_stat_total') + '</span>' +
      '<span class="moves-log-stat-value">' + s.total + '</span>' +
    '</div>' +
    '<div class="moves-log-stat-card stat-in">' +
      '<span class="moves-log-stat-label">' + tr('moves_log_stat_in') + '</span>' +
      '<span class="moves-log-stat-value">+' + s.in + '</span>' +
    '</div>' +
    '<div class="moves-log-stat-card stat-out">' +
      '<span class="moves-log-stat-label">' + tr('moves_log_stat_out') + '</span>' +
      '<span class="moves-log-stat-value">−' + s.out + '</span>' +
    '</div>';
}

function _movesLogRenderTable(rows) {
  const c = document.getElementById('movesLogTableContainer');
  if (!c) return;

  if (!rows.length) {
    c.innerHTML = '<p class="moves-log-empty">' + tr('moves_log_no_results') + '</p>';
    return;
  }

  const typeLabels = {
    'in': tr('stock_movement_in'),
    'out': tr('stock_movement_out'),
    'set': tr('stock_movement_set'),
    'sale': tr('stock_movement_sale'),
    'sale_cancel': tr('stock_movement_sale_cancel'),
    'return': tr('stock_movement_return'),
    'purchase': tr('stock_movement_purchase')
  };

  let html = '<div class="table-wrap"><table class="data-table"><thead><tr>' +
    '<th>' + tr('th_date') + '</th>' +
    '<th>' + tr('th_product') + '</th>' +
    '<th>' + tr('th_movement') + '</th>' +
    '<th>' + tr('th_quantity') + '</th>' +
    '<th>' + tr('th_before_after') + '</th>' +
    '<th>' + tr('th_reason') + '</th>' +
    '</tr></thead><tbody>';

  rows.forEach(r => {
    const oldS = r.old_stock ?? 0;
    const newS = r.new_stock ?? 0;
    html += '<tr>' +
      '<td>' + new Date(r.date).toLocaleString(currentLang === 'en' ? 'en-US' : 'ar-EG') + '</td>' +
      '<td>' + escapeHTML(r.product_name || '-') + '</td>' +
      '<td>' + (typeLabels[r.type] || r.type) + '</td>' +
      '<td>' + r.qty + '</td>' +
      '<td>' + oldS + ' ➔ ' + newS + '</td>' +
      '<td>' + escapeHTML(r.reason || '') + '</td>' +
      '</tr>';
  });
  html += '</tbody></table></div>';
  c.innerHTML = html;

  // Update "showing" info
  const info = document.getElementById('movesLogPageInfo');
  if (info) {
    const from = ((_movesLogState.page - 1) * _movesLogState.pageSize) + 1;
    const to = Math.min(from + rows.length - 1, _movesLogState.totalCount);
    info.textContent = tr('moves_log_showing')
      .replace('{from}', from)
      .replace('{to}', to)
      .replace('{total}', _movesLogState.totalCount);
  }
}

function _movesLogRenderPagination() {
  const totalPages = Math.max(1, Math.ceil(_movesLogState.totalCount / _movesLogState.pageSize));
  const pageInfo = document.getElementById('movesLogPageInfo');
  const prevBtn = document.getElementById('movesLogPrevBtn');
  const nextBtn = document.getElementById('movesLogNextBtn');

  if (prevBtn) prevBtn.disabled = _movesLogState.page <= 1;
  if (nextBtn) nextBtn.disabled = _movesLogState.page >= totalPages;
}

function _movesLogPrevPage() {
  if (_movesLogState.page <= 1) return;
  _movesLogState.page--;
  _movesLogFetch();
}

function _movesLogNextPage() {
  const totalPages = Math.max(1, Math.ceil(_movesLogState.totalCount / _movesLogState.pageSize));
  if (_movesLogState.page >= totalPages) return;
  _movesLogState.page++;
  _movesLogFetch();
}

function _movesLogChangePageSize(val) {
  _movesLogState.pageSize = parseInt(val) || 25;
  _movesLogState.page = 1;
  _movesLogFetch();
}

function exportMovesLogCSV(scope) {
  const rows = (scope === 'page')
    ? _movesLogState.lastFetchRows
    : null;

  if (scope === 'page' && (!rows || !rows.length)) {
    return showNotification(tr('moves_log_no_results'), 'info');
  }

  if (scope === 'all') {
    // Fetch up to 5000 rows for export
    _movesLogExportAll();
    return;
  }

  _movesLogDoExportCSV(rows);
}

async function _movesLogExportAll() {
  if (!navigator.onLine || !supabaseClient) {
    return showNotification(tr('moves_log_offline_msg'), 'warning');
  }

  showLoading(tr('moves_log_loading'));
  try {
    const ownerId = (state.role === 'employee' && state.ownerId) ? state.ownerId : state.currentUser?.id;
    let q = supabaseClient.from('stock_moves').select('*').eq('user_id', ownerId);
    if (_movesLogState.filterType) q = q.eq('type', _movesLogState.filterType);
    if (_movesLogState.filterSearch) q = q.or(`product_name.ilike.%${_movesLogState.filterSearch}%,reason.ilike.%${_movesLogState.filterSearch}%`);
    if (_movesLogState.filterFrom) q = q.gte('date', _movesLogState.filterFrom + 'T00:00:00');
    if (_movesLogState.filterTo) q = q.lte('date', _movesLogState.filterTo + 'T23:59:59');
    q = q.order('date', { ascending: false }).limit(5000);

    const { data, error } = await q;
    hideLoading();
    if (error) throw error;
    _movesLogDoExportCSV(data || []);
  } catch (err) {
    hideLoading();
    showNotification(tr('moves_log_error') + ' ' + (err.message || ''), 'error');
  }
}

function _movesLogDoExportCSV(rows) {
  if (!rows || !rows.length) {
    return showNotification(tr('moves_log_no_results'), 'info');
  }
  const typeLabels = {
    'in': tr('stock_movement_in'),
    'out': tr('stock_movement_out'),
    'set': tr('stock_movement_set'),
    'sale': tr('stock_movement_sale'),
    'sale_cancel': tr('stock_movement_sale_cancel'),
    'return': tr('stock_movement_return'),
    'purchase': tr('stock_movement_purchase')
  };
  const esc = v => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  let csv = '\uFEFF' + esc(tr('moves_full_log_title')) + '\r\n';
  csv += esc(tr('print_date') + ': ' + new Date().toLocaleString()) + '\r\n\r\n';
  csv += [tr('th_date'), tr('th_product'), tr('th_movement'), tr('th_quantity'), tr('th_before_after'), tr('th_reason')].map(esc).join(',') + '\r\n';
  rows.forEach(r => {
    csv += [
      new Date(r.date).toLocaleString(),
      r.product_name || '',
      typeLabels[r.type] || r.type || '',
      r.qty || 0,
      (r.old_stock ?? 0) + ' → ' + (r.new_stock ?? 0),
      r.reason || ''
    ].map(esc).join(',') + '\r\n';
  });
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'stock-moves-' + today() + '.csv';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { a.remove(); URL.revokeObjectURL(a.href); }, 100);
  showNotification(tr('exported_excel'));
}

function printMovesLog() {
  const rows = _movesLogState.lastFetchRows;
  if (!rows || !rows.length) {
    return showNotification(tr('moves_log_no_results'), 'info');
  }
  const typeLabels = {
    'in': tr('stock_movement_in'),
    'out': tr('stock_movement_out'),
    'set': tr('stock_movement_set'),
    'sale': tr('stock_movement_sale'),
    'sale_cancel': tr('stock_movement_sale_cancel'),
    'return': tr('stock_movement_return'),
    'purchase': tr('stock_movement_purchase')
  };
  const data = rows.map(r => [
    new Date(r.date).toLocaleString(),
    r.product_name || '-',
    typeLabels[r.type] || r.type,
    r.qty,
    (r.old_stock ?? 0) + ' ➔ ' + (r.new_stock ?? 0),
    r.reason || '-'
  ]);
  const headers = [tr('th_date'), tr('th_product'), tr('th_movement'), tr('th_quantity'), tr('th_before_after'), tr('th_reason')];
  openPrintWindow(tr('moves_full_log_title'), headers, data, state.storeSettings);
}
/* ============ إدارة اختيار المنتجات والطباعة (v8.0) ============ */

function toggleProductSelection(cb) {
  if (cb.checked) {
    _selectedProductIds.add(cb.value);
  } else {
    _selectedProductIds.delete(cb.value);
  }
  updateFloatingPrintBtn();
}

function updateFloatingPrintBtn() {
  const btn = document.getElementById('floatingBulkPrintBtn');
  if (!btn) return;
  
  const count = _selectedProductIds.size;
  if (count > 0) {
    btn.style.display = 'flex';
    btn.innerHTML = `🏷️ طباعة المحدد (${count})`;
  } else {
    btn.style.display = 'none';
  }
}

function triggerBulkPrint() {
  if (_selectedProductIds.size === 0) return;
  const ids = Array.from(_selectedProductIds);
  // هنعدل دالة الطباعة بعدين عشان تستقبل الـ IDs دي
  if (typeof openBarcodePrintModal === 'function') {
    openBarcodePrintModal(ids); 
  }
}

function printSingleProductBarcode(id) {
  // طباعة منتج واحد (بنبعت الـ id بس)
  if (typeof openBarcodePrintModal === 'function') {
    openBarcodePrintModal([id]);
  }
}