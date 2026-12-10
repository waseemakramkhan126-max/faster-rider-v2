// Config & State
const SB_URL = "https://hkabhikizdlbavfkualt.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhrYWJoaWtpemRsYmF2Zmt1YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0ODgyMjUsImV4cCI6MjA5MjA2NDIyNX0.iMlS6-M1aylW8K915LPYDHOg7qUxwu5GelH_CPHLP2U";
const _supabase = supabase.createClient(SB_URL, SB_KEY);

const urlParams = new URLSearchParams(window.location.search);
const orderId = urlParams.get('id');
const riderPhone = localStorage.getItem('rider_phone') || 'Rider';
const riderAvatar = localStorage.getItem('rider_avatar') || 'https://ui-avatars.com/api/?name=R&background=128c7e&color=fff';

let mediaRecorder, audioChunks = [], recordingTimer, recordingStart, isPaused = false;
let previewFile = null, selectionMode = false, selectedIds = new Set(), pendingMsgId = null, confirmCb = null;
let cameraStream = null, cameraFacing = 'environment';
let pendingUploads = {}, activeMediaUrl = null, activeMediaType = null;

// Editor State
let editorState = { canvas: null, ctx: null, img: null, file: null, tool: 'pen', color: '#00a884', lineWidth: 5, drawing: false, startX: 0, startY: 0, history: [], isCropping: false, cropBox: {x: 0, y: 0, w: 100, h: 100} };

// DB Cache
const DB_NAME = 'FasterRiderMedia', DB_STORE = 'files';
let dbPromise = null;
function getDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = e => { if (!e.target.result.objectStoreNames.contains(DB_STORE)) e.target.result.createObjectStore(DB_STORE); };
        req.onsuccess = e => resolve(e.target.result);
        req.onerror = e => reject(e.target.error);
    });
    return dbPromise;
}
async function saveBlobToDB(url, blob) { const db = await getDB(); const tx = db.transaction(DB_STORE, 'readwrite'); tx.objectStore(DB_STORE).put(blob, url); }
async function getBlobFromDB(url) { const db = await getDB(); return new Promise(res => { const tx = db.transaction(DB_STORE, 'readonly'); const req = tx.objectStore(DB_STORE).get(url); req.onsuccess = () => res(req.result || null); }); }

const CACHE_KEY = 'chat_cache_' + orderId, MAX_CACHE = 200;
function readCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; } catch { return []; } }
function writeCache(arr) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-MAX_CACHE))); } catch {} }
function lastTs(arr) { let mx = null; for (const m of arr) if (m.created_at && (!mx || m.created_at > mx)) mx = m.created_at; return mx; }
function addTempToCache(msg) { let c = readCache(); if (!c.some(m => m.id === msg.id)) { c.push(msg); writeCache(c); } }
function removeTempFromCache(id) { writeCache(readCache().filter(m => m.id !== id)); }

// Utils
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function formatSize(b) { if (!b) return '0 B'; if (b < 1024) return b + ' B'; if (b < 1048576) return (b / 1024).toFixed(0) + ' kB'; return (b / 1048576).toFixed(1) + ' MB'; }
function getTypeFromFile(f) { const m = f.type || ''; if (m.startsWith('image/')) return 'image'; if (m.startsWith('video/')) return 'video'; if (m.startsWith('audio/')) return 'voice'; return 'document'; }

// Upload Wrapper
async function uploadToR2WithProgress(file, opts = {}) {
    const onProgress = opts.onProgress || (() => {});
    const estMs = Math.max(2000, (file.size / 1048576) * 500);
    const started = Date.now(); let realP = null;
    const tick = setInterval(() => { if (realP !== null) onProgress(realP); else onProgress(Math.min(92, ((Date.now() - started) / estMs) * 92)); }, 200);
    try {
        const url = await uploadToR2(file, 'chat-media', { idFolder: opts.idFolder, mediaType: opts.mediaType, maxSizeMB: 25, onProgress: p => { if (typeof p === 'number') realP = p; else if (p && p.percent) realP = p.percent; } });
        clearInterval(tick); onProgress(100); saveBlobToDB(url, file); return url;
    } catch (e) { clearInterval(tick); throw e; }
}

// Render Bubbles
function renderBubble(m) {
    const isMe = m.sender_phone === riderPhone;
    const time = m.created_at ? new Date(m.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'Just now';
    const sel = selectedIds.has(m.id) ? ' selected' : '';
    const uploading = m.status === 'uploading';
    const failed = m.status === 'failed';
    
    let metaHtml = uploading ? `<i class="fas fa-clock text-gray-400"></i>` : 
                   failed ? `<i class="fas fa-exclamation-circle text-red-500"></i>` : 
                   `${time} ${isMe ? (m.status === 'seen' ? '<i class="fas fa-check-double tick-blue"></i>' : m.status === 'delivered' ? '<i class="fas fa-check-double"></i>' : '<i class="fas fa-check"></i>') : ''}`;

    let mediaHtml = '', showText = m.message && m.type !== 'document' && m.type !== 'voice';

    if (m.type === 'voice') {
        showText = false;
        if (uploading) mediaHtml = `<div class="wa-voice-bubble"><div class="w-10 h-10 rounded-full border-2 border-[#00a884] border-t-transparent animate-spin"></div><div class="flex-1"><div class="h-4 bg-gray-200 rounded w-3/4 mb-2"></div><div class="h-3 bg-gray-200 rounded w-1/2"></div></div></div>`;
        else if (failed) mediaHtml = `<div class="wa-voice-bubble" onclick="retryUpload('${m.id}')"><div class="w-10 h-10 rounded-full border-2 border-red-500 flex items-center justify-center text-red-500"><i class="fas fa-redo"></i></div><div class="flex-1 text-red-500 text-sm font-semibold">Tap to resend</div></div>`;
        else if (m.file_url) {
            mediaHtml = `<div class="wa-voice-bubble">
                <div class="wa-voice-left"><img src="${riderAvatar}" class="wa-voice-avatar"><div class="wa-voice-mic-badge"><i class="fas fa-microphone"></i></div></div>
                <div class="wa-voice-body">
                    <div class="wa-voice-top">
                        <button class="wa-play-btn" onclick="toggleAudio(this, '${m.file_url}')"><i class="fas fa-play"></i></button>
                        <button class="wa-speed-btn" onclick="toggleSpeed(this, '${m.file_url}')">1x</button>
                        <div class="wa-waveform" onclick="seekAudio(event, '${m.file_url}')">
                            <div class="wa-waveform-bg"></div><div class="wa-waveform-progress"></div><div class="wa-waveform-dot"></div>
                        </div>
                    </div>
                    <div class="wa-voice-bottom"><span class="wa-voice-duration">0:00</span><span>${metaHtml}</span></div>
                </div>
            </div>`;
        }
    } else if (failed) {
        showText = false;
        mediaHtml = `<div class="p-3 text-center text-red-500 text-xs cursor-pointer border border-red-200 rounded bg-red-50" onclick="retryUpload('${m.id}')"><i class="fas fa-exclamation-triangle text-xl mb-1"></i><br>Failed. Tap to retry.</div>`;
    } else if (uploading && m.type !== 'text') {
        mediaHtml = `<div class="media-container"><div class="wa-spinner"></div></div>`;
    } else if (m.type === 'image' && m.file_url) {
        mediaHtml = `<div class="media-container"><img src="${m.file_url}" class="bubble-media" onclick="openFullScreenImage('${m.file_url}', 'image')"><div class="wa-spinner-overlay hidden"><div class="wa-spinner"></div></div></div>`;
    } else if (m.type === 'video' && m.file_url) {
        mediaHtml = `<div class="media-container"><video controls src="${m.file_url}" class="bubble-media"></video></div>`;
    } else if (m.type === 'document' && m.file_url) {
        const fname = m.message || 'Document.pdf';
        let ext = fname.split('.').pop().toUpperCase(); if (ext.length > 4) ext = 'FILE';
        mediaHtml = `<div class="wa-doc-bubble" onclick="openDocumentPreview('${m.file_url}', '${escapeHtml(fname)}')">
            <div class="wa-doc-icon" style="background: #6b7280;"><span style="position:relative; z-index:1;">${ext}</span></div>
            <div class="wa-doc-info"><div class="wa-doc-name">${escapeHtml(fname)}</div><div class="wa-doc-size">${m._fileSize ? formatSize(m._fileSize) : ''}</div></div>
        </div>`;
    }

    const checkbox = selectionMode ? '<div class="select-checkbox"></div>' : '';
    const outerMeta = m.type === 'voice' ? '' : `<div class="bubble-meta">${metaHtml}</div>`;

    return `<div data-mid="${m.id}" data-type="${m.type || 'text'}" class="${isMe ? 'bubble-out' : 'bubble-in'} bubble${sel}${failed ? ' failed' : ''}">
        ${checkbox} ${mediaHtml} ${showText ? `<p class="bubble-text">${escapeHtml(m.message)}</p>` : ''} ${outerMeta}
    </div>`;
}

function renderAll(arr) { const box = document.getElementById('chatBox'); box.innerHTML = arr.map(renderBubble).join(''); box.scrollTop = box.scrollHeight; }
function appendBubble(m) { const box = document.getElementById('chatBox'); box.insertAdjacentHTML('beforeend', renderBubble(m)); box.scrollTop = box.scrollHeight; }

// Uploads & Retry
function retryUpload(id) {
    const p = pendingUploads[id]; if (!p) return alert('File data lost.');
    const b = document.querySelector(`[data-mid="${id}"]`);
    if (b) b.outerHTML = renderBubble({ id, sender_phone: riderPhone, message: p.caption, type: p.type, file_url: p.localUrl, status: 'uploading', _fileSize: p.file.size, created_at: new Date().toISOString() });
    uploadAndSend(p.file, p.type, p.caption, id);
}

async function uploadAndSend(file, type, caption = '', existingId = null) {
    const tempId = existingId || 'tmp_' + Date.now();
    const localUrl = (type === 'image' || type === 'video') ? URL.createObjectURL(file) : null;
    pendingUploads[tempId] = { file, type, caption, localUrl };
    
    if (!existingId) { const msg = { id: tempId, sender_phone: riderPhone, message: caption || file.name, type, file_url: localUrl, status: 'uploading', _fileSize: file.size, created_at: new Date().toISOString() }; appendBubble(msg); addTempToCache(msg); }
    
    let url = null;
    try { url = await uploadToR2WithProgress(file, { idFolder: orderId, mediaType: type }); } catch (e) { url = null; }

    if (url) {
        removeTempFromCache(tempId); delete pendingUploads[tempId];
        const { data } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: caption || file.name, type, file_url: url, status: 'sent' }]).select().single();
        if (data) {
            writeCache([...readCache(), data]);
            const old = document.querySelector(`[data-mid="${tempId}"]`);
            if (old) old.outerHTML = renderBubble({ ...data, _fileSize: file.size });
            if (localUrl) URL.revokeObjectURL(localUrl);
        }
    } else {
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) b.outerHTML = renderBubble({ id: tempId, sender_phone: riderPhone, message: caption || file.name, type, file_url: localUrl, status: 'failed', _fileSize: file.size, created_at: new Date().toISOString() });
    }
}

// Load & Send
async function loadMessages() {
    if (!orderId) return;
    let cache = readCache(); if (cache.length) renderAll(cache);
    const { data } = await _supabase.from('order_chats').select('*').eq('order_id', orderId).order('created_at');
    if (data) { writeCache(data); renderAll(data); }
}

async function sendMsg(type, content = '', fUrl = null) {
    if (type !== 'text') return uploadAndSend(new File([await fetch(fUrl).then(r=>r.blob())], 'media'), type, content);
    const inp = document.getElementById('msgInp'); const text = content || inp.value.trim(); if (!text) return;
    const tempId = 'tmp_' + Date.now();
    appendBubble({ id: tempId, sender_phone: riderPhone, message: text, type: 'text', status: 'uploading', created_at: new Date().toISOString() });
    inp.value = ''; inp.style.height = '44px'; toggleButtons();
    
    const { data } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: text, type: 'text', status: 'sent' }]).select().single();
    if (data) { writeCache([...readCache(), data]); const old = document.querySelector(`[data-mid="${tempId}"]`); if (old) old.outerHTML = renderBubble(data); }
}

// Camera & Pickers
async function openCamera() {
    document.getElementById('attachMenu').classList.add('hidden');
    try { cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: cameraFacing } }); document.getElementById('cameraVideo').srcObject = cameraStream; document.getElementById('cameraModal').classList.remove('hidden'); } catch(e){ alert('Camera error'); }
}
function closeCamera() { if (cameraStream) cameraStream.getTracks().forEach(t => t.stop()); document.getElementById('cameraModal').classList.add('hidden'); }
function switchCamera() { cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment'; openCamera(); }
function capturePhoto() {
    const v = document.getElementById('cameraVideo'); const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
    c.toBlob(b => { closeCamera(); openMediaPreview(new File([b], 'camera.jpg', {type:'image/jpeg'})); }, 'image/jpeg', 0.9);
}
function handleFilePick(inp) { if(inp.files.length) openMediaPreview(inp.files[0]); inp.value = ''; }
function pickFile(accept) { document.getElementById('attachMenu').classList.add('hidden'); const i = document.getElementById('fileInp'); i.accept = accept; i.click(); }

function openMediaPreview(file) {
    previewFile = file; const type = getTypeFromFile(file);
    if (type === 'image') { document.getElementById('previewImg').src = URL.createObjectURL(file); document.getElementById('previewImg').classList.remove('hidden'); }
    else if (type === 'document') {
        document.getElementById('previewImg').classList.add('hidden'); document.getElementById('docPreviewImg').classList.remove('hidden');
        document.getElementById('docPreviewImg').innerHTML = `<div class="text-white text-center"><i class="fas fa-file-alt text-6xl mb-4"></i><p>${file.name}</p><p class="text-sm text-gray-400">${formatSize(file.size)}</p></div>`;
    } else { uploadAndSend(file, type); return; }
    document.getElementById('imagePreviewModal').classList.remove('hidden'); history.pushState({m:'preview'}, '');
}
function sendFromPreview() {
    const cap = document.getElementById('captionInput').value;
    document.getElementById('imagePreviewModal').classList.add('hidden');
    uploadAndSend(previewFile, getTypeFromFile(previewFile), cap); previewFile = null; history.back();
}

// Voice Logic
async function startVoiceRecord() {
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaRecorder = new MediaRecorder(stream); audioChunks = [];
        mediaRecorder.ondataavailable = e => audioChunks.push(e.data); mediaRecorder.start();
        document.getElementById('mainFooter').classList.add('hidden'); document.getElementById('recordingBar').classList.remove('hidden');
        recordingStart = Date.now(); isPaused = false; document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-pause"></i>';
        recordingTimer = setInterval(() => { const s = Math.floor((Date.now() - recordingStart)/1000); document.getElementById('recordingTime').innerText = `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`; }, 500);
    } catch(e){ alert('Mic error'); }
}
function togglePauseRecording() {
    if (!mediaRecorder) return;
    if (isPaused) { mediaRecorder.resume(); recordingStart = Date.now() - (parseInt(document.getElementById('recordingTime').innerText.split(':')[0])*60000 + parseInt(document.getElementById('recordingTime').innerText.split(':')[1])*1000); document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-pause"></i>'; }
    else { mediaRecorder.pause(); document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-play"></i>'; }
    isPaused = !isPaused;
}
function cancelRecording() { if(mediaRecorder) mediaRecorder.stop(); clearInterval(recordingTimer); document.getElementById('recordingBar').classList.add('hidden'); document.getElementById('mainFooter').classList.remove('hidden'); }
function stopAndSendRecording() {
    if (!mediaRecorder) return; clearInterval(recordingTimer);
    mediaRecorder.onstop = () => { const b = new Blob(audioChunks, {type:'audio/mp4'}); document.getElementById('recordingBar').classList.add('hidden'); document.getElementById('mainFooter').classList.remove('hidden'); uploadAndSend(new File([b], 'voice.m4a', {type:'audio/mp4'}), 'voice'); };
    mediaRecorder.stop(); mediaRecorder.stream.getTracks().forEach(t=>t.stop());
}

window.audioStates = {};
function toggleAudio(btn, url) {
    let a = window.audioStates[url];
    if (!a) {
        const aud = new Audio(url); const wave = btn.closest('.wa-voice-bubble').querySelector('.wa-waveform-progress'); const dot = btn.closest('.wa-voice-bubble').querySelector('.wa-waveform-dot'); const dur = btn.closest('.wa-voice-bubble').querySelector('.wa-voice-duration');
        a = { aud, wave, dot, dur, btn };
        aud.onplay = () => { btn.innerHTML = '<i class="fas fa-pause"></i>'; };
        aud.onpause = aud.onended = () => { btn.innerHTML = '<i class="fas fa-play"></i>'; };
        aud.ontimeupdate = () => { const p = (aud.currentTime/aud.duration)*100; wave.style.width = p+'%'; dot.style.left = p+'%'; };
        aud.onloadedmetadata = () => { dur.innerText = `${Math.floor(aud.duration/60)}:${String(Math.floor(aud.duration%60)).padStart(2,'0')}`; };
        window.audioStates[url] = a;
    }
    a.aud.paused ? a.aud.play() : a.aud.pause();
}

// Editor Logic (Simplified)
function openEditorForPreview() { if(!previewFile) return; const r = new FileReader(); r.onload = e => { const img = new Image(); img.onload = () => { const c = document.getElementById('editorCanvas'); c.width = img.width; c.height = img.height; const ctx = c.getContext('2d'); ctx.drawImage(img,0,0); editorState = { canvas:c, ctx, img, file:previewFile, tool:'pen', color:'#00a884', lineWidth:5, drawing:false, history:[ctx.getImageData(0,0,c.width,c.height)], isCropping:false, cropBox:{x:0,y:0,w:c.width,h:c.height} }; document.getElementById('imageEditor').classList.remove('hidden'); document.getElementById('imagePreviewModal').classList.add('hidden'); attachEditorEvents(); }; img.src = e.target.result; }; r.readAsDataURL(previewFile); }
function saveEditorAndPreview() { editorState.canvas.toBlob(b => { document.getElementById('imageEditor').classList.add('hidden'); openMediaPreview(new File([b], 'edited.jpg', {type:'image/jpeg'})); }); }
function setEditorTool(t) { editorState.tool = t; document.getElementById('toolPen').className = t==='pen'?'p-3 bg-white/20 rounded-full':'p-3'; document.getElementById('toolText').className = t==='text'?'p-3 bg-white/20 rounded-full':'p-3'; document.getElementById('toolCrop').className = t==='crop'?'p-3 bg-white/20 rounded-full':'p-3'; }
function attachEditorEvents() { const c = editorState.canvas; c.onmousedown = c.ontouchstart = e => { e.preventDefault(); const p = e.touches ? e.touches[0] : e; const r = c.getBoundingClientRect(); editorState.drawing = true; editorState.startX = (p.clientX - r.left) * (c.width/r.width); editorState.startY = (p.clientY - r.top) * (c.height/r.height); editorState.ctx.beginPath(); editorState.ctx.moveTo(editorState.startX, editorState.startY); }; c.onmousemove = c.ontouchmove = e => { if(!editorState.drawing) return; e.preventDefault(); const p = e.touches ? e.touches[0] : e; const r = c.getBoundingClientRect(); editorState.ctx.lineTo((p.clientX - r.left) * (c.width/r.width), (p.clientY - r.top) * (c.height/r.height)); editorState.ctx.strokeStyle = editorState.color; editorState.ctx.lineWidth = editorState.lineWidth; editorState.ctx.stroke(); }; c.onmouseup = c.ontouchend = () => editorState.drawing = false; }
function undoDraw() {} function clearDraw() { editorState.ctx.drawImage(editorState.img,0,0); }

// Actions & Selection
function showMsgActions(id, canEdit) { pendingMsgId = id; document.getElementById('actEdit').style.display = canEdit ? 'flex' : 'none'; document.getElementById('msgActionSheet').classList.remove('hidden'); }
function closeActionSheet() { document.getElementById('msgActionSheet').classList.add('hidden'); pendingMsgId = null; }
function editMessage() { const t = prompt('Edit:', readCache().find(m=>m.id===pendingMsgId)?.message); if(t) _supabase.from('order_chats').update({message:t}).eq('id', pendingMsgId).then(loadMessages); closeActionSheet(); }
function deleteOne() { confirmCb = () => _supabase.from('order_chats').delete().eq('id', pendingMsgId).then(loadMessages); document.getElementById('confirmModal').classList.remove('hidden'); closeActionSheet(); }
function startSelection() { selectionMode = true; selectedIds.clear(); if(pendingMsgId) selectedIds.add(pendingMsgId); closeActionSheet(); document.getElementById('selectionBar').classList.replace('hidden','flex'); document.getElementById('headerInfo').classList.add('hidden'); document.getElementById('headerActions').classList.add('hidden'); renderAll(readCache()); }
function cancelSelection() { selectionMode = false; selectedIds.clear(); document.getElementById('selectionBar').classList.replace('flex','hidden'); document.getElementById('headerInfo').classList.remove('hidden'); document.getElementById('headerActions').classList.remove('hidden'); renderAll(readCache()); }
function deleteSelected() { _supabase.from('order_chats').delete().in('id', Array.from(selectedIds)).then(()=>{ cancelSelection(); loadMessages(); }); }
function closeConfirm() { document.getElementById('confirmModal').classList.add('hidden'); confirmCb = null; }
document.getElementById('confirmOkBtn').onclick = () => { if(confirmCb) confirmCb(); closeConfirm(); };

document.getElementById('chatBox').addEventListener('click', e => { const b = e.target.closest('[data-mid]'); if(!b || !selectionMode) return; const id = b.dataset.mid; if(selectedIds.has(id)){selectedIds.delete(id); b.classList.remove('selected');} else {selectedIds.add(id); b.classList.add('selected');} document.getElementById('selectionCount').innerText = selectedIds.size; });
let press; document.getElementById('chatBox').addEventListener('touchstart', e => { const b = e.target.closest('[data-mid]'); if(b && !selectionMode) press = setTimeout(() => showMsgActions(b.dataset.mid, true), 500); });
document.getElementById('chatBox').addEventListener('touchend', () => clearTimeout(press));
document.getElementById('chatBox').addEventListener('contextmenu', e => { const b = e.target.closest('[data-mid]'); if(b && !selectionMode) { e.preventDefault(); showMsgActions(b.dataset.mid, true); } });

// Realtime
_supabase.channel('chat').on('postgres_changes', { event: '*', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, () => loadMessages()).subscribe();

// Helpers
function autoHeight(el) { el.style.height = '44px'; el.style.height = Math.min(el.scrollHeight, 100) + 'px'; }
function toggleButtons() { const v = document.getElementById('msgInp').value.trim(); document.getElementById('sendBtn').classList.toggle('hidden', !v); document.getElementById('voiceBtn').classList.toggle('hidden', !!v); }
function openAttachmentMenu() { document.getElementById('attachMenu').classList.remove('hidden'); }
function toggleEmojiPanel() { const p = document.getElementById('emojiPanel'); if(p) p.classList.toggle('show'); }
function showWaToast(m) { alert(m); }

// Init
_supabase.from('orders').select('customer_name').eq('id', orderId).single().then(({data}) => {
    if(data) document.getElementById('headerTitle').innerText = data.customer_name;
});
loadMessages();
