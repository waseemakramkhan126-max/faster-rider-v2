// ================================================================
//  Config & State
// ================================================================
const SB_URL = "https://hkabhikizdlbavfkualt.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhrYWJoaWtpemRsYmF2Zmt1YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0ODgyMjUsImV4cCI6MjA5MjA2NDIyNX0.iMlS6-M1aylW8K915LPYDHOg7qUxwu5GelH_CPHLP2U";
const _supabase = supabase.createClient(SB_URL, SB_KEY);

const urlParams = new URLSearchParams(window.location.search);
const orderId = urlParams.get('id');
const riderPhone = (localStorage.getItem('rider_phone') || '').trim();
if (!riderPhone) {
    alert('Session expired. Please login again.');
    location.replace('index.html');
    throw new Error('Missing rider_phone');
}
const riderAvatar = localStorage.getItem('rider_avatar') || 'https://ui-avatars.com/api/?name=Rider&background=128c7e&color=fff';

let mediaRecorder;
let audioChunks = [];
let recordingTimer = null;
let recordingStart = null;
let isPaused = false;
let previewFile = null;

let selectionMode = false;
let selectedIds = new Set();
let pendingMsgId = null;
let confirmCb = null;
let cameraStream = null;
let cameraFacing = 'environment';

let pendingUploads = {};
let activeMediaUrl = null;
let activeMediaType = null;

// Editor State
let editorState = {
    canvas: null, ctx: null, img: null, file: null, tool: 'pen', color: '#00a884', lineWidth: 5,
    drawing: false, startX: 0, startY: 0, history: [],
    isCropping: false, cropBox: { x: 0, y: 0, w: 100, h: 100 }
};

// ================================================================
//  Toast helper
// ================================================================
function showWaToast(msg) {
    const t = document.createElement('div');
    t.textContent = msg;
    t.style.cssText =
        'position:fixed;bottom:90px;left:50%;transform:translateX(-50%);' +
        'background:rgba(0,0,0,.85);color:#fff;padding:10px 18px;' +
        'border-radius:20px;font-size:13px;z-index:99999;pointer-events:none;' +
        'max-width:80%;text-align:center;box-shadow:0 4px 12px rgba(0,0,0,.3);';
    document.body.appendChild(t);
    setTimeout(() => t.remove(), 2000);
}

// ================================================================
//  Back button
// ================================================================
function goBack() {
    if (selectionMode) return cancelSelection();
    if (history.length > 1) history.back();
    else showWaToast('No previous page');
}

// ================================================================
//  IndexedDB (Local File Cache)
// ================================================================
const DB_NAME = 'FasterRiderMedia';
const DB_STORE = 'files';
let dbPromise = null;

function getDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = e => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains(DB_STORE)) db.createObjectStore(DB_STORE);
        };
        req.onsuccess = e => resolve(e.target.result);
        req.onerror = e => reject(e.target.error);
    });
    return dbPromise;
}

async function saveBlobToDB(url, blob) {
    try {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB_STORE, 'readwrite');
            tx.objectStore(DB_STORE).put(blob, url);
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) { console.warn('DB save failed', e); }
}

async function getBlobFromDB(url) {
    try {
        const db = await getDB();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(DB_STORE, 'readonly');
            const req = tx.objectStore(DB_STORE).get(url);
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => reject(req.error);
        });
    } catch (e) { return null; }
}

// ================================================================
//  Cache & LocalStorage
// ================================================================
const CACHE_KEY = 'chat_cache_' + orderId;
const MAX_CACHE = 200;

function readCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; } catch { return []; }
}
function writeCache(arr) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-MAX_CACHE))); } catch {}
}
function lastTs(arr) {
    let mx = null;
    for (const m of arr) if (m.created_at && (!mx || m.created_at > mx)) mx = m.created_at;
    return mx;
}
function addTempToCache(msg) {
    let cache = readCache();
    if (!cache.some(m => m.id === msg.id)) { cache.push(msg); writeCache(cache); }
}
function removeTempFromCache(id) {
    writeCache(readCache().filter(m => m.id !== id));
}
function cleanCacheOnLoad() {
    let cache = readCache();
    let changed = false;
    cache.forEach(m => {
        if ((m.status === 'uploading' || m.status === 'failed') && m.file_url && m.file_url.startsWith('blob:')) {
            m.file_url = null; m.status = 'failed'; changed = true;
        }
    });
    if (changed) writeCache(cache);
}

// ================================================================
//  Utils
// ================================================================
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function formatSize(bytes) {
    if (!bytes) return '0 B';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' kB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
function getTypeFromFile(file) {
    const mime = file.type || '';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'voice';
    return 'document';
}

// ================================================================
//  Upload Wrapper
// ================================================================
async function uploadToR2WithProgress(file, opts = {}) {
    const onProgress = opts.onProgress || (() => {});
    const estMs = Math.max(2000, (file.size / (1024 * 1024)) * 500);
    const started = Date.now();
    let realP = null;
    const tick = setInterval(() => {
        if (realP !== null) { onProgress(realP); return; }
        onProgress(Math.min(92, ((Date.now() - started) / estMs) * 92));
    }, 200);
    try {
        const url = await uploadToR2(file, 'chat-media', {
            idFolder: opts.idFolder, mediaType: opts.mediaType, maxSizeMB: opts.maxSizeMB,
            onProgress: (p) => {
                if (typeof p === 'number') realP = p;
                else if (p && typeof p.percent === 'number') realP = p.percent;
            }
        });
        clearInterval(tick);
        onProgress(100);
        saveBlobToDB(url, file);
        return url;
    } catch (e) { clearInterval(tick); throw e; }
}

// ================================================================
//  Render Bubbles
// ================================================================
function renderBubble(m) {
    const isMe = m.sender_phone === riderPhone;
    const time = m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Just now';
    const sel = selectedIds.has(m.id) ? ' selected' : '';
    const uploading = m.status === 'uploading';
    const failed = m.status === 'failed';

    let metaHtml = '';
    if (uploading) {
        metaHtml = `<i class="fas fa-clock text-gray-400"></i>`;
    } else if (failed) {
        metaHtml = `<i class="fas fa-exclamation-circle text-red-500"></i>`;
    } else {
        metaHtml = `${time} ${isMe ? (m.status === 'seen' ? '<i class="fas fa-check-double tick-blue"></i>' : m.status === 'delivered' ? '<i class="fas fa-check-double"></i>' : '<i class="fas fa-check"></i>') : ''}`;
    }

    let mediaHtml = '';
    let showText = m.message && m.type !== 'document' && m.type !== 'voice';

    // ─── VOICE ───────────────────────────────────
    if (m.type === 'voice') {
        showText = false;
        if (uploading) {
            mediaHtml = `<div class="wa-voice-bubble"><div class="w-10 h-10 rounded-full border-2 border-[#00a884] border-t-transparent animate-spin"></div><div class="flex-1"><div class="h-4 bg-gray-200 rounded w-3/4 mb-2"></div><div class="h-3 bg-gray-200 rounded w-1/2"></div></div></div>`;
        } else if (failed) {
            mediaHtml = `<div class="wa-voice-bubble" data-retry-id="${escapeHtml(m.id)}" onclick="retryUpload(this.dataset.retryId)"><div class="w-10 h-10 rounded-full border-2 border-red-500 flex items-center justify-center text-red-500"><i class="fas fa-redo"></i></div><div class="flex-1 text-red-500 text-sm font-semibold">Tap to resend</div></div>`;
        } else if (m.file_url) {
            const urlAttr = escapeHtml(m.file_url);
            mediaHtml = `<div class="wa-voice-bubble">
                <div class="wa-voice-left"><img src="${riderAvatar}" class="wa-voice-avatar"><div class="wa-voice-mic-badge"><i class="fas fa-microphone"></i></div></div>
                <div class="wa-voice-body">
                    <div class="wa-voice-top">
                        <button class="wa-play-btn" data-url="${urlAttr}" onclick="toggleAudio(this, this.dataset.url)"><i class="fas fa-play"></i></button>
                        <button class="wa-speed-btn" data-url="${urlAttr}" onclick="toggleSpeed(this, this.dataset.url)" style="display: none;">1x</button>
                        <div class="wa-waveform" data-url="${urlAttr}" onclick="seekAudio(event, this.dataset.url)">
                            <div class="wa-waveform-bg"></div><div class="wa-waveform-progress"></div><div class="wa-waveform-dot"></div>
                        </div>
                    </div>
                    <div class="wa-voice-bottom"><span class="wa-voice-duration" data-loaded="false" data-url="${urlAttr}">0:00</span><span>${metaHtml}</span></div>
                </div>
            </div>`;
        }
    }
    // ─── TEXT FAILED ─────────────────────────────
    else if (failed && m.type === 'text') {
        showText = true;
        metaHtml = `<span style="color:#dc2626;cursor:pointer;font-weight:600;" data-retry-text="${escapeHtml(m.id)}" onclick="retryTextSend(this.dataset.retryText)"><i class="fas fa-redo"></i> Retry</span>`;
    }
    // ─── MEDIA FAILED ────────────────────────────
    else if (failed) {
        showText = false;
        mediaHtml = `<div class="p-3 text-center text-red-500 text-xs cursor-pointer border border-red-200 rounded bg-red-50" data-retry-id="${escapeHtml(m.id)}" onclick="retryUpload(this.dataset.retryId)"><i class="fas fa-exclamation-triangle text-xl mb-1"></i><br>Upload failed. Tap to retry.</div>`;
    }
    // ─── UPLOADING ───────────────────────────────
    else if (uploading && m.type !== 'text') {
        if (m.file_url && m.type === 'image') {
            mediaHtml = `<div class="media-container"><img src="${m.file_url}" class="bubble-media" style="opacity:0.7;"><div class="wa-spinner-overlay"><div class="wa-spinner"></div></div></div>`;
        } else {
            mediaHtml = `<div class="media-container"><div class="wa-spinner"></div></div>`;
        }
    }
    // ─── IMAGE ───────────────────────────────────
    else if (m.type === 'image' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <img src="${escapeHtml(m.file_url)}" class="bubble-media" loading="lazy"
                 data-url="${escapeHtml(m.file_url)}"
                 onclick="openFullScreenImage(this.dataset.url, 'image')"
                 onload="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()"
                 onerror="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()">
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    }
    // ─── VIDEO (spinner removed on metadata) ─────
    else if (m.type === 'video' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <video controls preload="metadata" src="${escapeHtml(m.file_url)}" class="bubble-media"
                   onloadedmetadata="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()"
                   onerror="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()"></video>
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    }
    // ─── DOCUMENT (data-attr escaping) ───────────
    else if (m.type === 'document' && m.file_url) {
        const fname = m.message || 'Document.pdf';
        let ext = fname.split('.').pop().toUpperCase();
        if (ext.length > 4) ext = 'FILE';
        let iconBg = '#6b7280';
        if (ext === 'PDF') iconBg = '#dc2626';
        else if (ext === 'DOC' || ext === 'DOCX') iconBg = '#2563eb';
        else if (ext === 'XLS' || ext === 'XLSX') iconBg = '#16a34a';
        else if (ext === 'ZIP' || ext === 'RAR') iconBg = '#d97706';

        mediaHtml = `<div class="wa-doc-bubble"
            data-doc-url="${escapeHtml(m.file_url)}"
            data-doc-name="${escapeHtml(fname)}"
            onclick="openDocumentPreview(this.dataset.docUrl, this.dataset.docName)">
            <div class="wa-doc-icon" style="background:${iconBg}">
                <span style="position:relative;z-index:1;">${ext}</span>
            </div>
            <div class="wa-doc-info">
                <div class="wa-doc-name">${escapeHtml(fname)}</div>
                <div class="wa-doc-size">${m._fileSize ? formatSize(m._fileSize) : ''} • ${ext}</div>
            </div>
        </div>`;
    }

    const checkbox = selectionMode ? '<div class="select-checkbox"></div>' : '';
    const outerMetaHtml = (m.type === 'voice') ? '' : `<div class="bubble-meta">${metaHtml}</div>`;

    return `<div data-mid="${escapeHtml(m.id)}" data-type="${m.type || 'text'}" class="${isMe ? 'bubble-out' : 'bubble-in'} bubble${sel}${failed ? ' failed' : ''}">
        ${checkbox} ${mediaHtml} ${showText ? `<p class="bubble-text">${escapeHtml(m.message)}</p>` : ''} ${outerMetaHtml}
    </div>`;
}

function renderAll(arr) {
    const box = document.getElementById('chatBox');
    box.innerHTML = arr.map(renderBubble).join('');
    box.scrollTop = box.scrollHeight;
}
function appendBubble(m) {
    const box = document.getElementById('chatBox');
    box.insertAdjacentHTML('beforeend', renderBubble(m));
    box.scrollTop = box.scrollHeight;
}

// ================================================================
//  RETRY
// ================================================================
function retryUpload(tempId) {
    const p = pendingUploads[tempId];
    if (!p) {
        showWaToast('File data lost. Please send again.');
        return;
    }
    const b = document.querySelector(`[data-mid="${tempId}"]`);
    if (b) b.outerHTML = renderBubble({
        id: tempId, sender_phone: riderPhone, message: p.caption, type: p.type,
        file_url: p.localUrl, status: 'uploading', _fileSize: p.file.size,
        created_at: new Date().toISOString()
    });
    let cache = readCache(); let idx = cache.findIndex(m => m.id === tempId);
    if (idx > -1) { cache[idx].status = 'uploading'; writeCache(cache); }
    uploadAndSend(p.file, p.type, p.caption, tempId);
}

async function retryTextSend(id) {
    const cache = readCache();
    const msg = cache.find(m => m.id === id);
    if (!msg || !msg.message) return;
    document.querySelector(`[data-mid="${id}"]`)?.remove();
    removeTempFromCache(id);

    const tempId = 'tmp_' + Date.now();
    const tempMsg = {
        id: tempId, sender_phone: riderPhone, message: msg.message,
        type: 'text', file_url: null, status: 'uploading',
        created_at: new Date().toISOString()
    };
    appendBubble(tempMsg); addTempToCache(tempMsg);
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone,
            receiver_phone: customerPhone,
            message: msg.message, type: 'text', file_url: null, status: 'sent'
        }]).select().single();
        if (error) throw error;
        removeTempFromCache(tempId);
        const c = readCache();
        if (!c.some(m => m.id === data.id)) { c.push(data); writeCache(c); }
        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        appendBubble(data);

        triggerOrderPush(msg.message, 'text');
    } catch (e) {
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) b.outerHTML = renderBubble({ ...tempMsg, status: 'failed' });
    }
}
// ================================================================
//  UPLOAD & SEND
// ================================================================
async function uploadAndSend(file, type, caption = '', existingId = null) {
    const tempId = existingId || 'tmp_' + Date.now();
    const localUrl = (type === 'image' || type === 'video') ? URL.createObjectURL(file) : null;
    pendingUploads[tempId] = { file, type, caption, localUrl };

    const tempMsg = {
        id: tempId, sender_phone: riderPhone, message: caption || file.name,
        type, file_url: localUrl, status: 'uploading', _fileSize: file.size,
        created_at: new Date().toISOString()
    };
    if (!existingId) { appendBubble(tempMsg); addTempToCache(tempMsg); }

    let retries = 3; let success = false; let url = null;
    while (retries > 0 && !success) {
        try {
            url = await uploadToR2WithProgress(file, { idFolder: orderId, mediaType: type, maxSizeMB: 25 });
            success = true;
        } catch (e) {
            retries--;
            if (retries > 0) await new Promise(r => setTimeout(r, 2000));
        }
    }

        if (success) {
        removeTempFromCache(tempId);
        delete pendingUploads[tempId];

        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone,
            receiver_phone: customerPhone,
            message: caption || file.name, type, file_url: url, status: 'sent'
        }]).select().single();

        if (!error && data) {
            const cache = readCache();
            if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); }

            if (activeMediaUrl === localUrl) {
                activeMediaUrl = url;
                document.getElementById('fullScreenImage').src = url;
            }

            const oldBubble = document.querySelector(`[data-mid="${tempId}"]`);
            if (oldBubble) {
                if (type === 'image' || type === 'video') {
                    oldBubble.dataset.mid = data.id;
                    const spinner = oldBubble.querySelector('.wa-spinner-overlay');
                    if (spinner) spinner.remove();
                    const img = oldBubble.querySelector('.bubble-media');
                    if (img) {
                        img.style.opacity = '1';
                        img.setAttribute('data-url', url);
                        img.setAttribute('onclick', `openFullScreenImage(this.dataset.url, '${type}')`);
                    }
                    const meta = oldBubble.querySelector('.bubble-meta');
                    if (meta) meta.innerHTML = `${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} <i class="fas fa-check"></i>`;
                } else {
                    oldBubble.outerHTML = renderBubble({ ...data, _fileSize: file.size });
                }
            } else {
                appendBubble({ ...data, _fileSize: file.size });
            }
            if (localUrl) URL.revokeObjectURL(localUrl);

            triggerOrderPush(caption || file.name, type, url);
        } else if (error) {
            const b = document.querySelector(`[data-mid="${tempId}"]`);
            if (b) b.outerHTML = renderBubble({ ...tempMsg, file_url: localUrl, status: 'failed' });
        }
    } else {
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) b.outerHTML = renderBubble({ ...tempMsg, file_url: localUrl, status: 'failed' });
        let cache = readCache(); let idx = cache.findIndex(m => m.id === tempId);
        if (idx > -1) { cache[idx].status = 'failed'; writeCache(cache); }
    }
}
// ================================================================
//  Load & Send
// ================================================================
async function loadMessages() {
    if (!orderId) return;
    cleanCacheOnLoad();
    let cache = readCache();
    if (cache.length) renderAll(cache);
    try {
        let q = _supabase.from('order_chats').select('*').eq('order_id', orderId).order('created_at', { ascending: true });
        const since = lastTs(cache.filter(m => m.status !== 'uploading' && m.status !== 'failed'));
        if (since) q = q.gte('created_at', since); else q = q.limit(MAX_CACHE);
        const { data, error } = await q;
        if (error) throw error;
        if (data && data.length) {
            const ids = new Set(cache.map(m => m.id));
            const fresh = data.filter(m => !ids.has(m.id));
            if (fresh.length) {
                cache = cache.concat(fresh).sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
                writeCache(cache);
                if (since) fresh.forEach(appendBubble); else renderAll(cache);
            }
        } else if (!cache.length) {
            document.getElementById('chatBox').innerHTML = '<p class="text-center text-xs text-gray-500 mt-4">No messages yet</p>';
        }
    } catch (e) { console.error(e); }
}

async function sendMsg(type, content = '', fUrl = null) {
    if (type !== 'text') { await sendUploadedMedia(type, fUrl, content); return; }
    const inp = document.getElementById('msgInp');
    const text = content || inp.value.trim();
    if (!text) return;
    const tempId = 'tmp_' + Date.now();
    const tempMsg = {
        id: tempId, sender_phone: riderPhone, message: text, type: 'text',
        file_url: null, status: 'uploading', created_at: new Date().toISOString()
    };
    appendBubble(tempMsg); addTempToCache(tempMsg);
    inp.value = ''; inp.style.height = '44px'; toggleButtons();

    try {
        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone,
            receiver_phone: customerPhone,
            message: text, type: 'text', file_url: null, status: 'sent'
        }]).select().single();
        if (error) throw error;
        const oldBubble = document.querySelector(`[data-mid="${tempId}"]`);
        removeTempFromCache(tempId);
        const cache = readCache();
        if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); }

        if (oldBubble) {
            oldBubble.dataset.mid = data.id;
            const meta = oldBubble.querySelector('.bubble-meta');
            if (meta) meta.innerHTML = `${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} <i class="fas fa-check"></i>`;
        } else appendBubble(data);

        triggerOrderPush(text, 'text');
    } catch (e) {
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) b.outerHTML = renderBubble({ ...tempMsg, status: 'failed' });
        let cache = readCache(); let idx = cache.findIndex(m => m.id === tempId);
        if (idx > -1) { cache[idx].status = 'failed'; writeCache(cache); }
    }
}

async function sendUploadedMedia(type, url, messageText = '') {
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone,
            receiver_phone: customerPhone,
            message: messageText,
            type, file_url: url, status: 'sent'
        }]).select().single();
        if (error) throw error;
        const cache = readCache();
        if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); appendBubble(data); }

        triggerOrderPush(messageText, type, url);
    } catch (e) { showWaToast('Send failed: ' + e.message); }
}

// ================================================================
//  Camera
// ================================================================
async function openCamera() {
    document.getElementById('attachMenu').classList.add('hidden');
    try {
        if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
        cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: cameraFacing }, audio: false });
        document.getElementById('cameraVideo').srcObject = cameraStream;
        document.getElementById('cameraModal').classList.remove('hidden');
        
        // YEH NAYI LINE ADD HUI HAI BACK BUTTON FIX KE LIYE
        history.pushState({ modal: 'camera' }, ''); 
        
    } catch (e) {
        document.getElementById('alertMsg').innerText = "Camera error: " + e.message;
        document.getElementById('chatAlertModal').classList.remove('hidden');
    }
}
function closeCamera(back = true) {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    document.getElementById('cameraModal').classList.add('hidden');
    
    // History state clear karne ke liye
    if (back && history.state && history.state.modal === 'camera') {
        history.back();
    }
}

function switchCamera() {
    cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
    openCamera();
}
function capturePhoto() {
    const v = document.getElementById('cameraVideo');
    
    // Agar camera abhi load nahi hua to photo nahi lega
    if (!v.videoWidth || !v.videoHeight) {
        showWaToast('Camera is loading. Please wait...');
        return;
    }

    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    
    c.toBlob(blob => {
        if (!blob) {
            showWaToast('Failed to capture photo.');
            return;
        }
        const file = new File([blob], 'camera.jpg', { type: 'image/jpeg' });
        
        // 1. Camera stream band karein aur popup hide karein
        if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
        document.getElementById('cameraModal').classList.add('hidden');
        
        // 2. History se camera state hatayein (Back button jaisa behave karega)
        if (history.state && history.state.modal === 'camera') {
            history.back();
        }
        
        // 3. Thoda wait karke Preview kholain taake history stable ho jaye
        setTimeout(() => {
            openMediaPreview(file); 
        }, 300);
        
    }, 'image/jpeg', 0.92);
}

// ================================================================
//  Preview, Viewer & Document
// ================================================================
function handleFilePick(input) {
    if (!input.files || !input.files.length) return;
    const file = input.files[0];
    openMediaPreview(file);
    // File ko preview me bhejne ke baad reset karenge taake mobile me file na ghum ho
    setTimeout(() => { try { input.value = ''; } catch (e) {} }, 1000);
}

function openMediaPreview(file) {
    try {
        previewFile = file;
        const type = getTypeFromFile(file);
        const imgEl = document.getElementById('previewImg');
        const docEl = document.getElementById('docPreviewImg');
        const editBtns = document.getElementById('previewEditBtns'); 

        if (type === 'image') {
            imgEl.src = URL.createObjectURL(file);
            imgEl.classList.remove('hidden');
            docEl.classList.add('hidden');
            if (editBtns) editBtns.style.display = 'flex';
        } 
        else if (type === 'video') {
            const url = URL.createObjectURL(file);
            imgEl.classList.add('hidden');
            docEl.classList.remove('hidden');
            if (editBtns) editBtns.style.display = 'none';
            docEl.innerHTML = `<video src="${url}" controls playsinline style="max-width:100%; max-height:70vh; border-radius:8px; box-shadow:0 4px 12px rgba(0,0,0,0.5);"></video>`;
        } 
        else if (type === 'document') {
            imgEl.classList.add('hidden');
            docEl.classList.remove('hidden');
            if (editBtns) editBtns.style.display = 'none';

            const fname = file.name;
            let ext = fname.split('.').pop().toUpperCase();
            if (ext.length > 4) ext = 'FILE';
            let iconBg = ext === 'PDF' ? '#dc2626' : ext.includes('DOC') ? '#2563eb' : ext.includes('XLS') ? '#16a34a' : '#6b7280';

            docEl.innerHTML = `<div style="text-align:center;">
                <div style="width:80px;height:100px;background:${iconBg};border-radius:8px;display:flex;align-items:center;justify-content:center;color:white;font-size:20px;font-weight:bold;margin:0 auto 10px;box-shadow:0 4px 6px rgba(0,0,0,0.3);">
                    <span style="position:relative; z-index:1;">${ext}</span>
                </div>
                <p style="color:white;font-size:14px;font-weight:600;word-break:break-all;max-width:250px;margin:0 auto;">${escapeHtml(fname)}</p>
                <p style="color:#9ca3af;font-size:12px;margin-top:4px;">${formatSize(file.size)} • ${ext}</p>
            </div>`;
        } 
        else {
            uploadAndSend(file, type);
            return;
        }

        document.getElementById('captionInput').value = '';
        document.getElementById('imagePreviewModal').classList.remove('hidden');
        
        // Hamesha naya state push karein
        history.pushState({ modal: 'preview', depth: 1 }, '');

    } catch (e) {
        console.error('Preview Error:', e);
        showWaToast('Preview error: ' + e.message);
    }
}
function sendFromPreview() {
    const caption = document.getElementById('captionInput').value.trim();
    const file = previewFile;
    const previewSrc = document.getElementById('previewImg').src;

    document.getElementById('imagePreviewModal').classList.add('hidden');
    previewFile = null;
    if (history.state && history.state.depth) history.go(-history.state.depth);
    setTimeout(() => { if (previewSrc.startsWith('blob:')) URL.revokeObjectURL(previewSrc); }, 300);

    const type = getTypeFromFile(file);
    uploadAndSend(file, type, caption);
}

function openDocumentPreview(url, name) {
    activeMediaUrl = url; activeMediaType = 'document';
    document.getElementById('fullScreenImage').classList.add('hidden');
    document.getElementById('viewerEditBtn').style.display = 'none';

    const iframe = document.getElementById('docViewer');
    iframe.src = `https://docs.google.com/gview?url=${encodeURIComponent(url)}&embedded=true`;
    iframe.classList.remove('hidden');

    document.getElementById('imageViewerModal').classList.remove('hidden');
    history.pushState({ modal: 'viewer', depth: 1 }, '');
}

function openFullScreenImage(url, type) {
    activeMediaUrl = url; activeMediaType = type;
    document.getElementById('fullScreenImage').classList.remove('hidden');
    document.getElementById('docViewer').classList.add('hidden');
    document.getElementById('docViewer').src = '';
    document.getElementById('fullScreenImage').src = url;
    document.getElementById('viewerEditBtn').style.display = 'block';
    document.getElementById('imageViewerModal').classList.remove('hidden');
    history.pushState({ modal: 'viewer', depth: 1 }, '');
    getBlobFromDB(url).then(b => {
        if (!b) fetch(url).then(r => r.blob()).then(blob => saveBlobToDB(url, blob)).catch(() => {});
    });
}

// Download & Share
async function downloadMedia() {
    if (!activeMediaUrl) return;
    try {
        let b = await getBlobFromDB(activeMediaUrl);
        if (!b) {
            const r = await fetch(activeMediaUrl);
            b = await r.blob();
            saveBlobToDB(activeMediaUrl, b);
        }
        const ext = (b.type.split('/')[1] || 'bin').split(';')[0];
        const l = document.createElement('a');
        l.href = URL.createObjectURL(b);
        l.download = `FR_${Date.now()}.${ext}`;
        document.body.appendChild(l);
        l.click();
        document.body.removeChild(l);
        setTimeout(() => URL.revokeObjectURL(l.href), 1000);
    } catch (e) {
        window.open(activeMediaUrl, '_blank');
    }
}

async function shareFileFromUrl(url, customName = null) {
    if (!url) throw new Error('No file URL');
    if (!navigator.share) throw new Error('Aapka browser share support nahi karta.');

    let blob = await getBlobFromDB(url);
    if (!blob) {
        try {
            const r = await fetch(url);
            if (r.ok) { blob = await r.blob(); saveBlobToDB(url, blob); }
        } catch (err) { console.warn('Blob fetch failed:', err); }
    }

    if (blob && navigator.canShare) {
        try {
            const ext = (blob.type.split('/')[1] || 'bin').split(';')[0];
            const name = customName || `file_${Date.now()}.${ext}`;
            const file = new File([blob], name, { type: blob.type });
            if (navigator.canShare({ files: [file] })) {
                await navigator.share({ files: [file], title: 'Faster Rider' });
                return;
            }
        } catch (fileErr) {
            if (fileErr.name === 'AbortError') throw fileErr;
        }
    }
    await navigator.share({ title: 'Faster Rider', url: url });
}

async function shareMedia() {
    if (!activeMediaUrl) return;
    try {
        if (activeMediaType === 'document') {
            const msg = readCache().find(m => m.file_url === activeMediaUrl);
            await shareFileFromUrl(activeMediaUrl, msg ? msg.message : 'document');
        } else {
            await shareFileFromUrl(activeMediaUrl);
        }
    } catch (e) {
        if (e.name === 'AbortError') return;
        showWaToast('Share failed. Downloading...');
        downloadMedia();
    }
}

async function shareMessageAction() {
    const id = pendingMsgId;
    closeActionSheet();
    const msg = readCache().find(m => m.id === id);
    if (!msg) return;
    try {
        if (msg.type === 'text') {
            if (navigator.share) await navigator.share({ title: 'Message', text: msg.message });
            else { await navigator.clipboard.writeText(msg.message); showWaToast('Copied!'); }
        } else if (msg.file_url) {
            await shareFileFromUrl(msg.file_url, msg.message);
        }
    } catch (e) {
        if (e.name === 'AbortError') return;
        showWaToast('Share failed');
    }
}

// ================================================================
//  Editor & Crop
// ================================================================
function openEditorFromViewer() {
    if (!activeMediaUrl) return;
    fetch(activeMediaUrl).then(res => res.blob()).then(blob => {
        const file = new File([blob], 'edit.jpg', { type: blob.type });
        document.getElementById('imageViewerModal').classList.add('hidden');
        openEditorForFile(file);
        history.pushState({ modal: 'editor', depth: 2 }, '');
    });
}
function openEditorForPreview(initialTool = 'pen') {
    if (!previewFile) return;
    document.getElementById('imagePreviewModal').classList.add('hidden');
    openEditorForFile(previewFile, initialTool);
    history.pushState({ modal: 'editor', depth: 2 }, '');
}

function openEditorForFile(file, initialTool = 'pen') {
    const reader = new FileReader();
    reader.onload = e => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.getElementById('editorCanvas');
            const r = Math.min(window.innerWidth / img.width, (window.innerHeight - 150) / img.height, 1);
            canvas.width = Math.round(img.width * r); canvas.height = Math.round(img.height * r);
            const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            editorState = {
                canvas, ctx, img, file, tool: 'pen', color: '#00a884', lineWidth: 5,
                drawing: false, startX: 0, startY: 0,
                history: [ctx.getImageData(0, 0, canvas.width, canvas.height)],
                isCropping: false,
                cropBox: { x: 0, y: 0, w: canvas.width, h: canvas.height }
            };
            document.getElementById('imageEditor').classList.remove('hidden');
            document.getElementById('colorPicker').value = '#00a884';
            document.getElementById('brushSize').value = 5;
            
            // ✅ Yahan hum select karte hain ke kaunsa tool khule
            setEditorTool(initialTool); 
            
            attachEditorEvents();
            attachCropEvents();
            setTimeout(() => updateCropBoxUI(), 100);
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}

function setEditorTool(tool) {
    editorState.tool = tool;
    document.getElementById('toolPen').className = tool === 'pen' ? 'p-3 bg-white/20 rounded-full' : 'p-3';
    document.getElementById('toolText').className = tool === 'text' ? 'p-3 bg-white/20 rounded-full' : 'p-3';
    document.getElementById('toolCrop').className = tool === 'crop' ? 'p-3 bg-white/20 rounded-full' : 'p-3';

    const cropOverlay = document.getElementById('editorCropOverlay');
    if (tool === 'crop') {
        editorState.isCropping = true;
        cropOverlay.classList.remove('hidden');
        updateCropBoxUI();
    } else {
        editorState.isCropping = false;
        cropOverlay.classList.add('hidden');
    }
}

function updateCropBoxUI() {
    if (!editorState.isCropping) return;
    const overlay = document.getElementById('editorCropOverlay');
    const canvas = editorState.canvas;
    const rect = canvas.getBoundingClientRect();
    const parentRect = canvas.parentElement.getBoundingClientRect();
    const offsetX = rect.left - parentRect.left;
    const offsetY = rect.top - parentRect.top;
    const scaleX = rect.width / canvas.width;
    const scaleY = rect.height / canvas.height;
    const box = editorState.cropBox;
    overlay.style.left = (offsetX + box.x * scaleX) + 'px';
    overlay.style.top = (offsetY + box.y * scaleY) + 'px';
    overlay.style.width = (box.w * scaleX) + 'px';
    overlay.style.height = (box.h * scaleY) + 'px';
}

function saveEditorAndPreview() {
    let file = null;
    if (editorState.isCropping) {
        const { canvas, cropBox } = editorState;
        const croppedCanvas = document.createElement('canvas');
        croppedCanvas.width = cropBox.w; croppedCanvas.height = cropBox.h;
        croppedCanvas.getContext('2d').drawImage(canvas, cropBox.x, cropBox.y, cropBox.w, cropBox.h, 0, 0, cropBox.w, cropBox.h);
        croppedCanvas.toBlob(blob => {
            file = new File([blob], 'edited.jpg', { type: 'image/jpeg' });
            finishEditor(file);
        }, 'image/jpeg', 0.9);
    } else {
        editorState.canvas.toBlob(blob => {
            file = new File([blob], 'edited.jpg', { type: 'image/jpeg' });
            finishEditor(file);
        }, 'image/jpeg', 0.9);
    }
}
function finishEditor(file) {
    history.replaceState({ modal: 'preview', depth: (history.state?.depth || 1) }, '');
    document.getElementById('imageEditor').classList.add('hidden');
    previewFile = file;
    document.getElementById('previewImg').src = URL.createObjectURL(file);
    document.getElementById('captionInput').value = '';
    document.getElementById('imagePreviewModal').classList.remove('hidden');
}

function attachEditorEvents() {
    const canvas = editorState.canvas;
    if (canvas._attached) return; canvas._attached = true;
    document.getElementById('colorPicker').oninput = (e) => editorState.color = e.target.value;
    document.getElementById('brushSize').oninput = (e) => editorState.lineWidth = parseInt(e.target.value);

    const getPos = e => {
        const r = canvas.getBoundingClientRect();
        const p = e.touches ? e.touches[0] : e.changedTouches ? e.changedTouches[0] : e;
        return { x: (p.clientX - r.left) * (canvas.width / r.width), y: (p.clientY - r.top) * (canvas.height / r.height) };
    };

    const start = e => {
        e.preventDefault(); if (editorState.isCropping) return;
        const pos = getPos(e);
        editorState.drawing = true; editorState.startX = pos.x; editorState.startY = pos.y;
        editorState.history.push(editorState.ctx.getImageData(0, 0, canvas.width, canvas.height));
        if (editorState.history.length > 30) editorState.history.shift();
        if (editorState.tool === 'text') {
            const t = prompt('Enter text:');
            if (t) {
                const ctx = editorState.ctx;
                ctx.font = 'bold 24px sans-serif';
                ctx.fillStyle = editorState.color;
                ctx.fillText(t, pos.x, pos.y);
            }
            editorState.drawing = false; return;
        }
        if (editorState.tool === 'pen') {
            const ctx = editorState.ctx;
            ctx.beginPath(); ctx.moveTo(pos.x, pos.y);
            ctx.strokeStyle = editorState.color; ctx.lineWidth = editorState.lineWidth;
            ctx.lineCap = 'round'; ctx.lineJoin = 'round';
        }
    };
    const move = e => {
        if (!editorState.drawing || editorState.isCropping) return;
        e.preventDefault();
        const pos = getPos(e);
        if (editorState.tool === 'pen') { editorState.ctx.lineTo(pos.x, pos.y); editorState.ctx.stroke(); }
    };
    const end = () => { editorState.drawing = false; };

    canvas.addEventListener('mousedown', start); canvas.addEventListener('mousemove', move); canvas.addEventListener('mouseup', end); canvas.addEventListener('mouseleave', end);
    canvas.addEventListener('touchstart', start, { passive: false }); canvas.addEventListener('touchmove', move, { passive: false }); canvas.addEventListener('touchend', end);
}

function attachCropEvents() {
    const overlay = document.getElementById('editorCropOverlay');
    const handles = overlay.querySelectorAll('.crop-handle');
    let activeHandle = null;
    let startX, startY, startBox;

    const onStart = (e, handle = null) => {
        if (!editorState.isCropping) return;
        e.preventDefault(); e.stopPropagation();
        activeHandle = handle;
        const p = e.touches ? e.touches[0] : e;
        startX = p.clientX; startY = p.clientY;
        startBox = { ...editorState.cropBox };

        document.addEventListener('mousemove', onMove, { passive: false });
        document.addEventListener('mouseup', onEnd);
        document.addEventListener('touchmove', onMove, { passive: false });
        document.addEventListener('touchend', onEnd);
    };

    const onMove = (e) => {
        if (!activeHandle && !editorState.isCropping) return;
        if (e.cancelable) e.preventDefault();
        const p = e.touches ? e.touches[0] : e;
        const dx = p.clientX - startX; const dy = p.clientY - startY;
        const canvasRect = editorState.canvas.getBoundingClientRect();
        const scaleX = editorState.canvas.width / canvasRect.width;
        const scaleY = editorState.canvas.height / canvasRect.height;
        const dxCanvas = dx * scaleX; const dyCanvas = dy * scaleY;
        const box = { ...startBox };

        if (!activeHandle) {
            box.x = Math.max(0, Math.min(editorState.canvas.width - box.w, box.x + dxCanvas));
            box.y = Math.max(0, Math.min(editorState.canvas.height - box.h, box.y + dyCanvas));
        } else {
            if (activeHandle === 'tl' || activeHandle === 'bl') {
                const newW = box.w - dxCanvas;
                if (newW > 30 && box.x + newW <= editorState.canvas.width) { box.w = newW; box.x += dxCanvas; }
            }
            if (activeHandle === 'tr' || activeHandle === 'br') {
                const newW = box.w + dxCanvas;
                if (newW > 30 && box.x + newW <= editorState.canvas.width) { box.w = newW; }
            }
            if (activeHandle === 'tl' || activeHandle === 'tr') {
                const newH = box.h - dyCanvas;
                if (newH > 30 && box.y + newH <= editorState.canvas.height) { box.h = newH; box.y += dyCanvas; }
            }
            if (activeHandle === 'bl' || activeHandle === 'br') {
                const newH = box.h + dyCanvas;
                if (newH > 30 && box.y + newH <= editorState.canvas.height) { box.h = newH; }
            }
        }
        editorState.cropBox = box;
        updateCropBoxUI();
    };

    const onEnd = () => {
        activeHandle = null;
        document.removeEventListener('mousemove', onMove); document.removeEventListener('mouseup', onEnd);
        document.removeEventListener('touchmove', onMove); document.removeEventListener('touchend', onEnd);
    };

    if (!overlay._attached) {
        overlay._attached = true;
        overlay.addEventListener('mousedown', (e) => onStart(e, null));
        overlay.addEventListener('touchstart', (e) => onStart(e, null), { passive: false });
        handles.forEach(h => {
            const handleType = h.dataset.handle;
            h.addEventListener('mousedown', (e) => onStart(e, handleType));
            h.addEventListener('touchstart', (e) => onStart(e, handleType), { passive: false });
        });
    }
}

function undoDraw() {
    if (editorState.history.length > 1) {
        editorState.history.pop();
        editorState.ctx.putImageData(editorState.history[editorState.history.length - 1], 0, 0);
    }
}
function clearDraw() {
    const { ctx, canvas, img } = editorState;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    editorState.history = [ctx.getImageData(0, 0, canvas.width, canvas.height)];
}

// ================================================================
//  History Manager
// ================================================================
window.addEventListener('popstate', (e) => {
    // Camera back button fix
    const camModal = document.getElementById('cameraModal');
    if (camModal && !camModal.classList.contains('hidden')) {
        closeCamera(false);
        return; 
    }

    document.getElementById('imageEditor').classList.add('hidden');
    document.getElementById('imageViewerModal').classList.add('hidden');
    document.getElementById('imagePreviewModal').classList.add('hidden');

    document.getElementById('fullScreenImage').classList.remove('hidden');
    document.getElementById('docViewer').classList.add('hidden');
    document.getElementById('docViewer').src = '';

    if (e.state && e.state.modal === 'editor') {
        document.getElementById('imageEditor').classList.remove('hidden');
    } else if (e.state && e.state.modal === 'viewer') {
        document.getElementById('imageViewerModal').classList.remove('hidden');
    } else if (e.state && e.state.modal === 'preview') {
        document.getElementById('imagePreviewModal').classList.remove('hidden');
    } else {
        activeMediaUrl = null;
        if (previewFile) URL.revokeObjectURL(document.getElementById('previewImg').src);
        previewFile = null;
    }
});

// ================================================================
//  Voice
// ================================================================
async function startVoiceRecord() {
    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            mediaRecorder = new MediaRecorder(stream, { audioBitsPerSecond: 32000 });
            audioChunks = [];
            mediaRecorder.ondataavailable = e => { if (e.data.size > 0) audioChunks.push(e.data); };
            mediaRecorder.start();
            document.getElementById('mainFooter').classList.add('hidden');
            document.getElementById('recordingBar').classList.remove('hidden');
            isPaused = false;
            document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-pause"></i>';
            recordingStart = Date.now();
            const upd = () => {
                const s = Math.floor((Date.now() - recordingStart) / 1000);
                document.getElementById('recordingTime').innerText = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
            };
            upd(); recordingTimer = setInterval(upd, 500);
        } catch (e) {
            document.getElementById('alertMsg').innerText = "Mic error: " + e.message;
            document.getElementById('chatAlertModal').classList.remove('hidden');
        }
    }
}
function togglePauseRecording() {
    if (!mediaRecorder) return;
    if (isPaused) {
        mediaRecorder.resume();
        const parts = document.getElementById('recordingTime').innerText.split(':');
        recordingStart = Date.now() - (parseInt(parts[0]) * 60000 + parseInt(parts[1]) * 1000);
        recordingTimer = setInterval(() => {
            const s = Math.floor((Date.now() - recordingStart) / 1000);
            document.getElementById('recordingTime').innerText = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        }, 500);
        document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-pause"></i>';
    } else {
        mediaRecorder.pause(); clearInterval(recordingTimer);
        document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-play"></i>';
    }
    isPaused = !isPaused;
}
function cancelRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        mediaRecorder.onstop = null;
        mediaRecorder.stop();
        mediaRecorder.stream.getTracks().forEach(t => t.stop());
    }
    clearInterval(recordingTimer);
    document.getElementById('recordingBar').classList.add('hidden');
    document.getElementById('mainFooter').classList.remove('hidden');
}
function stopAndSendRecording() {
    if (!mediaRecorder) return;
    clearInterval(recordingTimer);
    mediaRecorder.onstop = async () => {
        mediaRecorder.stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(audioChunks, { type: 'audio/mp4' });
        const file = new File([blob], `voice_${Date.now()}.m4a`, { type: 'audio/mp4' });
        document.getElementById('recordingBar').classList.add('hidden');
        document.getElementById('mainFooter').classList.remove('hidden');
        await uploadAndSend(file, 'voice');
    };
    mediaRecorder.stop();
}
window.audioStates = {};
function toggleAudio(btn, url) {
    let audioData = window.audioStates[url];
    if (!audioData) {
        const container = btn.closest('.wa-voice-bubble');
        const playBtn = btn;
        const speedBtn = container.querySelector('.wa-speed-btn');
        const waveProgress = container.querySelector('.wa-waveform-progress');
        const waveDot = container.querySelector('.wa-waveform-dot');
        const durationSpan = container.querySelector('.wa-voice-duration');
        
        playBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i>';
        const audio = new Audio(url);
        audioData = { audio, playBtn, speedBtn, waveProgress, waveDot, durationSpan, container };
        window.audioStates[url] = audioData;

        audio.addEventListener('canplay', () => {
            playBtn.innerHTML = '<i class="fas fa-pause"></i>';
            container.classList.add('playing');
            if (speedBtn) speedBtn.style.display = 'block'; // 1x button dikhao
            audio.play();
        });
        
        audio.addEventListener('pause', () => {
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
            if (speedBtn) speedBtn.style.display = 'none'; // 1x button chupao
        });
        
        audio.addEventListener('ended', () => {
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
            if (speedBtn) speedBtn.style.display = 'none'; // 1x button chupao
            waveProgress.style.width = '0%'; waveDot.style.left = '0%';
            
            // End par wapis total duration dikhao
            if (audio.duration && isFinite(audio.duration)) {
                const m = Math.floor(audio.duration / 60);
                const s = Math.floor(audio.duration % 60);
                durationSpan.textContent = `${m}:${s.toString().padStart(2, '0')}`;
            }
        });
        
        audio.addEventListener('timeupdate', () => {
            if (audio.duration && isFinite(audio.duration)) {
                const pct = (audio.currentTime / audio.duration) * 100;
                waveProgress.style.width = pct + '%'; 
                waveDot.style.left = pct + '%';
                
                // Play hote waqt counting (0:01, 0:02)
                const cur = audio.currentTime;
                const m = Math.floor(cur / 60);
                const s = Math.floor(cur % 60);
                durationSpan.textContent = `${m}:${s.toString().padStart(2, '0')}`;
            }
        });
        
        audio.addEventListener('loadedmetadata', () => {
            let dur = audio.duration;
            if (!isFinite(dur) || isNaN(dur)) dur = 0;
            const m = Math.floor(dur / 60);
            const s = Math.floor(dur % 60);
            durationSpan.textContent = `${m}:${s.toString().padStart(2, '0')}`;
        });
        if (audio.duration === Infinity || isNaN(audio.duration)) {
            audio.currentTime = 1e101;
            audio.ontimeupdate = () => {
                audio.ontimeupdate = null;
                audio.currentTime = 0;
                audio.dispatchEvent(new Event('loadedmetadata'));
            };
        }
    } else {
        const { audio, playBtn, container, speedBtn } = audioData;
        if (audio.paused) {
            audio.play();
            playBtn.innerHTML = '<i class="fas fa-pause"></i>';
            container.classList.add('playing');
            if (speedBtn) speedBtn.style.display = 'block';
        } else {
            audio.pause();
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
            if (speedBtn) speedBtn.style.display = 'none';
        }
    }
}
function seekAudio(e, url) {
    e.stopPropagation();
    const audioData = window.audioStates[url]; if (!audioData) return;
    const { audio, waveProgress, waveDot } = audioData;
    const rect = e.currentTarget.getBoundingClientRect();
    const p = e.touches ? e.touches[0] : e;
    const x = p.clientX - rect.left;
    const pct = Math.max(0, Math.min(1, x / rect.width));
    if (audio.duration && isFinite(audio.duration)) {
        audio.currentTime = pct * audio.duration;
        waveProgress.style.width = (pct * 100) + '%';
        waveDot.style.left = (pct * 100) + '%';
    }
}
function toggleSpeed(btn, url) {
    const audioData = window.audioStates[url]; if (!audioData) return;
    const { audio } = audioData;
    let speed = parseFloat(btn.textContent);
    speed = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    audio.playbackRate = speed;
    btn.textContent = speed + 'x';
}

// ================================================================
//  Misc & Actions
// ================================================================
function showMsgActions(id, canEdit) {
    pendingMsgId = id;
    document.getElementById('actEdit').style.display = canEdit ? 'flex' : 'none';
    document.getElementById('msgActionSheet').classList.remove('hidden');
}
function closeActionSheet() {
    document.getElementById('msgActionSheet').classList.add('hidden');
    pendingMsgId = null;
}

function editMessage() {
    const id = pendingMsgId; closeActionSheet();
    const cache = readCache(); const msg = cache.find(m => m.id === id);
    if (!msg) return;
    const newText = prompt('Edit message:', msg.message);
    if (newText === null || !newText.trim() || newText.trim() === msg.message) return;
    (async () => {
        const { data } = await _supabase.from('order_chats').update({ message: newText.trim() }).eq('id', id).select().single();
        const i = cache.findIndex(m => m.id === id);
        if (i >= 0) {
            cache[i] = data; writeCache(cache);
            const el = document.querySelector(`[data-mid="${id}"]`);
            if (el) el.outerHTML = renderBubble(data);
        }
    })();
}

function selectAllMessages() {
    closeActionSheet();
    selectionMode = true;
    selectedIds.clear();
    const cache = readCache();
    cache.forEach(m => selectedIds.add(m.id));
    document.getElementById('selectionBar').classList.replace('hidden', 'flex');
    document.getElementById('headerInfo').classList.add('hidden');
    document.getElementById('headerActions').classList.add('hidden');
    updateSelectionUI();
    renderAll(cache);
}

function deleteOne() {
    const id = pendingMsgId; closeActionSheet();
    showConfirm('Delete message?', 'This will remove it.', async () => {
        await _supabase.from('order_chats').delete().eq('id', id);
        writeCache(readCache().filter(m => m.id !== id));
        document.querySelector(`[data-mid="${id}"]`)?.remove();
    });
}
function startSelection() {
    selectionMode = true;
    selectedIds.clear();
    if (pendingMsgId) selectedIds.add(pendingMsgId);
    closeActionSheet();
    document.getElementById('selectionBar').classList.replace('hidden', 'flex');
    document.getElementById('headerInfo').classList.add('hidden');
    document.getElementById('headerActions').classList.add('hidden');
    updateSelectionUI();
    renderAll(readCache());
}
function cancelSelection() {
    selectionMode = false;
    selectedIds.clear();
    document.getElementById('selectionBar').classList.replace('flex', 'hidden');
    document.getElementById('headerInfo').classList.remove('hidden');
    document.getElementById('headerActions').classList.remove('hidden');
    renderAll(readCache());
}
function updateSelectionUI() {
    document.getElementById('selectionCount').textContent = selectedIds.size;
}
function deleteSelected() {
    if (!selectedIds.size) return;
    const ids = Array.from(selectedIds);
    showConfirm(`Delete ${ids.length} message(s)?`, 'Remove them?', async () => {
        await _supabase.from('order_chats').delete().in('id', ids);
        writeCache(readCache().filter(m => !selectedIds.has(m.id)));
        ids.forEach(id => document.querySelector(`[data-mid="${id}"]`)?.remove());
        cancelSelection();
    });
}
function showConfirm(t, x, cb) {
    document.getElementById('confirmTitle').textContent = t;
    document.getElementById('confirmText').textContent = x;
    confirmCb = cb;
    document.getElementById('confirmModal').classList.remove('hidden');
}
function closeConfirm() {
    document.getElementById('confirmModal').classList.add('hidden');
    confirmCb = null;
}
document.getElementById('confirmOkBtn').onclick = () => {
    document.getElementById('confirmModal').classList.add('hidden');
    if (confirmCb) confirmCb();
};

document.getElementById('chatBox').addEventListener('click', e => {
    const bubble = e.target.closest('[data-mid]');
    if (!bubble) return;
    if (selectionMode) {
        const id = bubble.dataset.mid;
        if (selectedIds.has(id)) { selectedIds.delete(id); bubble.classList.remove('selected'); }
        else { selectedIds.add(id); bubble.classList.add('selected'); }
        updateSelectionUI();
    }
});
let pressTimer = null;
function startPress(e) {
    const bubble = e.target.closest('[data-mid]');
    if (!bubble || selectionMode) return;
    pressTimer = setTimeout(() => {
        const id = bubble.dataset.mid;
        const msg = readCache().find(m => m.id === id);
        if (msg) { showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text'); }
        else {
            if (confirm('Delete this message?')) {
                bubble.remove();
                delete pendingUploads[id];
                removeTempFromCache(id);
            }
        }
    }, 550);
}
document.getElementById('chatBox').addEventListener('touchstart', startPress);
document.getElementById('chatBox').addEventListener('touchend', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('touchmove', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('contextmenu', e => {
    const bubble = e.target.closest('[data-mid]');
    if (!bubble || selectionMode) return;
    e.preventDefault();
    const id = bubble.dataset.mid;
    const msg = readCache().find(m => m.id === id);
    if (msg) { showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text'); }
    else {
        if (confirm('Delete this message?')) {
            bubble.remove();
            delete pendingUploads[id];
            removeTempFromCache(id);
        }
    }
});

_supabase.channel('rider-chat-' + orderId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => {
        const m = p.new;
        const cache = readCache();
        if (!cache.some(x => x.id === m.id)) { cache.push(m); writeCache(cache); appendBubble(m); }
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => {
        const m = p.new;
        const cache = readCache();
        const i = cache.findIndex(x => x.id === m.id);
        if (i >= 0) {
            cache[i] = { ...cache[i], ...m }; writeCache(cache);
            const el = document.querySelector(`[data-mid="${m.id}"]`);
            if (el) el.outerHTML = renderBubble(cache[i]);
        }
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => {
        const id = p.old.id;
        writeCache(readCache().filter(m => m.id !== id));
        document.querySelector(`[data-mid="${id}"]`)?.remove();
    })
    .subscribe();

// ================================================================
//  Input helpers
// ================================================================
function autoHeight(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 100) + 'px';
}
function toggleButtons() {
    const v = document.getElementById('msgInp').value.trim();
    document.getElementById('sendBtn').classList.toggle('hidden', v === '');
    document.getElementById('voiceBtn').classList.toggle('hidden', v !== '');
}
function openAttachmentMenu() { document.getElementById('attachMenu').classList.remove('hidden'); }
function pickFile(accept) {
    document.getElementById('attachMenu').classList.add('hidden');
    const inp = document.getElementById('fileInp');
    inp.accept = accept;
    inp.click();
}
function fitViewport() {
    const vv = window.visualViewport;
    document.body.style.height = (vv ? vv.height : window.innerHeight) + 'px';
    document.body.style.top = (vv ? vv.offsetTop : 0) + 'px';
}
if (window.visualViewport) {
    visualViewport.addEventListener('resize', fitViewport);
    visualViewport.addEventListener('scroll', fitViewport);
}
window.addEventListener('resize', fitViewport);
fitViewport();

async function getOrderInfo() {
    if (!orderId) return;
    const { data } = await _supabase.from('orders').select('customer_name').eq('id', orderId).single();
    if (data && data.customer_name) {
        document.getElementById('headerTitle').innerText = data.customer_name;
        const initial = data.customer_name.trim().charAt(0).toUpperCase() || 'C';
        document.getElementById('headerAvatar').src = `https://ui-avatars.com/api/?name=${encodeURIComponent(initial)}&background=128c7e&color=fff&bold=true`;
    }
}
getOrderInfo();
loadMessages();

// ============================================================
// PUSH NOTIFICATION SUPPORT (RIDER → CUSTOMER)
// ============================================================
let customerPhone = null;

async function resolveCustomerPhone() {
    if (!orderId) return;
    try {
        const { data: order } = await _supabase.from('orders')
            .select('*').eq('id', orderId).maybeSingle();
        if (order) {
            customerPhone =
                order.customer_phone ||
                order.user_phone ||
                order.buyer_phone ||
                order.phone || null;
        }
        if (!customerPhone) {
            const { data } = await _supabase.from('order_chats')
                .select('sender_phone, receiver_phone')
                .eq('order_id', orderId)
                .order('created_at', { ascending: false })
                .limit(50);
            if (data) {
                for (const row of data) {
                    const s = (row.sender_phone || '').trim();
                    const r = (row.receiver_phone || '').trim();
                    if (s && s !== riderPhone) { customerPhone = s; break; }
                    if (r && r !== riderPhone) { customerPhone = r; break; }
                }
            }
        }
        console.log('Resolved customerPhone:', customerPhone);
    } catch (e) { console.warn('resolveCustomerPhone failed:', e); }
}

async function triggerOrderPush(text, msgType, fileUrl = null) {
    try {
        if (!customerPhone) await resolveCustomerPhone();
        if (!customerPhone || customerPhone === riderPhone) {
            console.warn('Push skipped: customerPhone not resolved');
            return;
        }
        let preview = text || '';
        if (msgType === 'image') preview = '📷 Photo';
        else if (msgType === 'video') preview = '🎥 Video';
        else if (msgType === 'voice' || msgType === 'audio') preview = '🎤 Voice message';
        else if (msgType === 'document' || msgType === 'file') preview = '📄 Document';

        const { data, error } = await _supabase.functions.invoke('send-push-notification', {
            body: {
                mode: 'order_chat',
                order_id: orderId,
                sender_phone: riderPhone,
                receiver_phone: customerPhone,
                content: preview,
                type: msgType
            }
        });
        console.log('PUSH RESPONSE', data, error);
    } catch (e) { console.warn('Push trigger failed:', e); }
}

// page load pe customer phone resolve karo
resolveCustomerPhone();
// ================================================================
//  WhatsApp Extras — Reply, Typing, Seen, Emoji, Smart Scroll
// ================================================================
(function () {
    const $ = id => document.getElementById(id);
    const box = $('chatBox');
    const findMsg = id => readCache().find(m => String(m.id) === String(id));
    const RX = /^\u2060R:([^:]+):([^\u2060]*)\u2060\n/;
    const stripReply = t => String(t || '').replace(RX, '');
    let replyTo = null, observer;

    function dayLabel(d) {
        const t = new Date(), y = new Date(); y.setDate(t.getDate() - 1);
        if (d.toDateString() === t.toDateString()) return 'Today';
        if (d.toDateString() === y.toDateString()) return 'Yesterday';
        return d.toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' });
    }
    function enhance(t) {
        let raw = t.textContent, q = '';
        const m = raw.match(RX);
        if (m) {
            raw = raw.replace(RX, '');
            q = `<div class="reply-quote" data-rid="${escapeHtml(m[1])}">${escapeHtml(m[2])}</div>`;
        }
        const html = escapeHtml(raw).replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
        t.innerHTML = html;
        if (q) t.insertAdjacentHTML('beforebegin', q);
    }
            // YEH NAYA FUNCTION ADD HUA HAI (Duration load karne ke liye)
    window.audioDurations = {};
    function loadAudioDuration(el) {
        const url = el.dataset.url;
        if (!url) return;
        if (window.audioDurations[url]) {
            el.textContent = window.audioDurations[url];
            return;
        }
        const tempAudio = new Audio(url);
        tempAudio.addEventListener('loadedmetadata', () => {
            let dur = tempAudio.duration;
            if (!isFinite(dur) || isNaN(dur)) return;
            const m = Math.floor(dur / 60);
            const s = Math.floor(dur % 60);
            const formatted = `${m}:${s.toString().padStart(2, '0')}`;
            window.audioDurations[url] = formatted;
            el.textContent = formatted;
        });
    }

    function decorate() {
        observer.disconnect();
        const map = new Map(readCache().map(m => [String(m.id), m]));
        box.querySelectorAll('.date-chip').forEach(e => e.remove());
        let lastDay = '', lastSender = null;
        box.querySelectorAll('.bubble[data-mid]').forEach(b => {
            const m = map.get(b.dataset.mid);
            const d = m && m.created_at ? new Date(m.created_at) : new Date();
            if (d.toDateString() !== lastDay) {
                const c = document.createElement('div');
                c.className = 'date-chip'; c.textContent = dayLabel(d);
                b.before(c); lastDay = d.toDateString(); lastSender = null;
            }
            const s = m ? m.sender_phone : riderPhone;
            b.classList.toggle('tail', s !== lastSender); lastSender = s;
            const t = b.querySelector('.bubble-text');
            if (t && !t.dataset.d) { t.dataset.d = 1; enhance(t); }

            // YEH 3 LINES NAYI ADD HUI HAIN (Duration pehle se dikhane ke liye)
            const vd = b.querySelector('.wa-voice-duration[data-loaded="false"]');
            if (vd) {
                vd.dataset.loaded = 'true';
                loadAudioDuration(vd);
            }

        });
        observer.observe(box, { childList: true, subtree: true });
    }
    observer = new MutationObserver(() => { requestAnimationFrame(decorate); markSeen(); });
    observer.observe(box, { childList: true, subtree: true });

    // Smart scroll
    const _ap = appendBubble;
    appendBubble = function (m) {
        const prev = box.scrollTop;
        const near = box.scrollHeight - box.scrollTop - box.clientHeight < 150 || m.sender_phone === riderPhone;
        _ap(m); if (!near) box.scrollTop = prev;
    };
    const fab = document.createElement('button');
    fab.id = 'scrollDown'; fab.innerHTML = '<i class="fas fa-chevron-down"></i>';
    fab.onclick = () => box.scrollTo({ top: box.scrollHeight, behavior: 'smooth' });
    document.body.appendChild(fab);
    box.addEventListener('scroll', () => fab.classList.toggle('show', box.scrollHeight - box.scrollTop - box.clientHeight > 300));

    // Seen / Delivered
    let ms;
    function markSeen() {
        clearTimeout(ms);
        ms = setTimeout(() => {
            if (!orderId || !navigator.onLine) return;
            const cache = readCache();
            if (!document.hidden && cache.some(m => m.sender_phone !== riderPhone && m.status !== 'seen' && !String(m.id).startsWith('tmp_'))) {
                _supabase.from('order_chats').update({ status: 'seen' }).eq('order_id', orderId)
                    .neq('sender_phone', riderPhone).neq('status', 'seen').then(() => {});
            }
            if (otherOnline() && cache.some(m => m.sender_phone === riderPhone && m.status === 'sent')) {
                _supabase.from('order_chats').update({ status: 'delivered' }).eq('order_id', orderId)
                    .eq('sender_phone', riderPhone).eq('status', 'sent').then(() => {});
            }
        }, 600);
    }
    document.addEventListener('visibilitychange', markSeen);

    // Reply bar
    const footer = $('mainFooter');
    const bar = document.createElement('div'); bar.id = 'replyBar'; bar.style.display = 'none';
    footer.before(bar);
    function setReply(id) {
        const m = findMsg(id); if (!m) return;
        const label = { image: '📷 Photo', video: '🎥 Video', voice: '🎤 Voice message', document: '📄 ' + (m.message || 'Document') }[m.type];
        const preview = (label || stripReply(m.message)).replace(/[\n\u2060]/g, ' ').slice(0, 60);
        replyTo = { id: m.id, preview };
        bar.innerHTML = `<div class="rtxt"><b>${m.sender_phone === riderPhone ? 'You' : 'Customer'}</b><br>${escapeHtml(preview)}</div><button><i class="fas fa-times"></i></button>`;
        bar.querySelector('button').onclick = clearReply;
        bar.style.display = 'flex'; $('msgInp').focus();
    }
    function clearReply() { replyTo = null; bar.style.display = 'none'; }
    const _sm = sendMsg;
    sendMsg = async function (type, c = '', u = null) {
        if (type === 'text' && replyTo) {
            const inp = $('msgInp');
            if (inp.value.trim()) inp.value = `\u2060R:${replyTo.id}:${replyTo.preview}\u2060\n` + inp.value.trim();
            clearReply();
        }
        return _sm(type, c, u);
    };
    box.addEventListener('click', e => {
        const q = e.target.closest('.reply-quote'); if (!q) return;
        const t = box.querySelector(`[data-mid="${q.dataset.rid}"]`);
        if (t) {
            t.scrollIntoView({ behavior: 'smooth', block: 'center' });
            t.classList.add('flash');
            setTimeout(() => t.classList.remove('flash'), 1400);
        }
    });

    // Swipe-to-reply
    let sx, sy, sb, dx;
    box.addEventListener('touchstart', e => {
        sb = e.target.closest('.bubble[data-mid]');
        if (!sb) return;
        sx = e.touches[0].clientX; sy = e.touches[0].clientY; dx = 0;
    }, { passive: true });
    box.addEventListener('touchmove', e => {
        if (!sb || selectionMode) return;
        dx = e.touches[0].clientX - sx;
        if (Math.abs(e.touches[0].clientY - sy) > 30 || dx < 0) return;
        sb.style.transform = `translateX(${Math.min(dx, 70)}px)`;
    }, { passive: true });
    box.addEventListener('touchend', () => {
        if (!sb) return;
        sb.style.transform = '';
        if (dx > 60 && !String(sb.dataset.mid).startsWith('tmp_')) setReply(sb.dataset.mid);
        sb = null;
    });

    // Wire Reply / Copy buttons
    $('actReplyStatic').onclick = () => {
        const id = pendingMsgId; closeActionSheet(); setReply(id);
    };
    $('actReplyStatic').classList.remove('hidden');
    $('actCopyStatic').onclick = () => {
        const m = findMsg(pendingMsgId); closeActionSheet();
        if (m) {
            navigator.clipboard.writeText(m.type === 'text' ? stripReply(m.message) : (m.file_url || ''));
            showWaToast('Copied');
        }
    };
    $('actCopyStatic').classList.remove('hidden');

    // Emoji panel
    const panel = document.createElement('div'); panel.id = 'emojiPanel';
    '😀 😁 😂 🤣 😊 😍 😘 😎 🤔 😢 😭 😡 👍 👎 🙏 👌 ✌️ 🤝 👏 🙌 💪 ❤️ 💔 🔥 🎉 ✅ ❌ ⭐ 🚴 🏍️ 📦 📍 ⏰ 💰 🍔 🍕 ☕ 😅 🙂 😴 🤗 😇 🥳 😬 🤷 👋 🫡'.split(' ').forEach(e => {
        const b = document.createElement('button');
        b.textContent = e;
        b.onclick = () => { const i = $('msgInp'); i.value += e; i.focus(); toggleButtons(); autoHeight(i); };
        panel.appendChild(b);
    });
    footer.before(panel);
    window.toggleEmojiPanel = () => panel.classList.toggle('show');

    $('msgInp').addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && window.innerWidth > 700) {
            e.preventDefault(); sendMsg('text');
        }
    });

    // Typing + Online/Offline
    let tt, lastTyping = 0;
    const ch = _supabase.channel('chatroom-' + orderId, { config: { presence: { key: riderPhone } } });
    function otherOnline() {
        return navigator.onLine && Object.keys(ch.presenceState()).some(k => k !== riderPhone);
    }
    function setPresence(typing) {
        const on = otherOnline();
        const txt = typing && on ? 'typing...' : (on ? 'Online' : 'Offline');
        $('statusTextInner').textContent = txt;
        const dot = $('statusDot');
        if (dot) dot.classList.toggle('status-online', on);
        if (on) markSeen();
    }
    ch.on('broadcast', { event: 'typing' }, ({ payload }) => {
        if (payload.from === riderPhone) return;
        setPresence(true);
        clearTimeout(tt);
        tt = setTimeout(() => setPresence(false), 2500);
    })
        .on('presence', { event: 'sync' }, () => setPresence(false))
        .subscribe(s => { if (s === 'SUBSCRIBED') ch.track({ t: Date.now() }); });

    $('msgInp').addEventListener('input', () => {
        if (otherOnline() && Date.now() - lastTyping > 1500) {
            lastTyping = Date.now();
            ch.send({ type: 'broadcast', event: 'typing', payload: { from: riderPhone } });
        }
    });

    window.addEventListener('online', () => setPresence(false));
    window.addEventListener('offline', () => setPresence(false));
    setPresence(false);
})();
