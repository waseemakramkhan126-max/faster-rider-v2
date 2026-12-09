// ================================================================
//  Config & State
// ================================================================
const SB_URL = "https://hkabhikizdlbavfkualt.supabase.co";
const SB_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhrYWJoaWtpemRsYmF2Zmt1YWx0Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzY0ODgyMjUsImV4cCI6MjA5MjA2NDIyNX0.iMlS6-M1aylW8K915LPYDHOg7qUxwu5GelH_CPHLP2U";
const _supabase = supabase.createClient(SB_URL, SB_KEY);

const urlParams = new URLSearchParams(window.location.search);
const orderId = urlParams.get('id');
const riderPhone = localStorage.getItem('rider_phone') || 'Rider';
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

// Cache
const CACHE_KEY = 'chat_cache_' + orderId;
const MAX_CACHE = 200;
function readCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || []; } catch { return []; } }
function writeCache(arr) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-MAX_CACHE))); } catch { try { localStorage.setItem(CACHE_KEY, JSON.stringify(arr.slice(-50))); } catch {} } }
function lastTs(arr) { let mx = null; for (const m of arr) if (m.created_at && (!mx || m.created_at > mx)) mx = m.created_at; return mx; }

// Utils
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function formatSize(bytes) { if (!bytes) return '0 B'; if (bytes < 1024) return bytes + ' B'; if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' kB'; return (bytes / (1024 * 1024)).toFixed(1) + ' MB'; }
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
//  Render Bubbles (WhatsApp Exact UI)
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
        metaHtml = `${time} ${isMe ? (m.status === 'seen' ? '<i class="fas fa-check-double tick-blue"></i>' : '<i class="fas fa-check"></i>') : ''}`;
    }

    let mediaHtml = '';
    let showText = m.message && m.type !== 'document' && m.type !== 'voice' && !uploading;

    // --- WHATSAPP VOICE NOTE UI ---
    if (m.type === 'voice') {
        showText = false; // Voice ke neeche text nahi dikhana
        
        if (uploading) {
            mediaHtml = `<div class="wa-voice-bubble" style="background: ${isMe ? '#dcf8c6' : '#fff'};">
                <div class="wa-voice-left">
                    <div class="wa-uploading-spinner"></div>
                </div>
                <div class="wa-voice-body">
                    <div class="wa-voice-top">
                        <div class="wa-uploading-dots"></div>
                    </div>
                    <div class="wa-voice-bottom">
                        <span>${formatSize(m._fileSize || 0)}</span>
                        <span>${metaHtml}</span>
                    </div>
                </div>
            </div>`;
        } else if (failed) {
            mediaHtml = `<div class="wa-voice-bubble" style="background: ${isMe ? '#dcf8c6' : '#fff'};">
                <div class="wa-voice-left">
                    <div class="wa-failed-icon" onclick="retryUpload('${m.id}')"><i class="fas fa-redo"></i></div>
                </div>
                <div class="wa-voice-body">
                    <div class="wa-voice-top">
                        <div class="wa-uploading-dots" style="opacity:0.3;"></div>
                    </div>
                    <div class="wa-voice-bottom" style="color:#ef4444; cursor:pointer;" onclick="retryUpload('${m.id}')">
                        <span>Tap to resend</span>
                        <span>${metaHtml}</span>
                    </div>
                </div>
            </div>`;
        } else if (m.file_url) {
            mediaHtml = `<div class="wa-voice-bubble" style="background: ${isMe ? '#dcf8c6' : '#fff'};">
                <div class="wa-voice-left">
                    <img src="${riderAvatar}" class="wa-voice-avatar">
                    <div class="wa-voice-mic-badge"><i class="fas fa-microphone"></i></div>
                </div>
                <div class="wa-voice-body">
                    <div class="wa-voice-top">
                        <button class="wa-play-btn" onclick="toggleAudio(this, '${m.file_url}')"><i class="fas fa-play"></i></button>
                        <button class="wa-speed-btn" onclick="toggleSpeed(this, '${m.file_url}')">1x</button>
                        <div class="wa-waveform" onclick="seekAudio(event, '${m.file_url}')">
                            <div class="wa-waveform-bg"></div>
                            <div class="wa-waveform-progress"></div>
                            <div class="wa-waveform-dot"></div>
                        </div>
                    </div>
                    <div class="wa-voice-bottom">
                        <span class="wa-voice-duration">0:00</span>
                        <span>${metaHtml}</span>
                    </div>
                </div>
            </div>`;
        }
    } 
    // --- OTHER MEDIA ---
    else if (uploading) {
        mediaHtml = `<div class="media-container"><div class="wa-spinner"></div></div>`;
    } 
    else if (failed) {
        mediaHtml = `<div class="p-3 text-red-500 text-xs text-center border border-red-200 rounded-lg bg-red-50 cursor-pointer" onclick="retryUpload('${m.id}')">
            <i class="fas fa-exclamation-triangle mb-1 text-lg"></i><br>Upload failed. <b>Tap to resend</b>.
        </div>`;
    } 
    else if (m.type === 'image' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <img src="${m.file_url}" class="bubble-media" loading="lazy" onclick="openFullScreenImage('${m.file_url}', 'image')"
                 onload="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()" 
                 onerror="this.parentElement.innerHTML='<div class=\\'p-2 text-center text-xs text-gray-500\\'>Image not loaded. Tap to retry.</div>'; this.parentElement.onclick=()=>{this.src=m.file_url}">
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    } 
    else if (m.type === 'video' && m.file_url) {
        mediaHtml = `<div class="media-container">
            <video controls preload="metadata" src="${m.file_url}" class="bubble-media" onloadeddata="this.parentElement.querySelector('.wa-spinner-overlay')?.remove()"></video>
            <div class="wa-spinner-overlay"><div class="wa-spinner"></div></div>
        </div>`;
    } 
    else if (m.type === 'document' && m.file_url) {
        mediaHtml = `<a href="javascript:void(0)" onclick="shareDirect('${m.file_url}', '${escapeHtml(m.message || 'document')}')" class="doc-link"><i class="fas fa-file"></i><span>${escapeHtml(m.message || 'Document')}</span></a>`;
    }

    const checkbox = selectionMode ? '<div class="select-checkbox"></div>' : '';
    const outerMetaHtml = (m.type === 'voice') ? '' : `<div class="bubble-meta">${metaHtml}</div>`;

    return `
        <div data-mid="${m.id}" data-type="${m.type || 'text'}" class="${isMe ? 'bubble-out' : 'bubble-in'} bubble${sel}${failed ? ' failed' : ''}">
            ${checkbox}
            ${mediaHtml}
            ${showText ? `<p class="bubble-text">${escapeHtml(m.message)}</p>` : ''}
            ${outerMetaHtml}
        </div>`;
}

function renderAll(arr) { const box = document.getElementById('chatBox'); box.innerHTML = arr.map(renderBubble).join(''); box.scrollTop = box.scrollHeight; }
function appendBubble(m) { const box = document.getElementById('chatBox'); box.insertAdjacentHTML('beforeend', renderBubble(m)); box.scrollTop = box.scrollHeight; }

// ================================================================
//  RETRY LOGIC (Tap to Resend Fix)
// ================================================================
function retryUpload(tempId) {
    const p = pendingUploads[tempId];
    if (!p) return alert('File data not found in memory. Please try sending again.');
    
    // UI ko wapas uploading state mein le jao
    const b = document.querySelector(`[data-mid="${tempId}"]`);
    if (b) {
        b.outerHTML = renderBubble({ id: tempId, sender_phone: riderPhone, message: p.caption, type: p.type, file_url: null, status: 'uploading', _fileSize: p.file.size, created_at: new Date().toISOString() });
    }
    
    // Upload shuru karo
    uploadAndSend(p.file, p.type, p.caption, tempId);
}

async function uploadAndSend(file, type, caption = '', existingId = null) {
    const tempId = existingId || 'tmp_' + Date.now();
    pendingUploads[tempId] = { file, type, caption }; 
    
    showProgress(`Uploading...`, 0);
    
    let retries = 3;
    let success = false;
    let url = null;

    while (retries > 0 && !success) {
        try {
            url = await uploadToR2WithProgress(file, { idFolder: orderId, mediaType: type, maxSizeMB: 25, onProgress: (p) => updateProgress(p) });
            success = true;
        } catch (e) {
            console.warn('Upload attempt failed, retries left:', retries - 1);
            retries--;
            if (retries > 0) await new Promise(r => setTimeout(r, 2000));
        }
    }

    if (success) {
        updateProgress(100, 'Done'); setTimeout(hideProgress, 350);
        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        delete pendingUploads[tempId];
        await sendUploadedMedia(type, url, caption);
    } else {
        hideProgress();
        // Failed UI
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if (b) {
            b.outerHTML = renderBubble({ id: tempId, sender_phone: riderPhone, message: caption, type, file_url: null, status: 'failed', _fileSize: file.size, created_at: new Date().toISOString() });
        }
    }
}

// ================================================================
//  Load & Send
// ================================================================
async function loadMessages() {
    if (!orderId) return;
    let cache = readCache();
    if (cache.length) renderAll(cache);
    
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
    } catch (e) { console.error(e); }
}

async function sendMsg(type, content = '', fUrl = null) {
    if (type !== 'text') { await sendUploadedMedia(type, fUrl, content); return; }
    const inp = document.getElementById('msgInp'); const text = content || inp.value.trim();
    if (!text) return;
    const tempId = 'tmp_' + Date.now();
    appendBubble({ id: tempId, sender_phone: riderPhone, message: text, type: 'text', file_url: null, status: 'uploading', created_at: new Date().toISOString() });
    inp.value = ''; inp.style.height = '36px'; toggleButtons();
    
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: text, type: 'text', file_url: null, status: 'sent' }]).select().single();
        if (error) throw error;
        document.querySelector(`[data-mid="${tempId}"]`)?.remove();
        const cache = readCache(); if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); appendBubble(data); }
    } catch (e) { 
        const b = document.querySelector(`[data-mid="${tempId}"]`);
        if(b) b.classList.add('failed'); 
    }
}

async function sendUploadedMedia(type, url, messageText = '') {
    try {
        const { data, error } = await _supabase.from('order_chats').insert([{ order_id: orderId, sender_phone: riderPhone, message: messageText, type, file_url: url, status: 'sent' }]).select().single();
        if (error) throw error;
        const cache = readCache(); if (!cache.some(m => m.id === data.id)) { cache.push(data); writeCache(cache); appendBubble(data); }
    } catch (e) { alert('Send failed: ' + e.message); }
}

// ================================================================
//  Custom Audio Player (Waveform & Speed)
// ================================================================
window.audioStates = {};

function toggleAudio(btn, url) {
    let audioData = window.audioStates[url];
    if (!audioData) {
        const container = btn.closest('.wa-voice-bubble');
        const playBtn = btn;
        const waveProgress = container.querySelector('.wa-waveform-progress');
        const waveDot = container.querySelector('.wa-waveform-dot');
        const durationSpan = container.querySelector('.wa-voice-duration');
        
        playBtn.innerHTML = '<i class="fas fa-circle-notch fa-spin"></i>';
        
        const audio = new Audio(url);
        audioData = { audio, playBtn, waveProgress, waveDot, durationSpan, container };
        window.audioStates[url] = audioData;

        audio.addEventListener('canplay', () => {
            playBtn.innerHTML = '<i class="fas fa-pause"></i>';
            container.classList.add('playing');
            audio.play();
        });

        audio.addEventListener('pause', () => {
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
        });

        audio.addEventListener('ended', () => {
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
            waveProgress.style.width = '0%';
            waveDot.style.left = '0%';
        });

        audio.addEventListener('timeupdate', () => {
            if (audio.duration && isFinite(audio.duration)) {
                const pct = (audio.currentTime / audio.duration) * 100;
                waveProgress.style.width = pct + '%';
                waveDot.style.left = pct + '%';
            }
        });

        audio.addEventListener('loadedmetadata', () => {
            let dur = audio.duration;
            if (!isFinite(dur) || isNaN(dur)) dur = 0;
            const m = Math.floor(dur / 60);
            const s = Math.floor(dur % 60);
            durationSpan.textContent = `${m}:${s.toString().padStart(2, '0')}`;
        });

        // Infinity Fix
        if (audio.duration === Infinity || isNaN(audio.duration)) {
            audio.currentTime = 1e101;
            audio.ontimeupdate = () => {
                audio.ontimeupdate = null;
                audio.currentTime = 0;
                audio.dispatchEvent(new Event('loadedmetadata'));
            };
        }
    } else {
        const { audio, playBtn, container } = audioData;
        if (audio.paused) {
            audio.play();
            playBtn.innerHTML = '<i class="fas fa-pause"></i>';
            container.classList.add('playing');
        } else {
            audio.pause();
            playBtn.innerHTML = '<i class="fas fa-play"></i>';
            container.classList.remove('playing');
        }
    }
}

function seekAudio(e, url) {
    e.stopPropagation();
    const audioData = window.audioStates[url];
    if (!audioData) return;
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
    const audioData = window.audioStates[url];
    if (!audioData) return;
    const { audio } = audioData;
    let speed = parseFloat(btn.textContent);
    speed = speed === 1 ? 1.5 : speed === 1.5 ? 2 : 1;
    audio.playbackRate = speed;
    btn.textContent = speed + 'x';
}

// ================================================================
//  Rest of the functions (Preview, Editor, Crop, Back button, etc.)
// ================================================================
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
function openFullScreenImage(url, type) {
    activeMediaUrl = url; activeMediaType = type;
    document.getElementById('fullScreenImage').src = url;
    document.getElementById('imageViewerModal').classList.remove('hidden');
    history.pushState({ modal: 'viewer' }, '');
}
window.addEventListener('popstate', (e) => {
    if (!document.getElementById('imageEditor').classList.contains('hidden')) {
        closeEditor(); if (activeMediaUrl) document.getElementById('imageViewerModal').classList.remove('hidden');
    } else if (!document.getElementById('cropModal').classList.contains('hidden')) {
        closeCrop(); if (activeMediaUrl) document.getElementById('imageViewerModal').classList.remove('hidden');
    } else if (!document.getElementById('imageViewerModal').classList.contains('hidden')) {
        document.getElementById('imageViewerModal').classList.add('hidden'); activeMediaUrl = null;
    } else if (!document.getElementById('imagePreviewModal').classList.contains('hidden')) {
        closeImagePreview();
    }
});

// Voice Recording Logic (Keep as is)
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
            const upd = () => { const s = Math.floor((Date.now() - recordingStart) / 1000); document.getElementById('recordingTime').innerText = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };
            upd(); recordingTimer = setInterval(upd, 500);
        } catch (e) { document.getElementById('chatAlertModal').classList.remove('hidden'); }
    }
}
function togglePauseRecording() { /* same as before */ }
function cancelRecording() { /* same as before */ }
function stopAndSendRecording() {
    if (!mediaRecorder) return;
    clearInterval(recordingTimer);
    mediaRecorder.onstop = async () => {
        mediaRecorder.stream.getTracks().forEach(t => t.stop());
        const blob = new Blob(audioChunks, { type: 'audio/mp4' });
        const file = new File([blob], `voice_${Date.now()}.m4a`, { type: 'audio/mp4' });
        document.getElementById('recordingBar').classList.add('hidden');
        document.getElementById('mainFooter').classList.remove('hidden');
        
        // Add uploading bubble immediately
        const tempId = 'tmp_' + Date.now();
        pendingUploads[tempId] = { file, type: 'voice', caption: '' };
        appendBubble({ id: tempId, sender_phone: riderPhone, message: '', type: 'voice', file_url: null, status: 'uploading', _fileSize: file.size, created_at: new Date().toISOString() });
        
        await uploadAndSend(file, 'voice', '', tempId);
    };
    mediaRecorder.stop();
}

// Misc (Camera, Edit, Delete, etc.)
async function openCamera() { /* same */ }
function closeCamera() { /* same */ }
function switchCamera() { /* same */ }
function capturePhoto() { /* same */ }
function showMsgActions(id, canEdit) { /* same */ }
function closeActionSheet() { /* same */ }
function editMessage() { /* same */ }
function deleteOne() { /* same */ }
function startSelection() { /* same */ }
function cancelSelection() { /* same */ }
function updateSelectionUI() { /* same */ }
function deleteSelected() { /* same */ }
function showConfirm(t, x, cb) { /* same */ }
function closeConfirm() { /* same */ }
document.getElementById('confirmOkBtn').onclick = () => { document.getElementById('confirmModal').classList.add('hidden'); if(confirmCb) confirmCb(); };

document.getElementById('chatBox').addEventListener('click', e => {
    const bubble = e.target.closest('[data-mid]'); if (!bubble) return;
    if (selectionMode) { const id = bubble.dataset.mid; if (selectedIds.has(id)) { selectedIds.delete(id); bubble.classList.remove('selected'); } else { selectedIds.add(id); bubble.classList.add('selected'); } updateSelectionUI(); }
});
let pressTimer = null;
function startPress(e) { 
    const bubble = e.target.closest('[data-mid]'); 
    if (!bubble || selectionMode) return; 
    pressTimer = setTimeout(() => { 
        const id = bubble.dataset.mid; 
        const msg = readCache().find(m => m.id === id); 
        if (msg) { showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text'); } 
        else { if (confirm('Delete this message?')) { bubble.remove(); delete pendingUploads[id]; } }
    }, 550); 
}
document.getElementById('chatBox').addEventListener('touchstart', startPress);
document.getElementById('chatBox').addEventListener('touchend', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('touchmove', () => clearTimeout(pressTimer));
document.getElementById('chatBox').addEventListener('contextmenu', e => {
    const bubble = e.target.closest('[data-mid]'); if (!bubble || selectionMode) return; e.preventDefault();
    const id = bubble.dataset.mid; const msg = readCache().find(m => m.id === id); 
    if(msg) { showMsgActions(id, msg.sender_phone === riderPhone && msg.type === 'text'); } 
    else { if (confirm('Delete this message?')) { bubble.remove(); delete pendingUploads[id]; } }
});

_supabase.channel('rider-chat').on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const m = p.new; const cache = readCache(); if (!cache.some(x => x.id === m.id)) { cache.push(m); writeCache(cache); appendBubble(m); } }).on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const m = p.new; const cache = readCache(); const i = cache.findIndex(x => x.id === m.id); if (i >= 0) { cache[i] = { ...cache[i], ...m }; writeCache(cache); const el = document.querySelector(`[data-mid="${m.id}"]`); if (el) el.outerHTML = renderBubble(cache[i]); } }).on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'order_chats', filter: `order_id=eq.${orderId}` }, p => { const id = p.old.id; writeCache(readCache().filter(m => m.id !== id)); document.querySelector(`[data-mid="${id}"]`)?.remove(); }).subscribe();

function autoHeight(el) { el.style.height = '36px'; el.style.height = Math.min(el.scrollHeight, 100) + 'px'; }
function toggleButtons() { const v = document.getElementById('msgInp').value.trim(); document.getElementById('sendBtn').classList.toggle('hidden', v === ''); document.getElementById('voiceBtn').classList.toggle('hidden', v !== ''); }
function openAttachmentMenu() { document.getElementById('attachMenu').classList.remove('hidden'); }
function pickFile(accept) { document.getElementById('attachMenu').classList.add('hidden'); const inp = document.getElementById('fileInp'); inp.accept = accept; inp.click(); }
if (window.visualViewport) { window.visualViewport.addEventListener('resize', () => { const f = document.querySelector('footer'); const off = window.innerHeight - window.visualViewport.height - window.visualViewport.offsetTop; f.style.transform = `translateY(-${off > 0 ? off : 0}px)`; }); }
async function getOrderInfo() { const { data } = await _supabase.from('orders').select('customer_name').eq('id', orderId).single(); if (data) document.getElementById('headerTitle').innerText = data.customer_name; }
getOrderInfo(); loadMessages();
