// ================================================================
//  Config & State
// ================================================================
const SB_URL = "https://hkabhikizdlbavfkualt.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhrYWJoaWtpemRsYmF2Zmt1YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0ODgyMjUsImV4cCI6MjA5MjA2NDIyNX0.iMlS6-M1aylW8K915LPYDHOg7qUxwu5GelH_CPHLP2U";
const _supabase = supabase.createClient(SB_URL, SB_KEY);

const urlParams = new URLSearchParams(window.location.search);
const orderId = urlParams.get('id');
const riderPhone = localStorage.getItem('rider_phone') || 'Rider';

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

// Active Media State (For Viewer)
let activeMediaUrl = null;
let activeMediaType = null;

// Editor State
let editorState = { canvas: null, ctx: null, img: null, file: null, tool: 'pen', color: '#25d366', lineWidth: 5, drawing: false, startX: 0, startY: 0, history: [] };

// Crop State
let cropState = { img: null, file: null, isDragging: false, startX: 0, startY: 0, rect: { x: 50, y: 50, w: 200, h: 200 } };

// Cache
const CACHE_KEY = 'chat_cache_' + orderId;
const MAX_CACHE = 200;
function readCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; } catch { return []; } }
function writeCache(arr) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-MAX_CACHE))); } catch { try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-50))); } catch {} } }
function lastTs(arr) { let mx = null; for (const m of arr) if (m.created_at && (!mx || m.created_at > mx)) mx = m.created_at; return mx; }

// Utils
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function formatSize(bytes) { if (!bytes) return ''; if (bytes < 1024) return bytes + ' B'; if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB'; return (bytes / (1024 * 1024)).toFixed(1) + ' MB'; }
function getTypeFromFile(file) { const mime = file.type || ''; if (mime.startsWith('image/')) return 'image'; if (mime.startsWith('video/')) return 'video'; if (mime.startsWith('audio/')) return 'voice'; return 'document'; }

// Progress
function showProgress(label, percent = 0) { document.getElementById('topProgressLabel').textContent = label; document.getElementById('topProgressBar').style.width = percent + '%'; document.getElementById('topProgress').classList.remove('hidden'); }
function updateProgress(percent, label) { if (label) document.getElementById('topProgressLabel').textContent = label; document.getElementById('topProgressBar').style.width = Math.min(100, percent) + '%'; }
function hideProgress() { document.getElementById('topProgress').classList.add('hidden'); }

// Upload Wrapper
async function uploadToR2WithProgress(file, opts = {}) {
    const onProgress = opts.onProgress || (() => {});
    const estMs = Math.max(2000, (file.size / (1024 * 1024)) * 500);
    const started = Date.now(); let realP = null;
    const tick = setInterval(() => { if (realP !== null) { onProgress(realP); return; } onProgress(Math.min(92, ((Date.now() - started) / estMs) * 92)); }, 200);
    try {
        const url = await uploadToR2(file, 'chat-media', { idFolder: opts.idFolder, mediaType: opts.mediaType, maxSizeMB: opts.maxSizeMB, onProgress: (p) => { if (typeof p === 'number') realP = p; else if (p && typeof p.percent === 'number') realP = p.percent; } });
        clearInterval(tick); onProgress(100); return url;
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

    let mediaHtml = '';
    if (uploading) {
        mediaHtml = `<div class="media-container"><div class="wa-spinner"></div></div>`;
    } else if (failed) {
        mediaHtml = `<div class="p-2 text-red-500 text-xs">⚠ Upload failed</div>`;
    } else if (m.type === 'image' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <img src="${m.file_url}" class="bubble-media" loading="lazy" onclick="openFullScreenImage('${m.file_url}', 'image')"
                 onload="this.parentElement.querySelector('.wa-spinner-overlay').style.display='none'" 
                 onerror="this.parentElement.querySelector('.wa-spinner-overlay').style.display='none';this.style.display='none'">
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    } else if (m.type === 'voice' && m.file_url) {
        mediaHtml = `<div class="voice-bubble">
            <button class="voice-play-btn" onclick="playAudio(this, '${m.file_url}')"><i class="fas fa-play"></i></button>
            <div class="voice-waveform"></div>
            <span class="voice-duration">0:00</span>
        </div>`;
    } else if (m.type === 'video' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <video controls preload="metadata" src="${m.file_url}" class="bubble-media" onloadeddata="this.parentElement.querySelector('.wa-spinner-overlay').style.display='none'"></video>
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    } else if (m.type === 'document' && m.file_url) {
        mediaHtml = `<a href="javascript:void(0)" onclick="shareDirect('${m.file_url}', '${escapeHtml(m.message || 'document')}')" class="doc-link"><i class="fas fa-file"></i><span>${escapeHtml(m.message || 'Document')}</span></a>`;
    }

    const showText = m.message && m.type !== 'document' && m.type !== 'voice';
    const checkbox = selectionMode ? '<div class="select-checkbox"></div>' : '';

    return `
        <div data-mid="${m.id}" data-type="${m.type || 'text'}" class="${isMe ? 'bubble-out' : 'bubble-in'} bubble${sel}${failed ? ' failed' : ''}">
            ${checkbox}
            ${mediaHtml}
            ${showText ? `<p class="bubble-text">${escapeHtml(m.message)}</p>` : ''}
            <div class="bubble-meta">${time} ${isMe ? (m.status === 'seen' ? '<i class="fas fa-check-double tick-blue"></i>' : '<i class="fas fa-check"></i>') : ''}</div>
        </div>`;
}

function renderAll(arr) { const box = document.getElementById('chatBox'); box.innerHTML = arr.map(renderBubble).join(''); box.scrollTop = box.scrollHeight; }
function appendBubble(m) { const box = document.getElementById('chatBox'); box.insertAdjacentHTML('beforeend', renderBubble(m)); box.scrollTop = box.scrollHeight; }

// ================================================================
//  Media Download & Share
// ================================================================
async function downloadMedia() {
    if (!activeMediaUrl) return;
    try {
        const response = await fetch(activeMediaUrl);
        const blob = await response.blob();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.download = `FasterRider_${Date.now()}.jpg`;
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
        alert('Image Downloaded to Gallery!');
    } catch (e) { alert('Download failed: ' + e.message); }
}

async function shareMedia() {
    if (!activeMediaUrl) return;
    try {
        const response = await fetch(activeMediaUrl);
        const blob = await response.blob();
        const file = new File([blob], 'shared_image.jpg', { type: blob.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Share Image', text: 'Shared from Faster Rider' });
        } else {
            alert('Your browser does not support native sharing.');
        }
    } catch (e) { console.log('Share error:', e); }
}

async function shareDirect(url, filename) {
    try {
        const response = await fetch(url);
        const blob = await response.blob();
        const file = new File([blob], filename, { type: blob.type });
        if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: 'Share Document' });
        } else { window.open(url, '_blank'); }
    } catch (e) { window.open(url, '_blank'); }
}

// ================================================================
//  Full Screen Image & History API (Back Button Logic)
// ================================================================
function openFullScreenImage(url, type) {
    activeMediaUrl = url; activeMediaType = type;
    document.getElementById('fullScreenImage').src = url;
    document.getElementById('imageViewerModal').classList.remove('hidden');
    history.pushState({ modal: 'viewer' }, '');
}

function closeFullScreenImage() {
    document.getElementById('imageViewerModal').classList.add('hidden');
    activeMediaUrl = null;
}

// ================================================================
//  Image Editor (Dark UI)
// ================================================================
function openEditorFromViewer() {
    if (!activeMediaUrl) return;
    // Fetch image and convert to File object for editor
    fetch(activeMediaUrl).then(res => res.blob()).then(blob => {
        const file = new File([blob], 'edit.jpg', { type: blob.type });
        document.getElementById('imageViewerModal').classList.add('hidden');
        openEditorForFile(file);
        history.pushState({ modal: 'editor' }, '');
    });
}

function openEditorForPreview() {
    if (!previewFile) return;
    document.getElementById('imagePreviewModal').classList.add('hidden');
    openEditorForFile(previewFile);
    history.pushState({ modal: 'editor' }, '');
}

function openEditorForFile(file) {
    const reader = new FileReader();
    reader.onload = e => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.getElementById('editorCanvas');
            const r = Math.min(window.innerWidth / img.width, (window.innerHeight - 150) / img.height, 1);
            canvas.width = Math.round(img.width * r); canvas.height = Math.round(img.height * r);
            const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            
            editorState = { canvas, ctx, img, file, tool: 'pen', color: '#25d366', lineWidth: 5, drawing: false, startX: 0, startY: 0, history: [ctx.getImageData(0, 0, canvas.width, canvas.height)] };
            document.getElementById('imageEditor').classList.remove('hidden');
            
            // Set UI defaults
            document.getElementById('colorPicker').value = '#25d366';
            document.getElementById('brushSize').value = 5;
            setEditorTool('pen');
            attachEditorEvents();
        }; img.src = e.target.result;
    }; reader.readAsDataURL(file);
}

function closeEditor() { document.getElementById('imageEditor').classList.add('hidden'); }

function setEditorTool(tool) {
    editorState.tool = tool;
    document.getElementById('toolPen').classList.toggle('bg-white/20', tool === 'pen');
    document.getElementById('toolText').classList.toggle('bg-white/20', tool === 'text');
}

function saveEditorAndPreview() {
    editorState.canvas.toBlob(blob => {
        const file = new File([blob], 'edited.jpg', { type: 'image/jpeg' });
        document.getElementById('imageEditor').classList.add('hidden');
        openImagePreview(file);
    }, 'image/jpeg', 0.9);
}

function attachEditorEvents() {
    const canvas = editorState.canvas; 
    if (canvas._attached) return; canvas._attached = true;
    
    document.getElementById('colorPicker').oninput = (e) => editorState.color = e.target.value;
    document.getElementById('brushSize').oninput = (e) => editorState.lineWidth = parseInt(e.target.value);

    const getPos = e => { const r = canvas.getBoundingClientRect(); const p = e.touches ? e.touches[0] : e.changedTouches ? e.changedTouches[0] : e; return { x: (p.clientX - r.left) * (canvas.width / r.width), y: (p.clientY - r.top) * (canvas.height / r.height) }; };
    
    const start = e => { 
        e.preventDefault(); const pos = getPos(e); 
        editorState.drawing = true; editorState.startX = pos.x; editorState.startY = pos.y; 
        editorState.history.push(editorState.ctx.getImageData(0,0,canvas.width,canvas.height)); 
        if(editorState.history.length>30) editorState.history.shift(); 
        
        if(editorState.tool==='text'){ 
            const t = prompt('Enter text:'); 
            if(t){ const ctx=editorState.ctx; ctx.font='bold 24px sans-serif'; ctx.fillStyle=editorState.color; ctx.fillText(t,pos.x,pos.y); } 
            editorState.drawing=false; return; 
        } 
        if(editorState.tool==='pen'){ 
            const ctx=editorState.ctx; ctx.beginPath(); ctx.moveTo(pos.x,pos.y); ctx.strokeStyle=editorState.color; ctx.lineWidth=editorState.lineWidth; ctx.lineCap='round'; ctx.lineJoin='round'; 
        } 
    };
    
    const move = e => { 
        if(!editorState.drawing) return; e.preventDefault(); const pos=getPos(e); 
        if(editorState.tool==='pen'){ editorState.ctx.lineTo(pos.x,pos.y); editorState.ctx.stroke(); } 
    };
    
    const end = () => { editorState.drawing = false; };
    
    canvas.addEventListener('mousedown', start); canvas.addEventListener('mousemove', move); canvas.addEventListener('mouseup', end); canvas.addEventListener('mouseleave', end);
    canvas.addEventListener('touchstart', start, {passive:false}); canvas.addEventListener('touchmove', move, {passive:false}); canvas.addEventListener('touchend', end);
}

function undoDraw() { if(editorState.history.length>1){ editorState.history.pop(); editorState.ctx.putImageData(editorState.history[editorState.history.length-1],0,0); } }
function clearDraw() { const { ctx, canvas, img } = editorState; ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(img, 0, 0, canvas.width, canvas.height); editorState.history = [ctx.getImageData(0, 0, canvas.width, canvas.height)]; }

// ================================================================
//  Image Cropper
// ================================================================
function openCropFromViewer() {
    if (!activeMediaUrl) return;
    fetch(activeMediaUrl).then(res => res.blob()).then(blob => {
        const file = new File([blob], 'crop.jpg', { type: blob.type });
        const reader = new FileReader();
        reader.onload = e => {
            document.getElementById('imageViewerModal').classList.add('hidden');
            const img = document.getElementById('cropImage');
            img.src = e.target.result;
            cropState = { img: img, file: file, isDragging: false, startX: 0, startY: 0, rect: { x: 50, y: 50, w: 200, h: 200 } };
            document.getElementById('cropModal').classList.remove('hidden');
            
            setTimeout(() => {
                const overlay = document.getElementById('cropOverlay');
                const imgRect = img.getBoundingClientRect();
                const minSize = Math.min(imgRect.width, imgRect.height) * 0.5;
                overlay.style.width = minSize + 'px';
                overlay.style.height = minSize + 'px';
                overlay.style.left = (imgRect.width - minSize) / 2 + 'px';
                overlay.style.top = (imgRect.height - minSize) / 2 + 'px';
                overlay.style.display = 'block';
                
                // Center overlay relative to image container
                const container = img.parentElement.getBoundingClientRect();
                overlay.style.left = ((container.width - minSize) / 2) + 'px';
                overlay.style.top = ((container.height - minSize) / 2) + 'px';
            }, 100);
            
            history.pushState({ modal: 'crop' }, '');
            setupCropDrag();
        };
        reader.readAsDataURL(file);
    });
}

function closeCrop() { document.getElementById('cropModal').classList.add('hidden'); }

function setupCropDrag() {
    const overlay = document.getElementById('cropOverlay');
    let startX, startY, startLeft, startTop;
    
    const dragStart = (e) => {
        e.preventDefault();
        const p = e.touches ? e.touches[0] : e;
        startX = p.clientX; startY = p.clientY;
        startLeft = parseInt(overlay.style.left) || 0;
        startTop = parseInt(overlay.style.top) || 0;
        document.addEventListener('mousemove', dragMove);
        document.addEventListener('mouseup', dragEnd);
        document.addEventListener('touchmove', dragMove, {passive: false});
        document.addEventListener('touchend', dragEnd);
    };
    
    const dragMove = (e) => {
        e.preventDefault();
        const p = e.touches ? e.touches[0] : e;
        const dx = p.clientX - startX; const dy = p.clientY - startY;
        
        const imgRect = document.getElementById('cropImage').getBoundingClientRect();
        const boxW = overlay.offsetWidth; const boxH = overlay.offsetHeight;
        
        let newLeft = startLeft + dx;
        let newTop = startTop + dy;
        
        // Boundaries
        if (newLeft < 0) newLeft = 0;
        if (newTop < 0) newTop = 0;
        if (newLeft + boxW > imgRect.width) newLeft = imgRect.width - boxW;
        if (newTop + boxH > imgRect.height) newTop = imgRect.height - boxH;
        
        overlay.style.left = newLeft + 'px';
        overlay.style.top = newTop + 'px';
    };
    
    const dragEnd = () => {
        document.removeEventListener('mousemove', dragMove);
        document.removeEventListener('mouseup', dragEnd);
        document.removeEventListener('touchmove', dragMove);
        document.removeEventListener('touchend', dragEnd);
    };
    
    overlay.addEventListener('mousedown', dragStart);
    overlay.addEventListener('touchstart', dragStart, {passive: false});
}

function saveCrop() {
    const img = document.getElementById('cropImage');
    const overlay = document.getElementById('cropOverlay');
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    
    const imgRect = img.getBoundingClientRect();
    const boxRect = overlay.getBoundingClientRect();
    
    // Calculate scale between displayed image and actual image resolution
    const scaleX = img.naturalWidth / imgRect.width;
    const scaleY = img.naturalHeight / imgRect.height;
    
    const cropX = (boxRect.left - imgRect.left) * scaleX;
    const cropY = (boxRect.top - imgRect.top) * scaleY;
    const cropW = boxRect.width * scaleX;
    const cropH = boxRect.height * scaleY;
    
    canvas.width = cropW; canvas.height = cropH;
    ctx.drawImage(img, cropX, cropY, cropW, cropH, 0, 0, cropW, cropH);
    
    canvas.toBlob(blob => {
        const file = new File([blob], 'cropped.jpg', { type: 'image/jpeg' });
        closeCrop();
        openImagePreview(file);
    }, 'image/jpeg', 0.9);
}

// ================================================================
//  History API (Back Button Handler)
// ================================================================
window.addEventListener('popstate', (e) => {
    // Modals hierarchy: Editor/Crop -> Viewer -> Preview -> Chat
    if (!document.getElementById('imageEditor').classList.contains('hidden')) {
        closeEditor();
        if (activeMediaUrl) document.getElementById('imageViewerModal').classList.remove('hidden');
    } else if (!document.getElementById('cropModal').classList.contains('hidden')) {
        closeCrop();
        if (activeMediaUrl) document.getElementById('imageViewerModal').classList.remove('hidden');
    } else if (!document.getElementById('imageViewerModal').classList.contains('hidden')) {
        closeFullScreenImage();
    } else if (!document.getElementById('imagePreviewModal').classList.contains('hidden')) {
        closeImagePreview();
    }
});

// ================================================================
//  Rest of Chat Logic (Upload, Voice, Load, etc.)
// ================================================================
let fetching = false;
async function loadMessages() {
    if (!orderId) return;
    let cache = readCache();
    if (cache.length) renderAll(cache);
    if (fetching) return; fetching = true;
    try {
        let q = _supabase.from('order_chats').select('*').eq('order_id', orderId).order('created_at', { ascending: true });
        const since = lastTs(cache);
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
        } else if (!cache.length) document.getElementById('chatBox').innerHTML = '<p class="text-center text-xs text-gray-500 mt-4">No messages yet</p>';
    } catch (e) { console.error(e); } finally { fetching = false; }
}

async function sendMsg(type, content = '', fUrl = null) {
    if (type !== 'text') { await sendUploadedMedia(type, fUrl, content); return; }
    const inp = document.getElementById('msgInp'); const text = content || inp.value.trim();
    if (!text) return;
    const tempId = 'tmp_' + Date.now();
    appendBubble({ id: tempId, sender_phone: riderPhone, message: text, type: 'text', file_url: null, status: 'sending', created_at: new Date().toISOString() });
    inp.value = ''; inp.style.height = '36px'; toggleButtons();
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: text, type: 'text', file_url: null, status: 'sent' }]).select().single();
        if (error) throw error;
        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        const cache = readCache(); if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); appendBubble(data); }
    } catch (e) { document.querySelector(`[data-mid="${tempId}"]`)?.classList.add('failed'); }
}

async function sendUploadedMedia(type, url, messageText = '') {
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: messageText, type, file_url: url, status: 'sent' }]).select().single();
        if (error) throw error;
        const cache = readCache(); if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); appendBubble(data); }
    } catch (e) { alert('Send failed: ' + e.message); }
}

function handleFilePick(input) {
    const files = Array.from(input.files); input.value = '';
    if (!files.length) return;
    const file = files[0];
    const type = getTypeFromFile(file);
    if (type === 'image') { openImagePreview(file); }
    else { uploadAndSend(file, type); }
}

function openImagePreview(file) {
    previewFile = file;
    document.getElementById('previewImg').src = URL.createObjectURL(file);
    document.getElementById('captionInput').value = '';
    document.getElementById('imagePreviewModal').classList.remove('hidden');
    history.pushState({ modal: 'preview' }, '');
}

function closeImagePreview() {
    document.getElementById('imagePreviewModal').classList.add('hidden');
    if (previewFile) URL.revokeObjectURL(document.getElementById('previewImg').src);
    previewFile = null;
}

function sendFromPreview() {
    const caption = document.getElementById('captionInput').value.trim();
    const file = previewFile;
    closeImagePreview();
    uploadAndSend(file, 'image', caption);
}

async function uploadAndSend(file, type, caption = '') {
    const tempId = 'tmp_' + Date.now();
    const previewUrl = (type === 'image') ? URL.createObjectURL(file) : null;
    appendBubble({ id: tempId, sender_phone: riderPhone, message: caption, type, file_url: previewUrl, status: 'uploading', created_at: new Date().toISOString() });
    showProgress(`Uploading...`, 0);
    try {
        const url = await uploadToR2WithProgress(file, { idFolder: orderId, mediaType: type, maxSizeMB: 25, onProgress: (p) => updateProgress(p) });
        updateProgress(100, 'Done'); setTimeout(hideProgress, 350);
        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        await sendUploadedMedia(type, url, caption);
    } catch (e) {
        hideProgress(); document.querySelector(`[data-mid="${tempId}"]`)?.classList.add('failed');
        alert('Upload failed: ' + e.message);
    }
}

// Voice Logic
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
        } catch (e) { document.getElementById('chatAlertModal').classList.remove('hidden'); }
    }
}
function togglePauseRecording() {
    if (!mediaRecorder) return;
    if (isPaused) {
        mediaRecorder.resume();
        recordingStart = Date.now() - (parseInt(document.getElementById('recordingTime').innerText.split(':')[0])*60000 + parseInt(document.getElementById('recordingTime').innerText.split(':')[1])*1000);
        recordingTimer = setInterval(() => { const s = Math.floor((Date.now() - recordingStart) / 1000); document.getElementById('recordingTime').innerText = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 500);
        document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-pause"></i>';
    } else {
        mediaRecorder.pause(); clearInterval(recordingTimer);
        document.getElementById('pauseBtn').innerHTML = '<i class="fas fa-play"></i>';
    }
    isPaused = !isPaused;
}
function cancelRecording() {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') { mediaRecorder.onstop = null; mediaRecorder.stop(); mediaRecorder.stream.getTracks().forEach(t => t.stop()); }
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

// Audio Player Logic
window.audioPlayers = {};
function playAudio(btn, url) {
    if (window.audioPlayers[url]) {
        const audio = window.audioPlayers[url];
        if (audio.paused) { audio.play(); btn.innerHTML = '<i class="fas fa-pause"></i>'; }
        else { audio.pause(); btn.innerHTML = '<i class="fas fa-play"></i>'; }
        return;
    }
    btn.classList.add('loading'); btn.innerHTML = '';
    const audio = new Audio(url);
    window.audioPlayers[url] = audio;
    audio.oncanplaythrough = () => { btn.classList.remove('loading'); btn.innerHTML = '<i class="fas fa-pause"></i>'; audio.play(); };
    audio.onended = () => { btn.innerHTML = '<i class="fas fa-play"></i>'; };
    audio.onerror = () => { btn.classList.remove('loading'); btn.innerHTML = '<i class="fas fa-exclamation"></i>'; };
    const bubble = btn.closest('.voice-bubble');
    const durSpan = bubble.querySelector('.voice-duration');
    audio.onloadedmetadata = () => { const m = Math.floor(audio.duration / 60); const s = Math.floor(audio.duration % 60); durSpan.textContent = `${m}:${s.toString().padStart(2, '0')}`; };
}

// Camera
async function openCamera() {
    document.getElementById('attachMenu').classList.add('hidden');
    try {
        if (cameraStream) cameraStream.getTracks().forEach(t => t.stop());
        cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: cameraFacing }, audio: false });
        document.getElementById('cameraVideo').srcObject = cameraStream;
        document.getElementById('cameraModal').classList.remove('hidden');
    } catch (e) { alert('Camera error: ' + e.message); }
}
function closeCamera() { if (cameraStream) { cameraStream.getTracks().forEach(t => t.stop()); cameraStream = null; } document.getElementById('cameraModal').classList.add('hidden'); }
function switchCamera() { cameraFacing = cameraFacing === 'environment' ? 'user' : 'environment'; openCamera(); }
function capturePhoto() {
    const v = document.getElementById('cameraVideo'); const c = document.createElement('canvas');
    c.width = v.videoWidth; c.height = v.videoHeight; c.getContext('2d').drawImage(v, 0, 0);
    c.toBlob(blob => { const file = new File([blob], 'camera.jpg', { type: 'image/jpeg' }); closeCamera(); openImagePreview(file); }, 'image/jpeg', 0.92);
}

// Selection / Delete / Edit Message
function showMsgActions(id, canEdit) { pendingMsgId = id; document.getElementById('actEdit').style.display = canEdit ? 'flex' : 'none'; document.getElementById('msgActionSheet').classList.remove('hidden'); }
function closeActionSheet() { document.getElementById('msgActionSheet').classList.add('hidden'); pendingMsgId = null; }
function editMessage() {
    const id = pendingMsgId; closeActionSheet(); const cache = readCache(); const msg = cache.find(m => m.id === id); if (!msg) return;
    const newText = prompt('Edit message:', msg.message); if (newText === null || !newText.trim() || newText.trim() === msg.message) return;
    (async () => { const { data } = await _supabase.from('order_chats').update({ message: newText.trim() }).eq('id', id).select().single(); const i = cache.findIndex(m => m.id === id); if(i>=0){cache[i]=data; writeCache(cache); document.querySelector(`[data-mid="${id}"]`).outerHTML = renderBubble(data);} })();
}
function deleteOne() {
    const id = pendingMsgId; closeActionSheet();
    showConfirm('Delete message?', 'This will remove it.', async () => { await _supabase.from('order_chats').delete().eq('id', id); writeCache(readCache().filter(m => m.id !== id)); document.querySelector(`[data-mid="${id}"]`)?.remove(); });
}
function startSelection() { selectionMode = true; selectedIds.clear(); if(pendingMsgId) selectedIds.add(pendingMsgId); closeActionSheet(); document.getElementById('selectionBar').classList.remove('hidden'); document.getElementById('headerInfo').style.display = 'none'; updateSelectionUI(); renderAll(readCache()); }
function cancelSelection() { selectionMode = false; selectedIds.clear(); document.getElementById('selectionBar').classList.add('hidden'); document.getElementById('headerInfo').style.display = ''; renderAll(readCache()); }
function updateSelectionUI() { document.getElementById('selectionCount').textContent = selectedIds.size + ' selected'; }
function deleteSelected() {
    if(!selectedIds.size) return; const ids = Array.from(selectedIds);
    showConfirm(`Delete ${ids.length} message(s)?`, 'Remove them?', async () => { await _supabase.from('order_chats').delete().in('id', ids); writeCache(readCache().filter(m => !selectedIds.has(m.id))); ids.forEach(id => document.querySelector(`[data-mid="${id}"]`)?.remove()); cancelSelection(); });
}
function showConfirm(t, x, cb) { document.getElementById('confirmTitle').textContent = t; document.getElementById('confirmText').textContent = x; confirmCb = cb; document.getElementById('confirmModal').classList.remove('hidden'); }
function closeConfirm() { document.getElementById('confirmModal').classList.add('hidden'); confirmCb = null; }
document.getElementById('confirmOkBtn').onclick = () => { document.getElementById('confirmModal').classList.add('hidden'); if(confirmCb) confirmCb(); };

// Chat Box Events
document.getElementById('chatBox').addEventListener('click', e => {
    const bubble = e.target.closest('[data-mid]'); if (!bubble) return;
    if (selectionMode) { const id = bubble.dataset.mid; if (selectedIds.has(id)) { selectedIds.delete(id); bubble.classList.remove('selected'); } else { selectedIds.add(id); bubble.classList.add('selected'); } updateSelectionUI(); }
});
let pressTimer = null;
function startPress(e) { const bubble = e.target.closest('[data-mid]'); if (!bubble || selectionMode) return; pressTimer = setTimeout(() => { const id = bubble.dataset.mid; const msg = readCache().find(m => m.id === id); if(msg) showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text'); }, 550); }
document.getElementById('chatBox').addEventListener('touchstart', startPress);
document.getElementById('chatBox').addEventListener('touchend', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('touchmove', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('contextmenu', e => {
    const bubble = e.target.closest('[data-mid]'); if (!bubble || selectionMode) return; e.preventDefault();
    const id = bubble.dataset.mid; const msg = readCache().find(m => m.id === id); if(msg) showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text');
});

// Realtime
_supabase.channel('rider-chat').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const m = p.new; const cache = readCache(); if (!cache.some(x => x.id === m.id)) { cache.push(m); writeCache(cache); appendBubble(m); } }).on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const m = p.new; const cache = readCache(); const i = cache.findIndex(x => x.id === m.id); if (i >= 0) { cache[i] = { ...cache[i], ...m }; writeCache(cache); const el = document.querySelector(`[data-mid="${m.id}"]`); if (el) el.outerHTML = renderBubble(cache[i]); } }).on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const id = p.old.id; writeCache(readCache().filter(m => m.id !== id)); document.querySelector(`[data-mid="${id}"]`)?.remove(); }).subscribe();

// UI Utils
function autoHeight(el) { el.style.height = '36px'; el.style.height = Math.min(el.scrollHeight, 100) + 'px'; }
function toggleButtons() { const v = document.getElementById('msgInp').value.trim(); document.getElementById('sendBtn').classList.toggle('hidden', v === ''); document.getElementById('voiceBtn').classList.toggle('hidden', v !== ''); }
function openAttachmentMenu() { document.getElementById('attachMenu').classList.remove('hidden'); }
function pickFile(accept) { document.getElementById('attachMenu').classList.add('hidden'); const inp = document.getElementById('fileInp'); inp.accept = accept; inp.click(); }

if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', () => {
        const f = document.querySelector('footer'); const off = window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop;
        f.style.transform = `translateY(-${off > 0 ? off : 0}px)`;
    });
}

async function getOrderInfo() { const { data } = await _supabase.from('orders').select('customer_name').eq('id', orderId).single(); if (data) document.getElementById('headerTitle').innerText = data.customer_name; }
getOrderInfo(); loadMessages();
