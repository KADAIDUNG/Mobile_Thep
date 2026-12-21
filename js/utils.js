// ============================================================
// TIỆN ÍCH CHUẨN HÓA, ĐỘ DÀY THỰC TẾ & TÍNH CHIỀU CAO CHỒNG THÉP
// ============================================================
function fmt(val) {
    const n = parseFloat(val);
    if (isNaN(n)) return '0';
    return Number(n.toFixed(3)).toLocaleString('en-US');
}

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function escapeJsStr(str) {
    return String(str || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function roundQty(val, decimals = 3) {
    const f = Math.pow(10, decimals);
    return Math.round((parseFloat(val) || 0) * f) / f;
}

function stripAccents(str) {
    return String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D');
}

function normalizeProjectName(name) {
    if (!name) return '';
    let n = name.toString().normalize('NFC').replace(/\s+/g, ' ').trim().toUpperCase();
    if (/\b(DG|VT|NS)\s+/.test(n)) {
        n = n.replace(/^.*?\b(DG|VT|NS)\s+/, 'DA ');
    } else if (/^(TN|XK)\s+/.test(n)) {
        n = 'DA ' + n;
    }
    return n;
}

function normalizeLocKey(str) {
    const s = String(str || '').trim().toUpperCase().replace(/\s+/g, ' ');
    return s.replace(/^B-(\d+)$/, 'B1-$1');
}

function isStructuralSteelItem(item) {
    const cat = String((item && (item.category || item.zmm07)) || '').toLowerCase();
    const name = String((item && item.name) || '').toLowerCase();
    if (cat.includes('thép hình') || cat.includes('thép ống') || cat.includes('thép hộp') || cat.includes('thép tròn')) return true;
    if (name.includes('thép tấm') || name.includes('tấm ') || name.includes('plate')) return false;
    return /thép\s*(hình|v|l|u|i|h|ống|hộp|tròn|lap|vuông)|ống\s*thép|hộp\s*thép|xà\s*gồ|cọc\s*ống|grating|bulong|phụ\s*kiện/i.test(name);
}

function parsePlateThicknessMm(name) {
    const s = String(name || '');
    const m1 = s.match(/(\d+(?:\.\d+)?)\s*mm/i);
    if (m1) return Math.min(300, Math.max(1, parseFloat(m1[1])));
    const m2 = s.match(/t[ấa]m\s*(\d+(?:\.\d+)?)\s*[x×]/i);
    if (m2) return Math.min(300, Math.max(1, parseFloat(m2[1])));
    const m3 = s.match(/[x×]\s*(\d+(?:\.\d+)?)(?:\s|$)/i);
    if (m3) {
        const v = parseFloat(m3[1]);
        if (v >= 1 && v <= 300) return v;
    }
    return 12;
}

function getHeatInfo(heightM) {
    if (heightM > 2.2) return { level: 'danger', label: 'Vượt ngưỡng (>2.2m)', cls: 'is-danger' };
    if (heightM > 1.5) return { level: 'warn', label: 'Cảnh báo (1.5–2.2m)', cls: 'is-warn' };
    return { level: 'safe', label: 'An toàn (0–1.5m)', cls: 'is-safe' };
}

function computeBayMetrics(items) {
    let totalPlates = 0;
    let totalHeightM = 0;
    const thicks = new Set();
    (items || []).forEach(it => {
        const q = parseFloat(it.qty) || 0;
        if (q <= 0) return;
        const mm = parsePlateThicknessMm(it.name);
        thicks.add(mm);
        const plates = Number.isInteger(q) ? q : Math.max(1, Math.round(q));
        totalPlates += plates;
        totalHeightM += (plates * mm) / 1000;
    });
    const heightM = roundQty(totalHeightM, 2);
    return {
        totalPlates,
        heightM,
        heat: getHeatInfo(heightM),
        thickSummary: Array.from(thicks).sort((a, b) => b - a).map(v => `${v}mm`).join(', ')
    };
}

// Tính toán chuẩn thống nhất cho 1 dòng Tiến Độ Cấp Thép (100% logic web chính)
function getProgressItemMetrics(item) {
    const manualPcs = (item.manualQty !== null && item.manualQty !== undefined && item.manualQty > 0) ? parseFloat(item.manualQty) : null;
    const isAltUnitKG = (item.altUnit || '').toUpperCase().trim() === 'KG';
    const hasConversion = (item.hsqd > 0) && !isAltUnitKG;
    const baseKg = hasConversion ? (item.qty * item.hsqd) : (item.qtyKG > 0 ? item.qtyKG : item.qty);
    const basePcs = hasConversion ? item.qty : 0;
    const reqPcs = manualPcs !== null ? manualPcs : basePcs;
    const maxInputQty = reqPcs > 0 ? reqPcs : baseKg;
    const inputUnit = reqPcs > 0 ? (isAltUnitKG ? 'Tấm' : (item.altUnit || 'Tấm')) : 'KG';
    const progQty = parseFloat(item.progQty) || 0;
    const overQty = (progQty > maxInputQty && maxInputQty > 0) ? roundQty(progQty - maxInputQty, 3) : 0;
    const isOver = overQty > 0;
    const isMissing = (progQty < maxInputQty && maxInputQty > 0);
    return { manualPcs, isAltUnitKG, hasConversion, baseKg, basePcs, reqPcs, maxInputQty, inputUnit, progQty, overQty, isOver, isMissing };
}

function parseVnDate(str) {
    if (!str) return null;
    if (str instanceof Date && !isNaN(str.getTime())) {
        return new Date(str.getFullYear(), str.getMonth(), str.getDate());
    }
    const s = String(str).trim();
    if (!s || s === '-') return null;
    // dd/MM/yyyy, MM/dd/yyyy, or dd-MM-yyyy (with optional time)
    // Live Google Sheet getSteelData returns US-locale MM/dd/yyyy (e.g. 12/17/2026, 8/1/2026)
    const mDmy = s.match(/^(\d{1,2})([\/\-])(\d{1,2})\2(\d{4})/);
    if (mDmy) {
        const p1 = parseInt(mDmy[1], 10);
        const sep = mDmy[2];
        const p2 = parseInt(mDmy[3], 10);
        const y = parseInt(mDmy[4], 10);
        let day, month;
        if (p2 > 12) {
            month = p1 - 1;
            day = p2;
        } else if (p1 > 12) {
            day = p1;
            month = p2 - 1;
        } else if (sep === '/') {
            month = p1 - 1;
            day = p2;
        } else {
            day = p1;
            month = p2 - 1;
        }
        const dt = new Date(y, month, day);
        return isNaN(dt.getTime()) ? null : dt;
    }
    // yyyy-MM-dd or yyyy/MM/dd
    const mIso = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (mIso) {
        const y = parseInt(mIso[1], 10), m = parseInt(mIso[2], 10) - 1, d = parseInt(mIso[3], 10);
        const dt = new Date(y, m, d);
        return isNaN(dt.getTime()) ? null : dt;
    }
    const fallback = new Date(s);
    if (!isNaN(fallback.getTime())) {
        return new Date(fallback.getFullYear(), fallback.getMonth(), fallback.getDate());
    }
    return null;
}

async function copyTextToClipboard(text) {
    const str = String(text || '');
    if (navigator.clipboard && navigator.clipboard.writeText) {
        try {
            await navigator.clipboard.writeText(str);
            return true;
        } catch (_) {
            // fallback below
        }
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.top = '-9999px';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return !!ok;
    } catch (_) {
        return false;
    }
}
