// ================================================================
//  Config
// ================================================================
const SB_URL = "https://hkabhikizdlbavfkualt.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhrYWJoaWtpemRsYmF2Zmt1YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0ODgyMjUsImV4cCI6MjA5MjA2NDIyNX0.iMlS6-M1aylW8K915LPYDHOg7qUxwu5GelH_CPHLP2U";
const _supabase = supabase.createClient(SB_URL, SB_KEY);

const urlParams = new URLSearchParams(window.location.search);
const orderId = urlParams.get('id');
const riderPhone = localStorage.getItem('rider_phone') || 'Rider';

// ================================================================
//  State
// ================================================================
let mediaRecorder;
let audioChunks = [];
let recordingTimer = null;
let recordingStart = null;

let selectionMode = false;
let selectedIds = new Set();
let pendingMsgId = null;
let confirmCb = null;

let editorState = {
    canvas: null, ctx: null, img: null, file: null,
    tool: 'pen', color: '#ef4444', lineWidth: 4,
    drawing: false, startX: 0, startY: 0,
    history: []
};

let cameraStream = null;
let cameraFacing = 'environment';

// ================================================================
//  Cache
// ================================================================
const CACHE_KEY = 'chat_cache_' + orderId;
const MAX_CACHE = 200;

function readCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; }
    catch { return []; }
}
function writeCache(arr) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-MAX_CACHE))); }
    catch {
        try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-50))); } catch {}
    }
}
function lastTs(arr) {
    let mx = null;
    for (const m of arr) if (m.created_at && (!mx || m.created_at > mx)) mx = m.created_at;
    return mx;
}

// ================================================================
//  Utils
// ================================================================
function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
}
function formatSize(bytes) {
    if (!bytes) return '';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}
function getTypeFromFile(file) {
    const mime = file.type || '';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'voice';
    return 'document';
}
function getBestAudioMime() {
    const list = ['audio/mp4;codecs=mp4a.40.2','audio/mp4','audio/webm;codecs=opus',
                  'audio/webm','audio/ogg;codecs=opus','audio/ogg'];
    for (const m of list) if (window.MediaRecorder && MediaRecorder.isTypeSupported(m)) return m;
    return '';
}
function mimeToExt(mime) {
    if (!mime) return 'webm';
    if (mime.includes('mp4')) return 'm4a';
    if (mime.includes('ogg')) return 'ogg';
    if (mime.includes('webm')) return 'webm';
    return 'webm';
}

// ================================================================
//  Top Progress
// ================================================================
function showProgress(label, percent = 0) {
    document.getElementById('topProgressLabel').textContent = label;
    document.getElementById('topProgressBar').style.width = percent + '%';
    document.getElementById('topProgress').classList.remove('hidden');
}
function updateProgress(percent, label) {
    if (label) document.getElementById('topProgressLabel').textContent = label;
    document.getElementById('topProgressBar').style.width = Math.min(100, percent) + '%';
}
function hideProgress() {
    document.getElementById('topProgress').classList.add('hidden');
}

// ================================================================
//  Upload Wrapper with Progress
// ================================================================
async function uploadToR2WithProgress(file, opts = {}) {
    const onProgress = opts.onProgress || (() => {});
    const mb = file.size / (1024 * 1024);
    const estMs = Math.max(2000, mb * 500); // ~2 MB/s assumption
    const started = Date.now();
    let realP = null;

    const tick = setInterval(() => {
        if (realP !== null) { onProgress(realP); return; }
        const pct = Math.min(92, ((Date.now() - started) / estMs) * 92);
        onProgress(Math.max(1, pct));
    }, 200);

    try {
        const url = await uploadToR2(file, 'chat-media', {
            idFolder: opts.idFolder,
            mediaType: opts.mediaType,
            maxSizeMB: opts.maxSizeMB,
            onProgress: (p) => {
                if (typeof p === 'number') realP = p;
                else if (p && typeof p.percent === 'number') realP = p.percent;
            }
        });
        clearInterval(tick);
        onProgress(100);
        return url;
    } catch (e) {
        clearInterval(tick);
        throw e;
    }
}

// ================================================================
//  Render
// ================================================================
function renderBubble(m) {
    const isMe = m.sender_phone === riderPhone;
    const time = m.created_at
        ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
        : 'Just now';
    const sel = selectedIds.has(m.id) ? ' selected' : '';
    const uploading = m.status === 'uploading';
    const failed = m.status === 'failed';

    let mediaHtml = '';
    if (uploading) {
        const label = m.type === 'image' ? 'Uploading image'
                    : m.type === 'video' ? 'Uploading video'
                    : m.type === 'voice' ? 'Uploading voice'
                    : 'Uploading file';
        mediaHtml = `
            <div class="uploading-preview">
                <span class="uploading-spinner"></span>
                <span class="uploading-label">${label}${m._fileName ? ' · ' + escapeHtml(m._fileName) : ''} (${formatSize(m._fileSize)})</span>
                <div class="uploading-bar-track"><div class="uploading-bar" style="width:${m.progress || 0}%"></div></div>
            </div>`;
    } else if (failed) {
        mediaHtml = `<div class="uploading-preview"><span class="uploading-label" style="color:#dc2626">⚠ Upload failed</span></div>`;
    } else if (m.type === 'image' && m.file_url) {
        mediaHtml = `<div class="media-container"><div class="media-skeleton"></div><img src="${m.file_url}" class="bubble-media" loading="lazy" onload="this.previousElementSibling&&this.previousElementSibling.remove()" onerror="this.previousElementSibling&&this.previousElementSibling.remove();this.style.display='none'"></div>`;
    } else if (m.type === 'voice' && m.file_url) {
        mediaHtml = `<div class="voice-wrap"><audio controls preload="metadata" src="${m.file_url}" class="voice-audio"></audio></div>`;
    } else if (m.type === 'video' && m.file_url) {
        mediaHtml = `<div class="media-container"><div class="media-skeleton"></div><video controls preload="metadata" src="${m.file_url}" class="bubble-media" onloadeddata="this.previousElementSibling&&this.previousElementSibling.remove()"></video></div>`;
    } else if (m.type === 'document' && m.file_url) {
        mediaHtml = `<a href="${m.file_url}" target="_blank" class="doc-link"><i class="fas fa-file"></i><span>${escapeHtml(m.message || 'Document')}</span></a>`;
    }

    const showText = m.message && m.type !== 'document';
    const checkbox = selectionMode ? '<div class="select-checkbox"></div>' : '';

    return `
        <div data-mid="${m.id}" data-type="${m.type || 'text'}" class="${isMe ? 'bubble-out' : 'bubble-in'} bubble${sel}${failed ? ' failed' : ''}">
            ${checkbox}
            ${mediaHtml}
            ${showText ? `<p class="bubble-text">${escapeHtml(m.message)}</p>` : ''}
            <div class="bubble-meta">
                ${time}
                ${isMe ? (m.status === 'seen' ? '<i class="fas fa-check-double tick-blue"></i>' : '<i class="fas fa-check"></i>') : ''}
            </div>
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
function updateBubbleProgress(id, pct) {
    const bubble = document.querySelector(`[data-mid="${id}"]`);
    if (!bubble) return;
    const bar = bubble.querySelector('.uploading-bar');
    if (bar) bar.style.width = pct + '%';
}

// ================================================================
//  Load Messages (cache + new only)
// ================================================================
let fetching = false;
async function loadMessages() {
    if (!orderId) return;
    let cache = readCache();
    if (cache.length) renderAll(cache);
    if (fetching) return;
    fetching = true;

    try {
        let q = _supabase.from('order_chats').select('*')
            .eq('order_id', orderId).order('created_at', { ascending: true });

        const since = lastTs(cache);
        if (since) q = q.gte('created_at', since);
        else q = q.limit(MAX_CACHE);

        const { data, error } = await q;
        if (error) throw error;

        if (data && data.length) {
            const ids = new Set(cache.map(m => m.id));
            const fresh = data.filter(m => !ids.has(m.id));
            if (fresh.length) {
                cache = cache.concat(fresh).sort((a, b) =>
                    (a.created_at || '').localeCompare(b.created_at || ''));
                writeCache(cache);
                if (since) fresh.forEach(appendBubble);
                else renderAll(cache);
            }
        } else if (!cache.length) {
            document.getElementById('chatBox').innerHTML =
                '<p class="text-center text-xs text-gray-500 mt-4">No messages yet</p>';
        }
    } catch (e) { console.error('loadMessages:', e); }
    finally { fetching = false; }
}

// ================================================================
//  Send Text (optimistic)
// ================================================================
async function sendMsg(type, content = '', fUrl = null) {
    if (type !== 'text') { await sendUploadedMedia(type, fUrl, content); return; }

    const inp = document.getElementById('msgInp');
    const text = content || inp.value.trim();
    if (!text) return;

    const tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    appendBubble({
        id: tempId, sender_phone: riderPhone, message: text, type: 'text',
        file_url: null, status: 'sending', created_at: new Date().toISOString()
    });
    inp.value = ''; inp.style.height = '36px'; toggleButtons();

    try {
        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone, message: text,
            type: 'text', file_url: null, status: 'sent'
        }]).select().single();
        if (error) throw error;

        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        const cache = readCache();
        if (!cache.some(m => m.id === data.id)) {
            cache.push(data); writeCache(cache); appendBubble(data);
        }
    } catch (e) {
        console.error('sendMsg:', e);
        const el = document.querySelector(`[data-mid="${tempId}"]`);
        if (el) el.classList.add('failed');
    }
}

async function sendUploadedMedia(type, url, messageText = '') {
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{
            order_id: orderId, sender_phone: riderPhone, message: messageText,
            type, file_url: url, status: 'sent'
        }]).select().single();
        if (error) throw error;

        const cache = readCache();
        if (!cache.some(m => m.id === data.id)) {
            cache.push(data); writeCache(cache); appendBubble(data);
        }
    } catch (e) {
        console.error('sendUploadedMedia:', e);
        alert('Send failed: ' + e.message);
    }
}

// ================================================================
//  File Picker & Upload
// ================================================================
function openAttachmentMenu() { document.getElementById('attachMenu').classList.remove('hidden'); }
function pickFile(accept) {
    document.getElementById('attachMenu').classList.add('hidden');
    const inp = document.getElementById('fileInp');
    inp.accept = accept; inp.click();
}
async function handleFilePick(input) {
    const files = Array.from(input.files); input.value = '';
    if (!files.length) return;
    for (const file of files) {
        const type = getTypeFromFile(file);
        if (type === 'image') { openEditorForFile(file); return; }
        await uploadAndSend(file, type);
    }
}

async function uploadAndSend(file, type) {
    const tempId = 'tmp_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
    const previewUrl = (type === 'image' || type === 'video') ? URL.createObjectURL(file) : null;

    appendBubble({
        id: tempId, sender_phone: riderPhone,
        message: type === 'document' ? file.name : '',
        type, file_url: previewUrl, status: 'uploading', progress: 0,
        _fileName: file.name, _fileSize: file.size,
        created_at: new Date().toISOString()
    });

    const label = type === 'image' ? 'Uploading image'
                : type === 'video' ? 'Uploading video'
                : type === 'voice' ? 'Uploading voice'
                : 'Uploading document';
    showProgress(`${label} · ${formatSize(file.size)}`, 0);

    try {
        const url = await uploadToR2WithProgress(file, {
            idFolder: orderId, mediaType: type, maxSizeMB: 25,
            onProgress: (p) => { updateProgress(p); updateBubbleProgress(tempId, p); }
        });
        updateProgress(100, 'Done');
        setTimeout(hideProgress, 350);

        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        await sendUploadedMedia(type, url, type === 'document' ? file.name : '');
    } catch (e) {
        hideProgress();
        console.error('upload:', e);
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) {
            b.classList.add('failed');
            const l = b.querySelector('.uploading-label');
            if (l) { l.textContent = '⚠ Upload failed'; l.style.color = '#dc2626'; }
        }
        alert('Upload failed: ' + (e.message || e));
    }
}

// ================================================================
//  Voice
// ================================================================
async function handleVoice() {
    const mic = document.getElementById('voiceBtn');
    const dot = document.getElementById('statusDot');
    const txt = document.getElementById('statusText');

    if (!mediaRecorder || mediaRecorder.state === 'inactive') {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const mime = getBestAudioMime();
            mediaRecorder = new MediaRecorder(stream, {
                ...(mime ? { mimeType: mime } : {}),
                audioBitsPerSecond: 32000
            });
            audioChunks = [];
            mediaRecorder.ondataavailable = e => { if (e.data && e.data.size > 0) audioChunks.push(e.data); };

            mediaRecorder.onstop = async () => {
                clearInterval(recordingTimer);
                txt.innerText = 'Preparing...';
                const type = mediaRecorder.mimeType || mime || 'audio/webm';
                const blob = new Blob(audioChunks, { type });
                audioChunks = [];
                const ext = mimeToExt(type);
                const file = new File([blob], `voice_${orderId}_${Date.now()}.${ext}`, { type });
                await uploadAndSend(file, 'voice');
                dot.classList.replace('status-active', 'status-online');
                txt.innerText = 'Online';
            };

            mediaRecorder.start();
            mic.classList.add('mic-active');
            dot.classList.replace('status-online', 'status-active');
            recordingStart = Date.now();
            const upd = () => {
                const s = Math.floor((Date.now() - recordingStart) / 1000);
                txt.innerText = `Recording ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
            };
            upd();
            recordingTimer = setInterval(upd, 500);
        } catch (e) {
            console.error(e);
            document.getElementById('chatAlertModal').classList.remove('hidden');
        }
    } else {
        mediaRecorder.stop();
        mic.classList.remove('mic-active');
        txt.innerText = 'Uploading...';
    }
}

// ================================================================
//  Camera
// ================================================================
async function openCamera() {
    document.getElementById('attachMenu').classList.add('hidden');
    try {
        if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
        cameraStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: cameraFacing }, audio: false
        });
        document.getElementById('cameraVideo').srcObject = cameraStream;
        document.getElementById('cameraModal').classList.remove('hidden');
    } catch (e) { alert('Camera error: ' + e.message); }
}
function closeCamera() {
    if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; }
    document.getElementById('cameraModal').classList.add('hidden');
}
function switchCamera() {
    cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment';
    openCamera();
}
function capturePhoto() {
    const v = document.getElementById('cameraVideo');
    const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    c.toBlob(blob => {
        const file = new File([blob], 'camera_' + Date.now() + '.jpg', { type: 'image/jpeg' });
        closeCamera();
        openEditorForFile(file);
    }, 'image/jpeg', 0.92);
}

// ================================================================
//  Image Editor
// ================================================================
function openEditorForFile(file) {
    const reader = new FileReader();
    reader.onload = e => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.getElementById('editorCanvas');
            const maxW = window.innerWidth * 0.92;
            const maxH = window.innerHeight * 0.58;
            const r = Math.min(maxW / img.width, maxH / img.height, 1);
            canvas.width = Math.round(img.width * r);
            canvas.height = Math.round(img.height * r);
            canvas.style.width = canvas.width + 'px';
            canvas.style.height = canvas.height + 'px';
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

            editorState = {
                canvas, ctx, img, file,
                tool: 'pen', color: '#ef4444', lineWidth: 4,
                drawing: false, startX: 0, startY: 0,
                history: [ctx.getImageData(0, 0, canvas.width, canvas.height)]
            };
            document.getElementById('imageEditor').classList.remove('hidden');
            attachEditorEvents();
        };
        img.src = e.target.result;
    };
    reader.readAsDataURL(file);
}
function closeEditor() {
    document.getElementById('imageEditor').classList.add('hidden');
    editorState = { canvas: null, ctx: null, img: null, file: null,
                    tool: 'pen', color: '#ef4444', lineWidth: 4,
                    drawing: false, startX: 0, startY: 0, history: [] };
}

function attachEditorEvents() {
    const canvas = editorState.canvas;
    if (canvas._attached) return;
    canvas._attached = true;

    const getPos = e => {
        const rect = canvas.getBoundingClientRect();
        const p = e.touches ? e.touches[0] : e.changedTouches ? e.changedTouches[0] : e;
        return { x: p.clientX - rect.left, y: p.clientY - rect.top };
    };

    const start = e => {
        e.preventDefault();
        const pos = getPos(e);
        editorState.drawing = true;
        editorState.startX = pos.x;
        editorState.startY = pos.y;
        editorState.history.push(editorState.ctx.getImageData(0, 0, canvas.width, canvas.height));
        if (editorState.history.length > 30) editorState.history.shift();

        if (editorState.tool === 'text') {
            const t = prompt('Enter text:');
            if (t) {
                const ctx = editorState.ctx;
                ctx.font = 'bold 22px sans-serif';
                ctx.fillStyle = editorState.color;
                ctx.strokeStyle = 'rgba(0,0,0,0.6)';
                ctx.lineWidth = 3;
                ctx.strokeText(t, pos.x, pos.y);
                ctx.fillText(t, pos.x, pos.y);
            }
            editorState.drawing = false;
            return;
        }
        if (editorState.tool === 'pen') {
            const ctx = editorState.ctx;
            ctx.beginPath();
            ctx.moveTo(pos.x, pos.y);
            ctx.strokeStyle = editorState.color;
            ctx.lineWidth = editorState.lineWidth;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';
        }
    };

    const move = e => {
        if (!editorState.drawing) return;
        e.preventDefault();
        const pos = getPos(e);
        if (editorState.tool === 'pen') {
            editorState.ctx.lineTo(pos.x, pos.y);
            editorState.ctx.stroke();
        } else {
            // restore last snapshot then draw shape
            const snap = editorState.history[editorState.history.length - 1];
            editorState.ctx.putImageData(snap, 0, 0);
            drawShape(pos);
        }
    };

    const end = () => { editorState.drawing = false; };

    canvas.addEventListener('mousedown', start);
    canvas.addEventListener('mousemove', move);
    canvas.addEventListener('mouseup', end);
    canvas.addEventListener('mouseleave', end);
    canvas.addEventListener('touchstart', start, { passive: false });
    canvas.addEventListener('touchmove', move, { passive: false });
    canvas.addEventListener('touchend', end);
}

function drawShape(pos) {
    const { ctx, tool, color, lineWidth, startX: sx, startY: sy } = editorState;
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = lineWidth;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    if (tool === 'arrow') {
        ctx.beginPath();
        ctx.moveTo(sx, sy);
        ctx.lineTo(pos.x, pos.y);
        ctx.stroke();
        const ang = Math.atan2(pos.y - sy, pos.x - sx);
        const hl = 16;
        ctx.beginPath();
        ctx.moveTo(pos.x, pos.y);
        ctx.lineTo(pos.x - hl * Math.cos(ang - Math.PI / 6), pos.y - hl * Math.sin(ang - Math.PI / 6));
        ctx.moveTo(pos.x, pos.y);
        ctx.lineTo(pos.x - hl * Math.cos(ang + Math.PI / 6), pos.y - hl * Math.sin(ang + Math.PI / 6));
        ctx.stroke();
    } else if (tool === 'rect') {
        ctx.strokeRect(sx, sy, pos.x - sx, pos.y - sy);
    } else if (tool === 'circle') {
        const cx = (sx + pos.x) / 2, cy = (sy + pos.y) / 2;
        const rx = Math.abs(pos.x - sx) / 2, ry = Math.abs(pos.y - sy) / 2;
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
    }
}

function undoDraw() {
    if (editorState.history.length > 1) {
        editorState.history.pop();
        const snap = editorState.history[editorState.history.length - 1];
        editorState.ctx.putImageData(snap, 0, 0);
    }
}
function clearDraw() {
    const { ctx, canvas, img } = editorState;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    editorState.history = [ctx.getImageData(0, 0, canvas.width, canvas.height)];
}

// Editor toolbar events (attached once)
document.addEventListener('click', e => {
    if (e.target.closest('[data-tool]')) {
        document.querySelectorAll('[data-tool]').forEach(b => b.classList.remove('active'));
        e.target.closest('[data-tool]').classList.add('active');
        editorState.tool = e.target.closest('[data-tool]').dataset.tool;
    }
    if (e.target.closest('[data-color]')) {
        document.querySelectorAll('[data-color]').forEach(b => b.classList.remove('active'));
        e.target.closest('[data-color]').classList.add('active');
        editorState.color = e.target.closest('[data-color]').dataset.color;
    }
});

function sendEditedImage() {
    const canvas = editorState.canvas;
    canvas.toBlob(async blob => {
        const file = new File([blob], 'edited_' + Date.now() + '.jpg', { type: 'image/jpeg' });
        closeEditor();
        await uploadAndSend(file, 'image');
    }, 'image/jpeg', 0.9);
}

// ================================================================
//  Message Actions (Edit / Delete / Select)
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
    const id = pendingMsgId;
    closeActionSheet();
    const cache = readCache();
    const msg = cache.find(m => m.id === id);
    if (!msg) return;
    const newText = prompt('Edit message:', msg.message);
    if (newText === null) return;
    const trimmed = newText.trim();
    if (!trimmed || trimmed === msg.message) return;

    (async () => {
        const { data, error } = await _supabase.from('order_chats')
            .update({ message: trimmed }).eq('id', id).select().single();
        if (error) { alert('Edit failed: ' + error.message); return; }
        const idx = cache.findIndex(m => m.id === id);
        if (idx >= 0) { cache[idx] = data; writeCache(cache); }
        const el = document.querySelector(`[data-mid="${id}"]`);
        if (el) el.outerHTML = renderBubble(data);
    })();
}

function deleteOne() {
    const id = pendingMsgId;
    closeActionSheet();
    showConfirm('Delete message?', 'This will remove it for everyone.', async () => {
        const { error } = await _supabase.from('order_chats').delete().eq('id', id);
        if (error) { alert('Delete failed: ' + error.message); return; }
        writeCache(readCache().filter(m => m.id !== id));
        document.querySelector(`[data-mid="${id}"]`)?.remove();
    });
}

function startSelection() {
    const id = pendingMsgId;
    closeActionSheet();
    selectionMode = true;
    selectedIds.clear();
    if (id) selectedIds.add(id);
    document.getElementById('selectionBar').classList.remove('hidden');
    document.getElementById('headerInfo').style.display = 'none';
    updateSelectionUI();
    renderAll(readCache());
}

function cancelSelection() {
    selectionMode = false;
    selectedIds.clear();
    document.getElementById('selectionBar').classList.add('hidden');
    document.getElementById('headerInfo').style.display = '';
    renderAll(readCache());
}

function updateSelectionUI() {
    document.getElementById('selectionCount').textContent = selectedIds.size + ' selected';
}

function deleteSelected() {
    if (!selectedIds.size) return;
    const ids = Array.from(selectedIds);
    showConfirm(`Delete ${ids.length} message${ids.length > 1 ? 's' : ''}?`,
                'This will remove them for everyone.', async () => {
        const { error } = await _supabase.from('order_chats').delete().in('id', ids);
        if (error) { alert('Delete failed: ' + error.message); return; }
        writeCache(readCache().filter(m => !selectedIds.has(m.id)));
        ids.forEach(id => document.querySelector(`[data-mid="${id}"]`)?.remove());
        cancelSelection();
    });
}

// Chat box event delegation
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
    if (bubble.dataset.type === 'text' || bubble.querySelector('.bubble-text')) {
        pressTimer = setTimeout(() => {
            const id = bubble.dataset.mid;
            const msg = readCache().find(m => m.id === id);
            if (!msg) return;
            const canEdit = msg.sender_phone === riderPhone && msg.type === 'text' && !!msg.message;
            showMsgActions(id, canEdit);
        }, 550);
    } else {
        // non-text bubbles: still allow delete/select via long-press
        pressTimer = setTimeout(() => {
            const id = bubble.dataset.mid;
            const msg = readCache().find(m => m.id === id);
            if (!msg) return;
            showMsgActions(id, false);
        }, 550);
    }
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
    if (!msg) return;
    const canEdit = msg.sender_phone === riderPhone && msg.type === 'text' && !!msg.message;
    showMsgActions(id, canEdit);
});

// Confirm
function showConfirm(title, text, cb) {
    document.getElementById('confirmTitle').textContent = title;
    document.getElementById('confirmText').textContent = text;
    confirmCb = cb;
    document.getElementById('confirmOkBtn').onclick = () => {
        document.getElementById('confirmModal').classList.add('hidden');
        if (confirmCb) confirmCb();
    };
    document.getElementById('confirmModal').classList.remove('hidden');
}
function closeConfirm() {
    document.getElementById('confirmModal').classList.add('hidden');
    confirmCb = null;
}

// ================================================================
//  Realtime
// ================================================================
_supabase.channel('rider-chat')
    .on('postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` },
        p => {
            const m = p.new;
            const cache = readCache();
            if (!cache.some(x => x.id === m.id)) {
                cache.push(m); writeCache(cache); appendBubble(m);
            }
        })
    .on('postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` },
        p => {
            const m = p.new;
            const cache = readCache();
            const i = cache.findIndex(x => x.id === m.id);
            if (i >= 0) {
                cache[i] = { ...cache[i], ...m }; writeCache(cache);
                const el = document.querySelector(`[data-mid="${m.id}"]`);
                if (el) el.outerHTML = renderBubble(cache[i]);
            }
        })
    .on('postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` },
        p => {
            const id = p.old.id;
            writeCache(readCache().filter(m => m.id !== id));
            document.querySelector(`[data-mid="${id}"]`)?.remove();
        })
    .subscribe();

// ================================================================
//  UI helpers
// ================================================================
function autoHeight(el) {
    el.style.height = '36px';
    el.style.height = Math.min(el.scrollHeight, 100) + 'px';
}
function toggleButtons() {
    const v = document.getElementById('msgInp').value.trim();
    document.getElementById('sendBtn').classList.toggle('hidden', v === '');
    document.getElementById('voiceBtn').classList.toggle('hidden', v !== '');
}

if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
        const f = document.querySelector('footer');
        const off = window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop;
        f.style.transform = `translateY(-${off > 0 ? off : 0}px)`;
    });
}

// ================================================================
//  Order info + boot
// ================================================================
async function getOrderInfo() {
    try {
        const { data } = await _supabase.from('orders')
            .select('customer_name').eq('id', orderId).single();
        if (data) document.getElementById('headerTitle').innerText = data.customer_name;
    } catch (e) { console.error(e); }
}
getOrderInfo();
loadMessages();

/* ===== CRITICAL FIX: modal overlay hidden override ===== */
.modal-overlay.hidden {
    display: none !important;
    pointer-events: none !important;
}
