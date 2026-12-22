// ============================================================
// DDC BÃI THÉP · APP MOBILE NHẬP & KIỂM KÊ THÉP (ĐỘC LẬP 100%)
// - Sơ đồ bãi 2D 4 dãy (B2, B1, A1, A2, REMAIN, NHÀ KHO) khớp 100% Kho 3D
// - Đếm & nhập thép 1 tay (+1/+5/+10/+Hết/nhập SL), tìm mã ZMM07 + chọn Lô 1 chạm
// - Sắp xếp đúng thứ tự STT từ ĐÁY (#1) lên ĐỈNH
// - Kiểm soát cứng & cảnh báo lệch tồn ZMM07 + đồng bộ thẳng Sheet "tồn kho thực tế"
// ============================================================

let rawInvData = [];
let rawActualInvData = [];
let rawProgressData = [];
let rawImportPlanData = [];
let rawTransData = [];
let masterItemsData = [];

const YardApp = (function () {
    const TIER_COLORS = ['#0284c7', '#ea580c', '#7c3aed', '#059669', '#db2777', '#d97706', '#2563eb', '#65a30d', '#c026d3', '#0d9488'];
    const DRAFT_STORAGE_KEY = 'DDC_YARD_DRAFTS_V1';
    const CUSTOM_LOCS_KEY = 'DDC_YARD_CUSTOM_LOCS_V1';

    let activeTab = 'map';
    let previousTab = 'map';
    let activeBayId = null;
    let isDirty = false;
    let isPinAuthenticated = false;
    let deferredInstallPrompt = null;
    let draftSaveTimer = null;

    // Active bay editor state
    let bayTypes = []; // [{ letter, tpl, thick, zmmEnforced, zmmTotal, otherBaysQty, maxAllowed, isBlock, blockQty, color }]
    let bayRuns = [];  // [{ t, n }] bottom -> top

    // Tiến Độ Cấp Thép state
    let ticketFilterMode = 'UNFINISHED';
    let ticketDateFilter = 'ALL';
    let ticketProjectFilter = '';
    let ticketRenderLimit = 40;
    let activeTicketKey = null;
    let ticketDrafts = new Map(); // uniqueKey -> { progQty, colO, colP, manualQty, deductions: [{ loc, code, batch, project, delta }] }
    let activeAllocKey = null;
    let activeAllocMaxQty = 0;
    let activeAllocMode = 'export'; // 'export' | 'import'
    let activeAllocMeta = {};
    let allocExtraRowSeq = 0;

    // Tiến Độ Nhập Thép (Phiếu Nhập) state
    let importFilterMode = 'UNFINISHED';
    let importDateFilter = 'ALL';
    let importProjectFilter = '';
    let importRenderLimit = 40;
    let activeImportKey = null;
    let importDrafts = new Map(); // uniqueKey -> { progQty, colO, colP, additions: [{ loc, code, name, project, batch, delta }] }

    // O(1) Pre-Indexed Lookups (rebuilt once on applyDataset & after local mutations)
    let idxBayPlates = new Map();          // normBayId -> plateRows[]
    let idxActualByCodeBatch = new Map();  // "CODE|BATCH" -> { total, byBay: Map, plateTotal, plateByBay: Map, projects: Set, code, name, batch }
    let idxActualByCode = new Map();       // "CODE" -> { total, groupedRows: [] }
    let idxZmmByCodeBatch = new Map();     // "CODE|BATCH" -> { found, zmmTotal, plateZmmTotal, unit, projects: Set, code, name, batch }
    let idxZmmByCode = new Map();          // "CODE" -> total
    let idxMb51ByCode = new Map();         // "CODE" -> { inQty, outQty, transferQty, netQty, count, rows, _sorted }
    let idxMb51ByCodeBatch = new Map();    // "CODE|BATCH" -> { inQty, outQty, transferQty, netQty, count, rows, _sorted }
    let cachedRecon = null;
    const EMPTY_MB51 = Object.freeze({ inQty: 0, outQty: 0, transferQty: 0, netQty: 0, count: 0, lastDate: '', rows: [] });

    // Đối chiếu 3 chiều ZMM07 · MB51 · Bãi
    let diffFilterMode = 'OVER_ZMM';

    // Lịch sử MB51 Sheet state
    let mb51SheetState = { code: '', batch: '', name: '', sameBatchOnly: true };

    // Bay-to-Bay Transfer & Quick Clear state
    let pendingTransferPayload = null;
    let pendingQuickClearPayload = null;

    let pendingPinSaveTarget = 'bay'; // 'bay' | 'progress' | 'import' | 'transfer' | 'quickClear'

    function isHeaderLeakRow(r) {
        const code = String(r && r.code ? r.code : '').trim().toLowerCase();
        const name = String(r && r.name ? r.name : '').trim().toLowerCase();
        return code === 'material' || code === 'mã vật tư' || code === 'mã vt' || name === 'material description';
    }

    function toast(msg, type = 'info') {
        const wrap = document.getElementById('yToastWrap');
        if (!wrap) return;
        const el = document.createElement('div');
        el.className = `y-toast ${type}`;
        const ico = type === 'success' ? 'fa-circle-check' : (type === 'danger' ? 'fa-circle-exclamation' : (type === 'warning' ? 'fa-triangle-exclamation' : 'fa-circle-info'));
        el.innerHTML = `<i class="fa-solid ${ico}"></i><span>${escapeHtml(msg)}</span>`;
        wrap.appendChild(el);
        setTimeout(() => { el.style.opacity = '0'; setTimeout(() => el.remove(), 220); }, 3200);
    }

    function setConnUI(state, text) {
        const dot = document.getElementById('yConnDot');
        const txt = document.getElementById('yConnText');
        if (dot) dot.className = `y-dot ${state}`;
        if (txt) txt.textContent = text;
    }

    // ==================== BOOTSTRAP & SYNC GOOGLE SHEET ====================
    function applyDataset(data) {
        if (!data) return;
        rawInvData = (data.inventory || []).filter(r => !isHeaderLeakRow(r));
        rawActualInvData = (data.actualInv || []).filter(r => !isHeaderLeakRow(r));
        rawProgressData = (data.progress || []).filter(r => !isHeaderLeakRow(r));
        rawImportPlanData = (data.importPlan || []).filter(r => !isHeaderLeakRow(r));
        rawTransData = (data.transactions || []).filter(r => !isHeaderLeakRow(r));
        masterItemsData = (data.masterItems || []).filter(r => !isHeaderLeakRow(r));

        rawInvData.forEach(r => { r.project = normalizeProjectName(r.project); });
        rawActualInvData.forEach(r => { r.project = normalizeProjectName(r.project); });
        rawProgressData.forEach(r => { r.project = normalizeProjectName(r.project); });
        rawImportPlanData.forEach(r => { r.project = normalizeProjectName(r.project); });
        rawTransData.forEach(r => { r.project = normalizeProjectName(r.project); });
        masterItemsData.forEach(r => { r.project = normalizeProjectName(r.project); });

        // Fallback: if masterItems empty, derive from ZMM07 inventory
        if (masterItemsData.length === 0 && rawInvData.length > 0) {
            masterItemsData = rawInvData.map(r => ({
                code: r.code, name: r.name, batch: r.batch, project: r.project, category: r.category
            }));
        }

        rebuildDataIndexes();
        populateProjectFilters();
        populateMapFilters();
        updateProgressNavBadge();
        updateImportNavBadge();

        // Lazy Tab Rendering: chỉ render tab đang hiển thị ngay lập tức
        if (activeTab === 'map') renderYardMap();
        else if (activeTab === 'import') renderImportList();
        else if (activeTab === 'progress') renderTicketList();
        else if (activeTab === 'diff') renderDiffTab();
        else if (activeTab === 'bay' && activeBayId && !isDirty) openBay(activeBayId, true);
        else if (activeTab === 'ticket' && activeTicketKey && ticketDrafts.size === 0) renderTicketDetail(activeTicketKey);
        else if (activeTab === 'importDetail' && activeImportKey && importDrafts.size === 0) renderImportDetail(activeImportKey);

        if (activeTab !== 'diff') {
            setTimeout(updateDiffBadgesOnly, 0);
        }
    }

    function rebuildDataIndexes() {
        idxBayPlates = new Map();
        idxActualByCodeBatch = new Map();
        idxActualByCode = new Map();
        idxZmmByCodeBatch = new Map();
        idxZmmByCode = new Map();
        idxMb51ByCode = new Map();
        idxMb51ByCodeBatch = new Map();
        cachedRecon = null;

        // 1. Single pass over rawActualInvData
        const codeGroupMaps = new Map();
        for (let i = 0; i < rawActualInvData.length; i++) {
            const r = rawActualInvData[i];
            const q = parseFloat(r.qty) || 0;
            if (q <= 0) continue;
            const normLoc = normalizeLocKey(r.location || '');
            const isStruct = isStructuralSteelItem(r);

            if (normLoc && !isStruct) {
                let arr = idxBayPlates.get(normLoc);
                if (!arr) { arr = []; idxBayPlates.set(normLoc, arr); }
                arr.push(r);
            }

            const codeU = String(r.code || '').trim().toUpperCase();
            if (!codeU) continue;
            const batchU = String(r.batch || '').trim().toUpperCase();
            const cb = `${codeU}|${batchU}`;
            const proj = String(r.project || '').trim();

            let cbRec = idxActualByCodeBatch.get(cb);
            if (!cbRec) {
                cbRec = {
                    total: 0, byBay: new Map(),
                    plateTotal: 0, plateByBay: new Map(),
                    projects: new Set(),
                    code: String(r.code || '').trim(),
                    name: String(r.name || '').trim(),
                    batch: String(r.batch || '').trim()
                };
                idxActualByCodeBatch.set(cb, cbRec);
            }
            cbRec.total = roundQty(cbRec.total + q, 3);
            if (normLoc) cbRec.byBay.set(normLoc, roundQty((cbRec.byBay.get(normLoc) || 0) + q, 3));
            if (!isStruct) {
                cbRec.plateTotal = roundQty(cbRec.plateTotal + q, 3);
                const locKey = normLoc || 'KHÁC';
                cbRec.plateByBay.set(locKey, roundQty((cbRec.plateByBay.get(locKey) || 0) + q, 3));
                if (!cbRec.name && r.name) cbRec.name = String(r.name).trim();
                if (proj) cbRec.projects.add(proj);
            }

            let cRec = idxActualByCode.get(codeU);
            if (!cRec) {
                cRec = { total: 0, groupedRows: [] };
                idxActualByCode.set(codeU, cRec);
                codeGroupMaps.set(codeU, new Map());
            }
            cRec.total = roundQty(cRec.total + q, 3);
            if (normLoc) {
                const gm = codeGroupMaps.get(codeU);
                const gk = `${normLoc}|${batchU}|${proj.toUpperCase()}`;
                let gr = gm.get(gk);
                if (!gr) {
                    gr = { location: normLoc, batch: String(r.batch || '').trim(), project: proj, qty: 0 };
                    gm.set(gk, gr);
                    cRec.groupedRows.push(gr);
                }
                gr.qty = roundQty(gr.qty + q, 3);
            }
        }

        // 2. Single pass over rawInvData (ZMM07)
        for (let i = 0; i < rawInvData.length; i++) {
            const r = rawInvData[i];
            const codeU = String(r.code || '').trim().toUpperCase();
            if (!codeU) continue;
            const altQ = parseFloat(r.altQty) || 0;
            const kgQ = parseFloat(r.qty) || 0;
            const q = altQ > 0 ? altQ : kgQ;
            const batchU = String(r.batch || '').trim().toUpperCase();
            const cb = `${codeU}|${batchU}`;
            const isStruct = isStructuralSteelItem(r);

            let zRec = idxZmmByCodeBatch.get(cb);
            if (!zRec) {
                zRec = {
                    found: true,
                    zmmTotal: 0,
                    plateZmmTotal: 0,
                    unit: r.altUnit || 'Tấm',
                    projects: new Set(),
                    code: String(r.code || '').trim(),
                    name: String(r.name || '').trim(),
                    batch: String(r.batch || '').trim()
                };
                idxZmmByCodeBatch.set(cb, zRec);
            }
            zRec.zmmTotal = roundQty(zRec.zmmTotal + q, 3);
            if (r.altUnit) zRec.unit = r.altUnit;
            if (!isStruct && q > 0) {
                zRec.plateZmmTotal = roundQty(zRec.plateZmmTotal + q, 3);
                if (!zRec.name && r.name) zRec.name = String(r.name).trim();
                const proj = String(r.project || '').trim();
                if (proj) zRec.projects.add(proj);
            }

            idxZmmByCode.set(codeU, roundQty((idxZmmByCode.get(codeU) || 0) + q, 3));
        }

        // 3. Single pass over rawTransData (MB51)
        const addMb51 = (map, key, r, kind, uQty) => {
            let b = map.get(key);
            if (!b) {
                b = { inQty: 0, outQty: 0, transferQty: 0, netQty: 0, count: 0, lastDate: '', rows: [], _sorted: false };
                map.set(key, b);
            }
            if (kind === 'transfer') b.transferQty = roundQty(b.transferQty + uQty, 3);
            else if (kind === 'out') b.outQty = roundQty(b.outQty + uQty, 3);
            else b.inQty = roundQty(b.inQty + uQty, 3);
            b.netQty = roundQty(b.inQty - b.outQty, 3);
            b.count++;
            b.rows.push(r);
        };

        for (let i = 0; i < rawTransData.length; i++) {
            const r = rawTransData[i];
            const codeU = String(r.code || '').trim().toUpperCase();
            if (!codeU) continue;
            const altQ = parseFloat(r.altQty) || 0;
            const kgQ = parseFloat(r.qty) || 0;
            const altU = String(r.altUnit || '').trim().toUpperCase();
            const uQty = (Math.abs(altQ) > 0 && altU !== 'KG') ? Math.abs(altQ) : Math.abs(kgQ);
            const tStr = String(r.type || '').trim();
            let kind = 'in';
            if (tStr === 'Điều chuyển') kind = 'transfer';
            else if (tStr === 'Xuất' || altQ < 0 || kgQ < 0) kind = 'out';

            const rowObj = { ...r, _kind: kind, _uQty: roundQty(uQty, 3), _ts: -1 };
            addMb51(idxMb51ByCode, codeU, rowObj, kind, uQty);
            const specU = String(r.spec || '').trim().toUpperCase();
            if (specU) {
                addMb51(idxMb51ByCodeBatch, `${codeU}|${specU}`, rowObj, kind, uQty);
            }
        }
    }

    async function persistCache() {
        await SteelCache.set({
            inventory: rawInvData,
            actualInv: rawActualInvData,
            progress: rawProgressData,
            importPlan: rawImportPlanData,
            transactions: rawTransData,
            masterItems: masterItemsData
        });
    }

    // ==================== OFFLINE INDICATOR & AUTO-SAVE LOCAL DRAFTS ====================
    function updateOnlineStatus() {
        const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const banner = document.getElementById('yOfflineBanner');
        if (banner) banner.style.display = offline ? 'flex' : 'none';
        if (offline) {
            setConnUI('error', 'Offline · Lưu nháp cục bộ');
        }
    }

    function readDraftStore() {
        try {
            const raw = localStorage.getItem(DRAFT_STORAGE_KEY);
            const parsed = raw ? JSON.parse(raw) : null;
            return {
                bays: (parsed && parsed.bays) || {},
                tickets: (parsed && parsed.tickets) || {},
                imports: (parsed && parsed.imports) || {}
            };
        } catch (_) {
            return { bays: {}, tickets: {}, imports: {} };
        }
    }

    function writeDraftStore(store) {
        try {
            localStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(store));
        } catch (_) {
            // ignore quota errors
        }
    }

    function scheduleDraftSave(scope, key, payload) {
        if (!scope || !key) return;
        if (draftSaveTimer) clearTimeout(draftSaveTimer);
        draftSaveTimer = setTimeout(() => {
            const store = readDraftStore();
            if (!payload) {
                if (store[scope]) delete store[scope][key];
            } else {
                store[scope][key] = { savedAt: Date.now(), ...payload };
            }
            writeDraftStore(store);
        }, 200);
    }

    function clearDraft(scope, key) {
        if (draftSaveTimer) clearTimeout(draftSaveTimer);
        const store = readDraftStore();
        if (store[scope] && store[scope][key]) {
            delete store[scope][key];
            writeDraftStore(store);
        }
    }

    function renderDraftBanner(elId, scope, key) {
        const el = document.getElementById(elId);
        if (!el) return;
        const store = readDraftStore();
        const entry = store[scope] && store[scope][key];
        if (!entry) {
            el.style.display = 'none';
            el.innerHTML = '';
            return;
        }
        const tStr = new Date(entry.savedAt || Date.now()).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
        el.style.display = 'flex';
        el.innerHTML = `<span><i class="fa-solid fa-clock-rotate-left"></i> Có bản nháp lúc <b>${tStr}</b></span>
            <div class="y-draft-actions">
                <button type="button" class="y-draft-btn restore" onclick="YardApp.restoreDraft('${scope}', '${escapeJsStr(key)}')">Khôi phục</button>
                <button type="button" class="y-draft-btn discard" onclick="YardApp.discardDraft('${scope}', '${escapeJsStr(key)}')">Xóa nháp</button>
            </div>`;
    }

    function restoreDraft(scope, key) {
        const store = readDraftStore();
        const entry = store[scope] && store[scope][key];
        if (!entry) return;
        if (scope === 'bays' && activeBayId === key) {
            bayTypes = (entry.bayTypes || []).map(t => {
                const st = getZmm07StockStatus(t.tpl, activeBayId);
                return {
                    ...t,
                    zmmEnforced: st.enforced,
                    zmmTotal: st.zmmTotal,
                    otherBaysQty: st.allocatedOtherBays,
                    maxAllowed: st.enforced ? Math.max(0, Math.floor(st.maxForBay + 1e-6)) : Infinity
                };
            });
            bayRuns = entry.bayRuns || [];
            isDirty = true;
            const bEl = document.getElementById('yBayDraftBanner');
            if (bEl) bEl.style.display = 'none';
            renderBayEditor();
            updateStickySaveBar();
            toast(`Đã khôi phục bản nháp Ô ${key}!`, 'success');
        } else if (scope === 'tickets' && activeTicketKey === key) {
            ticketDrafts = new Map(entry.entries || []);
            const bEl = document.getElementById('yTicketDraftBanner');
            if (bEl) bEl.style.display = 'none';
            renderTicketDetail(key);
            toast('Đã khôi phục bản nháp Phiếu Cấp!', 'success');
        } else if (scope === 'imports' && activeImportKey === key) {
            importDrafts = new Map(entry.entries || []);
            const bEl = document.getElementById('yImportDraftBanner');
            if (bEl) bEl.style.display = 'none';
            renderImportDetail(key);
            toast('Đã khôi phục bản nháp Phiếu Nhập!', 'success');
        }
    }

    function discardDraft(scope, key) {
        clearDraft(scope, key);
        const mapId = { bays: 'yBayDraftBanner', tickets: 'yTicketDraftBanner', imports: 'yImportDraftBanner' };
        const el = document.getElementById(mapId[scope]);
        if (el) el.style.display = 'none';
        toast('Đã xóa bản nháp cục bộ.', 'info');
    }

    async function bootstrap() {
        const apiInp = document.getElementById('yApiUrlInput');
        if (apiInp) apiInp.value = getApiUrl() || '';

        const cached = await SteelCache.get();
        if (cached && cached.data) {
            applyDataset(cached.data);
            setConnUI('syncing', 'Đang đồng bộ Sheet...');
        }
        await refreshData(false);
    }

    async function refreshData(forceRefresh = false) {
        const apiUrl = getApiUrl();
        const btn = document.getElementById('btnYardSync');
        if (btn) btn.querySelector('i').classList.add('fa-spin');
        try {
            if (!apiUrl) {
                setConnUI('error', 'Chưa cấu hình URL Sheet');
                return;
            }
            setConnUI('syncing', 'Đang tải Google Sheet...');
            const live = await SteelAPI.fetchLive(forceRefresh);
            if (live) {
                applyDataset(live);
                await persistCache();
                const nowStr = new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
                setConnUI('live', `Sheet Live · ${nowStr}`);
                if (forceRefresh) toast('Đã đồng bộ dữ liệu mới nhất từ Google Sheet!', 'success');
            }
        } catch (err) {
            setConnUI('error', 'Lỗi đồng bộ Sheet');
            if (forceRefresh) toast('Không thể đồng bộ: ' + err.message, 'danger');
        } finally {
            if (btn) btn.querySelector('i').classList.remove('fa-spin');
        }
    }

    // ==================== ZMM07 STOCK COMPLIANCE ENGINE ====================
    function normProjKey(p) {
        return normalizeProjectName(p || '').trim().toUpperCase();
    }

    function itemKey(it) {
        return `${String(it.code || '').trim().toUpperCase()}|${String(it.batch || '').trim().toUpperCase()}|${normProjKey(it.project)}`;
    }

    function codeBatchKey(it) {
        return `${String(it.code || '').trim().toUpperCase()}|${String(it.batch || '').trim().toUpperCase()}`;
    }

    function steelGroupKey(m) {
        return `${String(m.code || '').trim().toUpperCase()}|${String(m.name || '').trim().toUpperCase()}|${normProjKey(m.project)}`;
    }

    function zmmMatches(row, target, matchProject = true) {
        if (!row || !target) return false;
        const c1 = String(row.code || '').trim().toUpperCase();
        const c2 = String(target.code || '').trim().toUpperCase();
        if (!c1 || c1 !== c2) return false;
        const b1 = String(row.batch || '').trim().toUpperCase();
        const b2 = String(target.batch || '').trim().toUpperCase();
        if (b1 !== b2) return false;
        if (!matchProject) return true;
        const p1 = normProjKey(row.project);
        const p2 = normProjKey(target.project);
        return (!p1 || !p2) ? true : (p1 === p2);
    }

    function getZmm07StockStatus(item, excludeBayLoc = null) {
        const enforced = rawInvData.length > 0;
        if (!enforced || !item || !item.code) {
            return { enforced: false, found: true, zmmTotal: Infinity, allocatedAll: 0, allocatedOtherBays: 0, maxForBay: Infinity, unit: 'Tấm' };
        }
        // O(1) lookup: Gộp tổng ZMM07 & Tồn Bãi theo (Mã VT + Lô) trên TẤT CẢ dự án dùng chung
        const cb = codeBatchKey(item);
        const zRec = idxZmmByCodeBatch.get(cb);
        const aRec = idxActualByCodeBatch.get(cb);
        const zmmTotal = zRec ? zRec.zmmTotal : 0;
        const unit = zRec ? zRec.unit : 'Tấm';
        const allocatedAll = aRec ? aRec.total : 0;
        const normExcl = excludeBayLoc ? normalizeLocKey(excludeBayLoc) : null;
        const inExclBay = (aRec && normExcl) ? (aRec.byBay.get(normExcl) || 0) : 0;
        const allocatedOtherBays = roundQty(Math.max(0, allocatedAll - inExclBay), 3);

        return {
            enforced: true,
            found: !!zRec,
            zmmTotal,
            allocatedAll,
            allocatedOtherBays,
            maxForBay: roundQty(Math.max(0, zmmTotal - allocatedOtherBays), 3),
            unit
        };
    }

    // ==================== MB51 INDEXING & 3-WAY RECONCILIATION (O(1)) ====================
    function getMb51Stats(code, batch = '', sortRows = false) {
        const tc = String(code || '').trim().toUpperCase();
        const tb = String(batch || '').trim().toUpperCase();
        if (!tc || rawTransData.length === 0) return EMPTY_MB51;
        const bucket = tb ? idxMb51ByCodeBatch.get(`${tc}|${tb}`) : idxMb51ByCode.get(tc);
        if (!bucket) return EMPTY_MB51;
        if (sortRows && !bucket._sorted) {
            for (let i = 0; i < bucket.rows.length; i++) {
                if (bucket.rows[i]._ts < 0) {
                    const dt = parseVnDate(bucket.rows[i].date);
                    bucket.rows[i]._ts = dt ? dt.getTime() : 0;
                }
            }
            bucket.rows.sort((a, b) => b._ts - a._ts);
            bucket.lastDate = bucket.rows.length > 0 ? (bucket.rows[0].date || '') : '';
            bucket._sorted = true;
        }
        return bucket;
    }

    function getCodeZmmTotal(code, batch = '') {
        const tc = String(code || '').trim().toUpperCase();
        const tb = String(batch || '').trim().toUpperCase();
        if (!tc || rawInvData.length === 0) return 0;
        if (tb) {
            const zRec = idxZmmByCodeBatch.get(`${tc}|${tb}`);
            if (zRec) return zRec.zmmTotal;
        }
        return idxZmmByCode.get(tc) || 0;
    }

    function getCodeActualTotal(code, batch = '') {
        const tc = String(code || '').trim().toUpperCase();
        const tb = String(batch || '').trim().toUpperCase();
        if (!tc || rawActualInvData.length === 0) return 0;
        if (tb) {
            const aRec = idxActualByCodeBatch.get(`${tc}|${tb}`);
            return aRec ? aRec.total : 0;
        }
        const cRec = idxActualByCode.get(tc);
        return cRec ? cRec.total : 0;
    }

    function parseSavedAllocMap(colStr) {
        const map = {};
        if (!colStr) return map;
        String(colStr).split(/[|,]/).forEach(p => {
            const match = p.match(/(.+?)\s*\(\s*(\d+(?:\.\d+)?)\s*\)/);
            if (match && !p.includes('[Nhận bù') && !p.includes('[Đã bù')) {
                const loc = normalizeLocKey(match[1]);
                map[loc] = roundQty((map[loc] || 0) + parseFloat(match[2]), 3);
            }
        });
        return map;
    }

    function matchesDateFilter(dateStr, mode) {
        if (!mode || mode === 'ALL') return true;
        const dt = parseVnDate(dateStr);
        if (!dt) return false;
        const now = new Date();
        const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        const diffDays = Math.floor((today.getTime() - dt.getTime()) / 86400000);
        if (mode === 'TODAY') return diffDays === 0;
        if (mode === '7D') return diffDays >= 0 && diffDays <= 7;
        return true;
    }

    function populateProjectFilters() {
        const fillSel = (selId, groups, curVal) => {
            const sel = document.getElementById(selId);
            if (!sel) return;
            const projs = Array.from(new Set(Object.values(groups).map(g => (g.project || '').trim()).filter(Boolean))).sort();
            sel.innerHTML = `<option value="">Dự án (Tất cả)</option>` + projs.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
            if (curVal && projs.includes(curVal)) sel.value = curVal;
            else sel.value = '';
        };
        fillSel('yImportProjectFilter', buildImportGroups(), importProjectFilter);
        fillSel('yTicketProjectFilter', buildProgressGroups(), ticketProjectFilter);
    }

    function computeThreeWayReconciliation() {
        if (cachedRecon) return cachedRecon;
        const allKeys = new Set();
        idxZmmByCodeBatch.forEach((v, k) => { if (v.plateZmmTotal > 0) allKeys.add(k); });
        idxActualByCodeBatch.forEach((v, k) => { if (v.plateTotal > 0) allKeys.add(k); });

        const items = [];
        let overZmmCount = 0, unplacedCount = 0, mb51DiffCount = 0;

        allKeys.forEach(k => {
            const zRec = idxZmmByCodeBatch.get(k);
            const aRec = idxActualByCodeBatch.get(k);
            const code = (zRec && zRec.code) || (aRec && aRec.code) || '';
            const name = (zRec && zRec.name) || (aRec && aRec.name) || '';
            const batch = (zRec && zRec.batch) || (aRec && aRec.batch) || '';
            const zmmTotal = zRec ? zRec.plateZmmTotal : 0;
            const bayQty = aRec ? aRec.plateTotal : 0;
            const unit = (zRec && zRec.unit) || 'Tấm';
            const mb51 = getMb51Stats(code, batch, false);

            const isOverZmm = rawInvData.length > 0 && bayQty > zmmTotal + 0.001;
            const isUnplaced = rawInvData.length > 0 && zmmTotal > bayQty + 0.001;
            const isMb51Diff = rawTransData.length > 0 && mb51.count > 0 && (
                Math.abs(zmmTotal - mb51.netQty) > 0.001 || Math.abs(bayQty - mb51.netQty) > 0.001
            );
            if (isOverZmm) overZmmCount++;
            if (isUnplaced) unplacedCount++;
            if (isMb51Diff) mb51DiffCount++;

            if (isOverZmm || isUnplaced || isMb51Diff) {
                const projs = new Set();
                if (zRec) zRec.projects.forEach(p => projs.add(p));
                if (aRec) aRec.projects.forEach(p => projs.add(p));
                const projArr = Array.from(projs).sort();
                items.push({
                    code, name, batch,
                    projects: projArr,
                    project: projArr.join(' · '),
                    zmmTotal, bayQty,
                    diff: roundQty(bayQty - zmmTotal, 3),
                    unplacedQty: roundQty(Math.max(0, zmmTotal - bayQty), 3),
                    unit,
                    bays: aRec ? Array.from(aRec.plateByBay.entries()) : [],
                    mb51,
                    isOverZmm,
                    isUnplaced,
                    isMb51Diff
                });
            }
        });

        items.sort((a, b) => {
            if (a.isOverZmm !== b.isOverZmm) return a.isOverZmm ? -1 : 1;
            return Math.abs(b.diff) - Math.abs(a.diff);
        });
        cachedRecon = { items, overZmmCount, unplacedCount, mb51DiffCount };
        return cachedRecon;
    }

    function updateDiffBadgesOnly() {
        const recon = computeThreeWayReconciliation();
        const hdrBtn = document.getElementById('yHeaderDiffBtn');
        const hdrCnt = document.getElementById('yHeaderDiffCnt');
        const navBadge = document.getElementById('yNavDiffBadge');
        if (hdrBtn) hdrBtn.style.display = recon.overZmmCount > 0 ? 'inline-flex' : 'none';
        if (hdrCnt) hdrCnt.textContent = `Lệch ${recon.overZmmCount}`;
        if (navBadge) {
            navBadge.textContent = recon.overZmmCount;
            navBadge.style.display = recon.overZmmCount > 0 ? 'inline-flex' : 'none';
        }
    }

    function computeYardZmmDiscrepancies() {
        return computeThreeWayReconciliation().items.filter(d => d.isOverZmm);
    }

    function getPlateItemsOfBay(bayId) {
        return idxBayPlates.get(normalizeLocKey(bayId)) || [];
    }

    // ==================== NAVIGATION ====================
    function switchTab(tab) {
        if (tab !== 'bay' && activeTab === 'bay' && isDirty) {
            if (!confirm(`Ô ${activeBayId} có thay đổi chưa lưu lên Sheet. Bạn có chắc muốn thoát?`)) return;
            isDirty = false;
        }
        if (tab !== 'ticket' && activeTab === 'ticket' && ticketDrafts.size > 0) {
            if (!confirm('Phiếu cấp thép có thay đổi chưa lưu. Bạn có chắc muốn thoát?')) return;
            ticketDrafts.clear();
        }
        if (tab !== 'importDetail' && activeTab === 'importDetail' && importDrafts.size > 0) {
            if (!confirm('Phiếu nhập thép có thay đổi chưa lưu. Bạn có chắc muốn thoát?')) return;
            importDrafts.clear();
        }
        if (tab !== 'bay' && tab !== 'ticket' && tab !== 'importDetail') {
            previousTab = tab;
            activeBayId = null;
            activeTicketKey = null;
            activeImportKey = null;
        }
        activeTab = tab;

        document.querySelectorAll('.y-view').forEach(v => v.classList.remove('is-active'));
        const viewMap = {
            map: 'viewMap', import: 'viewImport', importDetail: 'viewImportDetail',
            progress: 'viewProgress', ticket: 'viewTicket', diff: 'viewDiff', settings: 'viewSettings', bay: 'viewBay'
        };
        const el = document.getElementById(viewMap[tab] || 'viewMap');
        if (el) el.classList.add('is-active');

        const navHighlight = (tab === 'bay') ? previousTab : (tab === 'ticket' ? 'progress' : (tab === 'importDetail' ? 'import' : tab));
        document.querySelectorAll('#yBottomNav .y-nav-item').forEach(btn => {
            btn.classList.toggle('is-active', btn.getAttribute('data-tab') === navHighlight);
        });

        updateStickySaveBar();
        if (tab === 'map') renderYardMap();
        if (tab === 'import') renderImportList();
        if (tab === 'progress') renderTicketList();
        if (tab === 'diff') renderDiffTab();
        window.scrollTo({ top: 0, behavior: 'instant' });
    }

    // ==================== TAB 1: SƠ ĐỒ BÃI 2D (KHỚP 100% KHO 3D) ====================
    function populateMapFilters() {
        const projSel = document.getElementById('yMapProjFilter');
        if (!projSel) return;
        const prevProj = projSel.value || '';
        const plateItems = (rawActualInvData || []).filter(r => !isStructuralSteelItem(r) && (parseFloat(r.qty) || 0) > 0);
        const projs = Array.from(new Set(plateItems.map(r => (r.project || '').trim()).filter(Boolean))).sort();
        projSel.innerHTML = `<option value="">Dự án (Tất cả)</option>` +
            projs.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
        projSel.value = (prevProj && projs.includes(prevProj)) ? prevProj : '';
        populateMapSteelOptions();
    }

    function populateMapSteelOptions() {
        const steelSel = document.getElementById('yMapSteelFilter');
        if (!steelSel) return;
        const prevVal = steelSel.value || '';
        const selProj = document.getElementById('yMapProjFilter')?.value || '';
        const plateItems = (rawActualInvData || []).filter(r => {
            if (isStructuralSteelItem(r) || (parseFloat(r.qty) || 0) <= 0) return false;
            if (selProj && (r.project || '').trim() !== selProj) return false;
            return true;
        });

        const thicks = new Set();
        const codeMap = new Map();
        plateItems.forEach(r => {
            const th = parsePlateThicknessMm(r.name);
            thicks.add(th);
            const c = String(r.code || '').trim();
            if (c && !codeMap.has(c)) {
                codeMap.set(c, { code: c, thick: th, name: String(r.name || '').trim() });
            }
        });

        const sortedThicks = Array.from(thicks).sort((a, b) => a - b);
        const sortedCodes = Array.from(codeMap.values()).sort((a, b) => (a.thick - b.thick) || a.code.localeCompare(b.code));

        let html = `<option value="">Độ dày / Mã thép (Tất cả)</option>`;
        if (sortedThicks.length > 0) {
            html += `<optgroup label="Theo độ dày">` +
                sortedThicks.map(th => `<option value="T:${th}">Độ dày ${th}mm</option>`).join('') +
                `</optgroup>`;
        }
        if (sortedCodes.length > 0) {
            html += `<optgroup label="Theo mã thép">` +
                sortedCodes.map(c => {
                    const shortN = c.name.length > 26 ? c.name.slice(0, 26) + '…' : c.name;
                    return `<option value="C:${escapeHtml(c.code)}">${escapeHtml(c.code)} · ${c.thick}mm${shortN ? ' · ' + escapeHtml(shortN) : ''}</option>`;
                }).join('') +
                `</optgroup>`;
        }
        steelSel.innerHTML = html;
        if (prevVal && Array.from(steelSel.options).some(o => o.value === prevVal)) {
            steelSel.value = prevVal;
        } else {
            steelSel.value = '';
        }
    }

    function onMapProjChange() {
        populateMapSteelOptions();
        renderYardMap();
    }

    function clearMapSearch() {
        const pSel = document.getElementById('yMapProjFilter');
        const sSel = document.getElementById('yMapSteelFilter');
        if (pSel) pSel.value = '';
        if (sSel) sSel.value = '';
        populateMapSteelOptions();
        renderYardMap();
    }

    function renderYardMap() {
        const grid = document.getElementById('yYardGrid');
        if (!grid) return;

        const selProj = (document.getElementById('yMapProjFilter')?.value || '').trim();
        const selSteel = (document.getElementById('yMapSteelFilter')?.value || '').trim();
        const hasFilter = !!(selProj || selSteel);

        let occupied = 0, totalPlatesAll = 0, dangerCnt = 0;
        const matchedBays = [];

        const makeTile = (bayId, extraCls = '') => {
            const items = getPlateItemsOfBay(bayId);
            const m = computeBayMetrics(items);
            const hasStock = m.totalPlates > 0;
            if (bayId !== 'REMAIN') {
                if (hasStock) occupied++;
                if (hasStock && m.heat.level === 'danger') dangerCnt++;
            }
            totalPlatesAll += m.totalPlates;

            let isMatch = false;
            if (hasFilter && hasStock) {
                isMatch = items.some(it => {
                    if (selProj && (it.project || '').trim() !== selProj) return false;
                    if (selSteel.startsWith('T:')) {
                        const targetTh = parseFloat(selSteel.slice(2));
                        if (parsePlateThicknessMm(it.name) !== targetTh) return false;
                    } else if (selSteel.startsWith('C:')) {
                        const targetCode = selSteel.slice(2).trim().toUpperCase();
                        if (String(it.code || '').trim().toUpperCase() !== targetCode) return false;
                    }
                    return true;
                });
                if (isMatch) matchedBays.push({ id: bayId, plates: m.totalPlates });
            }

            const cls = `y-bay-tile ${extraCls} ${hasStock ? m.heat.cls : 'is-empty'} ${isMatch ? 'is-match' : ''}`;
            const pct = Math.min(100, Math.round((m.heightM / 2.5) * 100));
            return `<button type="button" class="${cls}" onclick="YardApp.openBay('${escapeJsStr(bayId)}')">
                <div class="y-tile-top">
                    <span class="y-tile-id">${escapeHtml(bayId)}</span>
                    ${hasStock ? `<span class="y-tile-h">${m.heightM.toFixed(2)}m</span>` : ''}
                </div>
                ${hasStock
                    ? `<div class="y-tile-qty">${fmt(m.totalPlates)} tờ</div><div class="y-tile-bar"><i style="width:${pct}%;"></i></div>`
                    : `<div class="y-tile-empty">Trống</div>`
                }
            </button>`;
        };

        let html = '';
        // Row 0: REMAIN (left 2 cols) | AISLE | A1-13 | A2-13
        html += makeTile('REMAIN', 'is-remain');
        html += `<div class="y-aisle-cell">LỐI ĐI</div>`;
        html += makeTile('A1-13');
        html += makeTile('A2-13');

        // Rows 1..10: B2-(11-r) | B1-(11-r) | AISLE | A1-(13-r) | A2-(13-r)
        for (let r = 1; r <= 10; r++) {
            const bNum = 11 - r;
            const aNum = 13 - r;
            html += makeTile(`B2-${bNum}`);
            html += makeTile(`B1-${bNum}`);
            html += `<div class="y-aisle-cell">${r === 5 ? '4M' : ''}</div>`;
            html += makeTile(`A1-${aNum}`);
            html += makeTile(`A2-${aNum}`);
        }

        // Rows 11..12: NHÀ KHO (left 2 cols x 2 rows) | AISLE | A1-2, A2-2 & A1-1, A2-1
        html += `<div class="y-warehouse-block"><i class="fa-solid fa-warehouse"></i><strong>NHÀ KHO</strong><small>DDC SHIPYARD</small></div>`;
        html += `<div class="y-aisle-cell"></div>`;
        html += makeTile('A1-2');
        html += makeTile('A2-2');

        html += `<div class="y-aisle-cell"></div>`;
        html += makeTile('A1-1');
        html += makeTile('A2-1');

        grid.innerHTML = html;

        const elOcc = document.getElementById('yKpiOccupied');
        const elPl = document.getElementById('yKpiPlates');
        const elDn = document.getElementById('yKpiDanger');
        if (elOcc) elOcc.textContent = `${occupied} / 46`;
        if (elPl) elPl.textContent = fmt(totalPlatesAll);
        if (elDn) elDn.textContent = dangerCnt;

        const matchBar = document.getElementById('yMapMatchBar');
        if (matchBar) {
            if (hasFilter) {
                matchBar.style.display = 'flex';
                matchBar.innerHTML = (matchedBays.length > 0
                    ? `<span>Khớp <b>${matchedBays.length} ô</b>:</span>` + matchedBays.slice(0, 10).map(b => `<button type="button" class="y-match-chip" onclick="YardApp.openBay('${escapeJsStr(b.id)}')">${escapeHtml(b.id)} (${b.plates})</button>`).join('')
                    : `<span>Không có ô nào khớp bộ lọc đang chọn.</span>`) +
                    `<button type="button" class="y-match-reset" onclick="YardApp.clearMapSearch()"><i class="fa-solid fa-xmark"></i> Xóa lọc</button>`;
            } else {
                matchBar.style.display = 'none';
            }
        }
    }

    // ==================== TAB 2: CHI TIẾT Ô & ĐẾM NHẬP 1 TAY ====================
    function bayUsed(tIdx) {
        return bayRuns.reduce((s, r) => s + (r.t === tIdx ? r.n : 0), 0);
    }

    function mergeRuns() {
        const out = [];
        bayRuns.forEach(r => {
            if (r.n <= 0) return;
            if (out.length && out[out.length - 1].t === r.t) out[out.length - 1].n += r.n;
            else out.push({ t: r.t, n: r.n });
        });
        bayRuns = out;
    }

    function openBay(bayId, silent = false) {
        activeBayId = normalizeLocKey(bayId);
        isDirty = false;
        bayTypes = [];
        bayRuns = [];

        const items = getPlateItemsOfBay(activeBayId);
        const keyMap = new Map();
        items.forEach(it => {
            const q = parseFloat(it.qty) || 0;
            if (q <= 0) return;
            const k = itemKey(it);
            const units = Number.isInteger(q) ? q : Math.max(1, Math.round(q));
            if (!keyMap.has(k)) {
                keyMap.set(k, bayTypes.length);
                const st = getZmm07StockStatus(it, activeBayId);
                bayTypes.push({
                    letter: String.fromCharCode(65 + (bayTypes.length % 26)),
                    tpl: { code: it.code, name: it.name, batch: it.batch || '', project: it.project || '' },
                    thick: parsePlateThicknessMm(it.name),
                    zmmEnforced: st.enforced,
                    zmmTotal: st.zmmTotal,
                    otherBaysQty: st.allocatedOtherBays,
                    maxAllowed: st.enforced ? Math.max(0, Math.floor(st.maxForBay + 1e-6)) : Infinity,
                    isBlock: !Number.isInteger(q),
                    blockQty: Number.isInteger(q) ? 0 : q,
                    color: TIER_COLORS[bayTypes.length % TIER_COLORS.length]
                });
            }
            const tIdx = keyMap.get(k);
            bayRuns.push({ t: tIdx, n: units });
        });
        mergeRuns();

        document.getElementById('yBayTitlePill').textContent = `Ô ${activeBayId}`;
        if (!silent) switchTab('bay');
        renderDraftBanner('yBayDraftBanner', 'bays', activeBayId);
        renderBayEditor();
        updateStickySaveBar();
    }

    function closeBayEditor() {
        switchTab(previousTab || 'map');
    }

    function renderBayEditor() {
        if (!activeBayId) return;

        // Compute live height & total plates from bayRuns
        let placed = 0;
        let rawHeightM = 0;
        bayRuns.forEach(r => {
            const t = bayTypes[r.t];
            if (!t) return;
            placed += r.n;
            rawHeightM += (r.n * t.thick) / 1000;
        });
        rawHeightM = roundQty(rawHeightM, 2);
        const heat = getHeatInfo(rawHeightM);

        // Non-blocking MB51 cross-check amber warning box
        const mb51WarnEl = document.getElementById('yBayMb51Warn');
        if (mb51WarnEl) {
            const mb51Warnings = [];
            if (rawTransData.length > 0) {
                bayTypes.forEach((t, i) => {
                    const used = bayUsed(i);
                    if (used <= 0) return;
                    const mb = getMb51Stats(t.tpl.code, t.tpl.batch);
                    if (mb.count === 0) {
                        mb51Warnings.push({ t, msg: 'Chưa có phát sinh MB51' });
                    } else if (mb.inQty > 0 && mb.netQty >= 0 && (used + t.otherBaysQty) > mb.netQty + 0.001) {
                        mb51Warnings.push({ t, msg: `Tồn bãi (${fmt(used + t.otherBaysQty)}) vượt Net MB51 (${fmt(mb.netQty)}) — kiểm tra chứng từ` });
                    }
                });
            }
            if (mb51Warnings.length > 0) {
                mb51WarnEl.style.display = 'block';
                mb51WarnEl.innerHTML = `<div class="y-mb51-warn-title"><i class="fa-solid fa-circle-info"></i>ĐỐI CHIẾU MB51 (${mb51Warnings.length} lưu ý):</div>` +
                    mb51Warnings.map(({ t, msg }) => `<div class="y-mb51-warn-row">
                        <div><strong>${escapeHtml(t.tpl.code)}</strong> <small>(Lô ${escapeHtml(t.tpl.batch || '-')})</small></div>
                        <div>${escapeHtml(msg)}</div>
                    </div>`).join('');
            } else {
                mb51WarnEl.style.display = 'none';
            }
        }

        // Hero Card
        const hero = document.getElementById('yBayHero');
        if (hero) {
            const hColor = heat.level === 'danger' ? 'text-danger' : (heat.level === 'warn' ? 'text-amber' : 'text-emerald');
            hero.innerHTML = `<div class="y-hero-metrics">
                <div><small>Chiều Cao Thực</small><strong class="y-mono ${hColor}">${rawHeightM.toFixed(2)}m <span style="font-size:0.7rem;color:#64748b;">/2.5m</span></strong></div>
                <div><small>Tổng Số Tờ</small><strong class="y-mono text-brand">${fmt(placed)} tờ</strong></div>
                <div><small>Số Tầng STT</small><strong class="y-mono">${bayRuns.length} tầng</strong></div>
            </div>`;
        }

        // Active Steel Cards (1-Hand Counter)
        const pal = document.getElementById('yBayPalette');
        if (pal) {
            if (bayTypes.length === 0) {
                pal.innerHTML = `<div class="y-card text-center">
                    <div class="y-help-text">Ô <b>${escapeHtml(activeBayId)}</b> đang trống. Bấm <b>+ Thêm Thép</b> ở góc phải trên để chọn mã thép &amp; lô từ ZMM07.</div>
                    <button type="button" class="y-btn-primary" onclick="YardApp.openSteelPicker()"><i class="fa-solid fa-plus"></i> Chọn Thép Từ ZMM07 Ngay</button>
                </div>`;
            } else {
                pal.innerHTML = bayTypes.map((t, i) => {
                    const used = bayUsed(i);
                    const rem = t.zmmEnforced ? (t.maxAllowed - used) : Infinity;
                    const isOver = t.zmmEnforced && used > t.maxAllowed;
                    const fillDis = (t.zmmEnforced && rem <= 0) ? 'disabled' : '';
                    const qBadge = isOver
                        ? `<span class="y-quota-badge danger">Lệch +${used - t.maxAllowed}</span>`
                        : (t.zmmEnforced
                            ? `<span class="y-quota-badge ${rem > 0 ? 'warn' : 'ok'}">${used}/${t.maxAllowed}</span>`
                            : `<span class="y-quota-badge ok">${used} tờ</span>`);
                    const zmmInfo = `<div class="y-zmm-meta">Trong chồng: <b>${fmt(used)} tờ</b></div>`;
                    return `<div class="y-type-card ${isOver ? 'is-over' : ''}" style="--seg:${t.color};">
                        <div class="y-type-top">
                            <span class="y-letter">${t.letter}</span>
                            <div class="y-type-info">
                                <div class="y-type-code">
                                    <span class="y-mono">${t.thick}mm · ${escapeHtml(t.tpl.code)}</span>
                                    <span class="y-batch-pill">Lô ${escapeHtml(t.tpl.batch || '-')}</span>
                                    ${t.tpl.project ? `<span class="y-proj-pill">${escapeHtml(t.tpl.project)}</span>` : ''}
                                </div>
                                <div class="y-type-name">${escapeHtml(t.tpl.name)}</div>
                                ${zmmInfo}
                            </div>
                            ${qBadge}
                        </div>
                        <div class="y-counter-bar">
                            <button type="button" class="y-cnt-btn" onclick="YardApp.addPlates(${i}, 1)">+1</button>
                            <button type="button" class="y-cnt-btn" onclick="YardApp.addPlates(${i}, 5)">+5</button>
                            <button type="button" class="y-cnt-btn" onclick="YardApp.addPlates(${i}, 10)">+10</button>
                            <button type="button" class="y-cnt-btn is-fill" ${fillDis} onclick="YardApp.addPlates(${i}, -1)">+ Hết</button>
                            <input type="number" id="yCustomQty_${i}" class="y-custom-inp" inputmode="numeric" min="1" placeholder="SL" onkeydown="if(event.key==='Enter') YardApp.addCustomPlates(${i})">
                            <button type="button" class="y-custom-go" onclick="YardApp.addCustomPlates(${i})">Xếp</button>
                        </div>
                    </div>`;
                }).join('');
            }
        }

        // Stack Color Bar & Stack List (Top -> Bottom)
        const barEl = document.getElementById('yBayStackBar');
        if (barEl) {
            barEl.innerHTML = bayRuns.map(r => `<div style="flex:${r.n}; background:${bayTypes[r.t].color};"></div>`).join('');
        }

        let stt = 0;
        const runsStt = bayRuns.map((r, idx) => {
            const a = stt + 1;
            stt += r.n;
            return { r, idx, a, b: stt };
        });

        const stackEl = document.getElementById('yBayStackList');
        if (stackEl) {
            if (runsStt.length === 0) {
                stackEl.innerHTML = `<div class="y-card text-center y-help-text">Chưa có tờ thép nào trong chồng. Bấm <b>+1 / +5 / +10</b> trên thẻ thép để xếp từ ĐÁY lên.</div>`;
            } else {
                stackEl.innerHTML = [...runsStt].reverse().map(({ r, idx, a, b }) => {
                    const t = bayTypes[r.t];
                    const rng = a === b ? `STT #${a}` : `STT #${a} → #${b}`;
                    const tag = a === 1 ? '<span class="y-run-tag bot">ĐÁY</span>' : (b === placed ? '<span class="y-run-tag top">ĐỈNH</span>' : '');
                    return `<div class="y-run-card" style="--seg:${t.color};">
                        <span class="y-letter sm">${t.letter}</span>
                        <div class="y-run-info">
                            <div class="y-run-stt y-mono">${rng} ${tag}</div>
                            <div class="y-run-sub">${t.thick}mm · ${escapeHtml(t.tpl.code)} · Lô ${escapeHtml(t.tpl.batch || '-')}</div>
                        </div>
                        <div class="y-run-ctrls">
                            <button type="button" class="y-mini-btn" onclick="YardApp.adjustRun(${idx}, -1)">−</button>
                            <span class="y-run-qty">${r.n}</span>
                            <button type="button" class="y-mini-btn" onclick="YardApp.adjustRun(${idx}, 1)">+</button>
                            <button type="button" class="y-mini-btn" ${idx >= bayRuns.length - 1 ? 'disabled' : ''} onclick="YardApp.moveRun(${idx}, 1)"><i class="fa-solid fa-arrow-up"></i></button>
                            <button type="button" class="y-mini-btn" ${idx <= 0 ? 'disabled' : ''} onclick="YardApp.moveRun(${idx}, -1)"><i class="fa-solid fa-arrow-down"></i></button>
                            <button type="button" class="y-mini-btn del" onclick="YardApp.removeRun(${idx})"><i class="fa-solid fa-xmark"></i></button>
                        </div>
                    </div>`;
                }).join('');
            }
        }
    }

    function markDirty() {
        isDirty = true;
        if (activeBayId) {
            scheduleDraftSave('bays', activeBayId, { bayTypes, bayRuns });
        }
        updateStickySaveBar();
    }

    function updateStickySaveBar() {
        const bar = document.getElementById('yStickySaveBar');
        const lbl = document.getElementById('yDirtySummary');
        const btn = document.getElementById('btnSaveBay');
        if (!bar) return;

        if (activeTab === 'bay' && isDirty) {
            bar.style.display = 'flex';
            const totalPlates = bayRuns.reduce((s, r) => s + r.n, 0);
            if (lbl) lbl.textContent = `Ô ${activeBayId}: ${fmt(totalPlates)} tờ (${bayRuns.length} tầng) chưa lưu`;
            if (btn) {
                btn.innerHTML = `<i class="fa-solid fa-floppy-disk"></i> Lưu ${escapeHtml(activeBayId)}`;
                btn.setAttribute('onclick', 'YardApp.requestSaveBay()');
            }
            return;
        }
        if (activeTab === 'ticket' && ticketDrafts.size > 0) {
            bar.style.display = 'flex';
            if (lbl) lbl.textContent = `${ticketDrafts.size} mã cấp thép chưa lưu (+ tự trừ tồn bãi)`;
            if (btn) {
                btn.innerHTML = `<i class="fa-solid fa-floppy-disk"></i> Lưu Tiến Độ`;
                btn.setAttribute('onclick', 'YardApp.requestSaveProgress()');
            }
            return;
        }
        if (activeTab === 'importDetail' && importDrafts.size > 0) {
            bar.style.display = 'flex';
            if (lbl) lbl.textContent = `${importDrafts.size} mã nhập thép chưa lưu (+ tự cộng vào tồn bãi)`;
            if (btn) {
                btn.innerHTML = `<i class="fa-solid fa-floppy-disk"></i> Lưu Nhập Thép`;
                btn.setAttribute('onclick', 'YardApp.requestSaveImport()');
            }
            return;
        }
        bar.style.display = 'none';
    }

    function addPlates(tIdx, n) {
        const t = bayTypes[tIdx];
        if (!t) return;
        const cap = t.zmmEnforced ? t.maxAllowed : Infinity;
        const rem = cap === Infinity ? Infinity : Math.max(0, cap - bayUsed(tIdx));
        let add = n;
        if (n < 0) {
            add = cap === Infinity ? 10 : rem;
            if (add <= 0) {
                toast(`Đã đạt trần ZMM07 (${t.maxAllowed} tờ) — dùng +1 / +5 / +10 hoặc nhập SL nếu cần xếp vượt.`, 'warning');
                return;
            }
        }
        if (add <= 0) return;
        if (navigator.vibrate) navigator.vibrate(25);
        bayRuns.push({ t: tIdx, n: add });
        mergeRuns();
        markDirty();
        renderBayEditor();
        if (t.zmmEnforced && bayUsed(tIdx) > t.maxAllowed) {
            const over = bayUsed(tIdx) - t.maxAllowed;
            toast(`⚠️ Cảnh báo: Mã ${t.tpl.code} (Lô ${t.tpl.batch || '-'}) đang vượt tồn ZMM07 (+${over} tờ)!`, 'warning');
        }
    }

    function addCustomPlates(tIdx) {
        const inp = document.getElementById(`yCustomQty_${tIdx}`);
        if (!inp) return;
        const n = parseInt(inp.value, 10) || 0;
        if (n <= 0) { inp.focus(); return; }
        inp.value = '';
        addPlates(tIdx, n);
    }

    function adjustRun(idx, delta) {
        const r = bayRuns[idx];
        if (!r) return;
        const t = bayTypes[r.t];
        r.n += delta;
        mergeRuns();
        markDirty();
        renderBayEditor();
        if (delta > 0 && t && t.zmmEnforced && bayUsed(r.t) > t.maxAllowed) {
            const over = bayUsed(r.t) - t.maxAllowed;
            toast(`⚠️ Cảnh báo: Mã ${t.tpl.code} (Lô ${t.tpl.batch || '-'}) đang vượt tồn ZMM07 (+${over} tờ)!`, 'warning');
        }
    }

    function moveRun(idx, dir) {
        const j = idx + dir;
        if (j < 0 || j >= bayRuns.length) return;
        const tmp = bayRuns[idx]; bayRuns[idx] = bayRuns[j]; bayRuns[j] = tmp;
        mergeRuns();
        markDirty();
        renderBayEditor();
    }

    function removeRun(idx) {
        bayRuns.splice(idx, 1);
        mergeRuns();
        markDirty();
        renderBayEditor();
    }

    function clearBayStack() {
        if (bayRuns.length === 0) return;
        if (!confirm(`Xóa toàn bộ thép đang xếp trong ô ${activeBayId}?`)) return;
        bayRuns = [];
        markDirty();
        renderBayEditor();
    }

    function trimBayToZmm07() {
        if (!activeBayId) return;
        let trimmedTotal = 0;
        bayTypes.forEach((t, tIdx) => {
            if (!t.zmmEnforced) return;
            const used = bayUsed(tIdx);
            let excess = used - t.maxAllowed;
            if (excess <= 0) return;
            for (let j = bayRuns.length - 1; j >= 0 && excess > 0; j--) {
                if (bayRuns[j].t !== tIdx) continue;
                const take = Math.min(bayRuns[j].n, excess);
                bayRuns[j].n -= take;
                excess -= take;
                trimmedTotal += take;
            }
        });
        if (trimmedTotal <= 0) {
            toast('Ô hiện không có phần dư vượt ZMM07.', 'info');
            return;
        }
        mergeRuns();
        markDirty();
        renderBayEditor();
        toast(`Đã trừ ${fmt(trimmedTotal)} tờ dư về đúng trần ZMM07 — bấm Lưu ${activeBayId} để đồng bộ Sheet!`, 'success');
    }

    // ==================== XUẤT NHANH / CLEAR TỒN Ô ====================
    function openQuickClearSheet() {
        if (!activeBayId) return;
        if (isDirty) {
            toast(`Vui lòng bấm Lưu ${activeBayId} trước khi Xuất Nhanh để tránh mất dữ liệu đang đếm!`, 'warning');
            return;
        }
        const availTypes = bayTypes.map((t, i) => ({ t, i, used: bayUsed(i) })).filter(x => x.used > 0);
        if (availTypes.length === 0) {
            toast(`Ô ${activeBayId} đang trống — không có thép tồn để xuất nhanh.`, 'warning');
            return;
        }
        document.getElementById('yQuickClearTitle').textContent = `Xuất Nhanh / Clear Ô ${activeBayId}`;
        document.getElementById('yQuickClearBody').innerHTML = availTypes.map(({ t, i, used }) => `
            <div class="y-alloc-row">
                <div style="min-width:0;flex:1;">
                    <div class="y-mono" style="font-weight:800;font-size:0.82rem;color:#0f172a;">${escapeHtml(t.tpl.code)} · ${t.thick}mm</div>
                    <div style="font-size:0.71rem;color:#475569;">Lô: <b>${escapeHtml(t.tpl.batch || '-')}</b>${t.tpl.project ? ` · ${escapeHtml(t.tpl.project)}` : ''}</div>
                    <div style="font-size:0.71rem;color:#059669;font-weight:700;">Hiện có: <b>${fmt(used)} tờ</b></div>
                </div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepQuickClear(${i}, -1)">−</button>
                    <input type="number" id="yQcInp_${i}" class="y-step-inp y-qc-inp" inputmode="decimal" data-tidx="${i}" data-max="${used}" min="0" max="${used}" value="0" oninput="YardApp.recalcQuickClear()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepQuickClear(${i}, 1)">+</button>
                    <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 7px;background:#fee2e2;color:#b91c1c;border-color:#fca5a5;" onclick="YardApp.fillQuickClearRow(${i})">Hết (${used})</button>
                </div>
            </div>
        `).join('');

        recalcQuickClear();
        document.getElementById('yQuickClearBackdrop').classList.add('is-open');
        const sh = document.getElementById('yQuickClearSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
    }

    function closeQuickClearSheet() {
        document.getElementById('yQuickClearBackdrop').classList.remove('is-open');
        const sh = document.getElementById('yQuickClearSheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function stepQuickClear(tIdx, d) {
        const inp = document.getElementById(`yQcInp_${tIdx}`);
        if (!inp) return;
        const max = parseFloat(inp.getAttribute('data-max')) || 0;
        const next = Math.min(max, Math.max(0, roundQty((parseFloat(inp.value) || 0) + d, 3)));
        inp.value = next;
        recalcQuickClear();
    }

    function fillQuickClearRow(tIdx) {
        const inp = document.getElementById(`yQcInp_${tIdx}`);
        if (!inp) return;
        inp.value = inp.getAttribute('data-max') || '0';
        recalcQuickClear();
    }

    function fillQuickClearAll() {
        document.querySelectorAll('.y-qc-inp').forEach(inp => {
            inp.value = inp.getAttribute('data-max') || '0';
        });
        recalcQuickClear();
    }

    function recalcQuickClear() {
        let total = 0;
        document.querySelectorAll('.y-qc-inp').forEach(inp => {
            const max = parseFloat(inp.getAttribute('data-max')) || 0;
            let val = parseFloat(inp.value) || 0;
            if (val > max) { val = max; inp.value = max; }
            if (val < 0) { val = 0; inp.value = 0; }
            total += val;
        });
        total = roundQty(total, 3);
        const totEl = document.getElementById('yQuickClearTotal');
        if (totEl) totEl.textContent = `${fmt(total)} tờ`;
    }

    function confirmQuickClear() {
        if (!activeBayId) return;
        const items = [];
        let total = 0;
        document.querySelectorAll('.y-qc-inp').forEach(inp => {
            const tIdx = parseInt(inp.getAttribute('data-tidx'), 10);
            const max = parseFloat(inp.getAttribute('data-max')) || 0;
            const qty = Math.min(max, Math.max(0, roundQty(parseFloat(inp.value) || 0, 3)));
            const t = bayTypes[tIdx];
            if (t && qty > 0) {
                items.push({ tpl: { ...t.tpl }, qty });
                total = roundQty(total + qty, 3);
            }
        });
        if (items.length === 0 || total <= 0) {
            toast('Vui lòng chọn số lượng cần xuất/clear (hoặc bấm Hết / Clear Toàn Bộ Ô)!', 'warning');
            return;
        }
        pendingQuickClearPayload = { loc: activeBayId, items, total };
        closeQuickClearSheet();
        pendingPinSaveTarget = 'quickClear';
        if (isPinAuthenticated) { executeQuickClear(); return; }
        openPinModal();
    }

    async function executeQuickClear() {
        if (!pendingQuickClearPayload) return;
        const { loc, items, total } = pendingQuickClearPayload;
        const normLoc = normalizeLocKey(loc);

        // Deduct from TOP (end) of stack in rawActualInvData
        items.forEach(({ tpl, qty }) => {
            const targetKey = itemKey(tpl);
            let rem = qty;
            for (let i = rawActualInvData.length - 1; i >= 0 && rem > 0.0001; i--) {
                const row = rawActualInvData[i];
                if (normalizeLocKey(row.location) !== normLoc || itemKey(row) !== targetKey) continue;
                const curQ = parseFloat(row.qty) || 0;
                if (curQ <= 0) continue;
                const take = Math.min(curQ, rem);
                const nextQ = roundQty(curQ - take, 3);
                if (nextQ <= 0.0001) rawActualInvData.splice(i, 1);
                else row.qty = nextQ;
                rem = roundQty(rem - take, 3);
            }
        });

        const bayAllRows = rawActualInvData.filter(r => normalizeLocKey(r.location) === normLoc);
        try {
            const res = await SteelAPI.postAction('saveActualInvAction', {
                payload: { op: 'syncBay', syncLocs: [{ loc: normLoc, items: bayAllRows }] }
            });
            pendingQuickClearPayload = null;
            clearDraft('bays', normLoc);
            rebuildDataIndexes();
            await persistCache();
            openBay(normLoc, true);
            populateMapFilters();
            setTimeout(updateDiffBadgesOnly, 0);
            toast(res.mode === 'LIVE'
                ? `Đã xuất nhanh / clear ${fmt(total)} tờ khỏi Ô ${normLoc} lên Google Sheet!`
                : `Đã xuất nhanh / clear ${fmt(total)} tờ khỏi Ô ${normLoc} cục bộ!`, 'success');
        } catch (err) {
            toast('Xuất nhanh / Clear thất bại: ' + err.message, 'danger');
        }
    }

    // ==================== BOTTOM SHEET: TÌM THÉP ZMM07 & CHỌN LÔ 1 CHẠM (DROPDOWN) ====================
    function getPickerCandidates() {
        const onlyAvail = !!document.getElementById('yPickerOnlyAvail')?.checked;
        const out = [];
        const seen = new Set();
        masterItemsData.forEach((m, i) => {
            if (isStructuralSteelItem(m)) return;
            const fk = itemKey(m);
            if (seen.has(fk)) return;
            seen.add(fk);
            const st = getZmm07StockStatus(m, activeBayId);
            const maxBay = st.enforced ? Math.max(0, Math.floor(st.maxForBay + 1e-6)) : Infinity;
            if (onlyAvail && st.enforced && maxBay <= 0) return;
            out.push({
                m, idx: i, st, maxBay,
                thick: parsePlateThicknessMm(m.name),
                proj: String(m.project || '').trim(),
                code: String(m.code || '').trim(),
                name: String(m.name || '').trim(),
                gk: steelGroupKey(m)
            });
        });
        return out;
    }

    function populatePickerDropdowns(level = 'all') {
        const cands = getPickerCandidates();
        const projSel = document.getElementById('yPickerProjSel');
        const thickSel = document.getElementById('yPickerThickSel');
        const steelSel = document.getElementById('yPickerSteelSel');
        if (!projSel || !thickSel || !steelSel) return;

        if (level === 'all') {
            const prevP = projSel.value || '';
            const projs = Array.from(new Set(cands.map(c => c.proj).filter(Boolean))).sort();
            projSel.innerHTML = `<option value="">Dự án (Tất cả)</option>` +
                projs.map(p => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join('');
            projSel.value = (prevP && projs.includes(prevP)) ? prevP : '';
        }

        const selProj = projSel.value || '';
        const byProj = selProj ? cands.filter(c => c.proj === selProj) : cands;

        if (level === 'all' || level === 'thick') {
            const prevT = thickSel.value || '';
            const thicks = Array.from(new Set(byProj.map(c => c.thick))).sort((a, b) => a - b);
            thickSel.innerHTML = `<option value="">Độ dày (Tất cả)</option>` +
                thicks.map(th => `<option value="${th}">${th}mm</option>`).join('');
            thickSel.value = (prevT && thicks.map(String).includes(prevT)) ? prevT : '';
        }

        const selThick = thickSel.value ? parseFloat(thickSel.value) : null;
        const byThick = selThick !== null ? byProj.filter(c => c.thick === selThick) : byProj;

        const prevS = steelSel.value || '';
        const groupMap = new Map();
        byThick.forEach(c => {
            if (!groupMap.has(c.gk)) {
                groupMap.set(c.gk, { gk: c.gk, code: c.code, thick: c.thick, name: c.name, batches: 0 });
            }
            groupMap.get(c.gk).batches++;
        });
        const sortedGroups = Array.from(groupMap.values()).sort((a, b) => (a.thick - b.thick) || a.code.localeCompare(b.code));
        steelSel.innerHTML = `<option value="">Chọn Thép (${sortedGroups.length} loại khớp)</option>` +
            sortedGroups.map(g => {
                const shortN = g.name.length > 34 ? g.name.slice(0, 34) + '…' : g.name;
                return `<option value="${escapeHtml(g.gk)}">${escapeHtml(g.code)} · ${g.thick}mm · ${escapeHtml(shortN)} (${g.batches} lô)</option>`;
            }).join('');
        steelSel.value = (prevS && groupMap.has(prevS)) ? prevS : '';
    }

    function onPickerProjChange() {
        populatePickerDropdowns('thick');
        renderSteelPickerResults();
    }

    function onPickerThickChange() {
        populatePickerDropdowns('steel');
        renderSteelPickerResults();
    }

    function onPickerAvailChange() {
        populatePickerDropdowns('all');
        renderSteelPickerResults();
    }

    function openSteelPicker() {
        document.getElementById('yPickerBackdrop').classList.add('is-open');
        const sh = document.getElementById('yPickerSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
        populatePickerDropdowns('all');
        renderSteelPickerResults();
    }

    function closeSteelPicker() {
        document.getElementById('yPickerBackdrop').classList.remove('is-open');
        const sh = document.getElementById('yPickerSheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function renderSteelPickerResults() {
        const box = document.getElementById('yPickerResults');
        if (!box) return;

        const selProj = (document.getElementById('yPickerProjSel')?.value || '').trim();
        const selThickRaw = (document.getElementById('yPickerThickSel')?.value || '').trim();
        const selThick = selThickRaw ? parseFloat(selThickRaw) : null;
        const selSteelGk = (document.getElementById('yPickerSteelSel')?.value || '').trim();
        const onlyAvail = !!document.getElementById('yPickerOnlyAvail')?.checked;

        const groups = new Map();
        getPickerCandidates().forEach(c => {
            if (selProj && c.proj !== selProj) return;
            if (selThick !== null && c.thick !== selThick) return;
            if (selSteelGk && c.gk !== selSteelGk) return;

            if (!groups.has(c.gk)) {
                groups.set(c.gk, {
                    code: c.code,
                    name: c.name,
                    project: c.proj,
                    thick: c.thick,
                    entries: []
                });
            }
            groups.get(c.gk).entries.push({ m: c.m, idx: c.idx, st: c.st, maxBay: c.maxBay });
        });

        const arr = Array.from(groups.values());
        if (arr.length === 0) {
            box.innerHTML = `<div class="y-card text-center y-help-text">Không tìm thấy mã thép tấm nào khớp${onlyAvail ? ' (đang ẩn mã đã xếp hết tồn ZMM07)' : ''}.</div>`;
            return;
        }

        const existingKeys = new Set(bayTypes.map(t => itemKey(t.tpl)));
        const shown = arr.slice(0, 30);
        box.innerHTML = shown.map(g => `<div class="y-pick-card">
            <div class="y-pick-head">
                <span class="y-pick-code">${escapeHtml(g.code)}</span>
                <span class="y-pick-thick">${g.thick}mm</span>
                <span class="y-pick-name">${escapeHtml(g.name)}</span>
                ${g.project ? `<span class="y-proj-pill">${escapeHtml(g.project)}</span>` : ''}
            </div>
            <div class="y-pick-batches">
                ${g.entries.map(({ m, idx, st, maxBay }) => {
                    const b = String(m.batch || '-').trim() || '-';
                    const already = existingKeys.has(itemKey(m));
                    const isZero = st.enforced && maxBay <= 0;
                    const remTxt = st.enforced ? (isZero ? 'Còn 0 · Lệch ZMM' : `Còn ${maxBay}`) : 'Thêm';
                    return `<button type="button" class="y-batch-chip ${already ? 'is-added' : ''} ${isZero ? 'is-zero' : ''}" onclick="YardApp.pickMasterBatch(${idx})">
                        <i class="fa-solid ${already ? 'fa-check' : (isZero ? 'fa-triangle-exclamation' : 'fa-plus')}"></i>
                        <span>Lô ${escapeHtml(b)}</span>
                        <span class="y-batch-rem">${remTxt}</span>
                    </button>`;
                }).join('')}
            </div>
        </div>`).join('') + (arr.length > shown.length ? `<div class="text-center y-help-text">Còn ${arr.length - shown.length} loại khác — chọn thêm Dự án / Độ dày / Mã thép ở trên để thu gọn...</div>` : '');
    }

    function pickMasterBatch(idx) {
        const m = masterItemsData[idx];
        if (!m) return;
        const st = getZmm07StockStatus(m, activeBayId);
        const maxAllowed = st.enforced ? Math.max(0, Math.floor(st.maxForBay + 1e-6)) : Infinity;
        const isZeroZmm = st.enforced && (!st.found || maxAllowed <= 0);
        const k = itemKey(m);
        const existIdx = bayTypes.findIndex(t => itemKey(t.tpl) === k);
        if (existIdx === -1) {
            bayTypes.push({
                letter: String.fromCharCode(65 + (bayTypes.length % 26)),
                tpl: { code: m.code || '', name: m.name || '', batch: m.batch || '', project: m.project || '' },
                thick: parsePlateThicknessMm(m.name),
                zmmEnforced: st.enforced,
                zmmTotal: st.zmmTotal,
                otherBaysQty: st.allocatedOtherBays,
                maxAllowed,
                isBlock: false,
                blockQty: 0,
                color: TIER_COLORS[bayTypes.length % TIER_COLORS.length]
            });
            if (isZeroZmm) {
                toast(`⚠️ Cảnh báo: Mã ${m.code} (Lô ${m.batch || '-'}) đã hết tồn ZMM07 khả dụng — xếp thêm sẽ lệch ZMM07!`, 'warning');
            } else {
                toast(`Đã thêm ${m.code} · Lô ${m.batch || '-'} vào ô ${activeBayId}`, 'success');
            }
        } else {
            toast(`Mã ${m.code} · Lô ${m.batch || '-'} đã có sẵn trong ô ${activeBayId}`, 'info');
        }
        closeSteelPicker();
        renderBayEditor();
    }

    // ==================== TAB NHẬP THÉP (PHIẾU NHẬP KHO — LOGIC GIỐNG TIẾN ĐỘ CẤP) ====================
    function getAllYardBayIds() {
        const list = [];
        for (let i = 1; i <= 13; i++) list.push(`A1-${i}`);
        for (let i = 1; i <= 13; i++) list.push(`A2-${i}`);
        for (let i = 1; i <= 10; i++) list.push(`B1-${i}`);
        for (let i = 1; i <= 10; i++) list.push(`B2-${i}`);
        list.push('REMAIN');
        return list;
    }

    function getSavedCustomLocs() {
        try {
            const raw = localStorage.getItem(CUSTOM_LOCS_KEY);
            const arr = raw ? JSON.parse(raw) : [];
            return Array.isArray(arr) ? arr.map(normalizeLocKey).filter(Boolean) : [];
        } catch (_) {
            return [];
        }
    }

    function rememberCustomLoc(loc) {
        const norm = normalizeLocKey(loc || '');
        if (!norm) return false;
        const stdSet = new Set(getAllYardBayIds().map(normalizeLocKey));
        if (stdSet.has(norm)) return false;
        const cur = getSavedCustomLocs();
        if (cur.includes(norm)) return false;
        cur.push(norm);
        cur.sort();
        try { localStorage.setItem(CUSTOM_LOCS_KEY, JSON.stringify(cur)); } catch (_) {}
        return true;
    }

    function getOccupiedYardBayOptionsHtml(includeEmpty = false, placeholder = '-- Chọn ô bãi --') {
        const occMap = new Map();
        (rawActualInvData || []).forEach(r => {
            const loc = normalizeLocKey(r.location || '');
            const q = parseFloat(r.qty) || 0;
            if (!loc || q <= 0) return;
            occMap.set(loc, roundQty((occMap.get(loc) || 0) + q, 3));
        });

        const stdBays = getAllYardBayIds();
        const stdSet = new Set(stdBays.map(normalizeLocKey));
        const listed = new Set();
        const opts = [`<option value="">${escapeHtml(placeholder)}</option>`];

        stdBays.forEach(bId => {
            const norm = normalizeLocKey(bId);
            const occQty = occMap.get(norm) || 0;
            if (!includeEmpty && occQty <= 0) return;
            listed.add(norm);
            const bm = computeBayMetrics(getPlateItemsOfBay(bId));
            const label = occQty > 0
                ? `${bId} (${bm.totalPlates > 0 ? `${fmt(bm.totalPlates)} tờ · ${bm.heightM.toFixed(2)}m` : `${fmt(occQty)} tồn`})`
                : `${bId} (Trống)`;
            opts.push(`<option value="${escapeHtml(bId)}">${escapeHtml(label)}</option>`);
        });

        // Include any extra occupied locations not in standard 47 bays
        Array.from(occMap.keys()).filter(l => !stdSet.has(l)).sort().forEach(extraLoc => {
            listed.add(extraLoc);
            const occQty = occMap.get(extraLoc) || 0;
            opts.push(`<option value="${escapeHtml(extraLoc)}">${escapeHtml(extraLoc)} (${fmt(occQty)} tồn)</option>`);
        });

        // Include previously recorded custom locations
        getSavedCustomLocs().forEach(customLoc => {
            if (listed.has(customLoc)) return;
            listed.add(customLoc);
            opts.push(`<option value="${escapeHtml(customLoc)}">${escapeHtml(customLoc)} (Vị trí đã lưu)</option>`);
        });

        opts.push(`<option value="__CUSTOM__">✏️ Nhập vị trí mới (nhập tay)...</option>`);
        return opts.join('');
    }

    function buildAllocExtraRowHtml(mode, includeEmpty = false) {
        allocExtraRowSeq++;
        const id = `yAllocExtraQty_${allocExtraRowSeq}`;
        const ph = mode === 'import' ? '-- Chọn ô có thép xếp vào --' : '-- Chọn ô có thép xuất --';
        const opts = getOccupiedYardBayOptionsHtml(includeEmpty, ph);
        return `<div class="y-alloc-row y-alloc-extra-row" style="background:#eff6ff;border-color:#93c5fd;flex-wrap:wrap;">
            <select class="y-select y-select-sm y-alloc-extra-loc" style="flex:1;min-width:155px;" onchange="YardApp.onAllocExtraLocChange(this)">${opts}</select>
            <div class="y-stepper">
                <input type="number" id="${id}" class="y-step-inp y-alloc-extra-qty" inputmode="decimal" placeholder="SL" oninput="YardApp.recalcAllocSheet()">
                <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 7px;background:#fef3c7;color:#92400e;" onclick="YardApp.fillAllocRow('${id}', 0)">Đủ</button>
                <button type="button" class="y-step-btn y-extra-del-btn" title="Xóa dòng" onclick="YardApp.removeAllocExtraRow(this)"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <input type="text" class="y-input y-input-sm y-alloc-extra-custom" style="display:none;width:100%;margin-top:6px;" placeholder="Nhập tên vị trí mới (VD: BÃI PHỤ 1)...">
        </div>`;
    }

    function onAllocExtraLocChange(selEl) {
        const row = selEl ? selEl.closest('.y-alloc-extra-row') : null;
        const customInp = row ? row.querySelector('.y-alloc-extra-custom') : null;
        if (!customInp) return;
        if (selEl.value === '__CUSTOM__') {
            customInp.style.display = 'block';
            customInp.focus();
        } else {
            customInp.style.display = 'none';
            customInp.value = '';
        }
    }

    function addAllocExtraRow() {
        const box = document.getElementById('yAllocExtraRows');
        if (!box) return;
        const includeEmpty = activeAllocMode === 'import' && !!document.getElementById('yAllocShowEmptyBays')?.checked;
        box.insertAdjacentHTML('beforeend', buildAllocExtraRowHtml(activeAllocMode, includeEmpty));
        recalcAllocSheet();
    }

    function removeAllocExtraRow(btnEl) {
        const box = document.getElementById('yAllocExtraRows');
        const row = btnEl ? btnEl.closest('.y-alloc-extra-row') : null;
        if (!box || !row) return;
        const rows = box.querySelectorAll('.y-alloc-extra-row');
        if (rows.length <= 1) {
            const sel = row.querySelector('.y-alloc-extra-loc');
            const inp = row.querySelector('.y-alloc-extra-qty');
            const customInp = row.querySelector('.y-alloc-extra-custom');
            if (sel) sel.value = '';
            if (inp) inp.value = '';
            if (customInp) { customInp.value = ''; customInp.style.display = 'none'; }
        } else {
            row.remove();
        }
        recalcAllocSheet();
    }

    function refreshAllocExtraDropdowns() {
        const includeEmpty = activeAllocMode === 'import' && !!document.getElementById('yAllocShowEmptyBays')?.checked;
        const ph = activeAllocMode === 'import'
            ? (includeEmpty ? '-- Chọn ô bãi (cả ô trống) --' : '-- Chọn ô có thép xếp vào --')
            : '-- Chọn ô có thép xuất --';
        const optsHtml = getOccupiedYardBayOptionsHtml(includeEmpty, ph);
        document.querySelectorAll('#yAllocExtraRows .y-alloc-extra-loc').forEach(sel => {
            const prev = sel.value || '';
            sel.innerHTML = optsHtml;
            if (prev && Array.from(sel.options).some(o => o.value === prev)) sel.value = prev;
            else sel.value = '';
        });
    }

    function buildImportGroups() {
        const groups = {};
        (rawImportPlanData || []).forEach(r => {
            const docKey = (r.colL || '') + '|' + (r.colM || '');
            if (docKey === '|') return;
            if (!groups[docKey]) {
                groups[docKey] = {
                    key: docKey,
                    date: r.date || '-',
                    colL: r.colL || '(Trống)',
                    colM: r.colM || '(Trống)',
                    project: r.project || '',
                    count: 0, totalQty: 0, totalProgQty: 0,
                    hasOver: false, hasMissing: false, items: []
                };
            }
            const g = groups[docKey];
            g.count++;
            g.totalQty += (parseFloat(r.qty) || 0);
            g.totalProgQty += (parseFloat(r.progQty) || 0);
            g.items.push(r);
            const m = getProgressItemMetrics(r);
            if (m.isOver) g.hasOver = true;
            if (m.isMissing) g.hasMissing = true;
        });
        return groups;
    }

    function updateImportNavBadge() {
        const groups = buildImportGroups();
        let unfinished = 0;
        Object.values(groups).forEach(g => { if (g.hasMissing) unfinished++; });
        const badge = document.getElementById('yNavImportBadge');
        if (badge) {
            badge.textContent = unfinished;
            badge.style.display = unfinished > 0 ? 'inline-flex' : 'none';
        }
    }

    function setImportFilter(mode, btnEl) {
        importFilterMode = mode;
        importRenderLimit = 40;
        document.querySelectorAll('#yImportFilterPills .y-fpill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderImportList();
    }

    function setImportDateFilter(mode, btnEl) {
        importDateFilter = mode;
        importRenderLimit = 40;
        document.querySelectorAll('#yImportDatePills .y-dpill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderImportList();
    }

    function setImportProjectFilter(val) {
        importProjectFilter = val || '';
        importRenderLimit = 40;
        renderImportList();
    }

    function loadMoreImports() {
        importRenderLimit += 40;
        renderImportList();
    }

    function getDuplicateImportKeys() {
        const sigMap = new Map();
        (rawImportPlanData || []).forEach(r => {
            const sig = `${String(r.code || '').trim().toUpperCase()}|${String(r.spec || '').trim().toUpperCase()}|${String(r.date || '').trim()}|${roundQty(r.qty, 3)}`;
            if (!sigMap.has(sig)) sigMap.set(sig, new Set());
            sigMap.get(sig).add(r.uniqueKey);
        });
        const dupKeys = new Set();
        sigMap.forEach(set => {
            if (set.size > 1) set.forEach(k => dupKeys.add(k));
        });
        return dupKeys;
    }

    function onImportQuickPick(val) {
        const sel = document.getElementById('yImportQuickSelect');
        if (sel) sel.value = '';
        if (val) openImportDetail(val);
    }

    function getImportNoteOptions() {
        const presets = ['Nhập mới', 'Nhập bổ sung', 'Chuyển kho', 'Hàng dự án', 'Đã kiểm đếm đủ'];
        const set = new Set(presets);
        (rawImportPlanData || []).forEach(r => {
            const v = String(r.colP || '').trim();
            if (v) set.add(v);
        });
        return Array.from(set);
    }

    function renderImportList() {
        const listEl = document.getElementById('yImportList');
        const cntEl = document.getElementById('yImportCountLbl');
        const qSel = document.getElementById('yImportQuickSelect');
        if (!listEl) return;

        const groups = Object.values(buildImportGroups()).filter(g => {
            const isMovedToOver = g.hasOver && !g.hasMissing;
            if (importFilterMode === 'OVER' && !g.hasOver) return false;
            if (importFilterMode === 'UNFINISHED' && !g.hasMissing) return false;
            if (importFilterMode === 'COMPLETED' && (g.hasMissing || isMovedToOver)) return false;
            if (!matchesDateFilter(g.date, importDateFilter)) return false;
            if (importProjectFilter && (g.project || '').trim() !== importProjectFilter) return false;
            return true;
        });

        if (qSel) {
            qSel.innerHTML = `<option value="">-- Chọn nhanh phiếu nhập (${groups.length} phiếu) --</option>` +
                groups.slice(0, 120).map(g => `<option value="${escapeHtml(g.key)}">PN: ${escapeHtml(g.colL)} · Lệnh ${escapeHtml(g.colM)}${g.project ? ' · ' + escapeHtml(g.project) : ''}</option>`).join('');
        }

        if (cntEl) cntEl.textContent = `Hiển thị ${groups.length} phiếu nhập thép`;
        if (groups.length === 0) {
            listEl.innerHTML = `<div class="y-card text-center y-help-text" style="padding:24px 12px;">Không có phiếu nhập thép nào khớp điều kiện.</div>`;
            return;
        }
        listEl.innerHTML = groups.slice(0, importRenderLimit).map(g => {
            const isDone = !g.hasMissing;
            const pct = g.totalQty > 0 ? Math.min(100, Math.round((g.totalProgQty / g.totalQty) * 100)) : (isDone ? 100 : 0);
            let cls = '';
            let badge = `<span class="y-status-badge pending">Đang nhập · ${pct}%</span>`;
            if (g.hasOver) { cls = 'is-over'; badge = `<span class="y-status-badge over">Nhập Dư</span>`; }
            else if (isDone) { cls = 'is-done'; badge = `<span class="y-status-badge done">Hoàn thành</span>`; }
            return `<div class="y-ticket-card ${cls}" style="border-left-color:${g.hasOver ? '#dc2626' : (isDone ? '#059669' : '#0284c7')};" onclick="YardApp.openImportDetail('${escapeJsStr(g.key)}')">
                <div class="y-tc-top">
                    <div>
                        <div class="y-tc-phieu y-mono"><i class="fa-solid fa-truck-ramp-box" style="color:#0284c7;"></i> P: ${escapeHtml(g.colL)}</div>
                        <div class="y-tc-sub">Lệnh / Ref: <b>${escapeHtml(g.colM)}</b> · ${escapeHtml(g.date)}</div>
                    </div>
                    ${badge}
                </div>
                <div class="y-tc-proj"><i class="fa-regular fa-building"></i> ${escapeHtml(g.project || 'Chưa rõ dự án')}</div>
                <div class="y-prog-bar"><i style="width:${pct}%; background:linear-gradient(90deg,#0284c7,#0ea5e9);"></i></div>
                <div class="y-tc-foot">
                    <span>${g.count} Mã VT · Đã nhập ${fmt(g.totalProgQty)} / ${fmt(g.totalQty)}</span>
                    <span style="color:#0284c7;">Xếp vào bãi <i class="fa-solid fa-chevron-right"></i></span>
                </div>
            </div>`;
        }).join('') + (groups.length > importRenderLimit
            ? `<button type="button" class="y-btn-ghost w-100 mt-1" onclick="YardApp.loadMoreImports()">Xem thêm (${groups.length - importRenderLimit} phiếu nữa)...</button>`
            : '');
    }

    function openImportDetail(groupKey) {
        activeImportKey = groupKey;
        importDrafts.clear();
        const itemSel = document.getElementById('yImportItemSelect');
        if (itemSel) itemSel.value = '';
        switchTab('importDetail');
        renderDraftBanner('yImportDraftBanner', 'imports', groupKey);
        renderImportDetail(groupKey);
    }

    function closeImportDetail() {
        switchTab('import');
    }

    function renderImportDetail(groupKey) {
        const g = buildImportGroups()[groupKey];
        if (!g) { closeImportDetail(); return; }

        document.getElementById('yImportTitlePill').textContent = `PN: ${g.colL}`;
        document.getElementById('yImportHero').innerHTML = `<div style="font-size:0.84rem;font-weight:800;color:var(--y-text);margin-bottom:4px;">Lệnh / Ref: <span class="y-mono" style="color:#0284c7;">${escapeHtml(g.colM)}</span> · ${escapeHtml(g.date)}</div>
            <div style="font-size:0.78rem;font-weight:700;color:var(--y-sky);">${escapeHtml(g.project || 'Chưa rõ dự án')}</div>
            <div style="font-size:0.74rem;color:var(--y-muted);margin-top:4px;">${g.count} Mã VT · Tổng đã nhập bãi: <b class="y-mono">${fmt(g.totalProgQty)} / ${fmt(g.totalQty)}</b></div>`;

        const itemSel = document.getElementById('yImportItemSelect');
        const prevItemVal = itemSel ? itemSel.value : '';
        if (itemSel) {
            itemSel.innerHTML = `<option value="">Tất cả mã trong phiếu (${g.items.length} mã)</option>` +
                g.items.map(it => {
                    const shortN = (it.name || '').length > 28 ? it.name.slice(0, 28) + '…' : (it.name || '');
                    return `<option value="${escapeHtml(it.uniqueKey)}">${escapeHtml(it.code)} · ${escapeHtml(shortN)}</option>`;
                }).join('');
            itemSel.value = (prevItemVal && g.items.some(it => it.uniqueKey === prevItemVal)) ? prevItemVal : '';
        }
        const selItemKey = itemSel ? itemSel.value : '';
        const items = selItemKey ? g.items.filter(it => it.uniqueKey === selItemKey) : g.items;

        const container = document.getElementById('yImportItems');
        if (!container) return;
        const dupKeys = getDuplicateImportKeys();
        const noteOpts = getImportNoteOptions();
        container.innerHTML = items.map((it, idx) => {
            const draft = importDrafts.get(it.uniqueKey);
            const curProg = draft ? draft.progQty : (parseFloat(it.progQty) || 0);
            const curColO = draft ? draft.colO : (it.colO || '');
            const curColP = draft ? draft.colP : (it.colP || '');
            const m = getProgressItemMetrics({ ...it, progQty: curProg });
            const rem = roundQty(Math.max(0, m.maxInputQty - curProg), 3);
            let badge = `<span class="y-status-badge pending">Chưa nhập ${fmt(rem)}</span>`;
            if (m.isOver) badge = `<span class="y-status-badge over">Nhập Dư +${fmt(m.overQty)}</span>`;
            else if (!m.isMissing && m.maxInputQty > 0) badge = `<span class="y-status-badge done">Đã nhập đủ</span>`;

            const isDup = dupKeys.has(it.uniqueKey);
            const isAlreadyFull = m.maxInputQty > 0 && curProg >= m.maxInputQty - 0.001;
            const bayTotal = getCodeActualTotal(it.code);
            const zmmTotal = getCodeZmmTotal(it.code, it.spec || '');
            const warnChips = [];
            if (isDup && isAlreadyFull) warnChips.push(`<span class="y-warn-chip amber"><i class="fa-solid fa-copy"></i> Trùng phiếu / Đã nhập đủ</span>`);
            else if (isDup) warnChips.push(`<span class="y-warn-chip amber"><i class="fa-solid fa-copy"></i> Trùng phiếu nhập</span>`);

            const isCustomNote = !!(curColP && !noteOpts.includes(curColP));
            const noteSelHtml = `<option value="">-- Ghi chú nhập kho (Cột P) --</option>` +
                noteOpts.map(opt => `<option value="${escapeHtml(opt)}" ${curColP === opt ? 'selected' : ''}>${escapeHtml(opt)}</option>`).join('') +
                `<option value="__OTHER__" ${isCustomNote ? 'selected' : ''}>✏️ Khác (nhập tay)...</option>`;

            return `<div class="y-titem-card ${draft ? 'is-dirty' : ''}">
                <div class="y-titem-top">
                    <span class="y-code-tag">${escapeHtml(it.code)}</span>
                    ${badge}
                </div>
                <div class="y-titem-name">${escapeHtml(it.name)}</div>
                <div class="y-titem-spec">Lô / Quy cách: <b>${escapeHtml(it.spec || '-')}</b> · ĐVT: <b>${escapeHtml(m.inputUnit)}</b></div>
                ${warnChips.length ? `<div class="y-card-warns">${warnChips.join('')}</div>` : ''}
                <div class="y-mb51-strip" style="margin-top:0;margin-bottom:8px;">
                    <span>Tồn bãi: <b>${fmt(bayTotal)}</b> · ZMM07: <b>${fmt(zmmTotal)}</b></span>
                    <button type="button" class="y-mb51-btn" onclick="YardApp.openMb51History('${escapeJsStr(it.code)}', '${escapeJsStr(it.spec || '')}', '${escapeJsStr(it.name || '')}')">
                        <i class="fa-solid fa-clock-rotate-left"></i> MB51
                    </button>
                </div>
                <div class="y-titem-metrics">
                    <div><small>SL Phiếu Nhập</small><strong>${fmt(m.maxInputQty)}</strong></div>
                    <div><small>Đã Xếp Bãi</small><strong class="text-emerald">${fmt(curProg)}</strong></div>
                    <div><small>Còn Chưa Xếp</small><strong style="color:#0284c7;">${fmt(rem)}</strong></div>
                </div>
                <div style="margin-bottom:8px;">
                    <select class="y-select y-select-sm" onchange="YardApp.onImportNoteSelect('${escapeJsStr(it.uniqueKey)}', this.value, ${idx})">${noteSelHtml}</select>
                    <div id="yImpNoteOtherWrap_${idx}" class="y-other-inp-wrap" style="display:${isCustomNote ? 'block' : 'none'};">
                        <input type="text" id="yImpNoteOther_${idx}" class="y-input y-input-sm" value="${escapeHtml(isCustomNote ? curColP : '')}" placeholder="Nhập ghi chú khác..." onchange="YardApp.onImportNoteChange('${escapeJsStr(it.uniqueKey)}', this.value)">
                    </div>
                </div>
                <button type="button" class="y-loc-btn ${curColO ? 'has-loc' : ''}" onclick="YardApp.openImportAllocSheet('${escapeJsStr(it.uniqueKey)}')">
                    <span><i class="fa-solid fa-warehouse"></i> Chọn Ô Bãi Xếp Vào</span>
                    <span class="y-loc-val">${escapeHtml(curColO || 'Chưa chọn ô')}</span>
                </button>
            </div>`;
        }).join('');
        updateStickySaveBar();
    }

    function filterImportItems() {
        if (activeImportKey) renderImportDetail(activeImportKey);
    }

    function onImportNoteSelect(uniqueKey, val, idx) {
        const wrap = document.getElementById(`yImpNoteOtherWrap_${idx}`);
        const inp = document.getElementById(`yImpNoteOther_${idx}`);
        if (val === '__OTHER__') {
            if (wrap) wrap.style.display = 'block';
            if (inp) inp.focus();
            return;
        }
        if (wrap) wrap.style.display = 'none';
        onImportNoteChange(uniqueKey, val);
    }

    function onImportNoteChange(uniqueKey, val) {
        const it = rawImportPlanData.find(r => r.uniqueKey === uniqueKey);
        if (!it) return;
        const prev = importDrafts.get(uniqueKey) || { progQty: parseFloat(it.progQty) || 0, colO: it.colO || '', colP: it.colP || '', additions: [] };
        prev.colP = String(val || '').trim();
        importDrafts.set(uniqueKey, prev);
        if (activeImportKey) scheduleDraftSave('imports', activeImportKey, { entries: Array.from(importDrafts.entries()) });
        updateStickySaveBar();
    }

    function openImportAllocSheet(uniqueKey) {
        const it = rawImportPlanData.find(r => r.uniqueKey === uniqueKey);
        if (!it) return;
        activeAllocMode = 'import';
        activeAllocKey = uniqueKey;
        const draft = importDrafts.get(uniqueKey);
        const curColO = draft ? draft.colO : (it.colO || '');
        const m = getProgressItemMetrics(it);
        activeAllocMaxQty = Math.max(0, roundQty(m.maxInputQty, 3));

        const allocMap = parseSavedAllocMap(curColO);
        const origAllocSum = roundQty(Object.values(allocMap).reduce((s, v) => s + v, 0), 3);
        const zmmTotal = getCodeZmmTotal(it.code, it.spec || '');
        const allocatedAll = getCodeActualTotal(it.code);
        const isDup = getDuplicateImportKeys().has(it.uniqueKey);
        const alreadyFull = activeAllocMaxQty > 0 && (parseFloat(it.progQty) || 0) >= activeAllocMaxQty - 0.001;
        activeAllocMeta = {
            mode: 'import',
            zmmEnforced: rawInvData.length > 0,
            zmmTotal,
            allocatedAll,
            origAllocSum,
            isDup,
            alreadyFull
        };

        document.getElementById('yAllocEyebrow').textContent = 'NHẬP KHO & CỘNG VÀO TỒN THỰC TẾ';
        document.getElementById('yAllocTitle').textContent = `${it.code} · ${it.name}`;
        document.getElementById('yAllocReqQty').textContent = fmt(activeAllocMaxQty);
        document.getElementById('yAllocSelectedLbl').textContent = 'Tổng nhập đã chọn';
        document.getElementById('yAllocConfirmBtn').innerHTML = '<i class="fa-solid fa-check"></i> Xác Nhận Nhập &amp; Cộng Bãi';

        const ctxEl = document.getElementById('yAllocContextStrip');
        if (ctxEl) {
            ctxEl.style.display = 'flex';
            ctxEl.innerHTML = `<span>SL MB51: <b>${fmt(activeAllocMaxQty)}</b></span><span>Tồn ZMM07: <b>${fmt(zmmTotal)}</b></span><span>Đã xếp bãi: <b>${fmt(allocatedAll)}</b></span>`;
        }

        // Gợi ý các ô đã nhập trước đó + các ô đang có sẵn mã thép này
        const stockRows = getGroupedActualStockForCode(it.code);
        const shown = new Set();
        let bodyHtml = '';

        Object.keys(allocMap).forEach((loc, idx) => {
            shown.add(loc);
            const bayItems = getPlateItemsOfBay(loc);
            const bm = computeBayMetrics(bayItems);
            bodyHtml += `<div class="y-alloc-row" style="background:#ecfdf5;border-color:#6ee7b7;">
                <div style="min-width:0;flex:1;">
                    <div class="y-mono" style="font-weight:800;font-size:0.86rem;color:#065f46;"><i class="fa-solid fa-location-dot text-emerald"></i> ${escapeHtml(loc)}</div>
                    <div style="font-size:0.71rem;color:#047857;">Hiện có: <b>${fmt(bm.totalPlates)} tờ</b> · Cao: <b>${bm.heightM.toFixed(2)}m</b></div>
                </div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yImpOld_${idx}', -1)">−</button>
                    <input type="number" id="yImpOld_${idx}" class="y-step-inp y-alloc-inp" inputmode="decimal" data-loc="${escapeHtml(loc)}" value="${allocMap[loc]}" oninput="YardApp.recalcAllocSheet()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yImpOld_${idx}', 1)">+</button>
                    <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 7px;background:#fef3c7;color:#92400e;" onclick="YardApp.fillAllocRow('yImpOld_${idx}', 0)">Đủ</button>
                </div>
            </div>`;
        });

        stockRows.forEach((s, idx) => {
            const loc = s.location;
            if (shown.has(loc)) return;
            shown.add(loc);
            const bm = computeBayMetrics(getPlateItemsOfBay(loc));
            bodyHtml += `<div class="y-alloc-row">
                <div style="min-width:0;flex:1;">
                    <div class="y-mono" style="font-weight:800;font-size:0.86rem;color:#0f172a;"><i class="fa-solid fa-star text-amber"></i> ${escapeHtml(loc)} <small style="color:#0284c7;">(đang có mã này)</small></div>
                    <div style="font-size:0.71rem;color:#475569;">Đang chứa: <b>${fmt(s.qty)} tờ</b> · Cao ô: <b>${bm.heightM.toFixed(2)}m</b></div>
                </div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yImpSug_${idx}', -1)">−</button>
                    <input type="number" id="yImpSug_${idx}" class="y-step-inp y-alloc-inp" inputmode="decimal" data-loc="${escapeHtml(loc)}" value="0" oninput="YardApp.recalcAllocSheet()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yImpSug_${idx}', 1)">+</button>
                    <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 7px;background:#fef3c7;color:#92400e;" onclick="YardApp.fillAllocRow('yImpSug_${idx}', 0)">Đủ</button>
                </div>
            </div>`;
        });

        // Multi-row dropdown chọn nhanh nhiều ô bãi (mặc định chỉ hiện các ô đang có thép)
        bodyHtml += `<div id="yAllocExtraRows">${buildAllocExtraRowHtml('import', false)}</div>
        <div class="y-alloc-extra-bar">
            <button type="button" class="y-add-loc-btn" onclick="YardApp.addAllocExtraRow()">
                <i class="fa-solid fa-plus"></i> Thêm vị trí
            </button>
            <label class="y-check-row" style="font-size:0.73rem;">
                <input type="checkbox" id="yAllocShowEmptyBays" onchange="YardApp.refreshAllocExtraDropdowns()">
                <span>Hiện cả ô trống</span>
            </label>
        </div>`;

        document.getElementById('yAllocBody').innerHTML = bodyHtml;
        recalcAllocSheet();

        document.getElementById('yAllocBackdrop').classList.add('is-open');
        const sh = document.getElementById('yAllocSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
    }

    function requestSaveImport() {
        if (importDrafts.size === 0) return;
        pendingPinSaveTarget = 'import';
        if (isPinAuthenticated) { executeSaveImport(); return; }
        openPinModal();
    }

    async function executeSaveImport() {
        const btn = document.getElementById('btnSaveBay');
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang lưu...';

        const updates = [];
        const allAdditions = [];
        importDrafts.forEach((draft, uKey) => {
            const it = rawImportPlanData.find(r => r.uniqueKey === uKey);
            if (!it) return;
            updates.push({
                uniqueKey: uKey, colL: it.colL, colM: it.colM, code: it.code, spec: it.spec, name: it.name, project: it.project,
                progQty: draft.progQty, colO: draft.colO, colP: draft.colP
            });
            if (draft.additions && draft.additions.length > 0) allAdditions.push(...draft.additions);
        });

        try {
            // Code.gs saveImportPlanToSheet tự động lưu vào TienDoNhap_DB VÀ cộng thẳng vào sheet "tồn kho thực tế"!
            const res = await SteelAPI.postAction('saveImportPlan', { updates });
            updates.forEach(u => {
                const it = rawImportPlanData.find(r => r.uniqueKey === u.uniqueKey);
                if (it) { it.progQty = u.progQty; it.colO = u.colO; it.colP = u.colP; }
            });

            // Cập nhật cục bộ rawActualInvData để Sơ Đồ Bãi 2D phản ánh ngay lập tức
            allAdditions.forEach(a => {
                const delta = parseFloat(a.delta) || 0;
                if (delta === 0 || !a.loc || !a.code) return;
                const normLoc = normalizeLocKey(a.loc);
                const tc = String(a.code).trim().toUpperCase();
                const idx = rawActualInvData.findIndex(r => normalizeLocKey(r.location) === normLoc && String(r.code || '').trim().toUpperCase() === tc);
                if (idx !== -1) {
                    const nextQ = roundQty((parseFloat(rawActualInvData[idx].qty) || 0) + delta, 3);
                    if (nextQ <= 0.0001) rawActualInvData.splice(idx, 1);
                    else rawActualInvData[idx].qty = nextQ;
                } else if (delta > 0) {
                    rawActualInvData.push({
                        location: normLoc, code: a.code, name: a.name || '', project: a.project || '', batch: a.batch || '', qty: roundQty(delta, 3)
                    });
                }
            });

            importDrafts.clear();
            if (activeImportKey) clearDraft('imports', activeImportKey);
            rebuildDataIndexes();
            await persistCache();
            updateImportNavBadge();
            populateMapFilters();
            renderImportDetail(activeImportKey);
            setTimeout(updateDiffBadgesOnly, 0);
            toast(res.mode === 'LIVE' ? 'Đã lưu Phiếu Nhập & cộng vào Tồn Thực Tế trên Google Sheet!' : 'Đã lưu nhập thép cục bộ!', 'success');
        } catch (err) {
            toast('Lưu nhập thép thất bại: ' + err.message, 'danger');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    }

    // ==================== TAB 2: TIẾN ĐỘ CẤP THÉP & TRỪ TỒN THỰC TẾ ====================
    function buildProgressGroups() {
        const groups = {};
        (rawProgressData || []).forEach(r => {
            const docKey = (r.colL || '') + '|' + (r.colM || '');
            if (docKey === '|') return;
            if (!groups[docKey]) {
                groups[docKey] = {
                    key: docKey,
                    date: r.date || '-',
                    colL: r.colL || '(Trống)',
                    colM: r.colM || '(Trống)',
                    project: r.project || '',
                    count: 0, totalQty: 0, totalProgQty: 0,
                    hasOver: false, hasMissing: false, items: []
                };
            }
            const g = groups[docKey];
            g.count++;
            g.totalQty += (parseFloat(r.qty) || 0);
            g.totalProgQty += (parseFloat(r.progQty) || 0);
            g.items.push(r);
            const m = getProgressItemMetrics(r);
            if (m.isOver) g.hasOver = true;
            if (m.isMissing) g.hasMissing = true;
        });
        return groups;
    }

    function updateProgressNavBadge() {
        const groups = buildProgressGroups();
        let unfinished = 0;
        Object.values(groups).forEach(g => { if (g.hasMissing) unfinished++; });
        const badge = document.getElementById('yNavProgBadge');
        if (badge) {
            badge.textContent = unfinished;
            badge.style.display = unfinished > 0 ? 'inline-flex' : 'none';
        }
    }

    function setTicketFilter(mode, btnEl) {
        ticketFilterMode = mode;
        ticketRenderLimit = 40;
        document.querySelectorAll('#yTicketFilterPills .y-fpill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderTicketList();
    }

    function setTicketDateFilter(mode, btnEl) {
        ticketDateFilter = mode;
        ticketRenderLimit = 40;
        document.querySelectorAll('#yTicketDatePills .y-dpill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderTicketList();
    }

    function setTicketProjectFilter(val) {
        ticketProjectFilter = val || '';
        ticketRenderLimit = 40;
        renderTicketList();
    }

    function loadMoreTickets() {
        ticketRenderLimit += 40;
        renderTicketList();
    }

    function onTicketQuickPick(val) {
        const sel = document.getElementById('yTicketQuickSelect');
        if (sel) sel.value = '';
        if (val) openTicketDetail(val);
    }

    function getTicketColOOptions() {
        const presets = ['Xưởng 1', 'Xưởng 2', 'Xưởng 3', 'Bãi Lắp', 'Cắt CNC', 'Gia công', 'Kho Chung'];
        const set = new Set(presets);
        (rawProgressData || []).forEach(r => {
            const v = String(r.colO || '').trim();
            if (v) set.add(v);
        });
        return Array.from(set);
    }

    function renderTicketList() {
        const listEl = document.getElementById('yTicketList');
        const cntEl = document.getElementById('yTicketCountLbl');
        const qSel = document.getElementById('yTicketQuickSelect');
        if (!listEl) return;

        const groups = Object.values(buildProgressGroups()).filter(g => {
            const isMovedToOver = g.hasOver && !g.hasMissing;
            if (ticketFilterMode === 'OVER' && !g.hasOver) return false;
            if (ticketFilterMode === 'UNFINISHED' && !g.hasMissing) return false;
            if (ticketFilterMode === 'COMPLETED' && (g.hasMissing || isMovedToOver)) return false;
            if (!matchesDateFilter(g.date, ticketDateFilter)) return false;
            if (ticketProjectFilter && (g.project || '').trim() !== ticketProjectFilter) return false;
            return true;
        });

        if (qSel) {
            qSel.innerHTML = `<option value="">-- Chọn nhanh phiếu cấp (${groups.length} phiếu) --</option>` +
                groups.slice(0, 120).map(g => `<option value="${escapeHtml(g.key)}">P: ${escapeHtml(g.colL)} · Lệnh ${escapeHtml(g.colM)}${g.project ? ' · ' + escapeHtml(g.project) : ''}</option>`).join('');
        }

        if (cntEl) cntEl.textContent = `Hiển thị ${groups.length} phiếu cấp thép`;
        if (groups.length === 0) {
            listEl.innerHTML = `<div class="y-card text-center y-help-text" style="padding:24px 12px;">Không có phiếu cấp thép nào khớp điều kiện.</div>`;
            return;
        }
        listEl.innerHTML = groups.slice(0, ticketRenderLimit).map(g => {
            const isDone = !g.hasMissing;
            const pct = g.totalQty > 0 ? Math.min(100, Math.round((g.totalProgQty / g.totalQty) * 100)) : (isDone ? 100 : 0);
            let cls = '';
            let badge = `<span class="y-status-badge pending">Đang cấp · ${pct}%</span>`;
            if (g.hasOver) { cls = 'is-over'; badge = `<span class="y-status-badge over">Cấp Dư</span>`; }
            else if (isDone) { cls = 'is-done'; badge = `<span class="y-status-badge done">Hoàn thành</span>`; }
            return `<div class="y-ticket-card ${cls}" onclick="YardApp.openTicketDetail('${escapeJsStr(g.key)}')">
                <div class="y-tc-top">
                    <div>
                        <div class="y-tc-phieu y-mono"><i class="fa-solid fa-file-lines text-brand"></i> P: ${escapeHtml(g.colL)}</div>
                        <div class="y-tc-sub">Lệnh: <b>${escapeHtml(g.colM)}</b> · ${escapeHtml(g.date)}</div>
                    </div>
                    ${badge}
                </div>
                <div class="y-tc-proj"><i class="fa-regular fa-building"></i> ${escapeHtml(g.project || 'Chưa rõ dự án')}</div>
                <div class="y-prog-bar"><i style="width:${pct}%;"></i></div>
                <div class="y-tc-foot">
                    <span>${g.count} Mã VT · Đã cấp ${fmt(g.totalProgQty)} / ${fmt(g.totalQty)}</span>
                    <span class="text-brand">Xuất thép <i class="fa-solid fa-chevron-right"></i></span>
                </div>
            </div>`;
        }).join('') + (groups.length > ticketRenderLimit
            ? `<button type="button" class="y-btn-ghost w-100 mt-1" onclick="YardApp.loadMoreTickets()">Xem thêm (${groups.length - ticketRenderLimit} phiếu nữa)...</button>`
            : '');
    }

    function openTicketDetail(groupKey) {
        activeTicketKey = groupKey;
        ticketDrafts.clear();
        const itemSel = document.getElementById('yTicketItemSelect');
        if (itemSel) itemSel.value = '';
        switchTab('ticket');
        renderDraftBanner('yTicketDraftBanner', 'tickets', groupKey);
        renderTicketDetail(groupKey);
    }

    function closeTicketDetail() {
        switchTab('progress');
    }

    function getGroupedActualStockForCode(code) {
        const tc = String(code || '').trim().toUpperCase();
        const cRec = idxActualByCode.get(tc);
        return cRec ? cRec.groupedRows : [];
    }

    function renderTicketDetail(groupKey) {
        const g = buildProgressGroups()[groupKey];
        if (!g) { closeTicketDetail(); return; }

        document.getElementById('yTicketTitlePill').textContent = `P: ${g.colL}`;
        document.getElementById('yTicketHero').innerHTML = `<div style="font-size:0.84rem;font-weight:800;color:var(--y-text);margin-bottom:4px;">Lệnh: <span class="y-mono text-brand">${escapeHtml(g.colM)}</span> · ${escapeHtml(g.date)}</div>
            <div style="font-size:0.78rem;font-weight:700;color:var(--y-sky);">${escapeHtml(g.project || 'Chưa rõ dự án')}</div>
            <div style="font-size:0.74rem;color:var(--y-muted);margin-top:4px;">${g.count} Mã VT · Tổng đã cấp: <b class="y-mono">${fmt(g.totalProgQty)} / ${fmt(g.totalQty)}</b></div>`;

        const itemSel = document.getElementById('yTicketItemSelect');
        const prevItemVal = itemSel ? itemSel.value : '';
        if (itemSel) {
            itemSel.innerHTML = `<option value="">Tất cả mã trong phiếu (${g.items.length} mã)</option>` +
                g.items.map(it => {
                    const shortN = (it.name || '').length > 28 ? it.name.slice(0, 28) + '…' : (it.name || '');
                    return `<option value="${escapeHtml(it.uniqueKey)}">${escapeHtml(it.code)} · ${escapeHtml(shortN)}</option>`;
                }).join('');
            itemSel.value = (prevItemVal && g.items.some(it => it.uniqueKey === prevItemVal)) ? prevItemVal : '';
        }
        const selItemKey = itemSel ? itemSel.value : '';
        const items = selItemKey ? g.items.filter(it => it.uniqueKey === selItemKey) : g.items;

        const container = document.getElementById('yTicketItems');
        if (!container) return;
        const colOOpts = getTicketColOOptions();
        container.innerHTML = items.map((it, idx) => {
            const draft = ticketDrafts.get(it.uniqueKey);
            const curProg = draft ? draft.progQty : (parseFloat(it.progQty) || 0);
            const curColO = draft ? draft.colO : (it.colO || '');
            const curColP = draft ? draft.colP : (it.colP || '');
            const m = getProgressItemMetrics({ ...it, progQty: curProg });
            const rem = roundQty(Math.max(0, m.maxInputQty - curProg), 3);
            let badge = `<span class="y-status-badge pending">Còn ${fmt(rem)}</span>`;
            if (m.isOver) badge = `<span class="y-status-badge over">Cấp Dư +${fmt(m.overQty)}</span>`;
            else if (!m.isMissing && m.maxInputQty > 0) badge = `<span class="y-status-badge done">Đủ</span>`;

            const stockBays = getGroupedActualStockForCode(it.code);
            const totalBayStock = roundQty(stockBays.reduce((s, r) => s + r.qty, 0), 3);
            const zmmTotal = getCodeZmmTotal(it.code, it.spec || '');
            const bayCountBadge = stockBays.length > 0 ? ` (${stockBays.length} ô có hàng)` : '';
            const warnChips = [];
            if (rem > 0.001 && rem > totalBayStock + 0.001) {
                warnChips.push(`<span class="y-warn-chip red"><i class="fa-solid fa-triangle-exclamation"></i> Thiếu tồn bãi (${fmt(totalBayStock)}/${fmt(rem)})</span>`);
            }
            if (rawInvData.length > 0 && rem > 0.001 && zmmTotal < rem - 0.001) {
                warnChips.push(`<span class="y-warn-chip amber"><i class="fa-solid fa-circle-info"></i> ZMM07 thấp hơn SL cần xuất</span>`);
            }

            const isCustomColO = !!(curColO && !colOOpts.includes(curColO));
            const colOSelHtml = `<option value="">-- Vị trí xưởng nhận (Cột O) --</option>` +
                colOOpts.map(opt => `<option value="${escapeHtml(opt)}" ${curColO === opt ? 'selected' : ''}>${escapeHtml(opt)}</option>`).join('') +
                `<option value="__OTHER__" ${isCustomColO ? 'selected' : ''}>✏️ Khác (nhập tay)...</option>`;

            return `<div class="y-titem-card ${draft ? 'is-dirty' : ''}">
                <div class="y-titem-top">
                    <span class="y-code-tag">${escapeHtml(it.code)}</span>
                    ${badge}
                </div>
                <div class="y-titem-name">${escapeHtml(it.name)}</div>
                <div class="y-titem-spec">Quy cách: <b>${escapeHtml(it.spec || '-')}</b> · ĐVT: <b>${escapeHtml(m.inputUnit)}</b></div>
                ${warnChips.length ? `<div class="y-card-warns">${warnChips.join('')}</div>` : ''}
                <div class="y-mb51-strip" style="margin-top:0;margin-bottom:8px;">
                    <span>Tồn bãi: <b>${fmt(totalBayStock)}</b> · ZMM07: <b>${fmt(zmmTotal)}</b></span>
                    <button type="button" class="y-mb51-btn" onclick="YardApp.openMb51History('${escapeJsStr(it.code)}', '${escapeJsStr(it.spec || '')}', '${escapeJsStr(it.name || '')}')">
                        <i class="fa-solid fa-clock-rotate-left"></i> MB51
                    </button>
                </div>
                <div class="y-titem-metrics">
                    <div><small>Yêu cầu</small><strong>${fmt(m.maxInputQty)}</strong></div>
                    <div><small>Đã cấp</small><strong class="text-emerald">${fmt(curProg)}</strong></div>
                    <div><small>Còn lại</small><strong class="text-brand">${fmt(rem)}</strong></div>
                </div>
                <div style="margin-bottom:8px;">
                    <select class="y-select y-select-sm" onchange="YardApp.onTicketColOSelect('${escapeJsStr(it.uniqueKey)}', this.value, ${idx})">${colOSelHtml}</select>
                    <div id="yTktColOOtherWrap_${idx}" class="y-other-inp-wrap" style="display:${isCustomColO ? 'block' : 'none'};">
                        <input type="text" id="yTktColOOther_${idx}" class="y-input y-input-sm" value="${escapeHtml(isCustomColO ? curColO : '')}" placeholder="Nhập vị trí xưởng nhận khác..." onchange="YardApp.onTicketColOChange('${escapeJsStr(it.uniqueKey)}', this.value)">
                    </div>
                </div>
                <button type="button" class="y-loc-btn ${curColP ? 'has-loc' : ''}" onclick="YardApp.openAllocSheet('${escapeJsStr(it.uniqueKey)}')">
                    <span><i class="fa-solid fa-boxes-stacked"></i> Chọn Vị Trí Xuất${bayCountBadge}</span>
                    <span class="y-loc-val">${escapeHtml(curColP || 'Chưa chọn')}</span>
                </button>
            </div>`;
        }).join('');
        updateStickySaveBar();
    }

    function filterTicketItems() {
        if (activeTicketKey) renderTicketDetail(activeTicketKey);
    }

    function onTicketColOSelect(uniqueKey, val, idx) {
        const wrap = document.getElementById(`yTktColOOtherWrap_${idx}`);
        const inp = document.getElementById(`yTktColOOther_${idx}`);
        if (val === '__OTHER__') {
            if (wrap) wrap.style.display = 'block';
            if (inp) inp.focus();
            return;
        }
        if (wrap) wrap.style.display = 'none';
        onTicketColOChange(uniqueKey, val);
    }

    function onTicketColOChange(uniqueKey, val) {
        const it = rawProgressData.find(r => r.uniqueKey === uniqueKey);
        if (!it) return;
        const prev = ticketDrafts.get(uniqueKey) || { progQty: parseFloat(it.progQty) || 0, colO: it.colO || '', colP: it.colP || '', deductions: [] };
        prev.colO = String(val || '').trim();
        ticketDrafts.set(uniqueKey, prev);
        if (activeTicketKey) scheduleDraftSave('tickets', activeTicketKey, { entries: Array.from(ticketDrafts.entries()) });
        updateStickySaveBar();
    }

    function openAllocSheet(uniqueKey) {
        const it = rawProgressData.find(r => r.uniqueKey === uniqueKey);
        if (!it) return;
        activeAllocMode = 'export';
        activeAllocKey = uniqueKey;
        const draft = ticketDrafts.get(uniqueKey);
        const curColP = draft ? draft.colP : (it.colP || '');
        const m = getProgressItemMetrics(it);

        let transIn = 0, transOut = 0;
        if (curColP) {
            let mm, rIn = /\[Nhận bù\s+([\d.]+)/g, rOut = /\[Đã bù\s+([\d.]+)/g;
            while ((mm = rIn.exec(curColP)) !== null) transIn += parseFloat(mm[1]);
            while ((mm = rOut.exec(curColP)) !== null) transOut += parseFloat(mm[1]);
        }
        activeAllocMaxQty = Math.max(0, roundQty(m.maxInputQty - (transIn - transOut), 3));

        const allocMap = parseSavedAllocMap(curColP);
        const savedAllocMap = parseSavedAllocMap(it.colP || '');
        const stockRows = getGroupedActualStockForCode(it.code);
        const totalBayStock = roundQty(stockRows.reduce((s, r) => s + r.qty, 0), 3);
        const zmmTotal = getCodeZmmTotal(it.code, it.spec || '');
        activeAllocMeta = { mode: 'export', code: it.code, totalBayStock, zmmTotal };

        document.getElementById('yAllocEyebrow').textContent = 'XUẤT KHO & TRỪ TỒN THỰC TẾ';
        document.getElementById('yAllocTitle').textContent = `${it.code} · ${it.name}`;
        document.getElementById('yAllocReqQty').textContent = fmt(activeAllocMaxQty);
        document.getElementById('yAllocSelectedLbl').textContent = 'Tổng xuất đã chọn';
        document.getElementById('yAllocConfirmBtn').innerHTML = '<i class="fa-solid fa-check"></i> Xác Nhận Xuất &amp; Trừ Tồn';

        const ctxEl = document.getElementById('yAllocContextStrip');
        if (ctxEl) {
            ctxEl.style.display = 'flex';
            ctxEl.innerHTML = `<span>SL MB51: <b>${fmt(activeAllocMaxQty)}</b></span><span>Tồn bãi: <b>${fmt(totalBayStock)}</b></span><span>ZMM07: <b>${fmt(zmmTotal)}</b></span>`;
        }

        const shown = new Set();
        let bodyHtml = '';

        stockRows.forEach((s, idx) => {
            const loc = s.location;
            const isFirstOfLoc = !shown.has(loc);
            const prefill = isFirstOfLoc ? (allocMap[loc] || 0) : 0;
            const savedOldVal = isFirstOfLoc ? (savedAllocMap[loc] || 0) : 0;
            const maxBayAvail = roundQty(s.qty + savedOldVal, 3);
            shown.add(loc);
            bodyHtml += `<div class="y-alloc-row" id="yAllocRow_${idx}">
                <div style="min-width:0;flex:1;">
                    <div class="y-mono" style="font-weight:800;font-size:0.86rem;color:#0f172a;"><i class="fa-solid fa-location-dot text-brand"></i> ${escapeHtml(loc)}</div>
                    <div style="font-size:0.72rem;color:#475569;">Lô: <b>${escapeHtml(s.batch || '-')}</b> · Tồn: <b class="text-emerald">${fmt(s.qty)}</b>${savedOldVal > 0 ? ` · Tối đa: <b>${fmt(maxBayAvail)}</b>` : ''}</div>
                    <div class="y-neg-err-msg" style="display:none;"></div>
                </div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yAllocInp_${idx}', -1)">−</button>
                    <input type="number" id="yAllocInp_${idx}" class="y-step-inp y-alloc-inp" inputmode="decimal" data-loc="${escapeHtml(loc)}" data-batch="${escapeHtml(s.batch || '')}" data-project="${escapeHtml(s.project || '')}" data-max-stock="${maxBayAvail}" value="${prefill}" oninput="YardApp.recalcAllocSheet()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yAllocInp_${idx}', 1)">+</button>
                    <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 7px;background:#fef3c7;color:#92400e;" onclick="YardApp.fillAllocRow('yAllocInp_${idx}', ${maxBayAvail})">Đủ</button>
                </div>
            </div>`;
        });

        Object.keys(allocMap).forEach((loc, idx) => {
            if (shown.has(loc)) return;
            bodyHtml += `<div class="y-alloc-row" id="yAllocOldRow_${idx}">
                <div style="min-width:0;flex:1;">
                    <div class="y-mono" style="font-weight:800;font-size:0.86rem;"><i class="fa-solid fa-location-dot text-brand"></i> ${escapeHtml(loc)}</div>
                    <div style="font-size:0.7rem;color:#64748b;">Vị trí đã chọn (nhập tay)</div>
                </div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yAllocOld_${idx}', -1)">−</button>
                    <input type="number" id="yAllocOld_${idx}" class="y-step-inp y-alloc-inp" inputmode="decimal" data-loc="${escapeHtml(loc)}" data-batch="" data-project="" value="${allocMap[loc]}" oninput="YardApp.recalcAllocSheet()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepAlloc('yAllocOld_${idx}', 1)">+</button>
                </div>
            </div>`;
        });

        if (stockRows.length === 0) {
            bodyHtml += `<div class="y-card text-center y-help-text">Mã <b>${escapeHtml(it.code)}</b> hiện chưa có tồn trên bãi thực tế. Bạn có thể chọn ô xuất khác bên dưới:</div>`;
        }

        bodyHtml += `<div id="yAllocExtraRows">${buildAllocExtraRowHtml('export', false)}</div>
        <div class="y-alloc-extra-bar">
            <button type="button" class="y-add-loc-btn" onclick="YardApp.addAllocExtraRow()">
                <i class="fa-solid fa-plus"></i> Thêm vị trí
            </button>
        </div>`;

        document.getElementById('yAllocBody').innerHTML = bodyHtml;
        recalcAllocSheet();

        document.getElementById('yAllocBackdrop').classList.add('is-open');
        const sh = document.getElementById('yAllocSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
    }

    function closeAllocSheet() {
        document.getElementById('yAllocBackdrop').classList.remove('is-open');
        const sh = document.getElementById('yAllocSheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function stepAlloc(id, d) {
        const inp = document.getElementById(id);
        if (!inp) return;
        let next = Math.max(0, roundQty((parseFloat(inp.value) || 0) + d, 3));
        if (activeAllocMode === 'export' && d > 0 && inp.hasAttribute('data-max-stock')) {
            const maxS = parseFloat(inp.getAttribute('data-max-stock')) || 0;
            if (next > maxS + 0.0001) {
                next = maxS;
                const loc = inp.getAttribute('data-loc') || '';
                toast(`Ô ${loc} chỉ còn ${fmt(maxS)} — không thể xuất âm!`, 'warning');
            }
        }
        inp.value = next;
        recalcAllocSheet();
    }

    function fillAllocRow(id, maxStock) {
        const inp = document.getElementById(id);
        if (!inp) return;
        let otherSum = 0;
        document.querySelectorAll('.y-alloc-inp, .y-alloc-extra-qty').forEach(el => {
            if (el !== inp) otherSum += parseFloat(el.value) || 0;
        });
        const need = Math.max(0, roundQty(activeAllocMaxQty - otherSum, 3));
        inp.value = maxStock > 0 ? Math.min(need, maxStock) : need;
        recalcAllocSheet();
    }

    function recalcAllocSheet() {
        let total = 0;
        const negErrs = [];
        document.querySelectorAll('.y-alloc-inp').forEach(el => {
            const val = parseFloat(el.value) || 0;
            total += val;
            const row = el.closest('.y-alloc-row');
            const msgEl = row ? row.querySelector('.y-neg-err-msg') : null;
            if (activeAllocMode === 'export' && el.hasAttribute('data-max-stock')) {
                const maxS = parseFloat(el.getAttribute('data-max-stock')) || 0;
                const loc = el.getAttribute('data-loc') || '';
                if (val > maxS + 0.0001) {
                    const txt = `Ô ${loc} chỉ còn ${fmt(maxS)} — không thể xuất âm!`;
                    negErrs.push(txt);
                    if (row) row.classList.add('is-neg-err');
                    if (msgEl) { msgEl.style.display = 'block'; msgEl.textContent = txt; }
                } else {
                    if (row) row.classList.remove('is-neg-err');
                    if (msgEl) msgEl.style.display = 'none';
                }
            }
        });
        document.querySelectorAll('.y-alloc-extra-qty').forEach(el => {
            total += parseFloat(el.value) || 0;
        });
        total = roundQty(total, 3);
        const selEl = document.getElementById('yAllocSelectedQty');
        const warnEl = document.getElementById('yAllocOverWarn');
        const amberEl = document.getElementById('yAllocAmberWarn');

        const over = roundQty(total - activeAllocMaxQty, 3);
        const isOver = over > 0.0001;
        if (selEl) {
            selEl.textContent = fmt(total);
            selEl.className = `y-mono ${(isOver || negErrs.length > 0) ? 'text-danger' : 'text-emerald'}`;
        }
        if (warnEl) {
            const msgs = [];
            if (negErrs.length > 0) msgs.push(negErrs[0]);
            if (isOver) {
                msgs.push(activeAllocMode === 'import'
                    ? `Vượt SL phiếu nhập MB51 (+${fmt(over)})!`
                    : `Vượt SL phiếu xuất MB51 (+${fmt(over)})!`);
            }
            if (msgs.length > 0) {
                warnEl.style.display = 'block';
                warnEl.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> ${msgs.map(escapeHtml).join(' · ')}`;
            } else {
                warnEl.style.display = 'none';
            }
        }
        if (amberEl) {
            const notes = [];
            if (activeAllocMode === 'import' && activeAllocMeta) {
                const delta = roundQty(total - (activeAllocMeta.origAllocSum || 0), 3);
                if (activeAllocMeta.zmmEnforced && activeAllocMeta.zmmTotal > 0 && (activeAllocMeta.allocatedAll + delta) > activeAllocMeta.zmmTotal + 0.001) {
                    notes.push('Cảnh báo ZMM07: Sau khi cộng bãi sẽ vượt tồn ZMM07 hiện tại (vẫn cho lưu).');
                }
                if (activeAllocMeta.isDup) {
                    notes.push('Phát hiện phiếu nhập trùng mã/lô/ngày/SL — kiểm tra tránh nhập trùng!');
                } else if (activeAllocMeta.alreadyFull) {
                    notes.push('Dòng này đã nhập đủ SL phiếu.');
                }
            } else if (activeAllocMode === 'export' && activeAllocMeta) {
                if (rawInvData.length > 0 && total > (activeAllocMeta.zmmTotal || 0) + 0.001) {
                    notes.push(`Cảnh báo ZMM07: SL xuất (${fmt(total)}) lớn hơn tồn ZMM07 (${fmt(activeAllocMeta.zmmTotal || 0)}) — vẫn cho phép xuất sau khi xác nhận.`);
                }
            }
            if (notes.length > 0) {
                amberEl.style.display = 'block';
                amberEl.innerHTML = `<i class="fa-solid fa-circle-info"></i> ${notes.map(escapeHtml).join(' ')}`;
            } else {
                amberEl.style.display = 'none';
            }
        }
    }

    function collectAllocExtraRows() {
        const extraMap = {};
        const customLocs = new Set();
        let extraTotal = 0;
        const rows = Array.from(document.querySelectorAll('#yAllocExtraRows .y-alloc-extra-row'));
        for (let i = 0; i < rows.length; i++) {
            const selVal = rows[i].querySelector('.y-alloc-extra-loc')?.value || '';
            const isCustom = selVal === '__CUSTOM__';
            const rawLoc = isCustom ? (rows[i].querySelector('.y-alloc-extra-custom')?.value || '') : selVal;
            const loc = normalizeLocKey(rawLoc);
            const qty = roundQty(parseFloat(rows[i].querySelector('.y-alloc-extra-qty')?.value) || 0, 3);
            if (qty > 0 && !loc) {
                return { error: isCustom ? 'Vui lòng nhập tên vị trí mới!' : 'Vui lòng chọn ô bãi cho tất cả dòng đã nhập SL!' };
            }
            if (qty > 0 && loc) {
                extraMap[loc] = roundQty((extraMap[loc] || 0) + qty, 3);
                extraTotal = roundQty(extraTotal + qty, 3);
                if (isCustom) customLocs.add(loc);
            }
        }
        return { error: null, extraMap, extraTotal, customLocs };
    }

    function confirmAllocSheet() {
        const extraRes = collectAllocExtraRows();
        if (extraRes.error) {
            toast(extraRes.error, 'warning');
            return;
        }
        const { extraMap, extraTotal, customLocs } = extraRes;
        const newlyRecorded = [];
        customLocs.forEach(loc => {
            if (rememberCustomLoc(loc)) newlyRecorded.push(loc);
        });

        if (activeAllocMode === 'import') {
            const it = rawImportPlanData.find(r => r.uniqueKey === activeAllocKey);
            if (!it) { closeAllocSheet(); return; }

            let totalSel = 0;
            document.querySelectorAll('.y-alloc-inp').forEach(inp => { totalSel += parseFloat(inp.value) || 0; });
            totalSel = roundQty(totalSel + extraTotal, 3);
            if (totalSel > activeAllocMaxQty + 0.0001) {
                const over = roundQty(totalSel - activeAllocMaxQty, 3);
                if (!confirm(`Số lượng nhập (${fmt(totalSel)}) đang vượt SL phiếu nhập MB51 (+${fmt(over)}). Bạn vẫn muốn tiếp tục?`)) return;
            }

            const prev = importDrafts.get(activeAllocKey) || { progQty: parseFloat(it.progQty) || 0, colO: it.colO || '', colP: it.colP || '', additions: [] };

            let additional = 0;
            const locMap = {};
            const newAdds = [...(prev.additions || [])];

            document.querySelectorAll('.y-alloc-inp').forEach(inp => {
                const val = parseFloat(inp.value) || 0;
                const oldVal = parseFloat(inp.defaultValue) || 0;
                const loc = inp.getAttribute('data-loc') || '';
                const delta = roundQty(val - oldVal, 3);
                if (delta !== 0) {
                    additional += delta;
                    newAdds.push({ loc, code: it.code, name: it.name, project: it.project, batch: it.spec || '', delta });
                }
                if (val > 0) locMap[loc] = roundQty((locMap[loc] || 0) + val, 3);
            });

            Object.entries(extraMap).forEach(([selBay, q]) => {
                additional = roundQty(additional + q, 3);
                locMap[selBay] = roundQty((locMap[selBay] || 0) + q, 3);
                newAdds.push({ loc: selBay, code: it.code, name: it.name, project: it.project, batch: it.spec || '', delta: q });
            });

            prev.colO = Object.keys(locMap).map(l => `${l} (${locMap[l]})`).join(' | ');
            prev.progQty = roundQty(prev.progQty + additional, 3);
            prev.additions = newAdds;
            importDrafts.set(activeAllocKey, prev);
            if (activeImportKey) scheduleDraftSave('imports', activeImportKey, { entries: Array.from(importDrafts.entries()) });

            if (newlyRecorded.length > 0) {
                toast(`Đã ghi nhận vị trí mới: ${newlyRecorded.join(', ')}`, 'info');
            }
            closeAllocSheet();
            renderImportDetail(activeImportKey);
            return;
        }

        const it = rawProgressData.find(r => r.uniqueKey === activeAllocKey);
        if (!it) { closeAllocSheet(); return; }

        // HARD BLOCK: Không cho phép xuất âm tồn ô bãi
        let totalSel = 0;
        const inputs = Array.from(document.querySelectorAll('.y-alloc-inp'));
        for (let i = 0; i < inputs.length; i++) {
            const inp = inputs[i];
            const val = parseFloat(inp.value) || 0;
            totalSel += val;
            if (inp.hasAttribute('data-max-stock')) {
                const maxS = parseFloat(inp.getAttribute('data-max-stock')) || 0;
                const loc = inp.getAttribute('data-loc') || '';
                if (val > maxS + 0.0001) {
                    toast(`Ô ${loc} chỉ còn ${fmt(maxS)} — không thể xuất âm!`, 'danger');
                    inp.focus();
                    return;
                }
            }
        }
        totalSel = roundQty(totalSel + extraTotal, 3);

        const codeBays = getGroupedActualStockForCode(it.code);
        for (const [loc, q] of Object.entries(extraMap)) {
            if (customLocs.has(loc)) continue; // Vị trí mới nhập tay: tự ghi nhận mượt mà
            const hasInBay = codeBays.some(s => s.location === loc && s.qty > 0);
            if (!hasInBay) {
                if (!confirm(`Ô ${loc} hiện có 0 tồn bãi cho mã ${it.code}. Bạn vẫn muốn ghi nhận xuất ${fmt(q)} từ ô này?`)) return;
            }
        }
        if (totalSel > activeAllocMaxQty + 0.0001) {
            const over = roundQty(totalSel - activeAllocMaxQty, 3);
            if (!confirm(`Số lượng xuất (${fmt(totalSel)}) vượt SL phiếu xuất MB51 (+${fmt(over)}). Bạn vẫn muốn tiếp tục?`)) return;
        }

        const prev = ticketDrafts.get(activeAllocKey) || { progQty: parseFloat(it.progQty) || 0, colO: it.colO || '', colP: it.colP || '', deductions: [] };

        let additional = 0;
        const locMap = {};
        const newDeductions = [...(prev.deductions || [])];

        inputs.forEach(inp => {
            const val = parseFloat(inp.value) || 0;
            const oldVal = parseFloat(inp.defaultValue) || 0;
            const loc = inp.getAttribute('data-loc') || '';
            const delta = roundQty(val - oldVal, 3);
            if (delta !== 0) {
                additional += delta;
                newDeductions.push({ loc, code: it.code, batch: inp.getAttribute('data-batch') || '', project: inp.getAttribute('data-project') || '', delta });
            }
            if (val > 0) locMap[loc] = roundQty((locMap[loc] || 0) + val, 3);
        });

        Object.entries(extraMap).forEach(([loc, q]) => {
            additional = roundQty(additional + q, 3);
            locMap[loc] = roundQty((locMap[loc] || 0) + q, 3);
            newDeductions.push({ loc, code: it.code, batch: '', project: it.project || '', delta: q });
        });

        const oldNotes = [];
        if (prev.colP) {
            prev.colP.split('|').forEach(p => { if (p.includes('[Nhận bù') || p.includes('[Đã bù')) oldNotes.push(p.trim()); });
        }
        const locStrs = Object.keys(locMap).map(l => `${l} (${locMap[l]})`);
        prev.colP = [...locStrs, ...oldNotes].join(' | ');
        prev.progQty = roundQty(prev.progQty + additional, 3);
        prev.deductions = newDeductions;
        ticketDrafts.set(activeAllocKey, prev);
        if (activeTicketKey) scheduleDraftSave('tickets', activeTicketKey, { entries: Array.from(ticketDrafts.entries()) });

        if (newlyRecorded.length > 0) {
            toast(`Đã ghi nhận vị trí mới ${newlyRecorded.join(', ')}`, 'info');
        }
        closeAllocSheet();
        renderTicketDetail(activeTicketKey);
    }

    function requestSaveProgress() {
        if (ticketDrafts.size === 0) return;
        pendingPinSaveTarget = 'progress';
        if (isPinAuthenticated) { executeSaveProgress(); return; }
        openPinModal();
    }

    async function executeSaveProgress() {
        const btn = document.getElementById('btnSaveBay');
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang lưu...';

        const updates = [];
        const allDeductions = [];
        const now = new Date();
        const ts = ("0" + now.getDate()).slice(-2) + "/" + ("0" + (now.getMonth() + 1)).slice(-2) + "/" + now.getFullYear() + " " + ("0" + now.getHours()).slice(-2) + ":" + ("0" + now.getMinutes()).slice(-2);

        ticketDrafts.forEach((draft, uKey) => {
            const it = rawProgressData.find(r => r.uniqueKey === uKey);
            if (!it) return;
            const diff = roundQty(draft.progQty - (parseFloat(it.progQty) || 0), 3);
            const historyLog = diff !== 0 ? `${ts} ${diff > 0 ? `(+${diff})` : `(${diff})`}` : null;
            updates.push({
                uniqueKey: uKey, colL: it.colL, colM: it.colM, code: it.code, spec: it.spec, name: it.name, project: it.project,
                progQty: draft.progQty, colO: draft.colO, colP: draft.colP, manualQty: it.manualQty || null, historyLog
            });
            if (draft.deductions && draft.deductions.length > 0) allDeductions.push(...draft.deductions);
        });

        try {
            const res = await SteelAPI.postAction('saveProgress', { updates });
            updates.forEach(u => {
                const it = rawProgressData.find(r => r.uniqueKey === u.uniqueKey);
                if (it) {
                    it.progQty = u.progQty; it.colO = u.colO; it.colP = u.colP; it.lastUpdated = ts;
                    if (u.historyLog) it.historyLogs = [...(it.historyLogs || []), u.historyLog];
                }
            });

            // Tự động trừ Tồn Kho Thực Tế từ ĐỈNH chồng xuống & đồng bộ Sheet "tồn kho thực tế"
            const touchedLocs = new Set();
            allDeductions.forEach(d => {
                const delta = parseFloat(d.delta) || 0;
                if (delta === 0 || !d.loc || !d.code) return;
                const normLoc = normalizeLocKey(d.loc);
                const tc = String(d.code).trim().toUpperCase();
                if (delta > 0) {
                    let rem = delta;
                    for (let i = rawActualInvData.length - 1; i >= 0 && rem > 0.0001; i--) {
                        const row = rawActualInvData[i];
                        if (normalizeLocKey(row.location) !== normLoc || String(row.code || '').trim().toUpperCase() !== tc) continue;
                        const curQ = parseFloat(row.qty) || 0;
                        if (curQ <= 0) continue;
                        const take = Math.min(curQ, rem);
                        const nextQ = roundQty(curQ - take, 3);
                        if (nextQ <= 0.0001) rawActualInvData.splice(i, 1);
                        else row.qty = nextQ;
                        rem = roundQty(rem - take, 3);
                        touchedLocs.add(normLoc);
                    }
                } else {
                    const addBack = Math.abs(delta);
                    const idx = rawActualInvData.findIndex(r => normalizeLocKey(r.location) === normLoc && String(r.code || '').trim().toUpperCase() === tc);
                    if (idx !== -1) rawActualInvData[idx].qty = roundQty((parseFloat(rawActualInvData[idx].qty) || 0) + addBack, 3);
                    touchedLocs.add(normLoc);
                }
            });

            if (touchedLocs.size > 0) {
                const syncLocs = Array.from(touchedLocs).map(loc => ({
                    loc,
                    items: rawActualInvData.filter(r => normalizeLocKey(r.location) === loc)
                }));
                await SteelAPI.postAction('saveActualInvAction', { payload: { op: 'syncBay', syncLocs } });
            }

            ticketDrafts.clear();
            if (activeTicketKey) clearDraft('tickets', activeTicketKey);
            rebuildDataIndexes();
            await persistCache();
            updateProgressNavBadge();
            populateMapFilters();
            renderTicketDetail(activeTicketKey);
            setTimeout(updateDiffBadgesOnly, 0);
            toast(res.mode === 'LIVE' ? 'Đã lưu Tiến Độ & trừ Tồn Thực Tế trên Google Sheet!' : 'Đã lưu cục bộ thành công!', 'success');
        } catch (err) {
            toast('Lưu tiến độ thất bại: ' + err.message, 'danger');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    }

    // ==================== TAB 4: ĐỐI CHIẾU 3 CHIỀU ZMM07 · MB51 · TỒN BÃI ====================
    function setDiffFilter(mode, btnEl) {
        diffFilterMode = mode;
        document.querySelectorAll('#yDiffFilterPills .y-fpill').forEach(b => b.classList.remove('is-active'));
        if (btnEl) btnEl.classList.add('is-active');
        renderDiffTab();
    }

    function renderDiffTab() {
        const recon = computeThreeWayReconciliation();
        const hdrBtn = document.getElementById('yHeaderDiffBtn');
        const hdrCnt = document.getElementById('yHeaderDiffCnt');
        const navBadge = document.getElementById('yNavDiffBadge');

        // Keep red header & nav alarm focused ONLY on Vượt ZMM
        if (hdrBtn) hdrBtn.style.display = recon.overZmmCount > 0 ? 'inline-flex' : 'none';
        if (hdrCnt) hdrCnt.textContent = `Lệch ${recon.overZmmCount}`;
        if (navBadge) {
            navBadge.textContent = recon.overZmmCount;
            navBadge.style.display = recon.overZmmCount > 0 ? 'inline-flex' : 'none';
        }

        const kOver = document.getElementById('yDiffKpiOver');
        const kUnp = document.getElementById('yDiffKpiUnplaced');
        const kMb = document.getElementById('yDiffKpiMb51');
        if (kOver) kOver.textContent = recon.overZmmCount;
        if (kUnp) kUnp.textContent = recon.unplacedCount;
        if (kMb) kMb.textContent = recon.mb51DiffCount;

        const filtered = recon.items.filter(d => {
            if (diffFilterMode === 'OVER_ZMM') return d.isOverZmm;
            if (diffFilterMode === 'UNPLACED') return d.isUnplaced;
            if (diffFilterMode === 'MB51_DIFF') return d.isMb51Diff;
            return true;
        });

        const list = document.getElementById('yDiffList');
        if (!list) return;
        if (filtered.length === 0) {
            const msgMap = {
                OVER_ZMM: 'Toàn bộ bãi thép đang khớp 100% — không có mã nào vượt tồn ZMM07!',
                UNPLACED: 'Tất cả mã tồn ZMM07 đều đã được xếp lên bãi!',
                MB51_DIFF: 'Không có chênh lệch nào giữa ZMM07 / Tồn Bãi và Net MB51!',
                ALL: 'Dữ liệu 3 chiều ZMM07 · MB51 · Tồn Bãi đang khớp hoàn toàn!'
            };
            list.innerHTML = `<div class="y-card text-center" style="padding:26px 14px;">
                <i class="fa-solid fa-circle-check text-emerald" style="font-size:2rem;margin-bottom:8px;"></i>
                <div style="font-weight:800;color:#065f46;">${msgMap[diffFilterMode] || msgMap.ALL}</div>
            </div>`;
            return;
        }
        list.innerHTML = filtered.slice(0, 120).map(d => {
            const zmmDiff = roundQty(d.bayQty - d.zmmTotal, 3);
            const cardCls = zmmDiff > 0.001 ? '' : (zmmDiff < -0.001 ? 'is-unplaced' : 'is-mb51');
            let badgeHtml = '';
            if (zmmDiff > 0.001) badgeHtml = `<span class="y-over-badge">Lệch +${fmt(zmmDiff)}</span>`;
            else if (zmmDiff < -0.001) badgeHtml = `<span class="y-status-badge pending">Lệch -${fmt(Math.abs(zmmDiff))}</span>`;
            else if (d.isMb51Diff) badgeHtml = `<span class="y-status-badge" style="background:#e0f2fe;color:#0369a1;">Lệch MB51</span>`;
            else badgeHtml = `<span class="y-status-badge done">Khớp ZMM</span>`;

            const mbNetTxt = d.mb51.count > 0
                ? `<span class="text-emerald">+${fmt(d.mb51.inQty)}</span> / <span class="text-danger">−${fmt(d.mb51.outQty)}</span> / <b>${fmt(d.mb51.netQty)}</b>`
                : `<span style="color:#64748b;">0 phát sinh</span>`;

            const projPills = (d.projects && d.projects.length > 0)
                ? ' · ' + d.projects.map(p => `<span class="y-proj-pill">${escapeHtml(p)}</span>`).join(' ')
                : '';

            return `<div class="y-diff-card ${cardCls}">
                <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;">
                    <div style="min-width:0;flex:1;">
                        <div class="y-mono" style="font-weight:800;font-size:0.84rem;color:${d.isOverZmm ? '#b91c1c' : '#0f172a'};">${escapeHtml(d.code)} <span style="color:#0f172a;font-family:inherit;">${escapeHtml(d.name)}</span></div>
                        <div style="font-size:0.73rem;color:#475569;margin-top:2px;display:flex;flex-wrap:wrap;align-items:center;gap:4px;"><span>Lô: <b>${escapeHtml(d.batch || '-')}</b></span>${projPills}</div>
                    </div>
                    ${badgeHtml}
                </div>
                <div class="y-diff-metrics">
                    <div><small>ZMM07</small><strong class="text-emerald">${fmt(d.zmmTotal)}</strong></div>
                    <div><small>Tồn Bãi</small><strong class="${d.isOverZmm ? 'text-danger' : ''}">${fmt(d.bayQty)}</strong></div>
                    <div><small>Net MB51</small><strong style="color:var(--y-sky);">${d.mb51.count > 0 ? fmt(d.mb51.netQty) : '-'}</strong></div>
                </div>
                <div class="y-mb51-strip">
                    <span>MB51: ${mbNetTxt}</span>
                    <button type="button" class="y-mb51-btn" onclick="YardApp.openMb51History('${escapeJsStr(d.code)}', '${escapeJsStr(d.batch || '')}', '${escapeJsStr(d.name || '')}')">
                        <i class="fa-solid fa-clock-rotate-left"></i> Lịch sử MB51
                    </button>
                </div>
                ${d.bays.length > 0 ? `<div class="y-diff-bays">
                    ${d.bays.map(([loc, q]) => `<button type="button" class="y-diff-bay-btn" onclick="YardApp.openBay('${escapeJsStr(loc)}')"><i class="fa-solid fa-arrow-up-right-from-square"></i> ${escapeHtml(loc)} (${fmt(q)})</button>`).join('')}
                </div>` : ''}
            </div>`;
        }).join('');
    }

    async function copyDiffZaloReport() {
        const recon = computeThreeWayReconciliation();
        const nowStr = new Date().toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' });
        const lines = [
            `📊 ĐỐI CHIẾU TỒN BÃI vs ZMM07 vs MB51`,
            `🕒 ${nowStr}`,
            `• Vượt ZMM07: ${recon.overZmmCount} mã`,
            `• Chưa xếp bãi: ${recon.unplacedCount} mã`,
            `• Lệch MB51: ${recon.mb51DiffCount} mã`
        ];
        const top = recon.items.filter(d => diffFilterMode === 'ALL' ? true : (diffFilterMode === 'OVER_ZMM' ? d.isOverZmm : (diffFilterMode === 'UNPLACED' ? d.isUnplaced : d.isMb51Diff))).slice(0, 15);
        if (top.length > 0) {
            lines.push(`--- Chi tiết (${top.length} mã đầu) ---`);
            top.forEach((d, idx) => {
                const zmmDiff = roundQty(d.bayQty - d.zmmTotal, 3);
                const diffSign = zmmDiff > 0.001 ? `+${fmt(zmmDiff)}` : (zmmDiff < -0.001 ? `-${fmt(Math.abs(zmmDiff))}` : '0');
                const baysStr = d.bays.map(([l, q]) => `${l}(${fmt(q)})`).join(', ') || 'Chưa có ô';
                lines.push(`${idx + 1}. ${d.code} | Lô ${d.batch || '-'} | ZMM:${fmt(d.zmmTotal)} · Bãi:${fmt(d.bayQty)} (Lệch ${diffSign}) · MB51:${fmt(d.mb51.netQty)} | ${baysStr}`);
            });
        }
        const ok = await copyTextToClipboard(lines.join('\n'));
        toast(ok ? 'Đã copy báo cáo đối chiếu — dán vào Zalo ngay!' : 'Không thể copy tự động trên trình duyệt này.', ok ? 'success' : 'warning');
    }

    // ==================== COPY ZALO BÁO CÁO TỒN Ô ====================
    async function copyBayZaloReport() {
        if (!activeBayId) return;
        let placed = 0, rawHeightM = 0;
        bayRuns.forEach(r => {
            const t = bayTypes[r.t];
            if (!t) return;
            placed += r.n;
            rawHeightM += (r.n * t.thick) / 1000;
        });
        rawHeightM = roundQty(rawHeightM, 2);
        const heat = getHeatInfo(rawHeightM);
        const nowStr = new Date().toLocaleString('vi-VN', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit', year: 'numeric' });

        const overItems = bayTypes.map((t, i) => {
            const used = bayUsed(i);
            const over = (t.zmmEnforced && used > t.maxAllowed) ? (used - t.maxAllowed) : 0;
            return { t, used, over };
        }).filter(x => x.over > 0);

        const lines = [
            `📦 BÁO CÁO TỒN Ô ${activeBayId}`,
            `🕒 ${nowStr}`,
            `📏 Chiều cao: ${rawHeightM.toFixed(2)}m / 2.5m (${heat.label})`,
            `🧱 Tổng số tờ: ${fmt(placed)} tờ (${bayRuns.length} tầng)`
        ];
        if (overItems.length > 0) {
            lines.push(`⚠️ CẢNH BÁO VƯỢT ZMM07: ` + overItems.map(x => `${x.t.tpl.code} (+${x.over})`).join(', '));
        } else {
            lines.push(`✅ Trạng thái ZMM07: Khớp tồn`);
        }
        if (bayRuns.length > 0) {
            lines.push(`--- Thứ tự chồng (ĐỈNH → ĐÁY) ---`);
            let stt = 0;
            const runsStt = bayRuns.map(r => {
                const a = stt + 1;
                stt += r.n;
                return { r, a, b: stt };
            });
            [...runsStt].reverse().forEach(({ r, a, b }) => {
                const t = bayTypes[r.t];
                const rng = a === b ? `#${a}` : `#${a}→#${b}`;
                const proj = t.tpl.project ? ` | ${t.tpl.project}` : '';
                lines.push(`${rng} | ${t.thick}mm | ${t.tpl.code} | Lô ${t.tpl.batch || '-'}${proj} (${r.n} tờ)`);
            });
        } else {
            lines.push(`(Ô hiện đang trống)`);
        }

        const ok = await copyTextToClipboard(lines.join('\n'));
        toast(ok ? `Đã copy báo cáo Ô ${activeBayId} — dán vào Zalo ngay!` : 'Không thể copy tự động trên trình duyệt này.', ok ? 'success' : 'warning');
    }

    // ==================== CHUYỂN Ô (BAY-TO-BAY TRANSFER) ====================
    function openTransferSheet() {
        if (!activeBayId) return;
        if (isDirty) {
            toast(`Vui lòng bấm Lưu ${activeBayId} trước khi Chuyển Ô để tránh mất dữ liệu đang đếm!`, 'warning');
            return;
        }
        const availTypes = bayTypes.map((t, i) => ({ t, i, used: bayUsed(i) })).filter(x => x.used > 0);
        if (availTypes.length === 0) {
            toast(`Ô ${activeBayId} đang trống — không có thép để chuyển.`, 'warning');
            return;
        }
        document.getElementById('yTransferTitle').textContent = `Chuyển Thép Từ Ô ${activeBayId}`;

        const itemOpts = availTypes.map(x => `<option value="${x.i}">${escapeHtml(x.t.tpl.code)} · ${x.t.thick}mm · Lô ${escapeHtml(x.t.tpl.batch || '-')} (Có ${x.used} tờ)</option>`).join('');
        const targetBays = getAllYardBayIds().filter(id => normalizeLocKey(id) !== activeBayId);
        const bayOpts = `<option value="">-- Chọn ô đích --</option>` + targetBays.map(bId => {
            const bm = computeBayMetrics(getPlateItemsOfBay(bId));
            return `<option value="${escapeHtml(bId)}">${escapeHtml(bId)} (${bm.totalPlates > 0 ? `${fmt(bm.totalPlates)} tờ · ${bm.heightM.toFixed(2)}m` : 'Trống'})</option>`;
        }).join('');

        document.getElementById('yTransferBody').innerHTML = `
            <div class="y-transfer-section-lbl">1. Chọn loại thép cần chuyển</div>
            <select id="yTransferItemSel" class="y-input y-input-sm" style="margin-bottom:10px;" onchange="YardApp.onTransferChange()">${itemOpts}</select>
            <div class="y-transfer-section-lbl">2. Số lượng chuyển (từ đỉnh ô ${escapeHtml(activeBayId)})</div>
            <div class="y-alloc-row" style="margin-bottom:10px;">
                <div style="font-size:0.76rem;font-weight:700;color:var(--y-text-2);">Tối đa: <b id="yTransferMaxLbl" class="y-mono text-brand">${availTypes[0].used}</b> tờ</div>
                <div class="y-stepper">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepTransferQty(-1)">−</button>
                    <input type="number" id="yTransferQtyInp" class="y-step-inp" inputmode="numeric" min="1" max="${availTypes[0].used}" value="${availTypes[0].used}" oninput="YardApp.onTransferChange()">
                    <button type="button" class="y-step-btn" onclick="YardApp.stepTransferQty(1)">+</button>
                    <button type="button" class="y-step-btn" style="font-size:0.68rem;width:auto;padding:0 8px;background:#fef3c7;color:#92400e;" onclick="YardApp.fillTransferAll()">Tất cả</button>
                </div>
            </div>
            <div class="y-transfer-section-lbl">3. Chọn ô đích (xếp lên đỉnh ô đích)</div>
            <select id="yTransferDstSel" class="y-input y-input-sm" onchange="YardApp.onTransferChange()">${bayOpts}</select>
            <div id="yTransferWarnBox" class="y-transfer-warn" style="display:none;"></div>
        `;

        document.getElementById('yTransferBackdrop').classList.add('is-open');
        const sh = document.getElementById('yTransferSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
        onTransferChange();
    }

    function closeTransferSheet() {
        document.getElementById('yTransferBackdrop').classList.remove('is-open');
        const sh = document.getElementById('yTransferSheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function onTransferChange() {
        const itemSel = document.getElementById('yTransferItemSel');
        const qtyInp = document.getElementById('yTransferQtyInp');
        const maxLbl = document.getElementById('yTransferMaxLbl');
        const dstSel = document.getElementById('yTransferDstSel');
        const warnBox = document.getElementById('yTransferWarnBox');
        if (!itemSel || !qtyInp) return;

        const tIdx = parseInt(itemSel.value, 10);
        const t = bayTypes[tIdx];
        const maxQ = bayUsed(tIdx);
        if (maxLbl) maxLbl.textContent = maxQ;
        qtyInp.max = maxQ;
        let q = parseInt(qtyInp.value, 10) || 0;
        if (q > maxQ) { q = maxQ; qtyInp.value = maxQ; }

        const dst = dstSel ? dstSel.value : '';
        if (warnBox && dst && t && q > 0) {
            const bm = computeBayMetrics(getPlateItemsOfBay(dst));
            const nextH = roundQty(bm.heightM + (q * t.thick) / 1000, 2);
            if (nextH > 2.2) {
                warnBox.style.display = 'block';
                warnBox.innerHTML = `<i class="fa-solid fa-triangle-exclamation"></i> Cảnh báo an toàn: Sau khi chuyển ${q} tờ sang <b>${escapeHtml(dst)}</b>, chiều cao dự kiến là <b>${nextH.toFixed(2)}m</b> (&gt; 2.2m)!`;
            } else {
                warnBox.style.display = 'none';
            }
        } else if (warnBox) {
            warnBox.style.display = 'none';
        }
    }

    function stepTransferQty(d) {
        const itemSel = document.getElementById('yTransferItemSel');
        const qtyInp = document.getElementById('yTransferQtyInp');
        if (!itemSel || !qtyInp) return;
        const maxQ = bayUsed(parseInt(itemSel.value, 10));
        const next = Math.min(maxQ, Math.max(1, (parseInt(qtyInp.value, 10) || 1) + d));
        qtyInp.value = next;
        onTransferChange();
    }

    function fillTransferAll() {
        const itemSel = document.getElementById('yTransferItemSel');
        const qtyInp = document.getElementById('yTransferQtyInp');
        if (!itemSel || !qtyInp) return;
        qtyInp.value = bayUsed(parseInt(itemSel.value, 10));
        onTransferChange();
    }

    function confirmTransferSheet() {
        const itemSel = document.getElementById('yTransferItemSel');
        const qtyInp = document.getElementById('yTransferQtyInp');
        const dstSel = document.getElementById('yTransferDstSel');
        if (!itemSel || !qtyInp || !dstSel) return;

        const tIdx = parseInt(itemSel.value, 10);
        const t = bayTypes[tIdx];
        const maxQ = bayUsed(tIdx);
        const qty = parseInt(qtyInp.value, 10) || 0;
        const dstLoc = normalizeLocKey(dstSel.value || '');

        if (!t || qty <= 0 || qty > maxQ) {
            toast(`Số lượng chuyển phải từ 1 đến ${maxQ} tờ!`, 'warning');
            return;
        }
        if (!dstLoc || dstLoc === activeBayId) {
            toast('Vui lòng chọn ô đích khác với ô hiện tại!', 'warning');
            return;
        }

        pendingTransferPayload = { srcLoc: activeBayId, dstLoc, tpl: { ...t.tpl }, qty };
        closeTransferSheet();
        pendingPinSaveTarget = 'transfer';
        if (isPinAuthenticated) { executeTransferBay(); return; }
        openPinModal();
    }

    async function executeTransferBay() {
        if (!pendingTransferPayload) return;
        const { srcLoc, dstLoc, tpl, qty } = pendingTransferPayload;
        const normSrc = normalizeLocKey(srcLoc);
        const normDst = normalizeLocKey(dstLoc);
        const targetKey = itemKey(tpl);

        // Deduct from top (end) of source bay in rawActualInvData
        let rem = qty;
        for (let i = rawActualInvData.length - 1; i >= 0 && rem > 0.0001; i--) {
            const row = rawActualInvData[i];
            if (normalizeLocKey(row.location) !== normSrc || itemKey(row) !== targetKey) continue;
            const curQ = parseFloat(row.qty) || 0;
            if (curQ <= 0) continue;
            const take = Math.min(curQ, rem);
            const nextQ = roundQty(curQ - take, 3);
            if (nextQ <= 0.0001) rawActualInvData.splice(i, 1);
            else row.qty = nextQ;
            rem = roundQty(rem - take, 3);
        }

        // Append to top of target bay
        rawActualInvData.push({
            location: normDst,
            code: tpl.code,
            name: tpl.name,
            project: tpl.project,
            batch: tpl.batch,
            qty: roundQty(qty, 3)
        });

        const srcRows = rawActualInvData.filter(r => normalizeLocKey(r.location) === normSrc);
        const dstRows = rawActualInvData.filter(r => normalizeLocKey(r.location) === normDst);

        try {
            const res = await SteelAPI.postAction('saveActualInvAction', {
                payload: { op: 'syncBay', syncLocs: [{ loc: normSrc, items: srcRows }, { loc: normDst, items: dstRows }] }
            });
            pendingTransferPayload = null;
            rebuildDataIndexes();
            await persistCache();
            openBay(normSrc, true);
            populateMapFilters();
            setTimeout(updateDiffBadgesOnly, 0);
            toast(res.mode === 'LIVE'
                ? `Đã chuyển ${fmt(qty)} tờ ${tpl.code} từ ${normSrc} → ${normDst} lên Google Sheet!`
                : `Đã chuyển ${fmt(qty)} tờ ${tpl.code} từ ${normSrc} → ${normDst} cục bộ!`, 'success');
        } catch (err) {
            toast('Chuyển ô thất bại: ' + err.message, 'danger');
        }
    }

    // ==================== LỊCH SỬ MB51 BOTTOM SHEET ====================
    function openMb51History(code, batch = '', name = '') {
        const cleanBatch = String(batch || '').trim();
        mb51SheetState = {
            code: String(code || '').trim(),
            batch: cleanBatch,
            name: String(name || '').trim(),
            sameBatchOnly: !!cleanBatch
        };
        document.getElementById('yMb51Title').textContent = `${mb51SheetState.code}${mb51SheetState.name ? ' · ' + mb51SheetState.name : ''}`;
        renderMb51HistoryBody();
        document.getElementById('yMb51Backdrop').classList.add('is-open');
        const sh = document.getElementById('yMb51Sheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
    }

    function closeMb51History() {
        document.getElementById('yMb51Backdrop').classList.remove('is-open');
        const sh = document.getElementById('yMb51Sheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function setMb51Scope(sameBatchOnly) {
        mb51SheetState.sameBatchOnly = !!sameBatchOnly;
        renderMb51HistoryBody();
    }

    function renderMb51HistoryBody() {
        const headEl = document.getElementById('yMb51HeadExtra');
        const bodyEl = document.getElementById('yMb51Body');
        if (!headEl || !bodyEl) return;

        const scopeBatch = mb51SheetState.sameBatchOnly ? mb51SheetState.batch : '';
        const st = getMb51Stats(mb51SheetState.code, scopeBatch, true);
        const zmmTotal = getCodeZmmTotal(mb51SheetState.code, scopeBatch);
        const bayTotal = getCodeActualTotal(mb51SheetState.code, scopeBatch);

        headEl.innerHTML = `
            <div class="y-mb51-toggle-row">
                <button type="button" class="y-fpill ${mb51SheetState.sameBatchOnly ? 'is-active' : ''}" ${!mb51SheetState.batch ? 'disabled style="opacity:0.45;"' : ''} onclick="YardApp.setMb51Scope(true)">Cùng lô (${escapeHtml(mb51SheetState.batch || '-')})</button>
                <button type="button" class="y-fpill ${!mb51SheetState.sameBatchOnly ? 'is-active' : ''}" onclick="YardApp.setMb51Scope(false)">Tất cả lô</button>
            </div>
            <div class="y-mb51-summary-grid">
                <div class="y-mb51-sum-box"><small>Nhập MB51</small><strong class="text-emerald">+${fmt(st.inQty)}</strong></div>
                <div class="y-mb51-sum-box"><small>Xuất MB51</small><strong class="text-danger">−${fmt(st.outQty)}</strong></div>
                <div class="y-mb51-sum-box"><small>Net MB51</small><strong style="color:var(--y-sky);">${fmt(st.netQty)}</strong></div>
            </div>
            <div class="y-mb51-stock-bar">
                <span>Tồn ZMM07: <b class="y-mono text-emerald">${fmt(zmmTotal)}</b></span>
                <span>Tồn Bãi thực tế: <b class="y-mono">${fmt(bayTotal)}</b></span>
            </div>`;

        if (st.rows.length === 0) {
            bodyEl.innerHTML = `<div class="y-card text-center y-help-text" style="padding:20px 12px;">Không có dòng phát sinh MB51 nào${scopeBatch ? ` cho lô ${escapeHtml(scopeBatch)}` : ''}.</div>`;
            return;
        }
        bodyEl.innerHTML = st.rows.slice(0, 30).map(r => {
            const typeLbl = r._kind === 'in' ? 'Nhập' : (r._kind === 'out' ? 'Xuất' : 'Điều chuyển');
            const sign = r._kind === 'out' ? '−' : (r._kind === 'in' ? '+' : '');
            const altStr = (Math.abs(parseFloat(r.altQty) || 0) > 0)
                ? `${sign}${fmt(Math.abs(parseFloat(r.altQty)))} ${escapeHtml(r.altUnit || 'Tấm')}`
                : '';
            const kgStr = `${fmt(Math.abs(parseFloat(r.qty) || 0))} ${escapeHtml(r.unit || 'KG')}`;
            return `<div class="y-mb51-row">
                <div class="y-mb51-row-top">
                    <span class="y-mono" style="font-weight:800;color:#0f172a;">${escapeHtml(r.date || '-')}</span>
                    <span class="y-mb51-type ${r._kind}">${typeLbl}</span>
                    <span class="y-mono" style="font-weight:800;color:${r._kind === 'out' ? '#b91c1c' : '#065f46'};">${altStr || kgStr}</span>
                </div>
                <div style="font-size:0.71rem;color:#475569;display:flex;justify-content:space-between;gap:6px;flex-wrap:wrap;">
                    <span>Lô: <b>${escapeHtml(r.spec || '-')}</b>${altStr ? ` · ${kgStr}` : ''}</span>
                    <span style="color:var(--y-sky);font-weight:700;">${escapeHtml(r.project || '')}</span>
                </div>
            </div>`;
        }).join('') + (st.rows.length > 30 ? `<div class="text-center y-help-text">Hiển thị 30 / ${st.rows.length} giao dịch mới nhất</div>` : '');
    }

    // ==================== PIN & LƯU THẲNG LÊN SHEET "TỒN KHO THỰC TẾ" ====================
    function openPinModal() {
        document.getElementById('yPinError').style.display = 'none';
        document.getElementById('yPinInput').value = '';
        document.getElementById('yPinBackdrop').classList.add('is-open');
        const sh = document.getElementById('yPinSheet');
        sh.classList.add('is-open');
        sh.setAttribute('aria-hidden', 'false');
        setTimeout(() => document.getElementById('yPinInput').focus(), 200);
    }

    function requestSaveBay() {
        if (!activeBayId) return;
        const byCb = new Map();
        for (let i = 0; i < bayTypes.length; i++) {
            const t = bayTypes[i];
            if (!t.zmmEnforced) continue;
            const used = bayUsed(i);
            const k = codeBatchKey(t.tpl);
            if (!byCb.has(k)) byCb.set(k, { t, used: 0 });
            byCb.get(k).used += used;
        }
        const overList = [];
        byCb.forEach(({ t, used }) => {
            if (used > t.maxAllowed) {
                overList.push({ t, used, over: used - t.maxAllowed });
            }
        });
        if (overList.length > 0) {
            const lines = overList.map(({ t, used, over }) =>
                `- ${t.tpl.code} (Lô ${t.tpl.batch || '-'}): vượt +${over} tờ (ZMM07: ${fmt(t.zmmTotal)}, Tổng bãi: ${fmt(used + t.otherBaysQty)})`
            ).join('\n');
            if (!confirm(`⚠️ CẢNH BÁO LỆCH ZMM07:\n${lines}\n\nBạn vẫn muốn lưu lên Google Sheet?`)) return;
        }
        pendingPinSaveTarget = 'bay';
        if (isPinAuthenticated) { executeSaveBay(); return; }
        openPinModal();
    }

    function closePinModal() {
        document.getElementById('yPinBackdrop').classList.remove('is-open');
        const sh = document.getElementById('yPinSheet');
        sh.classList.remove('is-open');
        sh.setAttribute('aria-hidden', 'true');
    }

    function verifyPinAndSave() {
        const pin = document.getElementById('yPinInput').value;
        if (pin === window.APP_CONFIG.CORRECT_PASSWORD) {
            isPinAuthenticated = true;
            closePinModal();
            if (pendingPinSaveTarget === 'progress') executeSaveProgress();
            else if (pendingPinSaveTarget === 'import') executeSaveImport();
            else if (pendingPinSaveTarget === 'transfer') executeTransferBay();
            else if (pendingPinSaveTarget === 'quickClear') executeQuickClear();
            else executeSaveBay();
        } else {
            document.getElementById('yPinError').style.display = 'block';
            document.getElementById('yPinInput').select();
        }
    }

    async function executeSaveBay() {
        const btn = document.getElementById('btnSaveBay');
        const origHtml = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Đang lưu...';

        const locName = activeBayId;
        const normLoc = normalizeLocKey(locName);
        const orderedPlates = bayRuns.map(r => {
            const t = bayTypes[r.t];
            return {
                location: locName,
                code: t.tpl.code,
                name: t.tpl.name,
                project: t.tpl.project,
                batch: t.tpl.batch,
                qty: t.isBlock ? t.blockQty : r.n
            };
        });

        // Replace only plate rows of this bay in rawActualInvData (keep structural steel intact)
        const kept = rawActualInvData.filter(r => !(normalizeLocKey(r.location) === normLoc && !isStructuralSteelItem(r)));
        kept.push(...orderedPlates);
        rawActualInvData = kept;

        const bayAllRows = rawActualInvData.filter(r => normalizeLocKey(r.location) === normLoc);

        try {
            const res = await SteelAPI.postAction('saveActualInvAction', {
                payload: { op: 'syncBay', syncLocs: [{ loc: locName, items: bayAllRows }] }
            });
            rebuildDataIndexes();
            await persistCache();
            clearDraft('bays', locName);
            isDirty = false;
            updateStickySaveBar();
            populateMapFilters();
            setTimeout(updateDiffBadgesOnly, 0);
            toast(res.mode === 'LIVE' ? `Đã lưu Ô ${locName} lên Google Sheet (Kho 3D đã tự cập nhật)!` : `Đã lưu Ô ${locName} cục bộ!`, 'success');
        } catch (err) {
            toast('Lưu thất bại: ' + err.message, 'danger');
        } finally {
            btn.disabled = false;
            btn.innerHTML = origHtml;
        }
    }

    // ==================== CÀI ĐẶT & PWA INSTALL ====================
    function saveApiUrl() {
        const val = (document.getElementById('yApiUrlInput')?.value || '').trim();
        if (val) localStorage.setItem('DDC_YARD_MOBILE_API_URL', val);
        else localStorage.removeItem('DDC_YARD_MOBILE_API_URL');
        toast('Đã lưu đường dẫn Google Sheet API!', 'success');
        refreshData(true);
    }

    async function triggerInstallPwa() {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        const btn = document.getElementById('btnInstallYardPwa');
        if (btn) btn.style.display = 'none';
    }

    window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        const btn = document.getElementById('btnInstallYardPwa');
        if (btn) btn.style.display = 'inline-flex';
    });

    document.addEventListener('DOMContentLoaded', () => {
        updateOnlineStatus();
        window.addEventListener('online', () => {
            updateOnlineStatus();
            toast('Đã có mạng trở lại — đang đồng bộ Google Sheet...', 'info');
            refreshData(false);
        });
        window.addEventListener('offline', () => {
            updateOnlineStatus();
            toast('Mất kết nối mạng — mọi thao tác sẽ tự động lưu nháp trên máy.', 'warning');
        });
        bootstrap();
    });

    return {
        switchTab, refreshData, clearMapSearch, onMapProjChange, renderYardMap,
        openBay, closeBayEditor, addPlates, addCustomPlates, adjustRun, moveRun, removeRun, clearBayStack, trimBayToZmm07,
        openQuickClearSheet, closeQuickClearSheet, stepQuickClear, fillQuickClearRow, fillQuickClearAll, recalcQuickClear, confirmQuickClear,
        openSteelPicker, closeSteelPicker, onPickerProjChange, onPickerThickChange, onPickerAvailChange, renderSteelPickerResults, pickMasterBatch,
        setImportFilter, setImportDateFilter, setImportProjectFilter, loadMoreImports, onImportQuickPick, renderImportList, openImportDetail, closeImportDetail, filterImportItems, onImportNoteSelect, onImportNoteChange, openImportAllocSheet, requestSaveImport,
        setTicketFilter, setTicketDateFilter, setTicketProjectFilter, loadMoreTickets, onTicketQuickPick, renderTicketList, openTicketDetail, closeTicketDetail, filterTicketItems, onTicketColOSelect, onTicketColOChange,
        openAllocSheet, closeAllocSheet, stepAlloc, fillAllocRow, recalcAllocSheet, confirmAllocSheet, onAllocExtraLocChange, addAllocExtraRow, removeAllocExtraRow, refreshAllocExtraDropdowns, requestSaveProgress,
        setDiffFilter, copyDiffZaloReport, copyBayZaloReport,
        openTransferSheet, closeTransferSheet, onTransferChange, stepTransferQty, fillTransferAll, confirmTransferSheet,
        openMb51History, closeMb51History, setMb51Scope,
        restoreDraft, discardDraft,
        requestSaveBay, closePinModal, verifyPinAndSave,
        saveApiUrl, triggerInstallPwa
    };
})();
