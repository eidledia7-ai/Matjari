/* ============ طباعة الباركود (v8.0 Pro) ============ */

function openBarcodePrintModal() {
  if (state.role !== 'manager') return showNotification(tr('manager_only') || 'للمدير فقط', 'warning');
  if (state.products.length === 0) return showNotification(tr('notify_no_products') || 'لا توجد منتجات', 'warning');

  const modal = document.getElementById('barcodePrintModal');
  if (!modal) return;
  
  // إعادة ضبط القيم الافتراضية
  document.getElementById('barcodePrinterType').value = 'a4';
  document.getElementById('barcodeType').value = 'code128';
  document.getElementById('barcodeShowName').checked = true;
  document.getElementById('barcodeShowPrice').checked = true;
  document.getElementById('barcodeCopies').value = 1;

  // بناء قائمة المنتجات
  const list = document.getElementById('barcodeProductList');
  let html = '';
  state.products.forEach(p => {
    html += `<label style="display:flex;align-items:center;gap:8px;padding:8px;border-bottom:1px solid #e9eef2;cursor:pointer">
      <input type="checkbox" class="barcode-product-cb" value="${p.id}" checked onchange="updateBarcodePreview()">
      <span><b>${escapeHTML(p.name)}</b> — ${escapeHTML(p.barcode || tr('barcode_no_code') || 'بدون كود')}</span></label>`;
  });
  list.innerHTML = html;
  
  // تحديث المقاسات والمعاينة
  updateBarcodeSettings();
  modal.style.display = 'flex';
}

function closeBarcodePrintModal() {
  const modal = document.getElementById('barcodePrintModal');
  if (modal) modal.style.display = 'none';
}

function barcodeSelectAll(checked) {
  document.querySelectorAll('.barcode-product-cb').forEach(cb => { 
    cb.checked = checked; 
  });
  updateBarcodePreview();
}

/* الدالة المسؤولة عن تغيير المقاسات بناءً على نوع الطابعة */
function updateBarcodeSettings() {
  const type = document.getElementById('barcodePrinterType').value;
  const sizeSelect = document.getElementById('barcodeSize');
  sizeSelect.innerHTML = '';

  if (type === 'a4') {
    sizeSelect.innerHTML = `
      <option value="small">صغير (3 في السطر)</option>
      <option value="medium" selected>متوسط (2 في السطر)</option>
      <option value="large">كبير (1 في السطر)</option>
    `;
  } else {
    sizeSelect.innerHTML = `
      <option value="50x30" selected>50x30 مم (الأكثر شيوعاً)</option>
      <option value="40x30">40x30 مم</option>
      <option value="50x25">50x25 مم</option>
    `;
  }
  updateBarcodePreview(); // تحديث المعاينة بعد تغيير المقاسات
}

/* الدالة المسؤولة عن رسم المعاينة الحية */
async function updateBarcodePreview() {
  const area = document.getElementById('barcodePreviewArea');
  if (!area) return;

  const type = document.getElementById('barcodeType').value;
  const showName = document.getElementById('barcodeShowName').checked;
  const showPrice = document.getElementById('barcodeShowPrice').checked;

  // بنجيب أول منتج متعلم عليه عشان نعرضه في المعاينة
  const firstCb = document.querySelector('.barcode-product-cb:checked');
  let prodName = 'اسم المنتج (تجريبي)';
  let prodPrice = '150.00';
  let rawBarcode = '1234567890';
  let currency = state.storeSettings.currency || 'ج.م';

  if (firstCb) {
    const prod = state.products.find(p => p.id === firstCb.value);
    if (prod) {
      prodName = prod.name;
      prodPrice = Number(prod.price || 0).toFixed(2);
      rawBarcode = prod.barcode ? String(prod.barcode).trim() : String(prod.id);
    }
  }

  let barcodeHtml = '';
  
  // رسم Code128
  if (type === 'code128' || type === 'both') {
    try {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      JsBarcode(svg, rawBarcode, { format: 'CODE128', width: 1.5, height: 30, displayValue: true, fontSize: 10, margin: 0 });
      barcodeHtml += svg.outerHTML;
    } catch(e) { barcodeHtml += '<div style="font-size:10px; color:red;">Error</div>'; }
  }

  // رسم QR Code
  if (type === 'qr' || type === 'both') {
    try {
      if (typeof QRCode !== 'undefined') {
        const qrUrl = await QRCode.toDataURL(rawBarcode, { width: 60, margin: 0 });
        barcodeHtml += `<img src="${qrUrl}" style="width:50px;height:50px;margin-bottom:2px;">`;
      }
    } catch(e) {}
  }

  // بناء شكل المعاينة
  area.innerHTML = `
    ${showName ? `<div class="bp-name">${escapeHTML(prodName)}</div>` : ''}
    ${showPrice ? `<div class="bp-price">${escapeHTML(prodPrice)} ${escapeHTML(currency)}</div>` : ''}
    <div style="width:100%; display:flex; justify-content:center; flex-direction:column; align-items:center;">
      ${barcodeHtml}
    </div>
  `;
}

/* الدالة النهائية للطباعة */
async function printBarcodeLabels() {
  const printerType = document.getElementById('barcodePrinterType').value;
  const copies = parseInt(document.getElementById('barcodeCopies').value) || 1;
  const size = document.getElementById('barcodeSize').value;
  const type = document.getElementById('barcodeType').value;
  const showName = document.getElementById('barcodeShowName').checked;
  const showPrice = document.getElementById('barcodeShowPrice').checked;

  const selectedIds = Array.from(document.querySelectorAll('.barcode-product-cb:checked')).map(cb => cb.value);
  if (!selectedIds.length) return showNotification(tr('notify_select_one_product') || 'اختر منتجاً واحداً على الأقل', 'warning');

  const selectedProducts = state.products.filter(p => selectedIds.includes(p.id));
  const totalLabels = selectedProducts.length * copies;
  if (totalLabels > 300) {
    if (!confirm(`هل أنت متأكد من طباعة ${totalLabels} ملصق؟`)) return;
  }

  closeBarcodePrintModal();

  let labelsHtml = '';
  const currency = escapeHTML(state.storeSettings.currency || 'ج.م');

  // 1. تجهيز بيانات الملصقات (نفس البيانات للـ A4 والحراري)
  for (const prod of selectedProducts) {
    let rawBarcode = prod.barcode ? String(prod.barcode).trim() : String(prod.id);
    let code128Svg = '';
    let qrDataUrl = '';

    if (type === 'code128' || type === 'both') {
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      try {
        JsBarcode(svg, rawBarcode, { format: 'CODE128', width: 1.5, height: 35, displayValue: true, fontSize: 11, margin: 2 });
        code128Svg = svg.outerHTML;
      } catch(e) { code128Svg = `<span>${escapeHTML(rawBarcode)}</span>`; }
    }

    if (type === 'qr' || type === 'both') {
      try {
        if (typeof QRCode !== 'undefined') {
          qrDataUrl = await QRCode.toDataURL(rawBarcode, { width: 80, margin: 1 });
        }
      } catch(e){}
    }

    // تكرار الملصق حسب عدد النسخ
    for (let i = 0; i < copies; i++) {
      labelsHtml += `<div class="print-label">`;
      if (showName) labelsHtml += `<div class="pl-name">${escapeHTML(prod.name)}</div>`;
      if (showPrice) labelsHtml += `<div class="pl-price">${Number(prod.price || 0).toFixed(2)} ${currency}</div>`;
      
      labelsHtml += `<div class="pl-code">`;
      if (type === 'code128') {
        labelsHtml += code128Svg;
      } else if (type === 'qr') {
        labelsHtml += qrDataUrl ? `<img src="${qrDataUrl}">` : code128Svg; // fallback
      } else if (type === 'both') {
        labelsHtml += `<div style="display:flex;flex-direction:column;align-items:center;">`;
        if (qrDataUrl) labelsHtml += `<img src="${qrDataUrl}" style="margin-bottom:2px;">`;
        labelsHtml += code128Svg;
        labelsHtml += `</div>`;
      }
      labelsHtml += `</div></div>`;
    }
  }

  // 2. تنفيذ الطباعة بناءً على نوع الورق
  if (printerType === 'a4') {
    // === مسار الطباعة على ورق A4 ===
    const printWindow = window.open('', '_blank', 'width=800,height=600');
    if (!printWindow) return showNotification('الرجاء السماح بالنوافذ المنبثقة للطباعة', 'warning');
    
    const cssUrl = new URL('style.css', location.href).href;
    
    printWindow.document.write(`
      <!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8"><title>طباعة باركود A4</title>
      <link rel="stylesheet" href="${cssUrl}">
      <style>
        body { margin:0; padding:10px; background:#fff; font-family:'Cairo',sans-serif; }
        .a4-sheet { display:grid; gap:5mm; }
        .a4-sheet.small { grid-template-columns: repeat(3, 1fr); }
        .a4-sheet.medium { grid-template-columns: repeat(2, 1fr); }
        .a4-sheet.large { grid-template-columns: 1fr; }
        .print-label { border:1px dashed #ccc; padding:5px; text-align:center; display:flex; flex-direction:column; align-items:center; justify-content:center; page-break-inside:avoid; }
        .pl-name { font-size:12px; font-weight:bold; margin-bottom:2px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; width:100%; }
        .pl-price { font-size:11px; font-weight:bold; margin-bottom:4px; }
        .pl-code img, .pl-code svg { max-width:100%; height:auto; }
        @media print { body { padding:0; } .print-label { border:none; } @page{margin:5mm;} }
      </style></head><body>
      <div class="a4-sheet ${size}">${labelsHtml}</div>
      <script>window.onload=function(){setTimeout(function(){window.print()},1000)};<\/script>
      </body></html>
    `);
    printWindow.document.close();

  } else {
    // === مسار الطباعة الحرارية (Roll) ===
    let pageSize = '50mm 30mm';
    if (size === '40x30') pageSize = '40mm 30mm';
    if (size === '50x25') pageSize = '50mm 25mm';

    const oldFrame = document.getElementById('thermalBarcodeFrame');
    if (oldFrame) oldFrame.remove();

    const iframe = document.createElement('iframe');
    iframe.id = 'thermalBarcodeFrame';
    iframe.style.cssText = 'position:fixed;bottom:0;right:0;width:0;height:0;border:0;';
    document.body.appendChild(iframe);
    const win = iframe.contentWindow;

    // استبدال كلاس الملصق عشان ياخد مقاس الصفحة الحرارية ويتقطع لوحده
    const thermalHtml = labelsHtml.replace(/class="print-label"/g, 'class="thermal-label"');

    win.document.write(`
      <!DOCTYPE html><html dir="rtl"><head><meta charset="UTF-8">
      <style>
        @page { size: ${pageSize}; margin: 0; }
        body { margin: 0; padding: 0; font-family: 'Cairo', Tahoma, sans-serif; background: #fff; color: #000; }
        .thermal-label { width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 2mm; box-sizing: border-box; text-align: center; page-break-after: always; }
        .thermal-label:last-child { page-break-after: auto; }
        .pl-name { font-size: 12px; font-weight: 800; margin-bottom: 2px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; width: 100%; }
        .pl-price { font-size: 11px; font-weight: 800; margin-bottom: 2px; }
        .pl-code img, .pl-code svg { max-width: 100%; max-height: 15mm; height: auto; }
      </style></head><body>
      ${thermalHtml}
      <script>window.onload=function(){setTimeout(function(){window.print()},800)};<\/script>
      </body></html>
    `);
    win.document.close();
    
    // تنظيف الـ iframe بعد ما يخلص طباعة
    setTimeout(() => { iframe.remove(); }, 15000); 
  }
}