'use strict';
const API_ORIGIN = window.location.protocol === 'file:' ? 'https://ehoser.de' : window.location.origin;
const API = API_ORIGIN + '/api';
const CHAT_CACHE_VERSION = 'v3';
const CHAT_ACCESS_CODE_KEY = 'ehoserAccessCode';
// Keep presence traffic low: refresh the visible online list every 5 seconds
// and write a heartbeat every 30 seconds instead of querying/writing constantly.
const PRESENCE_REFRESH_INTERVAL_MS = 5000;
const PRESENCE_HEARTBEAT_INTERVAL_MS = 30000;
// Kept slightly above the 60-second heartbeat used by an already-open older
// browser tab, so it remains visible until it receives the new chat code.
const PRESENCE_ONLINE_WINDOW_MS = 75 * 1000;
const IS_EHOSER_ANDROID_APP = Boolean(window.EhoserAndroid && typeof window.EhoserAndroid.isNativeApp === 'function');
let _chatGoogleClientId = '';
let _chatGoogleDriveClientId = '';
let _chatGoogleInitialized = false;
let _chatGoogleConfigLoading = false;
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
let _googleDriveAccessToken = '';
let _googleDriveFolderId = '';

function hasChatNotificationPermission() {
    if (IS_EHOSER_ANDROID_APP) {
        try { return Boolean(window.EhoserAndroid.hasNotificationPermission()); } catch { return false; }
    }
    return 'Notification' in window && Notification.permission === 'granted';
}

function requestNativeChatNotifications() {
    try { window.EhoserAndroid?.requestNotificationPermission?.(); } catch {}
}

if (IS_EHOSER_ANDROID_APP) {
    document.documentElement.classList.add('ehoser-android-app');
    document.addEventListener('DOMContentLoaded', () => document.body?.classList.add('ehoser-android-app'), { once: true });
}

// Robust date parser: server may return UTC timestamps without timezone
function parseServerDate(s) {
    if (!s) return new Date();
    if (typeof s === 'number') return new Date(s);
    let str = String(s).trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(str)) {
        str = str.replace(' ', 'T');
    }
    const date = new Date(str);
    if (Number.isNaN(date.valueOf())) return new Date();
    date.setHours(date.getHours() + 2);
    return date;
}

function presenceDate(value) {
    if (!value) return null;
    if (typeof value === 'number') return new Date(value);
    let raw = String(value).trim();
    // Supabase stores last_seen as a UTC value. Older databases return a
    // timestamp without an offset, which browsers would otherwise read as
    // local time (for example 07:22 instead of 09:22 in Germany).
    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(raw)) {
        raw = raw.replace(' ', 'T') + 'Z';
    }
    const date = new Date(raw);
    return Number.isNaN(date.valueOf()) ? null : date;
}

function isUserOnline(lastSeen, presenceOverride = 'automatic') {
    if (presenceOverride === 'force_online') return true;
    if (presenceOverride === 'force_offline') return false;
    const date = presenceDate(lastSeen);
    return Boolean(date && Date.now() - date.valueOf() >= -60_000 && Date.now() - date.valueOf() < PRESENCE_ONLINE_WINDOW_MS);
}

function lastSeenLabel(lastSeen, presenceOverride = 'automatic') {
    if (presenceOverride === 'force_online') return 'online';
    if (presenceOverride === 'force_offline') return 'offline';
    const date = presenceDate(lastSeen);
    if (!date) return 'Zuletzt online unbekannt';
    const elapsed = Math.max(0, Date.now() - date.valueOf());
    if (elapsed < PRESENCE_ONLINE_WINDOW_MS) return 'online';
    if (elapsed < 60 * 60 * 1000) return 'zuletzt online vor ' + Math.max(1, Math.floor(elapsed / 60_000)) + ' Min.';
    const time = date.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    const today = new Date();
    const sameDay = date.toDateString() === today.toDateString();
    if (sameDay) return 'zuletzt online um ' + time;
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    if (date.toDateString() === yesterday.toDateString()) return 'zuletzt online gestern um ' + time;
    return 'zuletzt online am ' + date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: date.getFullYear() === today.getFullYear() ? undefined : 'numeric' }) + ' um ' + time;
}

function safeJsonParse(value, fallback = null) {
    if (typeof value !== 'string') {
        return value && typeof value === 'object' ? value : fallback;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed === 'plain' || trimmed === 'null') return fallback;
    try {
        return JSON.parse(trimmed);
    } catch {
        return fallback;
    }
}

// ─── State ────────────────────────────────────────────────────────────────────
let _token = null, _me = null;
let _meProfile = null;
let _groups = [], _activeGroupId = null;
let _contacts = [];
let _openingPrivateChats = new Set();
let _lastMsgId = {};
let _lastMessageSyncAt = {};
let _proBadgeCache = {};
let _poll = null;
let _ngMembers = {}; // selected members for a new group
let _recorder = null, _recChunks = [], _recTimer = null, _recSecs = 0;
// Exactly one voice message may play at a time.
let _activeVoiceAudio = null, _activeVoiceButton = null;
let _attachOpen = false;
let _replyingTo = null;
let _summaryAiEnabled = false;
// Disabled by default: no chat text is sent to the autocorrection service.
let _chatAutocorrectEnabled = false;
let _chatAutocorrectBusy = false;
let _seenMessageIds = {};
let _pendingMessages = {};
let _messageNotificationCursor = 0;
let _unreadByGroup = {};
let _unreadActivityAtByGroup = {};
let _lastNotificationSoundAt = 0;
let _chatStarted = false;
let _chatLockMode = 'setup';
let _chatLockConfigured = false;
let _activeMembers = [];
let _mailbox = null;
let _mailboxMessages = [];
let _mailboxRefreshTimer = null;
let _callPoll = null;
let _incomingCall = null;
let _currentCall = null;
let _peerConnection = null;
let _localCallStream = null;
let _remoteCallStream = null;
let _queuedIceCandidates = [];
let _pendingLocalIce = [];
let _lastCallSignalId = 0;
let _callTimerTick = null;
let _callStartedAt = null;
let _callRecoveryTimer = null;
let _callRecoveryAttempts = 0;
let _callRecoveryBusy = false;
let _ringTimer = null;
let _ringAudioContext = null;
let _notifiedIncomingCallId = null;
let _finishingCall = false;
let _callPollBusy = false;
let _googleMeetBusy = false;
let _callFacingMode = 'user';
let _cameraSwitchBusy = false;
let _callVideoInputCount = 0;
let _callDevicePanelOpen = false;
let _preferredCallCameraId = localStorage.getItem('ehoserCallCameraId') || '';
let _preferredCallMicId = localStorage.getItem('ehoserCallMicId') || '';
let _preferredCallSpeakerId = localStorage.getItem('ehoserCallSpeakerId') || '';
let _chatServiceWorkerReady = null;
let _groupCallInvitePoll = null;
let _lastGroupCallInviteId = null;
let _chatGroupFilter = '';
let _presenceHeartbeat = null;
let _presenceHeartbeatBusy = false;
let _lastPresenceHeartbeatAt = 0;
let _onlineListOpen = false;
let _onlineListRequestId = 0;
let _onlineListRefreshTimer = null;
let _onlineListRefreshBusy = false;
let _messagePollBusy = false;
let _lastGroupRefreshAt = 0;
let _lastSafetyMessageSyncAt = 0;
const _messageLoadQueues = {};
let _lastReadSent = {};
let _lastDeliveredSent = {};
let _chatLiveController = null;
let _chatLiveGroupId = null;
let _chatLiveTask = null;
let _topbarMemberText = '';
let _typingGroupId = null;
let _typingLastSentAt = 0;
let _typingStopTimer = null;
let _chatSettingsLoginCode = null;
let _settingsOnlineRequestId = 0;
let _settingsOnlineRefreshTimer = null;
let _settingsOnlineRefreshBusy = false;
const _chatProfiles = new Map();

// E2EE: private RSA keys stay only in this browser's IndexedDB. The server stores
// only public keys, encrypted group-key envelopes and ciphertext.
const E2EE_DB_NAME = 'ehoser-chat-e2ee-v1';
const E2EE_KEY_STORE = 'keys';
const _e2eeGroupKeys = new Map();
const _e2eePlaintexts = new Map();
const _e2eeReady = new Map();
const _e2eeMigrated = new Set();

function e2eeBytesToB64(bytes) {
    const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let binary = ''; for (const byte of array) binary += String.fromCharCode(byte);
    return btoa(binary);
}
function e2eeB64ToBytes(value) {
    const binary = atob(String(value || '')); const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
}
function encryptedPayloadInfo(value) {
    const payload = safeJsonParse(value, null);
    if (!payload || typeof payload !== 'object' || !payload.iv || !payload.c) return null;
    return { payload, current: payload.e2ee === 1 && payload.alg === 'A256GCM' };
}
function isE2eePayload(value) {
    return Boolean(encryptedPayloadInfo(value)?.current);
}
function openE2eeDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(E2EE_DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(E2EE_KEY_STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('Sicherer Schlüsselspeicher nicht verfügbar'));
    });
}
async function e2eeStoredKey(name) {
    const db = await openE2eeDb();
    return new Promise((resolve, reject) => {
        const request = db.transaction(E2EE_KEY_STORE, 'readonly').objectStore(E2EE_KEY_STORE).get(name);
        request.onsuccess = () => { db.close(); resolve(request.result || null); };
        request.onerror = () => { db.close(); reject(request.error); };
    });
}
async function e2eeSaveKey(name, key) {
    const db = await openE2eeDb();
    return new Promise((resolve, reject) => {
        const transaction = db.transaction(E2EE_KEY_STORE, 'readwrite');
        transaction.objectStore(E2EE_KEY_STORE).put(key, name);
        transaction.oncomplete = () => { db.close(); resolve(); };
        transaction.onerror = () => { db.close(); reject(transaction.error); };
    });
}
async function getE2eeIdentity() {
    let privateKey = await e2eeStoredKey('private');
    let publicKey = await e2eeStoredKey('public');
    if (!privateKey || !publicKey) {
        const pair = await crypto.subtle.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, false, ['encrypt', 'decrypt']);
        privateKey = pair.privateKey; publicKey = pair.publicKey;
        await Promise.all([e2eeSaveKey('private', privateKey), e2eeSaveKey('public', publicKey)]);
    }
    const publicJwk = await crypto.subtle.exportKey('jwk', publicKey);
    await api('/chat/e2ee/public-key', 'POST', { publicKey: publicJwk });
    return { privateKey };
}
async function e2eeWrap(rawKey, publicJwk) {
    const key = await crypto.subtle.importKey('jwk', publicJwk, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, ['encrypt']);
    return e2eeBytesToB64(await crypto.subtle.encrypt({ name: 'RSA-OAEP' }, key, rawKey));
}
async function e2eeUnwrap(wrappedKey, privateKey) {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, e2eeB64ToBytes(wrappedKey)));
}
async function ensureE2eeForGroup(groupId) {
    if (_e2eeGroupKeys.has(groupId)) return _e2eeGroupKeys.get(groupId);
    if (_e2eeReady.has(groupId)) return _e2eeReady.get(groupId);
    const work = (async () => {
        const identity = await getE2eeIdentity();
        const state = await api('/chat/groups/' + encodeURIComponent(groupId) + '/e2ee');
        if (state.legacyColumn) throw new Error('Die Datenbank-Migration für Ende-zu-Ende-Verschlüsselung fehlt noch.');
        const mine = (state.members || []).find((member) => member.username === _me?.username);
        let rawKey;
        if (mine?.wrappedKey) {
            rawKey = await e2eeUnwrap(mine.wrappedKey, identity.privateKey);
        } else {
            const members = state.members || [];
            if (members.some((member) => member.wrappedKey)) throw new Error('Ein bestehendes Gruppenmitglied muss diesen Chat einmal öffnen, um dein Gerät sicher hinzuzufügen.');
            if (!members.length || members.some((member) => !member.publicKey)) throw new Error('Alle Chatmitglieder müssen den Chat einmal öffnen, bevor die Verschlüsselung starten kann.');
            rawKey = crypto.getRandomValues(new Uint8Array(32));
            const keys = await Promise.all(members.map(async (member) => ({ username: member.username, wrappedKey: await e2eeWrap(rawKey, member.publicKey) })));
            await api('/chat/groups/' + encodeURIComponent(groupId) + '/e2ee', 'PUT', { keys });
        }
        const key = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
        _e2eeGroupKeys.set(groupId, key);
        return key;
    })();
    _e2eeReady.set(groupId, work);
    try { return await work; } finally { _e2eeReady.delete(groupId); }
}
// E2EE disabled: new chat messages are stored as ordinary message JSON.
async function encryptChatContent(groupId, plain) {
    return String(plain);
}
async function decryptChatContent(groupId, stored) {
    if (!isE2eePayload(stored)) return typeof stored === 'string' ? stored : JSON.stringify(stored || '');
    if (_e2eePlaintexts.has(stored)) return _e2eePlaintexts.get(stored);
    const payload = safeJsonParse(stored, null);
    const key = await ensureE2eeForGroup(groupId);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: e2eeB64ToBytes(payload.iv) }, key, e2eeB64ToBytes(payload.c));
    const text = new TextDecoder().decode(plain);
    _e2eePlaintexts.set(stored, text);
    return text;
}
// E2EE disabled: do not attempt to initialize keys or block chat loading.
async function decryptMessagesForGroup(groupId, messages) {
    return;
}
async function migrateGroupHistory(groupId) {
    if (_e2eeMigrated.has(groupId)) return;
    _e2eeMigrated.add(groupId);
    try {
        const data = await api('/chat/messages/' + encodeURIComponent(groupId) + '/export');
        const changed = [];
        for (const message of data.messages || []) {
            if (!message?.content || encryptedPayloadInfo(message.content) || message.deleted_at) continue;
            changed.push({ id: message.id, content: await encryptChatContent(groupId, message.content) });
        }
        for (let offset = 0; offset < changed.length; offset += 200) {
            await api('/chat/groups/' + encodeURIComponent(groupId) + '/e2ee/migrate', 'POST', { messages: changed.slice(offset, offset + 200) });
        }
    } catch (error) {
        _e2eeMigrated.delete(groupId);
        console.warn('E2EE-Migration fehlgeschlagen:', error?.message || error);
    }
}


const FALLBACK_RTC_CONFIG = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        {
            urls: 'turn:openrelay.metered.ca:80',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443?transport=tcp',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        }
    ],
    iceCandidatePoolSize: 4
};
let _callRtcConfig = FALLBACK_RTC_CONFIG;
let _callRtcConfigPromise = null;

function chatCacheKey(kind) {
    return `ehoserChat:${CHAT_CACHE_VERSION}:${_me?.username || localStorage.getItem('ehoserChatLastUser') || 'unknown'}:${kind}`;
}

function readChatCache(kind, fallback) {
    try {
        const value = JSON.parse(localStorage.getItem(chatCacheKey(kind)) || 'null');
        return value ?? fallback;
    } catch {
        return fallback;
    }
}

function writeChatCache(kind, value) {
    try { localStorage.setItem(chatCacheKey(kind), JSON.stringify(value)); } catch {}
}

function getCachedMessages(groupId) {
    const cache = readChatCache('messages', {});
    return Array.isArray(cache[groupId]) ? cache[groupId] : [];
}

function persistMessages(groupId, messages) {
    if (!groupId) return;
    const cache = readChatCache('messages', {});
    const byId = new Map();
    for (const message of [...(cache[groupId] || []), ...(messages || [])]) {
        if (!message) continue;
        if (isHiddenTicTacToeChallenge(readStoredMessage(message.content))) continue;
        const key = String(message.id || `${message.sender}:${message.created_at}:${message.content || ''}`);
        byId.set(key, message);
    }
    cache[groupId] = [...byId.values()]
        .sort((a, b) => {
            const ai = Number(a.id) || 0, bi = Number(b.id) || 0;
            if (ai && bi) return ai - bi;
            return new Date(a.created_at || 0) - new Date(b.created_at || 0);
        })
        .slice(-180);
    writeChatCache('messages', cache);
    if (_groups.length && document.getElementById('groupList')) renderGroupList();
}

function forgetPermanentlyDeletedChat(groupId, showNotice = false) {
    const gid = String(groupId || '');
    if (!gid) return;
    stopChatTyping(gid);
    if (_activeGroupId === gid) stopChatLiveUpdates(gid);

    for (const kind of ['messages', 'messageSync', 'unread', 'unread-activity']) {
        const cache = readChatCache(kind, {});
        if (cache && typeof cache === 'object') {
            delete cache[gid];
            writeChatCache(kind, cache);
        }
    }
    delete _lastMsgId[gid];
    delete _lastMessageSyncAt[gid];
    delete _seenMessageIds[gid];
    delete _unreadByGroup[gid];
    delete _unreadActivityAtByGroup[gid];
    _e2eeGroupKeys.delete(gid);
    _e2eeReady.delete(gid);
    _e2eeMigrated.delete(gid);

    _groups = _groups.filter((group) => String(group?.id || '') !== gid);
    writeChatCache('groups', _groups.filter((group) => !group?.is_contact));
    if (_activeGroupId === gid) {
        _activeGroupId = null;
        _activeMembers = [];
        document.getElementById('messagesArea')?.replaceChildren();
        document.getElementById('activeChat').style.display = 'none';
        document.getElementById('noGroup').style.display = 'flex';
        updatePinnedMessageBanner(null);
        updateCallButtons();
    }
    renderGroupList();
    if (showNotice) toast('Dieser Chat wurde für alle endgültig gelöscht.', 'ok');
}

function isUnavailableChatError(error) {
    const message = String(error?.message || '');
    return /Nicht Mitglied|Chat wurde bereits gelöscht|Gruppe nicht gefunden/i.test(message);
}

function normaliseUnreadCounts(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const counts = {};
    for (const [groupId, count] of Object.entries(value)) {
        const number = Math.min(999, Math.max(0, Number(count) || 0));
        if (groupId && number) counts[groupId] = number;
    }
    return counts;
}

function unreadCount(groupId) {
    return Math.max(0, Number(_unreadByGroup[groupId]) || 0);
}

function persistUnreadCounts() {
    writeChatCache('unread', _unreadByGroup);
    writeChatCache('unread-activity', _unreadActivityAtByGroup);
}

function markGroupNotificationsRead(groupId) {
    if (!groupId || !unreadCount(groupId)) return;
    delete _unreadByGroup[groupId];
    delete _unreadActivityAtByGroup[groupId];
    persistUnreadCounts();
    renderGroupList();
}

function noteUnreadMessage(message) {
    const groupId = String(message?.group_id || '');
    if (!groupId || message?.sender === _me?.username) return false;
    const chatVisible = !document.hidden && groupId === _activeGroupId && document.hasFocus();
    if (chatVisible) {
        markGroupNotificationsRead(groupId);
        return false;
    }
    _unreadByGroup[groupId] = Math.min(999, unreadCount(groupId) + 1);
    const sentAt = new Date(message?.created_at || '').valueOf();
    _unreadActivityAtByGroup[groupId] = Number.isFinite(sentAt) ? sentAt : Date.now();
    persistUnreadCounts();
    renderGroupList();
    return true;
}

function replaceCachedMessage(groupId, oldId, message) {
    const cache = readChatCache('messages', {});
    const list = Array.isArray(cache[groupId]) ? cache[groupId] : [];
    cache[groupId] = list.map((item) => String(item.id) === String(oldId) ? message : item).slice(-180);
    writeChatCache('messages', cache);
    if (_groups.length && document.getElementById('groupList')) renderGroupList();
}

function updateCachedMessage(groupId, message) {
    if (!groupId || !message?.id) return;
    const cache = readChatCache('messages', {});
    const messages = Array.isArray(cache[groupId]) ? cache[groupId] : [];
    const index = messages.findIndex((item) => String(item?.id) === String(message.id));
    if (index >= 0) messages[index] = { ...messages[index], ...message };
    else messages.push(message);
    cache[groupId] = messages.slice(-180);
    writeChatCache('messages', cache);
    if (_groups.length && document.getElementById('groupList')) renderGroupList();
}

function getMessageSyncAt(groupId) {
    if (_lastMessageSyncAt[groupId]) return _lastMessageSyncAt[groupId];
    const saved = readChatCache('messageSync', {});
    return String(saved[groupId] || new Date(0).toISOString());
}

function setMessageSyncAt(groupId, value) {
    if (!groupId || !value) return;
    _lastMessageSyncAt[groupId] = value;
    const saved = readChatCache('messageSync', {});
    saved[groupId] = value;
    writeChatCache('messageSync', saved);
}

function setChatAuthMode(mode) {
    const register = mode === 'register';
    document.getElementById('chatLoginForm').style.display = register ? 'none' : 'grid';
    document.getElementById('chatRegisterForm').style.display = register ? 'grid' : 'none';
    document.getElementById('chatLoginTab').classList.toggle('active', !register);
    document.getElementById('chatRegisterTab').classList.toggle('active', register);
    setChatAuthStatus('');
}

function setChatAuthStatus(message = '', error = false) {
    const status = document.getElementById('chatAuthStatus');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('error', error);
}

function prepareChatAuthWall(message = '') {
    const accessCode = localStorage.getItem(CHAT_ACCESS_CODE_KEY) || '';
    const username = localStorage.getItem('ehoserChatLastUser') || '';
    document.getElementById('chatLoginUnlockCode').value = accessCode;
    document.getElementById('chatRegisterUnlockCode').value = accessCode;
    document.getElementById('chatLoginUsername').value = username;
    setChatAuthStatus(message, Boolean(message));
    show('loginWall');
    initChatGoogleAuth();
}

function setChatLockStatus(message = '', error = false) {
    const status = document.getElementById('chatLockStatus');
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('error', error);
}

function showChatLockWall(mode = 'setup') {
    _chatLockMode = mode;
    const wall = document.getElementById('chatLockWall');
    const title = document.getElementById('chatLockTitle');
    const text = document.getElementById('chatLockText');
    const confirmWrap = document.getElementById('chatLockConfirmWrap');
    const confirm = document.getElementById('chatLockConfirm');
    const submit = document.getElementById('chatLockSubmit');
    if (!wall) return;
    const unlocking = mode === 'unlock';
    if (title) title.textContent = unlocking ? 'Chat entsperren' : 'Chat sperren';
    if (text) text.textContent = unlocking
        ? 'Gib deinen vierstelligen Chat-Code ein.'
        : 'Lege einen vierstelligen Code fest. Er gilt für dein ehoser-Konto auf allen Geräten.';
    if (confirmWrap) confirmWrap.style.display = unlocking ? 'none' : 'grid';
    if (confirm) { confirm.required = !unlocking; confirm.value = ''; }
    if (submit) submit.textContent = unlocking ? 'Chat öffnen' : 'Code speichern';
    document.getElementById('chatLockCode').value = '';
    setChatLockStatus('');
    wall.style.display = 'flex';
    setTimeout(() => document.getElementById('chatLockCode')?.focus(), 40);
}

function hideChatLockWall() {
    const wall = document.getElementById('chatLockWall');
    if (wall) wall.style.display = 'none';
}

function openChatLock() {
    if (!_chatLockConfigured) {
        showChatLockWall('setup');
        return;
    }
    document.getElementById('chatApp').style.display = 'none';
    showChatLockWall('unlock');
}

async function submitChatLock(event) {
    event.preventDefault();
    const code = String(document.getElementById('chatLockCode')?.value || '').replace(/\D/g, '');
    const confirm = String(document.getElementById('chatLockConfirm')?.value || '').replace(/\D/g, '');
    if (!/^\d{4}$/.test(code)) {
        setChatLockStatus('Bitte genau vier Ziffern eingeben.', true);
        return;
    }
    if (_chatLockMode === 'setup') {
        if (code !== confirm) {
            setChatLockStatus('Die beiden Codes stimmen nicht überein.', true);
            return;
        }
        try {
            await api('/chat/lock-code', 'PUT', { code });
            _chatLockConfigured = true;
            hideChatLockWall();
            setChatLockStatus('');
            toast('Chat-Code wurde für dein Konto gespeichert.', 'ok');
        } catch (error) {
            setChatLockStatus(error?.message || 'Chat-Code konnte nicht gespeichert werden.', true);
        }
        return;
    }
    try {
        await api('/chat/lock/unlock', 'POST', { code });
        hideChatLockWall();
        if (_chatStarted) {
            show('chatApp');
        } else {
            await finishChatBoot();
        }
    } catch (error) {
        setChatLockStatus(error?.message || 'Der Code ist nicht korrekt.', true);
        document.getElementById('chatLockCode')?.select();
    }
}

async function loadChatLockStatus() {
    const data = await api('/chat/lock-status');
    _chatLockConfigured = Boolean(data?.configured);
    return _chatLockConfigured;
}

function accountDeletionSchedule() {
    const value = _meProfile?.settings?.accountDeletion;
    return value?.deleteAfter && Number.isFinite(Date.parse(value.deleteAfter)) ? value : null;
}

function showAccountDeletionWall() {
    const schedule = accountDeletionSchedule();
    if (!schedule) return false;
    const wall = document.getElementById('accountDeletionWall');
    const deadline = document.getElementById('accountDeletionDeadline');
    if (deadline) deadline.textContent = new Date(schedule.deleteAfter).toLocaleString('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
    if (wall) wall.style.display = 'flex';
    return true;
}

async function restoreAccountDeletion() {
    const button = document.getElementById('restoreAccountButton');
    if (button) { button.disabled = true; button.textContent = 'Wird wiederhergestellt…'; }
    try {
        const data = await api('/me/delete-cancel', 'POST');
        _meProfile = data.profile || _meProfile;
        document.getElementById('accountDeletionWall').style.display = 'none';
        toast('Dein Konto wurde wiederhergestellt.', 'ok');
        await loadChatLockStatus();
        await continueChatBoot();
    } catch (error) {
        const status = document.getElementById('accountDeletionStatus');
        if (status) status.textContent = error?.message || 'Wiederherstellung fehlgeschlagen.';
    } finally {
        if (button) { button.disabled = false; button.textContent = 'Konto wiederherstellen'; }
    }
}

function saveChatAuth(data, username, accessCode) {
    localStorage.setItem('token', data.token);
    localStorage.setItem(CHAT_ACCESS_CODE_KEY, accessCode);
    if (username) localStorage.setItem('ehoserChatLastUser', username);
}

async function initChatGoogleAuth() {
    if (_chatGoogleInitialized || _chatGoogleConfigLoading) return;
    _chatGoogleConfigLoading = true;
    try {
        if (!_chatGoogleClientId) {
            const response = await fetch(API + '/config');
            const config = await response.json().catch(() => ({}));
            _chatGoogleClientId = config.googleClientId || '';
        }
        if (!_chatGoogleClientId) return;
        if (!window.google?.accounts?.id) {
            setTimeout(initChatGoogleAuth, 500);
            return;
        }
        window.google.accounts.id.initialize({
            client_id: _chatGoogleClientId,
            callback: submitChatGoogleLogin,
            auto_select: false,
            cancel_on_tap_outside: true
        });
        const host = document.getElementById('chatGoogleSignIn');
        if (host) {
            host.replaceChildren();
            const width = Math.max(220, Math.min(320, Math.floor(host.getBoundingClientRect().width || 320)));
            window.google.accounts.id.renderButton(host, { theme: 'filled_black', size: 'large', width, text: 'continue_with' });
        }
        _chatGoogleInitialized = true;
    } catch {
        // Username/password login remains available if Google is unavailable.
    } finally {
        _chatGoogleConfigLoading = false;
    }
}

async function getChatGoogleClientId() {
    if (_chatGoogleClientId) return _chatGoogleClientId;
    const response = await fetch(API + '/config');
    const config = await response.json().catch(() => ({}));
    _chatGoogleClientId = String(config.googleClientId || '');
    return _chatGoogleClientId;
}

async function getChatGoogleDriveClientId() {
    if (_chatGoogleDriveClientId) return _chatGoogleDriveClientId;
    const response = await fetch(API + '/config', { cache: 'no-store' });
    const config = await response.json().catch(() => ({}));
    _chatGoogleDriveClientId = String(config.googleDriveClientId || config.googleClientId || '');
    return _chatGoogleDriveClientId;
}

async function submitChatGoogleLogin(response) {
    const loginVisible = document.getElementById('chatLoginForm').style.display !== 'none';
    const inputId = loginVisible ? 'chatLoginUnlockCode' : 'chatRegisterUnlockCode';
    const accessCode = document.getElementById(inputId).value.trim();
    if (!accessCode) {
        setChatAuthStatus('Bitte zuerst den Zugangscode eingeben.', true);
        return;
    }
    setChatAuthStatus('Google-Anmeldung läuft…');
    try {
        const result = await fetch(API + '/auth/google', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken: response?.credential, unlockCode: accessCode })
        });
        const data = await result.json().catch(() => ({}));
        if (!result.ok) throw new Error(data.error || 'Google-Anmeldung fehlgeschlagen.');
        saveChatAuth(data, data.username, accessCode);
        window.location.replace('/chat/');
    } catch (error) {
        setChatAuthStatus(error.message || 'Google-Anmeldung fehlgeschlagen.', true);
    }
}

async function submitChatLogin(event) {
    event.preventDefault();
    const accessCode = document.getElementById('chatLoginUnlockCode').value.trim();
    const username = document.getElementById('chatLoginUsername').value.trim();
    const password = document.getElementById('chatLoginPassword').value;
    const loginCode = document.getElementById('chatLoginCode').value.trim();
    if (!password && !loginCode) {
        setChatAuthStatus('Bitte Passwort oder Login-Code eingeben.', true);
        return;
    }
    const button = document.getElementById('chatLoginSubmit');
    button.disabled = true;
    button.textContent = 'Anmeldung läuft…';
    setChatAuthStatus('');
    try {
        const response = await fetch(API + '/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, unlockCode: accessCode, password: password || undefined, loginCode: loginCode || undefined })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || data.moderation?.reason || 'Anmeldung fehlgeschlagen.');
        saveChatAuth(data, username, accessCode);
        if (data.redirectToAdmin) window.location.replace('/admin.html');
        else window.location.replace('/chat/');
    } catch (error) {
        setChatAuthStatus(error.message || 'Anmeldung fehlgeschlagen.', true);
        button.disabled = false;
        button.textContent = 'Chat öffnen';
    }
}

async function submitChatRegister(event) {
    event.preventDefault();
    const accessCode = document.getElementById('chatRegisterUnlockCode').value.trim();
    const username = document.getElementById('chatRegisterUsername').value.trim();
    const password = document.getElementById('chatRegisterPassword').value;
    const confirmation = document.getElementById('chatRegisterPasswordConfirm').value;
    const acceptedLegal = Boolean(document.getElementById('chatRegisterAcceptLegal')?.checked);
    if (password !== confirmation) {
        setChatAuthStatus('Die Passwörter stimmen nicht überein.', true);
        return;
    }
    if (!acceptedLegal) {
        setChatAuthStatus('Bitte bestätige, dass du die Datenschutzbedingungen und Nutzungsbedingungen gelesen hast und ihnen zustimmst.', true);
        return;
    }
    const button = document.getElementById('chatRegisterSubmit');
    button.disabled = true;
    button.textContent = 'Account wird erstellt…';
    setChatAuthStatus('');
    try {
        const response = await fetch(API + '/register', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username,
                password,
                unlockCode: accessCode,
                referralCode: new URLSearchParams(window.location.search).get('ref') || undefined,
                acceptedTerms: true,
                acceptedPrivacy: true
            })
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Registrierung fehlgeschlagen.');
        saveChatAuth(data, username, accessCode);
        if (data.loginCode) window.alert(`Dein Login-Code: ${data.loginCode}\nBewahre ihn sicher auf.`);
        window.location.replace('/chat/');
    } catch (error) {
        setChatAuthStatus(error.message || 'Registrierung fehlgeschlagen.', true);
        button.disabled = false;
        button.textContent = 'Account erstellen';
    }
}

function logoutChat() {
    localStorage.removeItem('token');
    localStorage.removeItem('proStatus');
    localStorage.removeItem('premiumStatus');
    window.location.replace('/chat/');
}

// ─── Boot ─────────────────────────────────────────────────────────────────────
(async () => {
    _token = localStorage.getItem('token');
    if (!_token) { prepareChatAuthWall(); return; }
    try {
        // Raw fetch statt api() – wir brauchen den genauen Status-Code
        const resp = await fetch(API + '/verify-token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + _token }
        });
        if (resp.status === 401) {
            // Token abgelaufen → einmalig neu anmelden nötig (nur 1x, dann 10 Jahre gültig)
            localStorage.removeItem('token');
            localStorage.removeItem('proStatus');
            prepareChatAuthWall('Deine Sitzung ist abgelaufen. Bitte melde dich erneut an.');
            return;
        }
        if (!resp.ok) {
            prepareChatAuthWall('Der Server antwortet nicht. Bitte versuche es erneut.');
            return;
        }
        const r = await resp.json();
        _me = r.user;
        if (r.token) {
            _token = r.token;
            localStorage.setItem('token', r.token);
        }
        _meProfile = r.profile || null;
        // 🔥 Pro-Status in localStorage speichern
        localStorage.setItem('proStatus', _meProfile?.isPro ? '1' : '0');
        if (!_meProfile) {
            try {
                const meData = await api('/me');
                _meProfile = meData.profile || null;
                localStorage.setItem('proStatus', _meProfile?.isPro ? '1' : '0');
            } catch {
                _meProfile = null;
                // 🔥 Fallback zu localStorage cached value
                const cached = localStorage.getItem('proStatus');
                if (cached === '1') {
                    _meProfile = { isPro: true };
                }
            }
        }
    } catch {
        prepareChatAuthWall('Keine Verbindung. Bitte überprüfe dein Internet und versuche es erneut.');
        return;
    }
    if (showAccountDeletionWall()) return;
    try {
        await loadChatLockStatus();
    } catch {
        prepareChatAuthWall('Chat-Code konnte nicht geprüft werden. Bitte versuche es erneut.');
        return;
    }
    await continueChatBoot();
})();

async function continueChatBoot() {
    if (!IS_EHOSER_ANDROID_APP && !('Notification' in window)) {
        showNotificationWall('Dein Browser unterstützt keine Benachrichtigungen. Öffne den Chat bitte in Chrome, Edge oder Firefox.');
        return;
    }
    if (!hasChatNotificationPermission()) {
        showNotificationWall(window.Notification?.permission === 'denied'
            ? 'Benachrichtigungen sind blockiert. Erlaube sie in den Website-Einstellungen und lade die Seite neu.'
            : '');
        return;
    }
    if (_chatLockConfigured) {
        showChatLockWall('unlock');
        return;
    }
    await finishChatBoot();
}

async function finishChatBoot() {
    if (_chatStarted) return;
    _chatStarted = true;
    show('chatApp');
    _chatAutocorrectEnabled = _meProfile?.settings?.chatAutocorrectEnabled === true;
    renderChatAutocorrectButton();
    applyChatPreferences();
    document.getElementById('sidebarMe').textContent = '👤 ' + _me.username;
    const ownerLink = document.getElementById('ownerConsoleLink');
    if (ownerLink) ownerLink.style.display = String(_me.username || '').trim().toLowerCase() === 'meisterlool_707' ? '' : 'none';
    if (_meProfile?.isPro) {
        const proStickerItem = document.getElementById('proStickerItem');
        if (proStickerItem) proStickerItem.style.display = '';
    }
    _summaryAiEnabled = localStorage.getItem('ehoserAiSummary') === '1' && Boolean(_meProfile?.isPro);
    if (!IS_EHOSER_ANDROID_APP && 'serviceWorker' in navigator) {
        _chatServiceWorkerReady = navigator.serviceWorker.register('service-worker.js')
            .then(() => navigator.serviceWorker.ready)
            .catch(() => null);
    }
    const cachedGroups = readChatCache('groups', []);
    _unreadByGroup = normaliseUnreadCounts(readChatCache('unread', {}));
    _unreadActivityAtByGroup = normaliseUnreadCounts(readChatCache('unread-activity', {}));
    if (Array.isArray(cachedGroups) && cachedGroups.length) {
        _groups = cachedGroups;
        renderGroupList();
    }
    // Always refresh from the server before showing the chat list. Local storage is
    // only a fast preview, never the source of truth for chats on another device.
    await loadGroups();
    await ensureMailboxAfterLogin();
    await pollMessageNotifications(true);
    // Reduce repeated message fetches while keeping chat updates near-live.
    // Long-poll provides near-live delivery; slower fallback polling reduces egress.
    _poll = setInterval(pollMessages, 8000);
    _callPoll = setInterval(pollCalls, 1500);
    _groupCallInvitePoll = setInterval(pollGroupCallInvites, 5000);
    sendChatHeartbeat();
    clearInterval(_presenceHeartbeat);
    _presenceHeartbeat = setInterval(sendChatHeartbeat, PRESENCE_HEARTBEAT_INTERVAL_MS);
    initHoldOnlineList();
    initSecretShortcut();
    clearInterval(_mailboxRefreshTimer);
    _mailboxRefreshTimer = setInterval(() => { loadMailbox(false).catch(() => {}); }, 30000);
    pollCalls();
    pollGroupCallInvites();
    document.addEventListener('click', globalClickClose);
    updateAiSummaryToggle();
}

async function sendChatHeartbeat(force = false) {
    if (!_chatStarted || !_token) return;
    const now = Date.now();
    if (_presenceHeartbeatBusy || (!force && now - _lastPresenceHeartbeatAt < PRESENCE_HEARTBEAT_INTERVAL_MS)) return;
    _presenceHeartbeatBusy = true;
    try {
        await api('/heartbeat', 'POST');
        _lastPresenceHeartbeatAt = Date.now();
    } catch {
        // A later scheduled heartbeat retries automatically.
    } finally {
        _presenceHeartbeatBusy = false;
    }
}

function initHoldOnlineList() {
    if (window._ehoserOnlineHoldReady) return;
    window._ehoserOnlineHoldReady = true;
    const isF8 = (event) => event.key === 'F8' || event.code === 'F8' || Number(event.keyCode) === 119;
    const onKeyDown = (event) => {
        if (!isF8(event)) return;
        event.preventDefault();
        event.stopPropagation();
        if (!_chatStarted || event.repeat || _onlineListOpen) return;
        showOnlineHoldList();
    };
    const onKeyUp = (event) => {
        if (!isF8(event)) return;
        event.preventDefault();
        event.stopPropagation();
        hideOnlineHoldList();
    };
    // Capture catches F8 before focused inputs or browser UI handlers can stop it.
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', () => {
        hideOnlineHoldList();
        stopChatTyping();
    });
    window.addEventListener('focus', () => {
        sendChatHeartbeat(true);
        markActiveGroupRead(_activeGroupId);
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
            hideOnlineHoldList();
            stopChatTyping();
        } else {
            sendChatHeartbeat(true);
            markActiveGroupRead(_activeGroupId);
            if (_activeGroupId) {
                loadMessages(_activeGroupId, false).catch(() => {});
                stopChatLiveUpdates();
                startChatLiveUpdates(_activeGroupId);
            }
        }
    });
    window.addEventListener('online', () => {
        sendChatHeartbeat(true);
        if (_activeGroupId) {
            loadMessages(_activeGroupId, false).catch(() => {});
            stopChatLiveUpdates();
            startChatLiveUpdates(_activeGroupId);
        }
    });
}

const SECRET_ESCAPE_PRESSES = 10;
let _secretEscapeCount = 0;

function secretOverlayVisible(id) {
    const element = document.getElementById(id);
    return Boolean(element && element.style.display !== 'none');
}

function initSecretShortcut() {
    if (window._ehoserSecretsShortcutReady) return;
    window._ehoserSecretsShortcutReady = true;
    window.addEventListener('keydown', (event) => {
        const chatApp = document.getElementById('chatApp');
        if (!chatApp || getComputedStyle(chatApp).display === 'none' || _currentCall || event.repeat) return;
        const isEscape = event.key === 'Escape' || event.key === 'Esc' || event.code === 'Escape' || Number(event.keyCode) === 27;
        if (!isEscape) {
            _secretEscapeCount = 0;
            return;
        }
        if (secretOverlayVisible('bugSecretModal')) {
            event.preventDefault();
            closeBugSecret();
            return;
        }
        if (secretOverlayVisible('ehoserNilsSecrets')) {
            event.preventDefault();
            closeEhoserNilsSecrets();
            return;
        }
        // Der Nachrichteneditor hat im Chat häufig automatisch den Fokus.
        // Esc zählt daher bewusst auch dort mit.
        _secretEscapeCount += 1;
        const remaining = SECRET_ESCAPE_PRESSES - _secretEscapeCount;
        if (remaining <= 0) {
            event.preventDefault();
            _secretEscapeCount = 0;
            openEhoserNilsSecrets();
            return;
        }
        if (_secretEscapeCount >= 5) {
            event.preventDefault();
            toast(`Noch ${remaining}× Esc`, 'ok');
        }
    }, true);
}

function openEhoserNilsSecrets() {
    const area = document.getElementById('ehoserNilsSecrets');
    if (!area) return;
    closeMessageContextMenu();
    area.style.display = 'flex';
}

function closeEhoserNilsSecrets() {
    const area = document.getElementById('ehoserNilsSecrets');
    if (area) area.style.display = 'none';
    closeBugSecret();
}

function openBugSecret() {
    const modal = document.getElementById('bugSecretModal');
    const video = document.getElementById('bugSecretVideo');
    if (!modal || !video) return;
    if (!video.src) video.src = video.dataset.src || '';
    modal.style.display = 'flex';
}

function closeBugSecret() {
    const modal = document.getElementById('bugSecretModal');
    const video = document.getElementById('bugSecretVideo');
    if (modal) modal.style.display = 'none';
    if (video) video.removeAttribute('src');
}

function closeBugSecretIfOverlay(event) {
    if (event.target === event.currentTarget) closeBugSecret();
}

// Der Shortcut darf nicht vom Laden der Chatliste abhängen. So funktioniert
// er auch dann, wenn eine Hintergrund-Anfrage gerade fehlschlägt oder hängt.
initSecretShortcut();

function toggleOnlineList() {
    if (_onlineListOpen) hideOnlineHoldList();
    else showOnlineHoldList();
}

async function showOnlineHoldList() {
    const overlay = document.getElementById('onlineHoldOverlay');
    const list = document.getElementById('onlineHoldList');
    const count = document.getElementById('onlineHoldCount');
    if (!overlay || !list || !count) return;
    _onlineListOpen = true;
    overlay.style.display = 'flex';
    overlay.setAttribute('aria-hidden', 'false');
    list.innerHTML = '<li class="online-hold-loading">Online-Liste wird geladen…</li>';
    count.textContent = 'Online-Liste wird geladen…';
    // A delayed heartbeat must never hold the list on the loading screen.
    // Refresh the list immediately and let the heartbeat finish separately.
    void sendChatHeartbeat(true);
    clearInterval(_onlineListRefreshTimer);
    _onlineListRefreshTimer = setInterval(refreshOnlineHoldList, PRESENCE_REFRESH_INTERVAL_MS);
    await refreshOnlineHoldList();
}

function renderOnlineHoldList(users) {
    const list = document.getElementById('onlineHoldList');
    const count = document.getElementById('onlineHoldCount');
    if (!list || !count) return;
    count.textContent = users.length === 1 ? '1 Person ist online' : `${users.length} Personen sind online`;
    if (!users.length) {
        list.innerHTML = '<li class="online-hold-empty">Gerade ist niemand online.</li>';
        return;
    }
    list.innerHTML = users.map((user) => {
        const username = String(user?.username || 'Gast');
        const isMe = username.toLowerCase() === String(_me?.username || '').toLowerCase();
        return `<li${isMe ? ' class="is-me"' : ''}>
            ${renderPersonAvatar(username, 'online-hold-avatar', user)}
            <span class="online-hold-name">${esc(username)}${isMe ? '<small>Du</small>' : ''}</span>
            <span class="online-hold-status"><i></i>online</span>
        </li>`;
    }).join('');
}

async function refreshOnlineHoldList() {
    if (!_onlineListOpen || _onlineListRefreshBusy) return;
    const requestId = ++_onlineListRequestId;
    _onlineListRefreshBusy = true;
    try {
        const data = await apiWithTimeout('/online-users', 8_000);
        if (!_onlineListOpen || requestId !== _onlineListRequestId) return;
        renderOnlineHoldList(Array.isArray(data) ? data : (data.users || []));
    } catch {
        if (!_onlineListOpen || requestId !== _onlineListRequestId) return;
        const list = document.getElementById('onlineHoldList');
        const count = document.getElementById('onlineHoldCount');
        if (count) count.textContent = 'Online-Liste vorübergehend nicht erreichbar';
        if (list) list.innerHTML = '<li class="online-hold-empty">Die Online-Liste konnte gerade nicht geladen werden. Sie versucht es automatisch erneut.</li>';
    } finally {
        _onlineListRefreshBusy = false;
    }
}

function hideOnlineHoldList() {
    _onlineListOpen = false;
    _onlineListRefreshBusy = false;
    _onlineListRequestId += 1;
    clearInterval(_onlineListRefreshTimer);
    _onlineListRefreshTimer = null;
    const overlay = document.getElementById('onlineHoldOverlay');
    if (!overlay) return;
    overlay.style.display = 'none';
    overlay.setAttribute('aria-hidden', 'true');
}

function showNotificationWall(message = '') {
    show('notificationWall');
    const help = document.getElementById('notificationHelp');
    const button = document.getElementById('notificationEnableBtn');
    if (help) help.textContent = message;
    if (button) {
        const unsupported = !IS_EHOSER_ANDROID_APP && !('Notification' in window);
        button.disabled = unsupported;
        button.textContent = IS_EHOSER_ANDROID_APP
            ? 'Benachrichtigungen aktivieren'
            : window.Notification?.permission === 'denied' ? 'Erneut prüfen' : 'Benachrichtigungen erlauben';
    }
}

async function enableChatNotifications() {
    const help = document.getElementById('notificationHelp');
    if (IS_EHOSER_ANDROID_APP) {
        if (hasChatNotificationPermission()) {
            if (help) help.textContent = '';
            if (_chatStarted) show('chatApp');
            else await finishChatBoot();
        } else {
            if (help) help.textContent = 'Android fragt jetzt nach der Berechtigung.';
            requestNativeChatNotifications();
        }
        return;
    }
    if (!('Notification' in window)) {
        if (help) help.textContent = 'Benachrichtigungen werden von diesem Browser nicht unterstützt.';
        return;
    }
    if (Notification.permission === 'denied') {
        if (help) help.textContent = 'Öffne die Website-Einstellungen, erlaube Benachrichtigungen und lade die Seite neu.';
        return;
    }
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
        if (help) help.textContent = 'Ohne Benachrichtigungen kann ehoser Chat nicht geöffnet werden.';
        return;
    }
    if (help) help.textContent = '';
    if (_chatStarted) show('chatApp');
    else await finishChatBoot();
}

function enforceNotificationPermission() {
    const allowed = hasChatNotificationPermission();
    if (!allowed && _me) {
        showNotificationWall(IS_EHOSER_ANDROID_APP
            ? 'Benachrichtigungen sind in den Android-App-Einstellungen blockiert.'
            : window.Notification?.permission === 'denied'
            ? 'Benachrichtigungen sind blockiert. Erlaube sie in den Website-Einstellungen und lade die Seite neu.'
            : 'Aktiviere Benachrichtigungen, um weiter zu chatten.');
    }
    return allowed;
}

document.addEventListener('visibilitychange', () => {
    if (!document.hidden && _chatStarted) enforceNotificationPermission();
});

function playChatNotificationSound() {
    // Browser notifications do not support a custom sound option. Play the
    // ehoser tone in the page as well, after the user has granted permission.
    const now = Date.now();
    if (now - _lastNotificationSoundAt < 1200) return;
    _lastNotificationSoundAt = now;
    playZuDuDumDum(0.24);
}

function playZuDuDumDum(volume = 0.07) {
    try {
        _ringAudioContext = _ringAudioContext || new (window.AudioContext || window.webkitAudioContext)();
        const notes = [
            { frequency: 659.25, start: 0.00, length: 0.10 }, // zu
            { frequency: 783.99, start: 0.15, length: 0.10 }, // du
            { frequency: 523.25, start: 0.31, length: 0.14 }, // dum
            { frequency: 440.00, start: 0.50, length: 0.22 }  // dum
        ];
        const now = _ringAudioContext.currentTime;
        notes.forEach(({ frequency, start, length }) => {
            const oscillator = _ringAudioContext.createOscillator();
            const gain = _ringAudioContext.createGain();
            const noteStart = now + start;
            oscillator.type = 'sine';
            oscillator.frequency.value = frequency;
            gain.gain.setValueAtTime(.0001, noteStart);
            gain.gain.exponentialRampToValueAtTime(volume, noteStart + .015);
            gain.gain.exponentialRampToValueAtTime(.0001, noteStart + length);
            oscillator.connect(gain).connect(_ringAudioContext.destination);
            oscillator.start(noteStart);
            oscillator.stop(noteStart + length + .03);
        });
    } catch {}
}

function notifyChat(title, body, tag, url = '/chat/') {
    playChatNotificationSound();
    if (IS_EHOSER_ANDROID_APP) {
        try {
            window.EhoserAndroid.showNotification(title, body, tag, new URL(url, window.location.origin).toString());
            return;
        } catch {}
    }
    if (!('Notification' in window) || Notification.permission !== 'granted') return;
    const options = { body, tag, icon: '/favicon.svg', badge: '/favicon.svg', data: { url } };
    if (_chatServiceWorkerReady) {
        _chatServiceWorkerReady.then((registration) => {
            if (registration) return registration.showNotification(title, options);
            try { new Notification(title, options); } catch {}
        }).catch(() => {});
        return;
    }
    try {
        const notification = new Notification(title, options);
        notification.onclick = () => { window.focus(); notification.close(); };
    } catch {}
}

window.onEhoserAndroidNotificationPermission = async function onEhoserAndroidNotificationPermission(granted) {
    if (!IS_EHOSER_ANDROID_APP) return;
    const help = document.getElementById('notificationHelp');
    if (!granted) {
        showNotificationWall('Ohne Benachrichtigungen kann ehoser Chat nicht geöffnet werden. Erlaube sie in den Android-App-Einstellungen.');
        if (help) help.textContent = 'Berechtigung noch nicht erlaubt.';
        return;
    }
    if (help) help.textContent = '';
    if (_chatStarted) show('chatApp');
    else await finishChatBoot();
};

async function pollGroupCallInvites() {
    if (!_chatStarted) return;
    try {
        const { room } = await api('/chat/group-calls/pending');
        const banner = document.getElementById('groupCallInviteBanner');
        if (!room) {
            if (banner) banner.style.display = 'none';
            return;
        }
        if (banner) {
            const text = document.getElementById('groupCallInviteText');
            if (text) text.textContent = `${room.host || 'Jemand'} lädt dich mit ${Math.max(1, (room.participants || []).length - 1)} weiteren Personen ein.`;
            banner.style.display = 'flex';
        }
        if (_lastGroupCallInviteId !== room.id) {
            _lastGroupCallInviteId = room.id;
            notifyChat('Eingehender Gruppenanruf', `${room.host || 'Jemand'} lädt dich ein`, 'group-call-' + room.id, '/group-call/');
        }
    } catch {}
}

function show(id) {
    ['loginWall','notificationWall','chatApp'].forEach(i => {
        const el = document.getElementById(i);
        if (el) el.style.display = i === id ? 'flex' : 'none';
    });
}

// ─── API ──────────────────────────────────────────────────────────────────────
async function api(path, method = 'GET', body = null) {
    const opts = { method, headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'Authorization': 'Bearer ' + _token } };
    if (body) opts.body = JSON.stringify(body);
    const r = await fetch(API + path, opts);
    const raw = await r.text();
    let data = {};
    if (raw) {
        try {
            data = JSON.parse(raw);
        } catch {
            // Vercel and reverse proxies sometimes return a plain-text 5xx page.
            // Never expose a JSON parser error to the person using the chat.
            if (!r.ok || r.status >= 500 || /server error/i.test(raw)) {
                throw new Error('Serverfehler (HTTP ' + r.status + '). Bitte Seite neu laden und später erneut versuchen.');
            }
            throw new Error('Der Server hat eine ungültige Antwort gesendet. Bitte Seite neu laden.');
        }
    }
    if (!r.ok) throw new Error(data?.error || 'HTTP ' + r.status);
    return data;
}

// Keep individual UI panels responsive if a network request gets stuck.
// The original request may still finish in the background, but callers get a
// useful error instead of leaving a permanent loading indicator on screen.
function apiWithTimeout(path, timeoutMs = 8_000) {
    let timeoutId;
    const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('Die Verbindung reagiert gerade nicht.')), timeoutMs);
    });
    return Promise.race([api(path), timeout]).finally(() => clearTimeout(timeoutId));
}

// ─── Reales @ehoser.de-Postfach ─────────────────────────────────────────────
function setMailboxUnreadBadge(count) {
    const badge = document.getElementById('mailboxUnreadBadge');
    if (!badge) return;
    const unread = Math.max(0, Number(count) || 0);
    badge.hidden = unread === 0;
    badge.textContent = unread > 99 ? '99+' : String(unread);
}

function mailboxTimeLabel(value) {
    const date = new Date(value);
    if (Number.isNaN(date.valueOf())) return '';
    return date.toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });
}

function mailboxStatusLabel(status) {
    return ({ queued: 'Wird gesendet', sent: 'Gesendet', delivered: 'Zugestellt', failed: 'Fehlgeschlagen', bounced: 'Nicht zustellbar', received: 'Empfangen' })[status] || '';
}

function renderMailboxMessages() {
    const list = document.getElementById('mailboxMessageList');
    if (!list) return;
    list.replaceChildren();
    if (!_mailboxMessages.length) {
        const empty = document.createElement('p');
        empty.className = 'empty-hint';
        empty.textContent = 'Noch keine E-Mails in diesem Postfach.';
        list.appendChild(empty);
        return;
    }
    for (const message of _mailboxMessages) {
        const item = document.createElement('article');
        const incoming = message.direction === 'inbound';
        item.className = 'mailbox-message ' + (incoming ? 'mailbox-incoming' : 'mailbox-outgoing') + (incoming && !message.read_at ? ' mailbox-unread' : '');
        item.tabIndex = 0;
        item.setAttribute('role', 'button');

        const top = document.createElement('div');
        top.className = 'mailbox-message-top';
        const sender = document.createElement('strong');
        sender.textContent = incoming ? (message.sender_address || 'Unbekannter Absender') : ('An: ' + (message.recipient_address || ''));
        const time = document.createElement('time');
        time.textContent = mailboxTimeLabel(message.created_at);
        time.dateTime = message.created_at || '';
        top.append(sender, time);

        const subject = document.createElement('div');
        subject.className = 'mailbox-message-subject';
        subject.textContent = message.subject || '(ohne Betreff)';
        const preview = document.createElement('p');
        preview.textContent = message.text_body || '';
        item.append(top, subject, preview);
        if (!incoming) {
            const status = document.createElement('small');
            status.className = 'mailbox-message-status';
            status.textContent = mailboxStatusLabel(message.status);
            item.appendChild(status);
        }
        const openMessage = () => {
            item.classList.toggle('mailbox-expanded');
            if (incoming && !message.read_at) {
                item.classList.remove('mailbox-unread');
                markMailboxMessageRead(message.id);
            }
        };
        item.addEventListener('click', openMessage);
        item.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openMessage(); }
        });
        list.appendChild(item);
    }
}

async function loadMailbox(renderWhenHidden = false) {
    const data = await api('/mailbox');
    _mailbox = data.mailbox || null;
    _mailboxMessages = Array.isArray(data.messages) ? data.messages : [];
    setMailboxUnreadBadge(data.unreadCount || 0);
    const address = document.getElementById('mailboxAddress');
    if (address) address.textContent = _mailbox?.address || '@ehoser.de';
    const modal = document.getElementById('mailboxModal');
    if (renderWhenHidden || modal?.style.display !== 'none') renderMailboxMessages();
    return data;
}

function suggestedMailboxLocalPart() {
    return String(_me?.username || '')
        .toLowerCase()
        .replace(/[^a-z0-9._-]/g, '')
        .replace(/^[._-]+|[._-]+$/g, '')
        .slice(0, 32);
}

async function ensureMailboxAfterLogin() {
    try {
        const data = await loadMailbox(false);
        if (data.mailbox?.configured) return;
        const input = document.getElementById('mailboxLocalPart');
        if (input && !input.value) input.value = suggestedMailboxLocalPart();
        document.getElementById('mailboxSetupStatus').textContent = '';
        openModal('mailboxSetupModal');
        setTimeout(() => input?.focus(), 80);
    } catch (error) {
        // Chat remains usable if the deployment has not received the migration yet.
        console.warn('Mailbox could not be loaded:', error?.message || error);
    }
}

async function claimMailbox(event) {
    event.preventDefault();
    const input = document.getElementById('mailboxLocalPart');
    const status = document.getElementById('mailboxSetupStatus');
    const button = document.getElementById('mailboxClaimButton');
    const localPart = input?.value.trim().toLowerCase() || '';
    button.disabled = true;
    button.textContent = 'Wird angelegt…';
    status.textContent = '';
    status.classList.remove('error');
    try {
        const data = await api('/mailbox/claim', 'POST', { localPart });
        _mailbox = data.mailbox;
        closeModal('mailboxSetupModal');
        const address = document.getElementById('mailboxAddress');
        if (address) address.textContent = _mailbox?.address || '@ehoser.de';
        toast('Dein echtes Postfach ' + _mailbox.address + ' ist bereit.', 'ok');
    } catch (error) {
        status.textContent = error?.message || 'Postfach konnte nicht angelegt werden.';
        status.classList.add('error');
    } finally {
        button.disabled = false;
        button.textContent = 'Postfach anlegen';
    }
}

async function openMailbox() {
    // Das vollständige Postfach hat eine eigene Seite, damit längere E-Mails,
    // Suche und Ordner auch auf dem Handy angenehm nutzbar bleiben.
    window.location.assign('/postfach/');
}

async function markMailboxMessageRead(messageId) {
    try {
        await api('/mailbox/messages/' + encodeURIComponent(messageId) + '/read', 'POST');
        const message = _mailboxMessages.find((item) => Number(item.id) === Number(messageId));
        if (message) message.read_at = new Date().toISOString();
        const unread = _mailboxMessages.filter((item) => item.direction === 'inbound' && !item.read_at).length;
        setMailboxUnreadBadge(unread);
    } catch {
        // Reading a mail is still possible when the status update is temporarily unavailable.
    }
}

async function sendMailboxMessage(event) {
    event.preventDefault();
    const status = document.getElementById('mailboxSendStatus');
    const button = document.getElementById('mailboxSendButton');
    const payload = {
        to: document.getElementById('mailboxTo').value.trim(),
        subject: document.getElementById('mailboxSubject').value.trim(),
        text: document.getElementById('mailboxText').value.trim()
    };
    button.disabled = true;
    button.textContent = 'Wird gesendet…';
    status.textContent = '';
    status.classList.remove('error');
    try {
        const data = await api('/mailbox/messages', 'POST', payload);
        if (data.message) _mailboxMessages.unshift(data.message);
        document.getElementById('mailboxComposeForm').reset();
        renderMailboxMessages();
        toast('E-Mail wurde an Resend übergeben.', 'ok');
    } catch (error) {
        status.textContent = error?.message || 'E-Mail konnte nicht gesendet werden.';
        status.classList.add('error');
    } finally {
        button.disabled = false;
        button.textContent = 'Senden';
    }
}

async function uploadFile(file, onLabel) {
    if (onLabel) document.getElementById('uploadLabel').textContent = onLabel;
    const ov = document.getElementById('uploadOverlay');
    ov.style.display = 'flex';
    const fd = new FormData();
    fd.append('file', file);
    const r = await fetch(API + '/chat/upload', {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + _token },
        body: fd
    });
    ov.style.display = 'none';
    const raw = await r.text();
    let data = {};
    try {
        data = raw ? JSON.parse(raw) : {};
    } catch {
        throw new Error(!r.ok || r.status >= 500
            ? 'Serverfehler beim Upload (HTTP ' + r.status + '). Bitte später erneut versuchen.'
            : 'Der Server hat beim Upload keine gültige Antwort gesendet.');
    }
    if (!r.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
    return data;
}

// Ciphertext is decrypted only in this browser. Plaintext remains in memory only.
function readStoredMessage(value) {
    const encrypted = encryptedPayloadInfo(value);
    if (encrypted) {
        // Historical ciphertext cannot be recovered without the original private key.
        return JSON.stringify({ t: 'txt', v: '🔒 Diese alte Nachricht ist verschlüsselt und ohne den ursprünglichen Schlüssel nicht lesbar.' });
    }
    return typeof value === 'string' ? value : JSON.stringify(value || '');
}

const CHAT_TRANSLATIONS = {
    de: {
        search: 'Chats durchsuchen', chats: 'Chats', logout: 'Abmelden',
        groupCall: 'Gruppenanruf', groupCallSub: 'Mit mehreren sprechen',
        emptyChat: 'Wähle einen Chat aus<br>oder starte einen neuen.',
        emptyNote: 'Nachrichten, Bilder und Anrufe', messagePlaceholder: 'Nachricht…',
        noChats: 'Noch keine Chats.<br>Tippe oben auf ＋.', noResult: 'Kein Chat gefunden.',
        privateChat: 'Privater Chat', members: 'Mitglieder', member: 'Mitglied',
        oldMessage: 'Alte Nachricht', deletedMessage: 'Nachricht wurde gelöscht', message: 'Nachricht', you: 'Du',
        photo: '📷 Foto', video: '🎥 Video', audio: '💎 Sprachnachricht',
        file: '📎 Datei', sticker: '✨ Sticker', summary: '🤖 Zusammenfassung',
        loadingMembers: 'Mitglieder werden geladen…', typingOne: 'schreibt gerade…',
        typingMany: 'schreiben…', typingGroup: 'Mehrere Personen schreiben gerade…'
    },
    en: {
        search: 'Search chats', chats: 'Chats', logout: 'Log out',
        groupCall: 'Group call', groupCallSub: 'Talk with several people',
        emptyChat: 'Choose a chat<br>or start a new one.',
        emptyNote: 'Messages, media and calls', messagePlaceholder: 'Message…',
        noChats: 'No chats yet.<br>Tap ＋ above.', noResult: 'No chat found.',
        privateChat: 'Private chat', members: 'members', member: 'member',
        oldMessage: 'Old message', deletedMessage: 'Message deleted', message: 'Message', you: 'You',
        photo: '📷 Photo', video: '🎥 Video', audio: '💎 Voice message',
        file: '📎 File', sticker: '✨ Sticker', summary: '🤖 Summary',
        loadingMembers: 'Loading members…', typingOne: 'is typing…',
        typingMany: 'are typing…', typingGroup: 'Several people are typing…'
    }
};

function chatLanguage() {
    const language = String(_meProfile?.settings?.language || 'de').toLowerCase();
    return Object.prototype.hasOwnProperty.call(CHAT_TRANSLATIONS, language) ? language : 'de';
}

function chatText(key) {
    return CHAT_TRANSLATIONS[chatLanguage()]?.[key] || CHAT_TRANSLATIONS.de[key] || key;
}

function applyChatPreferences() {
    const settings = _meProfile?.settings || {};
    const language = chatLanguage();
    document.documentElement.lang = language;
    document.body.classList.toggle('chat-compact', Boolean(settings.chatCompactMode));
    const search = document.getElementById('chatSearchInput');
    if (search) {
        search.placeholder = chatText('search');
        search.setAttribute('aria-label', chatText('search'));
    }
    const staticText = {
        chatListTitle: chatText('chats'),
        groupCallTitle: chatText('groupCall'),
        groupCallSubtitle: chatText('groupCallSub'),
        chatLogoutButton: chatText('logout'),
        emptyChatHint: chatText('emptyChat'),
        emptyChatNote: chatText('emptyNote')
    };
    Object.entries(staticText).forEach(([id, value]) => {
        const element = document.getElementById(id);
        if (!element) return;
        if (id === 'emptyChatHint') element.innerHTML = value;
        else element.textContent = value;
    });
    const input = document.getElementById('msgInput');
    if (input) input.placeholder = chatText('messagePlaceholder');
    renderGroupList();
    if (_activeMembers.length) {
        const activeGroup = _groups.find((group) => group.id === _activeGroupId);
        _topbarMemberText = activeGroup?.type === 'private'
            ? lastSeenLabel(activeGroup.last_seen, activeGroup.presence_override)
            : _activeMembers.length + ' ' + (_activeMembers.length === 1 ? chatText('member') : chatText('members'));
        updateTypingIndicator([]);
    }
}

// ─── Groups ───────────────────────────────────────────────────────────────────
async function loadGroups() {
    try {
        const [groupsResult, contactsResult] = await Promise.allSettled([
            api('/chat/groups'),
            api('/chat/contacts')
        ]);
        if (groupsResult.status !== 'fulfilled') throw groupsResult.reason;
        const groups = groupsResult.value.groups || [];
        _contacts = contactsResult.status === 'fulfilled' ? (contactsResult.value.contacts || []) : _contacts;
        rememberChatProfiles(_contacts);
        const previousServerGroupIds = new Set(_groups.filter((group) => !group?.is_contact).map((group) => String(group.id)));
        const currentServerGroupIds = new Set(groups.map((group) => String(group.id)));
        _groups = mergeGroupsWithContacts(groups, _contacts);
        writeChatCache('groups', groups);
        for (const groupId of previousServerGroupIds) {
            if (!currentServerGroupIds.has(groupId)) forgetPermanentlyDeletedChat(groupId);
        }
        renderGroupList();
    } catch (e) { toast('Fehler: ' + e.message, 'err'); }
}

function contactKey(username) {
    return String(username || '').trim().toLowerCase();
}

function mergeGroupsWithContacts(groups, contacts) {
    const realGroups = Array.isArray(groups) ? groups.map((group) => ({ ...group, is_contact: false })) : [];
    const privateChats = new Map();
    for (const group of realGroups) {
        if (group.type !== 'private') continue;
        const peer = group.peer_username || group.name;
        if (peer) privateChats.set(contactKey(peer), group);
    }
    const presenceByContact = new Map((contacts || []).map((contact) => [contactKey(contact?.username), contact]));
    for (const group of realGroups) {
        if (group.type !== 'private') continue;
        const contact = presenceByContact.get(contactKey(group.peer_username || group.name));
        if (contact) {
            group.name = contact.username;
            group.peer_username = contact.username;
            group.last_seen = contact.last_seen || null;
            group.presence_override = contact.presence_override || 'automatic';
        }
    }
    const missingContacts = (contacts || [])
        .filter((contact) => contact?.username && contactKey(contact.username) !== contactKey(_me?.username))
        .filter((contact) => !privateChats.has(contactKey(contact.username)))
        .sort((a, b) => String(a.username).localeCompare(String(b.username), 'de'))
        .map((contact) => ({
            id: 'contact:' + contact.username,
            name: contact.username,
            peer_username: contact.username,
            last_seen: contact.last_seen || null,
            presence_override: contact.presence_override || 'automatic',
            type: 'private',
            member_count: 2,
            is_contact: true
        }));
    return [...realGroups, ...missingContacts];
}

function renderGroupList() {
    const el = document.getElementById('groupList');
    if (!el) return;
    if (!_groups.length) { el.innerHTML = '<p class="empty-hint">' + chatText('noChats') + '</p>'; return; }
    const visibleGroups = _groups
        .filter((group) => String(group.name || '').toLowerCase().includes(_chatGroupFilter))
        .sort((a, b) => {
            const aUnread = unreadCount(a.id) > 0;
            const bUnread = unreadCount(b.id) > 0;
            if (aUnread !== bUnread) return Number(bUnread) - Number(aUnread);
            if (aUnread) {
                const unreadTimeDifference = (Number(_unreadActivityAtByGroup[b.id]) || 0) - (Number(_unreadActivityAtByGroup[a.id]) || 0);
                if (unreadTimeDifference) return unreadTimeDifference;
            }
            const aMessages = getCachedMessages(a.id);
            const bMessages = getCachedMessages(b.id);
            const aTime = aMessages.length ? new Date(aMessages[aMessages.length - 1]?.created_at || 0).valueOf() : 0;
            const bTime = bMessages.length ? new Date(bMessages[bMessages.length - 1]?.created_at || 0).valueOf() : 0;
            if (aTime !== bTime) return bTime - aTime;
            return String(a.name || '').localeCompare(String(b.name || ''), 'de');
        });
    if (!visibleGroups.length) {
        el.innerHTML = '<p class="empty-hint">' + chatText('noResult') + '</p>';
        return;
    }
    el.innerHTML = visibleGroups.map(g => {
        const cached = getCachedMessages(g.id).filter((message) => !String(message?.id || '').startsWith('tmp-'));
        const lastMessage = cached[cached.length - 1] || null;
        const listPreview = _meProfile?.settings?.chatShowPreviews === false
            ? (g.type === 'private' ? lastSeenLabel(g.last_seen, g.presence_override) : (Number(g.member_count) || 0) + ' ' + chatText('members'))
            : getChatListPreview(lastMessage, g);
        const listTime = lastMessage
            ? parseServerDate(lastMessage.created_at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' })
            : '';
        const unread = unreadCount(g.id);
        const unreadLabel = unread > 99 ? '99+' : String(unread);
        return `
        <div class="group-item${_activeGroupId === g.id ? ' active' : ''}${g.is_contact ? ' contact-item' : ''}${unread ? ' has-unread' : ''}" onclick="selectGroup('${g.id}')">
            ${renderConversationAvatar(g, 'gi-avatar')}
            <div class="gi-info">
                <div class="gi-head"><div class="gi-name">${esc(g.name)}</div><div class="gi-meta"><time>${esc(listTime)}</time>${unread ? '<span class="unread-badge" aria-label="' + unread + ' ungelesene Nachrichten">' + unreadLabel + '</span>' : ''}</div></div>
                <div class="gi-sub">${esc(listPreview)}</div>
            </div>
        </div>`;
    }).join('');
}

function getChatListPreview(message, group) {
    if (!message) {
        if (group.type === 'private') {
            const status = lastSeenLabel(group.last_seen, group.presence_override);
            return group.is_contact ? status + ' · Tippe, um zu schreiben' : status;
        }
        return (Number(group.member_count) || 0) + ' ' + chatText('members');
    }
    if (message.deleted_at) return chatText('deletedMessage');
    const stored = readStoredMessage(message.content);
    if (stored === null) return chatText('oldMessage');
    const parsed = safeJsonParse(stored, { t: 'txt', v: String(stored || '') });
    if (parsed?.t === 'deleted') return chatText('deletedMessage');
    const labels = {
        img: chatText('photo'), vid: chatText('video'), aud: chatText('audio'), fw: '🎭 Face Warp',
        file: chatText('file'), pro_sticker: chatText('sticker'), ai_summary: chatText('summary')
    };
    const text = parsed?.t === 'txt'
        ? String(parsed.v || '').replace(/\s+/g, ' ').trim()
        : (labels[parsed?.t] || chatText('message'));
    const sender = message.sender === _me?.username ? chatText('you') + ': ' : (group.type === 'private' ? '' : String(message.sender || '') + ': ');
    return sender + (text || chatText('message'));
}

function filterChatGroups(value) {
    _chatGroupFilter = String(value || '').trim().toLowerCase();
    renderGroupList();
}

function updateAiSummaryToggle() {
    const btn = document.getElementById('chatAiSummaryToggle');
    if (!btn) return;
    const enabled = _summaryAiEnabled && Boolean(_meProfile?.isPro);
    btn.classList.toggle('active', enabled);
    btn.textContent = enabled ? '🤖 ehoser AI • AN' : '🤖 ehoser AI';
    btn.title = enabled
        ? 'ehoser AI ist aktiv und fasst die letzten Nachrichten zusammen.'
        : _meProfile?.isPro ? 'ehoser AI für die Gruppen-Zusammenfassung aktivieren' : 'Nur für PRO-Nutzer verfügbar';
}

function ensureSummaryAccess() {
    if (!_meProfile?.isPro) {
        toast('ehoser AI-Zusammenfassung ist nur für PRO-Nutzer verfügbar.', 'err');
        return false;
    }
    return true;
}

async function toggleEhoserAiSummary() {
    if (!ensureSummaryAccess()) return;
    _summaryAiEnabled = !_summaryAiEnabled;
    localStorage.setItem('ehoserAiSummary', _summaryAiEnabled ? '1' : '0');
    updateAiSummaryToggle();
    if (_summaryAiEnabled && _activeGroupId) {
        appendMessage({ id: 'summary-toggle-' + Date.now(), sender: 'ehoser AI', created_at: new Date().toISOString(), content: '' }, JSON.stringify({ t: 'ai_summary', summary: 'Die KI-Zusammenfassung ist für diesen Chat aktiviert.' }));
        const a = document.getElementById('messagesArea'); if (a) a.scrollTop = a.scrollHeight;
    }
}

function markMessageSeen(gid, id) {
    if (!gid || !id) return;
    if (!_seenMessageIds[gid]) _seenMessageIds[gid] = new Set();
    _seenMessageIds[gid].add(String(id));
}

function isMessageSeen(gid, id) {
    if (!gid || !id) return false;
    return Boolean(_seenMessageIds[gid]?.has(String(id)));
}

async function selectGroup(gid) {
    const requestedGroup = _groups.find(x => x.id === gid);
    if (requestedGroup?.is_contact) {
        await openDirectChat(requestedGroup.peer_username || requestedGroup.name);
        return;
    }
    const previousGroupId = _activeGroupId;
    if (previousGroupId && previousGroupId !== gid) {
        stopChatTyping(previousGroupId);
        stopChatLiveUpdates(previousGroupId);
    }
    _activeGroupId = gid;
    markGroupNotificationsRead(gid);
    const chatApp = document.getElementById('chatApp');
    const opensMobileView = window.matchMedia?.('(max-width: 760px)').matches && !chatApp?.classList.contains('chat-open');
    chatApp?.classList.add('chat-open');
    if (opensMobileView) history.pushState({ ehoserChatView: true }, '', window.location.href);
    renderGroupList();
    const g = _groups.find(x => x.id === gid);
    if (!g) return;
    _seenMessageIds[gid] = new Set();
    document.getElementById('noGroup').style.display = 'none';
    const ac = document.getElementById('activeChat');
    ac.style.display = 'flex';
    document.getElementById('topbarName').textContent = g.name;
    setConversationAvatar(document.getElementById('topbarGroupIcon'), g);
    _topbarMemberText = chatText('loadingMembers');
    updateTypingIndicator([]);
    _activeMembers = [];
    updateCallButtons();

    // Verify server membership before showing locally cached messages. A chat
    // deleted on another device must never reopen from this browser's cache.
    try {
        const { members } = await api('/chat/groups/' + gid + '/members');
        if (gid !== _activeGroupId) return;
        _activeMembers = members || [];
        _topbarMemberText = g.type === 'private'
            ? lastSeenLabel(g.last_seen, g.presence_override)
            : _activeMembers.length + ' ' + (_activeMembers.length === 1 ? chatText('member') : chatText('members'));
        updateTypingIndicator([]);
    } catch (error) {
        if (isUnavailableChatError(error)) {
            forgetPermanentlyDeletedChat(gid, true);
        } else {
            toast('Chat konnte nicht geöffnet werden: ' + (error?.message || 'Unbekannter Fehler'), 'err');
        }
        return;
    }

    const cachedMessages = getCachedMessages(gid);
    let e2eeReady = true;
    try {
        await ensureE2eeForGroup(gid);
        await decryptMessagesForGroup(gid, cachedMessages);
        migrateGroupHistory(gid);
    } catch (error) {
        e2eeReady = false;
        const area = document.getElementById('messagesArea');
        if (area) area.innerHTML = '<div class="msg-loading">Sicherer Schlüssel wird vorbereitet…</div>';
        console.warn('E2EE-Vorbereitung wartet:', error?.message || error);
    }
    if (e2eeReady && cachedMessages.length) renderCachedMessages(gid, cachedMessages);
    else document.getElementById('messagesArea').innerHTML = '<div class="msg-loading">Nachrichten werden geladen…</div>';
    updateCallButtons();
    if (!cachedMessages.length) _lastMsgId[gid] = 0;
    await loadMessages(gid, true);
    if (gid === _activeGroupId) startChatLiveUpdates(gid);
    document.getElementById('msgInput').focus();
    updateAiSummaryToggle();
}

async function openDirectChat(username) {
    const peerUsername = String(username || '').trim();
    if (!peerUsername || contactKey(peerUsername) === contactKey(_me?.username)) return;
    const existing = _groups.find((group) => group.type === 'private' && !group.is_contact
        && contactKey(group.peer_username || group.name) === contactKey(peerUsername));
    if (existing) {
        await selectGroup(existing.id);
        return;
    }
    const key = contactKey(peerUsername);
    if (_openingPrivateChats.has(key)) return;
    _openingPrivateChats.add(key);
    try {
        const chat = await api('/chat/private', 'POST', { username: peerUsername });
        const group = {
            id: chat.id,
            name: chat.name || peerUsername,
            peer_username: chat.peer_username || peerUsername,
            last_seen: _contacts.find((contact) => contactKey(contact.username) === key)?.last_seen || null,
            type: 'private',
            member_count: 2,
            is_contact: false
        };
        _groups = _groups.filter((item) => !(item.is_contact && contactKey(item.peer_username || item.name) === key));
        if (!_groups.some((item) => item.id === group.id)) _groups.unshift(group);
        writeChatCache('groups', _groups.filter((item) => !item.is_contact));
        renderGroupList();
        await selectGroup(group.id);
        loadGroups();
    } catch (error) {
        toast('Chat mit ' + peerUsername + ' konnte nicht geöffnet werden: ' + (error?.message || 'Unbekannter Fehler'), 'err');
    } finally {
        _openingPrivateChats.delete(key);
    }
}

function closeMobileChat() {
    stopChatTyping();
    if (history.state?.ehoserChatView) {
        history.back();
        return;
    }
    document.getElementById('chatApp')?.classList.remove('chat-open');
    document.getElementById('msgInput')?.blur();
}

window.handleEhoserAndroidBack = function handleEhoserAndroidBack() {
    const openModal = [...document.querySelectorAll('.modal-overlay')].find((modal) => modal.style.display !== 'none');
    if (openModal) {
        openModal.style.display = 'none';
        return true;
    }
    const attachMenu = document.getElementById('attachMenu');
    if (attachMenu?.style.display !== 'none') {
        attachMenu.style.display = 'none';
        _attachOpen = false;
        return true;
    }
    const chatApp = document.getElementById('chatApp');
    if (chatApp?.classList.contains('chat-open')) {
        closeMobileChat();
        return true;
    }
    return false;
};

window.addEventListener('popstate', () => {
    stopChatTyping();
    document.getElementById('chatApp')?.classList.remove('chat-open');
    document.getElementById('msgInput')?.blur();
});

function updateCallButtons() {
    const supported = Boolean(window.RTCPeerConnection && navigator.mediaDevices?.getUserMedia);
    const canCall = supported && _activeMembers.length === 2 && !_currentCall && !_incomingCall;
    const reason = !supported
        ? 'Anrufe werden von diesem Browser nicht unterstützt'
        : _activeMembers.length !== 2
            ? 'Anrufe sind in Chats mit genau 2 Mitgliedern verfügbar'
            : _currentCall || _incomingCall ? 'Du bist bereits in einem Anruf' : '';
    ['audioCallBtn', 'videoCallBtn'].forEach((id) => {
        const button = document.getElementById(id);
        if (!button) return;
        button.disabled = !canCall;
        if (reason) button.title = reason;
        else button.title = id === 'audioCallBtn' ? 'Audioanruf starten' : 'Videoanruf starten';
    });
}

async function requestChatLiveUpdate(groupId, cursor, signal) {
    const query = cursor ? '?cursor=' + encodeURIComponent(cursor) : '';
    const response = await fetch(API + '/chat/groups/' + encodeURIComponent(groupId) + '/live' + query, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: 'Bearer ' + _token },
        cache: 'no-store',
        signal
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data?.error || 'Live-Chat konnte nicht verbunden werden.');
    return data;
}

function stopChatLiveUpdates(groupId = _chatLiveGroupId) {
    if (groupId && _chatLiveGroupId && String(groupId) !== String(_chatLiveGroupId)) return;
    _chatLiveController?.abort();
    _chatLiveController = null;
    _chatLiveGroupId = null;
    _chatLiveTask = null;
}

function startChatLiveUpdates(groupId) {
    const gid = String(groupId || '');
    if (!gid || !_token || (_chatLiveController && _chatLiveGroupId === gid)) return;
    stopChatLiveUpdates();
    const controller = new AbortController();
    _chatLiveController = controller;
    _chatLiveGroupId = gid;

    _chatLiveTask = (async () => {
        let cursor = '';
        while (!controller.signal.aborted && _activeGroupId === gid) {
            try {
                const update = await requestChatLiveUpdate(gid, cursor, controller.signal);
                cursor = String(update?.cursor || cursor || '');
                if (update?.changed && _activeGroupId === gid) await loadMessages(gid, false);
            } catch (error) {
                if (controller.signal.aborted) return;
                // The regular three-second poll remains the reliable fallback.
                console.warn('Live-Chat-Verbindung wird erneut aufgebaut:', error?.message || error);
                await new Promise((resolve) => setTimeout(resolve, 1500));
                cursor = '';
            }
        }
    })().finally(() => {
        if (_chatLiveController === controller) {
            _chatLiveController = null;
            _chatLiveGroupId = null;
            _chatLiveTask = null;
        }
    });
}

async function pollMessages() {
    if (_messagePollBusy) return;
    _messagePollBusy = true;
    try {
        // Long-poll delivers messages immediately. Keep a lightweight safety
        // sync so the chat recovers even if a mobile browser drops a request.
        const hasLiveConnection = Boolean(_activeGroupId && _chatLiveController && _chatLiveGroupId === String(_activeGroupId));
        if (_activeGroupId && (!hasLiveConnection || Date.now() - _lastSafetyMessageSyncAt > 20_000)) {
            _lastSafetyMessageSyncAt = Date.now();
            await loadMessages(_activeGroupId, false);
        }
        // Also reconcile inactive chats: the server is the source of truth
        // when a chat was permanently deleted on another device.
        if (Date.now() - _lastGroupRefreshAt > 30_000) {
            _lastGroupRefreshAt = Date.now();
            await loadGroups();
        }
        await pollMessageNotifications(false);
    } finally {
        _messagePollBusy = false;
    }
}

async function pollMessageNotifications(initial = false) {
    try {
        const data = await api('/chat/notifications?after=' + (initial ? 0 : _messageNotificationCursor));
        _messageNotificationCursor = Math.max(_messageNotificationCursor, Number(data.cursor) || 0);
        if (initial) return;
        for (const message of data.messages || []) {
            if (message.sender === _me?.username) continue;
            const shouldNotify = noteUnreadMessage(message);
            if (!shouldNotify) continue;
            const groupName = _groups.find((group) => group.id === message.group_id)?.name || 'ehoser Chat';
            notifyChat(groupName, 'Neue Nachricht von ' + (message.sender || 'jemandem'), 'chat-message-' + message.group_id);
        }
    } catch {
        // Notifications must never stop chat polling.
    }
}

function loadMessages(gid, initial = false) {
    const key = String(gid || '');
    if (!key) return Promise.resolve();
    // A long-poll update and the fallback poll can finish out of order. Queue
    // loads for each chat so an older response never overwrites a newer view.
    const previous = _messageLoadQueues[key] || Promise.resolve();
    const task = previous.catch(() => {}).then(() => loadMessagesNow(key, Boolean(initial)));
    const tracked = task.finally(() => {
        if (_messageLoadQueues[key] === tracked) delete _messageLoadQueues[key];
    });
    _messageLoadQueues[key] = tracked;
    return tracked;
}

async function loadMessagesNow(gid, initial) {
    try {
        // The first load is an authoritative history rebuild. A stale local
        // cursor must not hide older server messages until the chat is reopened.
        const after = initial ? 0 : (_lastMsgId[gid] || 0);
        const changedAfter = getMessageSyncAt(gid);
        const mutationSync = readChatCache('mutationSync', {});
        const mutationAfter = Math.max(0, Number(mutationSync[gid]) || 0);
        const response = await api('/chat/messages/' + gid + '?after=' + after + '&changedAfter=' + encodeURIComponent(changedAfter) + '&mutationAfter=' + mutationAfter);
        const responseMessages = response.messages || [];
        // Apply edits/deletes only to messages already stored on this device;
        // don't import older server history onto a second device.
        const localMessageIds = new Set(getCachedMessages(gid).map((message) => String(message.id)));
        let messages = response.localHistoryOnly
            ? responseMessages.filter((message) =>
                (Number(message.id) || 0) > (Number(response.deliveryWatermark) || 0) ||
                localMessageIds.has(String(message.id)))
            : responseMessages;
        const activity = response.activity || { deliveredUpTo: 0, readUpTo: 0, typing: [] };
        if (gid !== _activeGroupId) return;
        // Durable edit/delete events survive after delivered message payloads are removed.
        // Apply them only to messages already present on this device; never restore old history.
        const localById = new Map(getCachedMessages(gid).map((message) => [String(message.id), message]));
        const mutationUpdates = [];
        let nextMutationCursor = mutationAfter;
        for (const event of response.mutations || []) {
            nextMutationCursor = Math.max(nextMutationCursor, Number(event.id) || 0);
            const targetId = String(event.messageId || event.message?.id || '');
            const existing = localById.get(targetId);
            if (!targetId || !existing || !event.message) continue;
            const updated = { ...existing, ...event.message, id: existing.id, group_id: gid };
            localById.set(targetId, updated);
            mutationUpdates.push(updated);
        }
        if (mutationUpdates.length) {
            const combined = new Map(messages.map((message) => [String(message.id), message]));
            for (const message of mutationUpdates) combined.set(String(message.id), message);
            messages = [...combined.values()].sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0));
        }
        setMessageSyncAt(gid, response.syncedAt || new Date().toISOString());
        updatePinnedMessageBanner(response.pinnedMessage || null);
        if (initial && !response.localHistoryOnly && messages.length) {
            // First-ever bootstrap for this account/chat: initialise local history
            // from the bounded server window. Later devices keep their own cache.
            document.getElementById('messagesArea').innerHTML = '';
            _seenMessageIds[gid] = new Set();
            _lastMsgId[gid] = 0;
        }
        if (!messages.length) {
            const localMessages = getCachedMessages(gid);
            if (initial && !localMessages.length) {
                const message = response.localHistoryOnly
                    ? 'Auf diesem Gerät ist noch kein lokaler Chatverlauf vorhanden.'
                    : 'Noch keine Nachrichten.';
                document.getElementById('messagesArea').innerHTML = '<div class="msg-loading" style="color:#8696a0">' + esc(message) + '</div>';
            }
            updatePinnedMessageBanner(response.pinnedMessage || null);
            updateMessageReceipts(activity);
            updateTypingIndicator(activity.typing || []);
            if (nextMutationCursor > mutationAfter) {
                mutationSync[gid] = nextMutationCursor;
                writeChatCache('mutationSync', mutationSync);
                void acknowledgeChatMutations(gid, nextMutationCursor);
            }
            void markGroupDelivered(gid);
            markActiveGroupRead(gid);
            return;
        }
        await decryptMessagesForGroup(gid, messages);
        persistMessages(gid, messages);
        if (nextMutationCursor > mutationAfter) {
            mutationSync[gid] = nextMutationCursor;
            writeChatCache('mutationSync', mutationSync);
            void acknowledgeChatMutations(gid, nextMutationCursor);
        }
        if (gid !== _activeGroupId) return;
        for (const m of messages) {
            if (gid !== _activeGroupId) break;
            // Try to find an existing DOM element for this message
            const existingEl = document.querySelector(`[data-msgid="${m.id}"]`);
            const plain = readStoredMessage(m.content);
            if (existingEl) {
                updateRenderedMessageRow(existingEl, m, plain);
                markMessageSeen(gid, m.id);
                _lastMsgId[gid] = Math.max(_lastMsgId[gid] || 0, Number(m.id) || 0);
                continue;
            }
            if (isMessageSeen(gid, m.id)) continue;
            appendMessage(m, plain);
            markMessageSeen(gid, m.id);
            _lastMsgId[gid] = Math.max(_lastMsgId[gid] || 0, Number(m.id) || 0);
        }
        // Badge lookup is optional UI metadata. Never make newly received messages
        // wait for the separate badge API request before they appear in the chat.
        void fetchProBadges(messages.map((m) => m.sender)).then(() => {
            if (gid !== _activeGroupId) return;
            for (const message of messages) {
                const row = document.querySelector('[data-msgid="' + String(message.id).replace(/"/g, '\\"') + '"]');
                if (!row || !_proBadgeCache[message.sender]?.isPro) continue;
                const sender = row.querySelector('.msg-sender');
                if (sender && !sender.querySelector('.msg-pro-badge')) {
                    sender.classList.add('pro-sender');
                    sender.insertAdjacentHTML('beforeend', '<span class="msg-pro-badge">⭐ PRO</span>');
                }
                row.querySelector('.msg-avatar')?.classList.add('pro-av');
            }
        });
        updateMessageReceipts(activity);
        updateTypingIndicator(activity.typing || []);
        void markGroupDelivered(gid);
        markActiveGroupRead(gid);
        updatePinnedMessageBanner(response.pinnedMessage || null);
        if (gid === _activeGroupId) { const a = document.getElementById('messagesArea'); a.scrollTop = a.scrollHeight; }
    } catch (e) {
        if (isUnavailableChatError(e)) {
            forgetPermanentlyDeletedChat(gid, true);
            return;
        }
        if (initial) document.getElementById('messagesArea').innerHTML = '<div class="msg-loading" style="color:#c05050">Fehler: ' + esc(e.message) + '</div>';
    }
}

function updateMessageReceipts(activity = {}) {
    const deliveredUpTo = Math.max(0, Number(activity.deliveredUpTo) || 0);
    const readUpTo = Math.max(0, Number(activity.readUpTo) || 0);
    document.querySelectorAll('#messagesArea .msg-row.own[data-msgid]').forEach((row) => {
        const messageId = Number(row.dataset.msgid) || 0;
        const ticks = row.querySelector('.msg-ticks');
        if (!ticks || !messageId) return;
        ticks.classList.remove('read');
        if (messageId <= readUpTo) {
            ticks.textContent = '✓✓';
            ticks.classList.add('read');
            ticks.setAttribute('aria-label', 'Von allen gelesen');
            ticks.title = 'Von allen gelesen';
        } else if (messageId <= deliveredUpTo) {
            ticks.textContent = '✓✓';
            ticks.setAttribute('aria-label', 'An alle zugestellt');
            ticks.title = 'An alle zugestellt';
        } else {
            ticks.textContent = '✓';
            ticks.setAttribute('aria-label', 'Beim Server angekommen');
            ticks.title = 'Beim Server angekommen';
        }
    });
}

function updateTypingIndicator(usernames = []) {
    const meta = document.getElementById('topbarMeta');
    if (!meta) return;
    const typing = [...new Set((usernames || []).filter((name) => name && name !== _me?.username))];
    if (!typing.length) {
        meta.textContent = _topbarMemberText;
        meta.classList.remove('typing');
        return;
    }
    meta.textContent = typing.length === 1
        ? typing[0] + ' ' + chatText('typingOne')
        : typing.length === 2
            ? typing[0] + (chatLanguage() === 'de' ? ' und ' : ' and ') + typing[1] + ' ' + chatText('typingMany')
            : chatText('typingGroup');
    meta.classList.add('typing');
}

async function markGroupDelivered(gid = _activeGroupId) {
    if (!gid || gid !== _activeGroupId) return;
    const upTo = Math.max(0, Number(_lastMsgId[gid]) || 0);
    if (!upTo || (_lastDeliveredSent[gid] || 0) >= upTo) return;
    const previous = _lastDeliveredSent[gid] || 0;
    _lastDeliveredSent[gid] = upTo;
    try {
        await api('/chat/groups/' + gid + '/delivered', 'POST', { upTo });
    } catch {
        _lastDeliveredSent[gid] = previous;
    }
}

async function acknowledgeChatMutations(gid, upTo) {
    const cursor = Math.max(0, Number(upTo) || 0);
    if (!gid || !cursor) return;
    try {
        await api('/chat/groups/' + gid + '/mutations/ack', 'POST', { upTo: cursor });
    } catch {
        // Mutation acknowledgements retry naturally on the next message sync.
    }
}

async function markActiveGroupRead(gid = _activeGroupId) {
    if (!gid || gid !== _activeGroupId || document.hidden || !document.hasFocus() || _onlineListOpen || _currentCall || _incomingCall) return;
    const chatApp = document.getElementById('chatApp');
    if (window.matchMedia?.('(max-width: 760px)').matches && !chatApp?.classList.contains('chat-open')) return;
    markGroupNotificationsRead(gid);
    const upTo = Math.max(0, Number(_lastMsgId[gid]) || 0);
    if (!upTo || (_lastReadSent[gid] || 0) >= upTo) return;
    const previous = _lastReadSent[gid] || 0;
    _lastReadSent[gid] = upTo;
    try {
        await api('/chat/groups/' + gid + '/read', 'POST', { upTo });
    } catch {
        _lastReadSent[gid] = previous;
    }
}

function renderCachedMessages(gid, messages) {
    const area = document.getElementById('messagesArea');
    if (!area) return;
    area.innerHTML = '';
    _seenMessageIds[gid] = new Set();
    _lastMsgId[gid] = 0;
    for (const message of messages || []) {
        if (String(message.id || '').startsWith('tmp-')) continue;
        const plain = readStoredMessage(message.content);
        appendMessage(message, plain);
        markMessageSeen(gid, message.id);
        _lastMsgId[gid] = Math.max(_lastMsgId[gid], Number(message.id) || 0);
    }
    const pinnedMessage = [...(messages || [])]
        .filter((message) => message?.pinned_at && !message?.deleted_at)
        .sort((a, b) => new Date(b.pinned_at || 0) - new Date(a.pinned_at || 0))[0] || null;
    updatePinnedMessageBanner(pinnedMessage);
    area.scrollTop = area.scrollHeight;
}

function isDeletedMessage(message, plainJson) {
    if (message?.deleted_at) return true;
    return safeJsonParse(plainJson, null)?.t === 'deleted';
}

function normaliseReplyTarget(reply) {
    if (!reply || typeof reply !== 'object') return null;
    const sender = String(reply.sender || '').trim().slice(0, 64);
    const preview = String(reply.preview || '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const id = String(reply.id || '').trim().slice(0, 80);
    return sender && preview ? { id, sender, preview } : null;
}

function renderReplySnippet(reply) {
    const target = normaliseReplyTarget(reply);
    if (!target) return '';
    return '<div class="msg-reply"><strong>' + esc(target.sender) + '</strong><span>' + esc(target.preview) + '</span></div>';
}

function renderMessageBody(plainJson) {
    if (plainJson === null) return '<span class="decrypt-err">' + esc(chatText('oldMessage')) + '</span>';
    const parsed = safeJsonParse(plainJson, { t: 'txt', v: String(plainJson || '') });
    return renderReplySnippet(parsed?.replyTo) + renderContent(parsed);
}

function ticTacToeChallengeFrom(plainJson) {
    const parsed = safeJsonParse(plainJson, null);
    return parsed?.t === 'tic_tac_toe' && typeof parsed === 'object' ? parsed : null;
}

function isHiddenTicTacToeChallenge(plainJson) {
    const challenge = ticTacToeChallengeFrom(plainJson);
    if (!challenge?.target) return false;
    return String(challenge.target).toLowerCase() !== String(_me?.username || '').toLowerCase();
}

function updateRenderedMessageRow(row, message, plainJson = readStoredMessage(message?.content)) {
    if (!row || !message) return;
    const deleted = isDeletedMessage(message, plainJson);
    const pinned = Boolean(message.pinned_at) && !deleted;
    row.dataset.stored = message.content || '';
    row.dataset.plain = plainJson ? encodeURIComponent(plainJson) : '';
    row.dataset.sender = String(message.sender || '');
    row.dataset.deleted = deleted ? 'true' : 'false';
    row.dataset.pinned = pinned ? 'true' : 'false';
    row.dataset.edited = 'false';
    row.classList.toggle('deleted', deleted);
    row.classList.toggle('pinned', pinned);

    const content = row.querySelector('.msg-content');
    if (content) content.innerHTML = renderMessageBody(plainJson);

    const meta = row.querySelector('.msg-meta');
    if (!meta) return;
    meta.querySelectorAll('.msg-edited').forEach((edited) => edited.remove());
}

function messagePreviewText(message) {
    if (!message || isDeletedMessage(message, readStoredMessage(message.content))) return chatText('deletedMessage');
    const plain = readStoredMessage(message.content);
    if (plain === null) return chatText('oldMessage');
    const parsed = safeJsonParse(plain, { t: 'txt', v: String(plain || '') });
    if (parsed?.t === 'txt') return String(parsed.v || '').replace(/\s+/g, ' ').trim() || chatText('message');
    if (parsed?.t === 'img' && String(parsed.caption || '').trim()) return String(parsed.caption).replace(/\s+/g, ' ').trim();
    const labels = { img: chatText('photo'), vid: chatText('video'), aud: chatText('audio'), file: chatText('file'), pro_sticker: chatText('sticker'), tic_tac_toe: '🎮 Tic-Tac-Toe' };
    return labels[parsed?.t] || chatText('message');
}

function updatePinnedMessageBanner(message) {
    const area = document.getElementById('messagesArea');
    if (!area) return;
    let banner = document.getElementById('pinnedMessageBanner');
    if (!message || isDeletedMessage(message, readStoredMessage(message.content))) {
        banner?.remove();
        return;
    }
    if (!banner) {
        banner = document.createElement('button');
        banner.id = 'pinnedMessageBanner';
        banner.type = 'button';
        banner.className = 'pinned-message-banner';
        area.prepend(banner);
    }
    const preview = messagePreviewText(message).slice(0, 110);
    banner.innerHTML = '<span class="pinned-message-icon">📌</span><span><strong>Angepinnt</strong><small>'
        + esc(String(message.sender || '')) + ': ' + esc(preview) + '</small></span>';
    banner.onclick = () => {
        const row = document.querySelector('#messagesArea .msg-row[data-msgid="' + String(message.id) + '"]');
        if (!row) return;
        row.scrollIntoView({ behavior: 'smooth', block: 'center' });
        row.classList.add('message-focus');
        window.setTimeout(() => row.classList.remove('message-focus'), 1200);
    };
}

function replyTargetForMessage(message, plainJson) {
    if (!message || isDeletedMessage(message, plainJson)) return null;
    const id = String(message.id || '').trim();
    const sender = String(message.sender || '').trim();
    const preview = messagePreviewText(message).slice(0, 180);
    return id && sender && preview ? { id, sender, preview } : null;
}

function updateReplyPreview() {
    const preview = document.getElementById('replyPreview');
    const author = document.getElementById('replyPreviewAuthor');
    const text = document.getElementById('replyPreviewText');
    if (!preview || !author || !text) return;
    const target = normaliseReplyTarget(_replyingTo);
    preview.style.display = target ? 'flex' : 'none';
    if (!target) return;
    author.textContent = target.sender;
    text.textContent = target.preview;
}

function startReplyToMessage(message, plainJson) {
    const target = replyTargetForMessage(message, plainJson);
    if (!target) return;
    _replyingTo = target;
    updateReplyPreview();
    document.getElementById('msgInput')?.focus();
}

function clearReplyTo() {
    _replyingTo = null;
    updateReplyPreview();
}

function currentReplyTarget() {
    return normaliseReplyTarget(_replyingTo);
}

function enableMessageReplySwipe(row, message, plainJson) {
    let pointerId = null, startX = 0, startY = 0;
    row.addEventListener('pointerdown', (event) => {
        if (!['touch', 'pen'].includes(event.pointerType) || !replyTargetForMessage(message, plainJson)) return;
        pointerId = event.pointerId;
        startX = event.clientX;
        startY = event.clientY;
    });
    row.addEventListener('pointerup', (event) => {
        if (event.pointerId !== pointerId) return;
        const movedRight = event.clientX - startX;
        const movedVertical = Math.abs(event.clientY - startY);
        pointerId = null;
        if (movedRight >= 64 && movedVertical < 48) {
            try { navigator.vibrate?.(16); } catch {}
            startReplyToMessage(message, plainJson);
        }
    });
    row.addEventListener('pointercancel', () => { pointerId = null; });
}

function appendMessage(m, plainJson) {
    const area = document.getElementById('messagesArea');
    if (!area) return;
    if (isHiddenTicTacToeChallenge(plainJson)) return;
    if (m?.id && _activeGroupId && isMessageSeen(_activeGroupId, m.id)) return;
    const own = m.sender === _me?.username;
    const ts = parseServerDate(m.created_at || Date.now());
    const timeStr = ts.toLocaleTimeString('de-DE', { hour:'2-digit', minute:'2-digit' });
    const content = renderMessageBody(plainJson);
    const row = document.createElement('div');
    row.className = 'msg-row' + (own ? ' own' : '');
    row.dataset.dateKey = `${ts.getFullYear()}-${ts.getMonth()}-${ts.getDate()}`;
    const senderName = m.sender || 'ehoser AI';
    const isSenderPro = senderName !== 'ehoser AI' && _proBadgeCache[senderName]?.isPro;
    const senderBadge = isSenderPro ? '<span class="msg-pro-badge">⭐ PRO</span>' : '';
    const senderClass = isSenderPro ? 'msg-sender pro-sender' : 'msg-sender';
    const avatarClass = isSenderPro && !own ? 'msg-avatar pro-av' : 'msg-avatar';
    const avatar = senderName === 'ehoser AI'
        ? '<span class="' + avatarClass + '"><span class="chat-avatar-fallback">AI</span></span>'
        : renderPersonAvatar(senderName, avatarClass);
    row.innerHTML = `
        ${avatar}
        <div class="msg-body">
            ${(!own && senderName !== 'ehoser AI') ? '<span class="' + senderClass + '">' + esc(senderName) + senderBadge + '</span>' : ''}
            <div class="msg-bubble"><div class="msg-content">${content}</div><span class="msg-meta"><span class="msg-time">${timeStr}</span>${own ? '<span class="msg-ticks" aria-label="Beim Server angekommen" title="Beim Server angekommen">✓</span>' : ''}</span></div>
        </div>`;
    enableMessageReplySwipe(row, m, plainJson);
    const lastVisibleMessage = area.querySelector('.msg-row:last-of-type');
    if (!lastVisibleMessage || lastVisibleMessage.dataset.dateKey !== row.dataset.dateKey) {
        const separator = document.createElement('div');
        separator.className = 'msg-date';
        separator.textContent = formatMessageDate(ts);
        area.appendChild(separator);
    }
    // attach metadata for future updates
    if (m?.id && !String(m.id).startsWith('tmp-')) {
        row.dataset.msgid = String(m.id);
        updateRenderedMessageRow(row, m, plainJson);
    }
    // temp-id handling: if message id looks like a client-temp id, mark element as pending
    if (String(m.id || '').startsWith('tmp-')) {
        row.dataset.tempid = m.id;
        row.classList.add('pending');
        const ticks = row.querySelector('.msg-ticks');
        if (ticks) {
            ticks.textContent = '◷';
            ticks.setAttribute('aria-label', 'Wird gesendet');
            ticks.title = 'Wird gesendet';
        }
        // store pending meta for potential matching
        _pendingMessages[m.id] = { sender: senderName, content };
        area.appendChild(row);
        return;
    }

    // If there is an existing pending element that matches this content and sender (optimistic), upgrade it
    const pendingEls = area.querySelectorAll('[data-tempid]');
    for (const pe of pendingEls) {
        try {
            const pb = pe.querySelector('.msg-content')?.innerHTML || '';
            const pSenderOwn = pe.classList.contains('own');
            if (pb === content && pSenderOwn === own) {
                // upgrade pending element
                const tempKey = pe.getAttribute('data-tempid');
                pe.dataset.msgid = String(m.id);
                updateRenderedMessageRow(pe, m, plainJson);
                pe.removeAttribute('data-tempid');
                pe.classList.remove('pending');
                const ticks = pe.querySelector('.msg-ticks');
                if (ticks) {
                    ticks.textContent = '✓';
                    ticks.setAttribute('aria-label', 'Beim Server angekommen');
                    ticks.title = 'Beim Server angekommen';
                }
                // update time (include date)
                const timeEl = pe.querySelector('.msg-time'); if (timeEl) timeEl.textContent = timeStr;
                if (_activeGroupId && m.id) markMessageSeen(_activeGroupId, m.id);
                if (tempKey) delete _pendingMessages[tempKey];
                return;
            }
        } catch {}
    }
    area.appendChild(row);
    if (m?.id && _activeGroupId) markMessageSeen(_activeGroupId, m.id);
}

function formatMessageDate(date) {
    const current = new Date();
    const today = new Date(current.getFullYear(), current.getMonth(), current.getDate());
    const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const dayDifference = Math.round((today - target) / 86400000);
    if (dayDifference === 0) return 'Heute';
    if (dayDifference === 1) return 'Gestern';
    return date.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
}

function validGoogleDriveFileId(value) {
    return /^[A-Za-z0-9_-]{10,200}$/.test(String(value || '').trim());
}

function googleDriveFileIdFromUrl(value) {
    try {
        const url = new URL(String(value || ''));
        if (!/(^|\.)drive\.google\.com$/i.test(url.hostname)) return '';
        const id = url.searchParams.get('id') || '';
        return validGoogleDriveFileId(id) ? id : '';
    } catch {
        return '';
    }
}

function chatMediaPreviewUrl(payload) {
    const driveId = validGoogleDriveFileId(payload?.driveId)
        ? String(payload.driveId).trim()
        : googleDriveFileIdFromUrl(payload?.url);
    if (driveId) return API + '/chat/drive-media/' + encodeURIComponent(driveId);
    return String(payload?.url || '');
}

function renderContent(p) {
    if (!p || typeof p !== 'object') return esc(String(p));
    switch (p.t) {
        case 'deleted': return '<span class="message-deleted">🚫 ' + esc(chatText('deletedMessage')) + '</span>';
        case 'txt': return esc(p.v || '').replace(/\n/g, '<br>');
        case 'img': {
            const caption = String(p.caption || '').trim();
            const previewUrl = chatMediaPreviewUrl(p);
            return '<img class="msg-img" src="' + esc(previewUrl) + '" alt="' + esc(p.name || 'Bild') + '" loading="lazy" onclick="viewImg(this.src)">'
                + (caption ? '<div class="msg-caption">' + esc(caption).replace(/\n/g, '<br>') + '</div>' : '');
        }
        case 'vid': return `<video class="msg-video" src="${esc(chatMediaPreviewUrl(p))}" controls preload="metadata"></video>`;
        case 'aud': return renderAudio(p);
        case 'fw':  return `<img class="msg-img" src="${esc(p.url)}" alt="Face Warp" loading="lazy" onclick="viewImg(this.src)"><div class="msg-fw-label">🎭 Face Warp</div>`;
        case 'pro_sticker': return renderProSticker(p);
        case 'tic_tac_toe': return isHiddenTicTacToeChallenge(JSON.stringify(p)) ? '' : renderTicTacToeChallenge(p);
        case 'file': return renderFile(p);
        case 'ai_summary': return `<div class="ai-summary-card"><div class="ai-summary-header">🤖 ehoser AI</div><div>${esc(p.summary || '').replace(/\n/g, '<br>')}</div></div>`;
        default: return esc(JSON.stringify(p));
    }
}

function renderProSticker(p) {
    const label = p?.label || 'ehoser PRO';
    return `<div class="pro-sticker"><span class="pro-sticker-logo">E</span><span>${esc(label)}</span></div>`;
}

const TICTACTOE_WIN_LINES = [
    [0, 1, 2], [3, 4, 5], [6, 7, 8],
    [0, 3, 6], [1, 4, 7], [2, 5, 8],
    [0, 4, 8], [2, 4, 6]
];
const _ticTacToeGames = new Map();

function cleanTicTacToeGameId(value) {
    return String(value || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80) || ('ttt_' + Date.now());
}

function getTicTacToeWinner(board) {
    for (const [a, b, c] of TICTACTOE_WIN_LINES) {
        if (board[a] && board[a] === board[b] && board[a] === board[c]) return board[a];
    }
    return '';
}

function ticTacToeMinimax(board, computerTurn, depth = 0) {
    const winner = getTicTacToeWinner(board);
    if (winner === 'O') return 10 - depth;
    if (winner === 'X') return depth - 10;
    if (!board.includes('')) return 0;
    const scores = [];
    for (let index = 0; index < board.length; index += 1) {
        if (board[index]) continue;
        board[index] = computerTurn ? 'O' : 'X';
        scores.push(ticTacToeMinimax(board, !computerTurn, depth + 1));
        board[index] = '';
    }
    return computerTurn ? Math.max(...scores) : Math.min(...scores);
}

function bestTicTacToeMove(board) {
    let bestScore = -Infinity;
    let bestMove = -1;
    for (let index = 0; index < board.length; index += 1) {
        if (board[index]) continue;
        board[index] = 'O';
        const score = ticTacToeMinimax(board, false, 0);
        board[index] = '';
        if (score > bestScore) {
            bestScore = score;
            bestMove = index;
        }
    }
    return bestMove;
}

function getTicTacToeGame(payload) {
    const gameId = cleanTicTacToeGameId(payload?.gameId);
    if (!_ticTacToeGames.has(gameId)) {
        _ticTacToeGames.set(gameId, {
            board: Array(9).fill(''),
            finished: false,
            status: 'Du bist X. Die KI spielt O.',
            text: String(payload?.text || 'Wer gewinnt, ist mein bester Freund. Sonst war’s das mit der Freundschaft 😄')
        });
    }
    return { gameId, game: _ticTacToeGames.get(gameId) };
}

function renderTicTacToeChallenge(payload) {
    const { gameId, game } = getTicTacToeGame(payload);
    const cells = game.board.map((mark, index) => `<button type="button" class="ttt-cell ${mark ? 'marked' : ''}" ${mark || game.finished ? 'disabled' : ''} onclick="playTicTacToeCell('${gameId}', ${index})">${mark || ''}</button>`).join('');
    return `<section class="tic-tac-toe-card" data-tic-tac-toe="${gameId}">
        <div class="ttt-head"><span aria-hidden="true">🎮</span><div><strong>Unmögliche Tic-Tac-Toe KI</strong><small>${esc(game.text)}</small></div></div>
        <div class="ttt-board" role="grid" aria-label="Tic-Tac-Toe">${cells}</div>
        <div class="ttt-foot"><span>${esc(game.status)}</span>${game.finished ? `<button type="button" onclick="restartTicTacToe('${gameId}')">Nochmal</button>` : ''}</div>
    </section>`;
}

function repaintTicTacToeGame(gameId) {
    const safeGameId = cleanTicTacToeGameId(gameId);
    const card = document.querySelector(`.tic-tac-toe-card[data-tic-tac-toe="${safeGameId}"]`);
    const game = _ticTacToeGames.get(safeGameId);
    if (!card || !game) return;
    card.outerHTML = renderTicTacToeChallenge({ gameId: safeGameId, text: game.text });
}

function playTicTacToeCell(gameId, index) {
    const safeGameId = cleanTicTacToeGameId(gameId);
    const game = _ticTacToeGames.get(safeGameId);
    if (!game || game.finished || game.board[index]) return;
    game.board[index] = 'X';
    if (getTicTacToeWinner(game.board) === 'X') {
        game.finished = true;
        game.status = '🎉 Du gewinnst – du bist mein bester Freund!';
        repaintTicTacToeGame(safeGameId);
        return;
    }
    if (!game.board.includes('')) {
        game.finished = true;
        game.status = 'Unentschieden – die KI bleibt ungeschlagen.';
        repaintTicTacToeGame(safeGameId);
        return;
    }
    const aiMove = bestTicTacToeMove(game.board);
    if (aiMove >= 0) game.board[aiMove] = 'O';
    if (getTicTacToeWinner(game.board) === 'O') {
        game.finished = true;
        game.status = 'Die KI gewinnt – war’s das mit der Freundschaft 😄';
    } else if (!game.board.includes('')) {
        game.finished = true;
        game.status = 'Unentschieden – die KI bleibt ungeschlagen.';
    } else {
        game.status = 'Die KI hat gezogen. Du bist wieder dran.';
    }
    repaintTicTacToeGame(safeGameId);
}

function restartTicTacToe(gameId) {
    const safeGameId = cleanTicTacToeGameId(gameId);
    const game = _ticTacToeGames.get(safeGameId);
    if (!game) return;
    game.board = Array(9).fill('');
    game.finished = false;
    game.status = 'Du bist X. Die KI spielt O.';
    repaintTicTacToeGame(safeGameId);
}

function renderAudio(p) {
    const bars = Array.from({length:18}, (_,i) => {
        const h = 6 + Math.round(Math.abs(Math.sin(i * 0.7)) * 16);
        return `<div class="wave-bar" style="height:${h}px"></div>`;
    }).join('');
    const dur = p.dur ? fmtTime(p.dur) : '';
    return `<div class="msg-audio-player">
        <button class="msg-audio-play" type="button" onclick="playAudio('${esc(p.url)}', this)" title="Sprachnachricht abspielen" aria-label="Sprachnachricht abspielen">▶</button>
        <div class="msg-audio-wave">${bars}</div>
        <span class="msg-audio-dur">${dur}</span>
    </div>`;
}

function renderFile(p) {
    const icons = { pdf:'📄', zip:'🗜️', txt:'📃', doc:'📝', docx:'📝' };
    const ext = (p.name||'').split('.').pop().toLowerCase();
    const icon = icons[ext] || '📎';
    const size = p.size ? fmtSize(p.size) : '';
    return `<div class="msg-file">
        <div class="msg-file-icon">${icon}</div>
        <div class="msg-file-info">
            <span class="msg-file-name">${esc(p.name||'Datei')}</span>
            ${size ? '<span class="msg-file-size">' + size + '</span>' : ''}
            <a class="msg-file-dl" href="${esc(p.url)}" target="_blank" download="${esc(p.name||'file')}">⬇ Herunterladen</a>
        </div>
    </div>`;
}

function canEditMessage(row) {
    if (!row?.dataset?.msgid || row.dataset.deleted === 'true') return false;
    return row.dataset.sender === String(_me?.username || '');
}

function canDeleteMessage(row) {
    return Boolean(row?.dataset?.msgid) && row.dataset.deleted !== 'true'
        && row.dataset.sender === String(_me?.username || '');
}

function closeMessageContextMenu() {
    document.getElementById('ehoser-ctx-menu')?.remove();
}

function addMessageContextAction(menu, label, onClick, className = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'message-context-action ' + className;
    button.textContent = label;
    button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopPropagation();
        closeMessageContextMenu();
        onClick();
    });
    menu.appendChild(button);
}

function showMessageContextMenu(row, x, y) {
    closeMessageContextMenu();
    if (!row?.dataset?.msgid || row.dataset.deleted === 'true') return;
    const menu = document.createElement('div');
    menu.id = 'ehoser-ctx-menu';
    menu.className = 'message-context-menu';
    menu.setAttribute('role', 'menu');

    addMessageContextAction(menu, row.dataset.pinned === 'true' ? 'Nicht mehr anpinnen' : '📌 Anpinnen', () => togglePinnedMessage(row));
    // Löschen braucht den Nachrichtentyp nicht zu lesen. Es steht bewusst vor
    // „Text bearbeiten“, damit auf dem Handy nicht versehentlich die Bearbeitung
    // gewählt wird und die irreführende Textnachrichten-Meldung erscheint.
    if (canDeleteMessage(row)) addMessageContextAction(menu, '🗑 Für alle löschen', () => deleteMessage(row), 'danger');
    if (canEditMessage(row)) addMessageContextAction(menu, '✏️ Text bearbeiten', () => startEditMessage(row));
    document.body.appendChild(menu);

    const margin = 8;
    const rect = menu.getBoundingClientRect();
    menu.style.left = Math.max(margin, Math.min(x + 4, window.innerWidth - rect.width - margin)) + 'px';
    menu.style.top = Math.max(margin, Math.min(y + 4, window.innerHeight - rect.height - margin)) + 'px';
}

function initMessageContextMenu() {
    if (window._ehoserCtxAttached) return;
    document.addEventListener('contextmenu', (event) => {
        const row = event.target.closest?.('.msg-row');
        if (!row?.dataset?.msgid || row.dataset.deleted === 'true') return;
        event.preventDefault();
        showMessageContextMenu(row, event.clientX, event.clientY);
    });
    document.addEventListener('click', (event) => {
        const menu = document.getElementById('ehoser-ctx-menu');
        if (menu && !menu.contains(event.target)) closeMessageContextMenu();
    });
    window.addEventListener('scroll', closeMessageContextMenu, true);
    window.addEventListener('resize', closeMessageContextMenu);
    window._ehoserCtxAttached = true;
}

initMessageContextMenu();

async function startEditMessage(row) {
    if (!canEditMessage(row)) return alert('Diese Nachricht kann nicht bearbeitet werden');
    const msgId = row.dataset.msgid;
    const plainEnc = row.dataset.plain || '';
    let currText = '';
    try {
        const plain = plainEnc ? decodeURIComponent(plainEnc) : null;
        const payload = safeJsonParse(plain, null);
        if (!payload || payload.t !== 'txt') {
            return alert('Diese Nachricht kann nicht bearbeitet werden. Zum Entfernen nutze bitte „🗑 Für alle löschen“.');
        }
        currText = payload.v || '';
    } catch { return alert('Fehler beim Lesen der Nachricht'); }
    const newText = prompt('Bearbeite Nachricht:', currText);
    if (newText === null) return;
    await editMessage(msgId, newText, row);
}

async function editMessage(msgId, newText, row) {
    try {
        const gid = _activeGroupId;
        if (!gid) throw new Error('Keine Gruppe aktiv');
        const encryptedContent = await encryptChatContent(gid, JSON.stringify({ t: 'txt', v: String(newText) }));
        const response = await api('/chat/messages/' + msgId, 'PATCH', { content: encryptedContent });
        if (!response.message) throw new Error('Die aktualisierte Nachricht fehlt');
        updateRenderedMessageRow(row, response.message, readStoredMessage(response.message.content));
        updateCachedMessage(gid, response.message);
        toast('Nachricht bearbeitet', 'ok');
    } catch (error) { toast('Bearbeiten fehlgeschlagen: ' + error.message, 'err'); }
}

async function deleteMessage(row) {
    if (!canDeleteMessage(row)) return;
    if (!confirm('Diese Nachricht für alle löschen?')) return;
    try {
        const gid = _activeGroupId;
        const response = await api('/chat/messages/' + row.dataset.msgid, 'DELETE');
        if (!response.message) throw new Error('Die gelöschte Nachricht fehlt');
        updateRenderedMessageRow(row, response.message, readStoredMessage(response.message.content));
        updateCachedMessage(gid, response.message);
        updatePinnedMessageBanner(null);
        toast('Nachricht gelöscht', 'ok');
    } catch (error) { toast('Löschen fehlgeschlagen: ' + error.message, 'err'); }
}

async function deleteActiveChatPermanently() {
    const gid = String(_activeGroupId || '');
    const group = _groups.find((item) => String(item?.id || '') === gid);
    if (!gid || !group) return;
    const isPrivate = group.type === 'private';
    if (!isPrivate && !group.is_admin) {
        toast('Nur Gruppenadmins können diesen Gruppenchat für alle endgültig löschen.', 'err');
        return;
    }
    const chatName = String(group.name || 'diesen Chat');
    const firstConfirmation = isPrivate
        ? 'Diesen Chat für beide Personen endgültig löschen? Alle Nachrichten verschwinden vom Server.'
        : 'Diesen Gruppenchat für alle endgültig löschen? Alle Nachrichten verschwinden vom Server.';
    if (!confirm(firstConfirmation)) return;
    const confirmation = prompt('Zum endgültigen Löschen „LÖSCHEN“ eingeben:');
    if (confirmation !== 'LÖSCHEN') {
        toast('Löschung abgebrochen.', 'err');
        return;
    }

    const button = document.getElementById('deleteChatButton');
    if (button) button.disabled = true;
    try {
        await api('/chat/groups/' + encodeURIComponent(gid), 'DELETE', { confirmation: 'DELETE' });
        forgetPermanentlyDeletedChat(gid);
        await loadGroups();
        toast('„' + chatName + '“ wurde für alle endgültig gelöscht.', 'ok');
    } catch (error) {
        toast('Chat konnte nicht gelöscht werden: ' + (error?.message || 'Unbekannter Fehler'), 'err');
    } finally {
        if (button && _activeGroupId) button.disabled = false;
    }
}

async function togglePinnedMessage(row) {
    if (!row?.dataset?.msgid || row.dataset.deleted === 'true') return;
    try {
        const gid = _activeGroupId;
        const pinned = row.dataset.pinned !== 'true';
        const response = await api('/chat/messages/' + row.dataset.msgid + '/pin', 'POST', { pinned });
        if (!response.message) throw new Error('Die angepinnte Nachricht fehlt');
        const cleared = new Set((response.clearedMessageIds || []).map(String));
        if (cleared.size) {
            const cache = readChatCache('messages', {});
            cache[gid] = (cache[gid] || []).map((message) => cleared.has(String(message?.id))
                ? { ...message, pinned_at: null, pinned_by: null }
                : message);
            writeChatCache('messages', cache);
            for (const id of cleared) {
                const previousRow = document.querySelector('#messagesArea .msg-row[data-msgid="' + id + '"]');
                if (previousRow) previousRow.dataset.pinned = 'false';
                previousRow?.classList.remove('pinned');
            }
        }
        updateRenderedMessageRow(row, response.message, readStoredMessage(response.message.content));
        updateCachedMessage(gid, response.message);
        updatePinnedMessageBanner(pinned ? response.message : null);
        toast(pinned ? 'Nachricht angepinnt' : 'Nachricht nicht mehr angepinnt', 'ok');
    } catch (error) { toast('Anpinnen fehlgeschlagen: ' + error.message, 'err'); }
}

// ─── Send ─────────────────────────────────────────────────────────────────────
function summarizeChatMessages(messages) {
    const clean = (messages || [])
        .map((msg) => {
            if (!msg || typeof msg !== 'string') return '';
            return msg.replace(/\s+/g, ' ').trim();
        })
        .filter(Boolean)
        .slice(-6);
    if (!clean.length) return 'Keine neuen Inhalte in der Gruppe.';
    const core = clean.slice(0, 3).join(' • ');
    return clean.length > 3 ? `Kürzliche Themen: ${core}.` : `Letzte Meldungen: ${core}.`;
}

async function triggerChatAiSummary() {
    if (!_activeGroupId || !_summaryAiEnabled || !_meProfile?.isPro) return;
    try {
        const after = _lastMsgId[_activeGroupId] || 0;
        const { messages } = await api('/chat/messages/' + _activeGroupId + '?after=' + after);
        if (!messages.length) return;
        const summaries = [];
        for (const m of messages.slice(-6)) {
            if (!m?.content) continue;
            try {
                const plain = readStoredMessage(m.content);
                if (!plain) continue;
                const parsed = safeJsonParse(plain, { t: 'txt', v: String(plain || '') });
                if (parsed?.t === 'txt' && typeof parsed.v === 'string' && parsed.v.trim()) summaries.push(parsed.v.trim());
            } catch {}
        }
        const summaryText = summarizeChatMessages(summaries);
        appendMessage({ id: 'ai-summary-' + Date.now(), sender: 'ehoser AI', created_at: new Date().toISOString(), content: '' }, JSON.stringify({ t: 'ai_summary', summary: summaryText }));
        const area = document.getElementById('messagesArea'); if (area) area.scrollTop = area.scrollHeight;
    } catch {}
}

async function sendMessage() {
    if (!enforceNotificationPermission()) return;
    const inp = document.getElementById('msgInput');
    let text = inp.value.trim();
    if (!text || !_activeGroupId) return;
    inp.disabled = true;
    if (_chatAutocorrectEnabled) {
        try {
            text = await autocorrectChatDraft(text);
        } catch (error) {
            // The message is still sent locally and unchanged if the service
            // cannot be used. The server supplies a safe, actionable reason.
            toast(error?.message || 'Autokorrektur nicht erreichbar – Nachricht bleibt unverändert.', 'err');
        }
    }
    if (!text) {
        inp.disabled = false;
        return;
    }
    stopChatTyping();
    inp.value = ''; inp.style.height = '';
    const ticTacToeTest = String(_me?.username || '').toLowerCase() === 'meisterlool_707' && text === '/test';
    const tempId = 'tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2,8);
    const replyTo = currentReplyTarget();
    const plainContent = JSON.stringify({ t:'txt', v:text, ...(replyTo ? { replyTo } : {}) });
    const storedContent = await encryptChatContent(_activeGroupId, plainContent);
    const tempMessage = { id: tempId, sender: _me.username, created_at: new Date().toISOString(), content: storedContent };
    if (!ticTacToeTest) {
        // Store ciphertext, but render the local plaintext immediately.
        appendMessage(tempMessage, plainContent);
        persistMessages(_activeGroupId, [tempMessage]);
    }
    try {
        const { id, created_at, command } = await api('/chat/messages', 'POST', { groupId: _activeGroupId, content: storedContent });
        if (command === 'tic_tac_toe') {
            toast('Tic-Tac-Toe wurde an den anderen Nutzer gesendet.', 'ok');
            _lastMsgId[_activeGroupId] = id;
            return;
        }
        const finalMessage = { id, sender: _me.username, created_at, content: storedContent };
        replaceCachedMessage(_activeGroupId, tempId, finalMessage);
        // finalize optimistic message (upgrade pending element or append if missing)
        finalizePendingMessage(tempId, id, created_at, storedContent, plainContent);
        _lastMsgId[_activeGroupId] = id;
        clearReplyTo();
        if (_summaryAiEnabled && _meProfile?.isPro) {
            setTimeout(() => triggerChatAiSummary(), 300);
        }
        const a = document.getElementById('messagesArea'); a.scrollTop = a.scrollHeight;
    } catch (e) { toast('Fehler: ' + e.message, 'err'); inp.value = text; }
    finally { inp.disabled = false; inp.focus(); }
}

async function sendMediaMessage(payload) {
    if (!enforceNotificationPermission()) return false;
    if (!_activeGroupId) return false;
    const replyTo = currentReplyTarget();
    const messagePayload = replyTo ? { ...payload, replyTo } : payload;
    const tempId = 'tmp-' + Date.now() + '-' + Math.random().toString(36).slice(2,8);
    const plainContent = JSON.stringify(messagePayload);
    const storedContent = await encryptChatContent(_activeGroupId, plainContent);
    const tempMessage = { id: tempId, sender: _me.username, created_at: new Date().toISOString(), content: storedContent };
    // Store ciphertext, but render the local plaintext immediately.
    appendMessage(tempMessage, plainContent);
    persistMessages(_activeGroupId, [tempMessage]);
    try {
        const { id, created_at } = await api('/chat/messages', 'POST', { groupId: _activeGroupId, content: storedContent });
        replaceCachedMessage(_activeGroupId, tempId, { id, sender: _me.username, created_at, content: storedContent });
        finalizePendingMessage(tempId, id, created_at, storedContent, plainContent);
        _lastMsgId[_activeGroupId] = id;
        clearReplyTo();
        const a = document.getElementById('messagesArea'); a.scrollTop = a.scrollHeight;
        return true;
    } catch (e) { const el = document.querySelector(`[data-tempid="${tempId}"]`); if (el) el.classList.add('send-failed'); toast('Senden fehlgeschlagen: ' + e.message, 'err'); return false; }
}

function finalizePendingMessage(tempId, realId, created_at, content, plainJson) {
    try {
        const area = document.getElementById('messagesArea'); if (!area) return;
        const el = area.querySelector(`[data-tempid="${tempId}"]`);
        if (el) {
            el.dataset.msgid = String(realId);
            updateRenderedMessageRow(el, { id: realId, sender: _me.username, created_at, content }, plainJson);
            el.removeAttribute('data-tempid');
            el.classList.remove('pending');
            const ticks = el.querySelector('.msg-ticks');
            if (ticks) {
                ticks.textContent = '✓';
                ticks.classList.remove('read');
                ticks.setAttribute('aria-label', 'Beim Server angekommen');
                ticks.title = 'Beim Server angekommen';
            }
            const ts2 = parseServerDate(created_at || Date.now());
            const timeStr2 = ts2.toLocaleTimeString('de-DE', { hour:'2-digit', minute:'2-digit' });
            const timeEl = el.querySelector('.msg-time'); if (timeEl) timeEl.textContent = timeStr2;
            if (_activeGroupId && realId) markMessageSeen(_activeGroupId, realId);
            delete _pendingMessages[tempId];
            return;
        }
        // fallback: append server message if pending element not present
        appendMessage({ id: realId, sender: _me.username, created_at, content }, plainJson);
        if (_activeGroupId && realId) markMessageSeen(_activeGroupId, realId);
    } catch (e) { console.error('finalizePendingMessage error', e); }
}

function handleMsgKey(e) {
    if (e.key === 'Enter' && !e.shiftKey && _meProfile?.settings?.chatEnterToSend !== false) {
        e.preventDefault();
        sendMessage();
    }
}

function handleMessageInput(el) {
    autoResize(el);
    if (String(el?.value || '').trim()) signalChatTyping();
    else stopChatTyping();
}

function renderChatAutocorrectButton() {
    const button = document.getElementById('chatAutocorrectBtn');
    if (!button) return;
    const enabled = _chatAutocorrectEnabled === true;
    button.classList.toggle('active', enabled);
    button.disabled = _chatAutocorrectBusy;
    button.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    button.setAttribute('aria-label', enabled ? 'Autokorrektur an' : 'Autokorrektur aus');
    button.title = enabled
        ? 'Autokorrektur an – Text wird vor dem Senden von GPT-OSS geprüft'
        : 'Autokorrektur aus – Nachricht bleibt nur auf deinem Gerät';
}

async function toggleChatAutocorrect() {
    const next = !_chatAutocorrectEnabled;
    if (!next) {
        // Privacy first: stop all AI requests in this browser immediately.
        _chatAutocorrectEnabled = false;
        renderChatAutocorrectButton();
        try {
            const data = await api('/me/settings', 'PUT', { chatAutocorrectEnabled: false });
            _meProfile = data.profile || _meProfile;
        } catch {
            // Staying off is safer even when the preference could not be synced.
            toast('Autokorrektur bleibt auf diesem Gerät aus.', 'ok');
        }
        return;
    }

    _chatAutocorrectBusy = true;
    renderChatAutocorrectButton();
    try {
        const data = await api('/me/settings', 'PUT', { chatAutocorrectEnabled: true });
        _meProfile = data.profile || _meProfile;
        _chatAutocorrectEnabled = _meProfile?.settings?.chatAutocorrectEnabled === true;
        if (!_chatAutocorrectEnabled) throw new Error('Autokorrektur konnte nicht aktiviert werden.');
        toast('Autokorrektur ist an. GPT-OSS prüft nur Nachrichten, die du sendest.', 'ok');
    } catch (error) {
        _chatAutocorrectEnabled = false;
        toast(error?.message || 'Autokorrektur konnte nicht aktiviert werden.', 'err');
    } finally {
        _chatAutocorrectBusy = false;
        renderChatAutocorrectButton();
    }
}

async function autocorrectChatDraft(text) {
    if (!_chatAutocorrectEnabled) return text;
    const data = await api('/chat/autocorrect', 'POST', { text });
    const corrected = String(data?.text || '').trim();
    return corrected || text;
}

function signalChatTyping() {
    const gid = _activeGroupId;
    if (!gid || !_chatStarted) return;
    const now = Date.now();
    _typingGroupId = gid;
    clearTimeout(_typingStopTimer);
    _typingStopTimer = setTimeout(() => stopChatTyping(gid), 4000);
    if (now - _typingLastSentAt < 2000) return;
    _typingLastSentAt = now;
    api('/chat/groups/' + gid + '/typing', 'POST', { active: true }).catch(() => {});
}

function stopChatTyping(gid = _typingGroupId || _activeGroupId) {
    if (!gid || _typingGroupId !== gid) return;
    clearTimeout(_typingStopTimer);
    _typingStopTimer = null;
    _typingGroupId = null;
    _typingLastSentAt = 0;
    api('/chat/groups/' + gid + '/typing', 'POST', { active: false }).catch(() => {});
}

function autoResize(el) {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}

// ─── File Attach ──────────────────────────────────────────────────────────────
function toggleAttachMenu() {
    const m = document.getElementById('attachMenu');
    _attachOpen = !_attachOpen;
    m.style.display = _attachOpen ? 'block' : 'none';
    document.getElementById('attachBtn').classList.toggle('active', _attachOpen);
}

function globalClickClose(e) {
    if (!document.getElementById('attachWrap').contains(e.target)) {
        document.getElementById('attachMenu').style.display = 'none';
        document.getElementById('attachBtn').classList.remove('active');
        _attachOpen = false;
    }
}

async function handleFilePick(input, kind) {
    toggleAttachMenu();
    const file = input.files[0];
    if (!file) return;
    input.value = '';
    try {
        const res = await uploadChatAttachmentToGoogleDrive(file, 'Wird hochgeladen… ' + file.name);
        let payload;
        const mime = res.mime || '';
        const isImage = mime.startsWith('image/');
        const inputCaption = isImage ? String(document.getElementById('msgInput')?.value || '').trim() : '';
        if (isImage)                         payload = { t:'img', url:res.url, driveId:res.driveId || '', name:res.name, size:res.size, ...(inputCaption ? { caption: inputCaption } : {}) };
        else if (mime.startsWith('video/')) payload = { t:'vid',  url:res.url, driveId:res.driveId || '', name:res.name, size:res.size };
        else                                payload = { t:'file', url:res.url, name:res.name, size:res.size };
        const sent = await sendMediaMessage(payload);
        if (sent && inputCaption) {
            const messageInput = document.getElementById('msgInput');
            messageInput.value = '';
            autoResize(messageInput);
            stopChatTyping();
        }
    } catch (e) { toast('Upload: ' + e.message, 'err'); }
}

// ─── Voice ────────────────────────────────────────────────────────────────────
async function toggleVoice() {
    if (_recorder && _recorder.state === 'recording') {
        stopVoice();
    } else {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            _recChunks = []; _recSecs = 0;
            _recorder = new MediaRecorder(stream, { mimeType: MediaRecorder.isTypeSupported('audio/webm') ? 'audio/webm' : 'audio/ogg' });
            _recorder.ondataavailable = e => { if (e.data.size > 0) _recChunks.push(e.data); };
            _recorder.onstop = async () => {
                stream.getTracks().forEach(t => t.stop());
                const blob = new Blob(_recChunks, { type: _recorder.mimeType });
                const dur = _recSecs;
                clearInterval(_recTimer);
                document.getElementById('voiceUI').style.display = 'none';
                document.getElementById('micBtn').classList.remove('active');
                if (!_cancelled) {
                    try {
                        const file = new File([blob], 'voice.' + (_recorder.mimeType.includes('webm') ? 'webm' : 'ogg'), { type: _recorder.mimeType });
                        const res = await uploadFile(file, 'Sprachnachricht wird hochgeladen…');
                        await sendMediaMessage({ t:'aud', url:res.url, dur });
                    } catch(e) { toast('Fehler: ' + e.message, 'err'); }
                }
            };
            _cancelled = false;
            _recorder.start();
            document.getElementById('voiceUI').style.display = 'flex';
            document.getElementById('msgInput').style.display = 'none';
            document.getElementById('sendBtnWrap') && (document.getElementById('sendBtnWrap').style.display = 'none');
            document.getElementById('micBtn').classList.add('active');
            _recTimer = setInterval(() => {
                _recSecs++;
                const m = Math.floor(_recSecs/60), s = _recSecs % 60;
                document.getElementById('recTimer').textContent = m + ':' + String(s).padStart(2,'0');
            }, 1000);
        } catch(e) { toast('Mikrofon: ' + e.message, 'err'); }
    }
}

let _cancelled = false;

function cancelVoice() {
    _cancelled = true;
    if (_recorder) _recorder.stop();
    clearInterval(_recTimer);
    document.getElementById('voiceUI').style.display = 'none';
    document.getElementById('msgInput').style.display = '';
    document.getElementById('micBtn').classList.remove('active');
}

function stopVoice() {
    _cancelled = false;
    if (_recorder) _recorder.stop();
    document.getElementById('voiceUI').style.display = 'none';
    document.getElementById('msgInput').style.display = '';
}

function setVoicePlaybackButton(button, playing) {
    if (!button) return;
    button.textContent = playing ? '⏸' : '▶';
    const label = playing ? 'Sprachnachricht pausieren' : 'Sprachnachricht abspielen';
    button.title = label;
    button.setAttribute('aria-label', label);
}

function stopActiveVoicePlayback() {
    const audio = _activeVoiceAudio;
    const button = _activeVoiceButton;
    _activeVoiceAudio = null;
    _activeVoiceButton = null;
    if (audio) {
        audio.pause();
        audio.currentTime = 0;
        audio.src = '';
    }
    setVoicePlaybackButton(button, false);
}

function playAudio(url, btn) {
    // A second tap on the same message pauses it; the next tap continues it.
    if (_activeVoiceAudio && _activeVoiceButton === btn) {
        if (_activeVoiceAudio.paused) {
            _activeVoiceAudio.play().catch(() => toast('Sprachnachricht konnte nicht fortgesetzt werden.', 'err'));
        } else {
            _activeVoiceAudio.pause();
        }
        return;
    }

    // A new message always stops the previous one, so voices never overlap.
    stopActiveVoicePlayback();
    const audio = new Audio(url);
    _activeVoiceAudio = audio;
    _activeVoiceButton = btn;

    audio.addEventListener('play', () => {
        if (_activeVoiceAudio === audio) setVoicePlaybackButton(btn, true);
    });
    audio.addEventListener('pause', () => {
        if (_activeVoiceAudio === audio) setVoicePlaybackButton(btn, false);
    });
    audio.addEventListener('ended', () => {
        if (_activeVoiceAudio !== audio) return;
        _activeVoiceAudio = null;
        _activeVoiceButton = null;
        setVoicePlaybackButton(btn, false);
    });
    audio.addEventListener('error', () => {
        if (_activeVoiceAudio !== audio) return;
        _activeVoiceAudio = null;
        _activeVoiceButton = null;
        setVoicePlaybackButton(btn, false);
        toast('Sprachnachricht konnte nicht abgespielt werden.', 'err');
    });
    audio.play().catch(() => {
        if (_activeVoiceAudio !== audio) return;
        _activeVoiceAudio = null;
        _activeVoiceButton = null;
        setVoicePlaybackButton(btn, false);
        toast('Sprachnachricht konnte nicht abgespielt werden.', 'err');
    });
}

// ─── Audio & video calls ─────────────────────────────────────────────────────
function activeCallPeer() {
    return _activeMembers.find((member) => member.username !== _me?.username)?.username || null;
}

function callInitials(username) {
    return String(username || '?').slice(0, 2).toUpperCase();
}

function parseRtcValue(value) {
    return typeof value === 'string' ? safeJsonParse(value, null) : value;
}

function openCallUi(peerName, status, withLocalVideo = false) {
    const overlay = document.getElementById('callOverlay');
    document.getElementById('callPeerName').textContent = peerName || 'Anruf';
    replaceAvatarElement(document.getElementById('callAvatar'), renderPersonAvatar(peerName, 'call-avatar'));
    document.getElementById('callStatus').textContent = status || 'Verbindung wird aufgebaut…';
    document.getElementById('callTimer').textContent = '';
    overlay.classList.remove('video-active');
    overlay.style.display = 'flex';
    _callDevicePanelOpen = false;
    document.getElementById('callDevicePanel').style.display = 'none';
    document.getElementById('deviceSettingsCallBtn')?.classList.remove('active');
    document.getElementById('localVideo').classList.toggle('visible', withLocalVideo);
    updateCallControlState();
}

function setCallStatus(text) {
    const status = document.getElementById('callStatus');
    if (status) status.textContent = text;
}

function updateCallControlState() {
    const audioTrack = _localCallStream?.getAudioTracks?.()[0];
    const videoTrack = _localCallStream?.getVideoTracks?.()[0];
    const muteButton = document.getElementById('muteCallBtn');
    const cameraButton = document.getElementById('cameraCallBtn');
    const switchButton = document.getElementById('switchCameraCallBtn');
    if (muteButton) {
        const muted = Boolean(audioTrack && !audioTrack.enabled);
        muteButton.classList.toggle('active', muted);
        const label = muteButton.querySelector('small');
        if (label) label.textContent = muted ? 'Mikro an' : 'Stumm';
    }
    if (cameraButton) {
        const enabled = Boolean(videoTrack?.enabled);
        cameraButton.classList.toggle('active', enabled);
        const label = cameraButton.querySelector('small');
        if (label) label.textContent = enabled ? 'Kamera aus' : 'Kamera';
    }
    const localVideo = document.getElementById('localVideo');
    if (localVideo) {
        localVideo.classList.toggle('visible', Boolean(videoTrack?.enabled));
        localVideo.classList.toggle('rear-camera', _callFacingMode === 'environment');
    }
    if (switchButton) {
        switchButton.style.display = videoTrack?.enabled && _callVideoInputCount > 1 ? 'flex' : 'none';
        switchButton.disabled = _cameraSwitchBusy || !videoTrack?.enabled;
        switchButton.classList.toggle('switching', _cameraSwitchBusy);
        const label = switchButton.querySelector('small');
        if (label) label.textContent = _cameraSwitchBusy ? 'Wechsel…' : 'Drehen';
    }
}

function updateRemoteVideoState() {
    const remoteVideoTrack = _remoteCallStream?.getVideoTracks?.()[0];
    const enabled = Boolean(remoteVideoTrack && remoteVideoTrack.readyState === 'live' && _currentCall?.remoteVideoEnabled !== false);
    document.getElementById('callOverlay')?.classList.toggle('video-active', enabled);
}

function startCallTimer() {
    if (_callTimerTick) return;
    _callStartedAt = _callStartedAt || Date.now();
    const render = () => {
        const seconds = Math.max(0, Math.floor((Date.now() - _callStartedAt) / 1000));
        const minutes = Math.floor(seconds / 60);
        const label = minutes + ':' + String(seconds % 60).padStart(2, '0');
        const timer = document.getElementById('callTimer');
        if (timer) timer.textContent = label;
    };
    render();
    _callTimerTick = setInterval(render, 1000);
}

async function getCallMedia(withVideo) {
    try {
        return await navigator.mediaDevices.getUserMedia({
            audio: callAudioConstraints(_preferredCallMicId),
            video: withVideo ? cameraVideoConstraints(_callFacingMode, _preferredCallCameraId) : false
        });
    } catch (error) {
        if (!['NotFoundError', 'OverconstrainedError'].includes(error?.name) || (!_preferredCallMicId && !_preferredCallCameraId)) throw error;
        _preferredCallMicId = '';
        _preferredCallCameraId = '';
        localStorage.removeItem('ehoserCallMicId');
        localStorage.removeItem('ehoserCallCameraId');
        return navigator.mediaDevices.getUserMedia({
            audio: callAudioConstraints(),
            video: withVideo ? cameraVideoConstraints(_callFacingMode) : false
        });
    }
}

function callAudioConstraints(deviceId = '') {
    const constraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (deviceId) constraints.deviceId = { exact: deviceId };
    return constraints;
}

function cameraVideoConstraints(facingMode, deviceId = '') {
    const constraints = {
        width: { ideal: 1280 },
        height: { ideal: 720 },
        facingMode: { ideal: facingMode }
    };
    if (deviceId) {
        delete constraints.facingMode;
        constraints.deviceId = { exact: deviceId };
    }
    return constraints;
}

async function acquireOtherCamera(oldTrack, facingMode) {
    const oldDeviceId = oldTrack?.getSettings?.().deviceId || '';
    const devices = navigator.mediaDevices.enumerateDevices
        ? (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === 'videoinput')
        : [];
    const alternatives = devices.filter((device) => !oldDeviceId || device.deviceId !== oldDeviceId);
    const labelPattern = facingMode === 'environment'
        ? /(back|rear|environment|rück|hinten)/i
        : /(front|user|face|vorder|selfie)/i;
    const target = alternatives.find((device) => labelPattern.test(device.label || '')) || alternatives[0] || null;
    const constraints = cameraVideoConstraints(facingMode, target?.deviceId || '');

    if (oldTrack?.applyConstraints) {
        try {
            await oldTrack.applyConstraints(constraints);
            const settings = oldTrack.getSettings?.() || {};
            if ((target?.deviceId && settings.deviceId === target.deviceId) || settings.facingMode === facingMode) {
                return { track: oldTrack, stream: null };
            }
        } catch {}
    }

    if (devices.length === 1 && !alternatives.length) {
        throw new Error('Keine zweite Kamera gefunden.');
    }
    const stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
    const track = stream.getVideoTracks()[0];
    if (!track) throw new Error('Andere Kamera konnte nicht geöffnet werden.');
    return { track, stream };
}

function fillCallDeviceSelect(selectId, devices, selectedId, fallbackLabel) {
    const select = document.getElementById(selectId);
    if (!select) return;
    select.replaceChildren();
    devices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId;
        option.textContent = device.label || `${fallbackLabel} ${index + 1}`;
        select.appendChild(option);
    });
    if (selectedId && devices.some((device) => device.deviceId === selectedId)) select.value = selectedId;
}

async function refreshCallDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        const cameras = devices.filter((device) => device.kind === 'videoinput');
        const microphones = devices.filter((device) => device.kind === 'audioinput');
        const speakers = devices.filter((device) => device.kind === 'audiooutput');
        _callVideoInputCount = cameras.length;
        const currentCamera = _localCallStream?.getVideoTracks?.()[0]?.getSettings?.().deviceId || _preferredCallCameraId;
        const currentMic = _localCallStream?.getAudioTracks?.()[0]?.getSettings?.().deviceId || _preferredCallMicId;
        fillCallDeviceSelect('callCameraSelect', cameras, currentCamera, 'Kamera');
        fillCallDeviceSelect('callMicSelect', microphones, currentMic, 'Mikrofon');
        fillCallDeviceSelect('callSpeakerSelect', speakers, _preferredCallSpeakerId, 'Lautsprecher');
        const speakerSupported = typeof document.getElementById('remoteAudio')?.setSinkId === 'function';
        document.getElementById('callSpeakerRow').style.display = speakerSupported && speakers.length ? 'grid' : 'none';
        updateCallControlState();
    } catch {}
}

function toggleCallDevicePanel(force) {
    if (!_currentCall) return;
    _callDevicePanelOpen = typeof force === 'boolean' ? force : !_callDevicePanelOpen;
    document.getElementById('callDevicePanel').style.display = _callDevicePanelOpen ? 'block' : 'none';
    document.getElementById('deviceSettingsCallBtn')?.classList.toggle('active', _callDevicePanelOpen);
    if (_callDevicePanelOpen) refreshCallDevices();
}

async function selectCallCamera(deviceId) {
    if (!deviceId || !_localCallStream || !_peerConnection) return;
    const oldTrack = _localCallStream.getVideoTracks()[0];
    if (!oldTrack) {
        toast('Schalte zuerst die Kamera ein.', 'err');
        return;
    }
    try {
        let newTrack = oldTrack;
        try { await oldTrack.applyConstraints(cameraVideoConstraints('user', deviceId)); } catch {}
        if (oldTrack.getSettings?.().deviceId !== deviceId) {
            const stream = await navigator.mediaDevices.getUserMedia({ video: cameraVideoConstraints('user', deviceId), audio: false });
            newTrack = stream.getVideoTracks()[0];
            const sender = _peerConnection.getSenders().find((item) => item.track?.kind === 'video');
            if (!newTrack || !sender) throw new Error('Kamera konnte nicht übernommen werden.');
            await sender.replaceTrack(newTrack);
            _localCallStream.removeTrack(oldTrack);
            _localCallStream.addTrack(newTrack);
            oldTrack.stop();
        }
        _preferredCallCameraId = deviceId;
        localStorage.setItem('ehoserCallCameraId', deviceId);
        _callFacingMode = newTrack.getSettings?.().facingMode || 'user';
        const localVideo = document.getElementById('localVideo');
        localVideo.srcObject = _localCallStream;
        await localVideo.play().catch(() => {});
        updateCallControlState();
        await refreshCallDevices();
        setCallStatus('Kamera gewechselt');
    } catch (error) {
        toast(error?.message || 'Kamera konnte nicht gewechselt werden.', 'err');
    }
}

async function selectCallMicrophone(deviceId) {
    if (!deviceId || !_localCallStream || !_peerConnection) return;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: callAudioConstraints(deviceId), video: false });
        const newTrack = stream.getAudioTracks()[0];
        const oldTrack = _localCallStream.getAudioTracks()[0];
        const sender = _peerConnection.getSenders().find((item) => item.track?.kind === 'audio');
        if (!newTrack || !sender) throw new Error('Mikrofon konnte nicht übernommen werden.');
        newTrack.enabled = oldTrack?.enabled ?? true;
        await sender.replaceTrack(newTrack);
        if (oldTrack) {
            _localCallStream.removeTrack(oldTrack);
            oldTrack.stop();
        }
        _localCallStream.addTrack(newTrack);
        _preferredCallMicId = deviceId;
        localStorage.setItem('ehoserCallMicId', deviceId);
        updateCallControlState();
        await refreshCallDevices();
        setCallStatus('Mikrofon gewechselt');
    } catch (error) {
        toast(error?.message || 'Mikrofon konnte nicht gewechselt werden.', 'err');
    }
}

async function selectCallSpeaker(deviceId) {
    if (!deviceId) return;
    try {
        const outputs = [document.getElementById('remoteAudio'), document.getElementById('remoteVideo')];
        await Promise.all(outputs.filter((element) => typeof element?.setSinkId === 'function').map((element) => element.setSinkId(deviceId)));
        _preferredCallSpeakerId = deviceId;
        localStorage.setItem('ehoserCallSpeakerId', deviceId);
        setCallStatus('Lautsprecher gewechselt');
    } catch {
        toast('Dieser Browser kann den Lautsprecher nicht wechseln.', 'err');
    }
}

async function ensureCallRtcConfig() {
    if (_callRtcConfigPromise) return _callRtcConfigPromise;
    _callRtcConfigPromise = (async () => {
        try {
            const data = await api('/chat/calls/config');
            if (Array.isArray(data?.iceServers) && data.iceServers.length) {
                _callRtcConfig = { ...FALLBACK_RTC_CONFIG, iceServers: data.iceServers };
            }
        } catch {
            // The built-in relay remains available when no custom TURN server is configured.
        }
        return _callRtcConfig;
    })();
    return _callRtcConfigPromise;
}

function resumeRemoteCallPlayback() {
    const media = [document.getElementById('remoteAudio'), document.getElementById('remoteVideo')];
    media.forEach((element) => element?.play?.().catch(() => {}));
}

function clearCallRecovery() {
    clearTimeout(_callRecoveryTimer);
    _callRecoveryTimer = null;
    _callRecoveryAttempts = 0;
    _callRecoveryBusy = false;
}

function scheduleCallRecovery() {
    if (!_currentCall?.id || !_peerConnection || _finishingCall || _callRecoveryTimer || _callRecoveryBusy) return;
    // Only the caller starts a new offer, avoiding a collision when both
    // devices notice a short Wi-Fi/mobile-network interruption together.
    if (_currentCall.role !== 'caller') {
        setCallStatus('Verbindung wird wiederhergestellt…');
        return;
    }
    if (_callRecoveryAttempts >= 3) {
        setCallStatus('Verbindung unterbrochen. Warte auf das Netzwerk oder lege auf.');
        return;
    }
    setCallStatus('Verbindung wird wiederhergestellt…');
    _callRecoveryTimer = setTimeout(restartCallIce, 1200);
}

async function restartCallIce() {
    _callRecoveryTimer = null;
    const peer = _peerConnection;
    if (!_currentCall?.id || !peer || _finishingCall || _callRecoveryBusy) return;
    if (peer.signalingState !== 'stable') {
        scheduleCallRecovery();
        return;
    }
    _callRecoveryBusy = true;
    _callRecoveryAttempts += 1;
    let retry = false;
    try {
        peer.restartIce?.();
        const offer = await peer.createOffer({ iceRestart: true });
        if (peer !== _peerConnection || _finishingCall) return;
        await peer.setLocalDescription(offer);
        await postCallSignal('offer', peer.localDescription.toJSON ? peer.localDescription.toJSON() : peer.localDescription);
        setCallStatus('Verbindung wird wiederhergestellt…');
    } catch {
        if (_callRecoveryAttempts >= 3) setCallStatus('Verbindung unterbrochen. Prüfe dein Internet.');
        else retry = true;
    } finally {
        _callRecoveryBusy = false;
        if (retry) scheduleCallRecovery();
    }
}

function createPeerConnection() {
    if (_peerConnection) {
        try { _peerConnection.close(); } catch {}
    }
    _remoteCallStream = new MediaStream();
    _peerConnection = new RTCPeerConnection(_callRtcConfig);
    _peerConnection.onicecandidate = (event) => {
        if (!event.candidate) return;
        const payload = event.candidate.toJSON ? event.candidate.toJSON() : event.candidate;
        if (_currentCall?.id) postCallSignal('ice', payload).catch(() => {});
        else _pendingLocalIce.push(payload);
    };
    _peerConnection.ontrack = (event) => {
        const tracks = event.streams?.[0]?.getTracks?.() || [event.track];
        for (const track of tracks) {
            if (!_remoteCallStream.getTracks().some((current) => current.id === track.id)) _remoteCallStream.addTrack(track);
            if (track.kind === 'video') {
                _currentCall && (_currentCall.remoteVideoEnabled = true);
                track.onmute = updateRemoteVideoState;
                track.onunmute = () => {
                    if (_currentCall) _currentCall.remoteVideoEnabled = true;
                    updateRemoteVideoState();
                };
            }
            if (track.kind === 'audio') {
                track.onunmute = () => {
                    resumeRemoteCallPlayback();
                    if (_peerConnection?.connectionState === 'connected') setCallStatus('Verbunden');
                };
            }
        }
        const remoteVideo = document.getElementById('remoteVideo');
        const remoteAudio = document.getElementById('remoteAudio');
        remoteVideo.muted = true;
        remoteVideo.autoplay = true;
        remoteVideo.srcObject = _remoteCallStream;
        remoteAudio.muted = false;
        remoteAudio.autoplay = true;
        remoteAudio.volume = 1;
        remoteAudio.srcObject = _remoteCallStream;
        if (_preferredCallSpeakerId) {
            remoteAudio.setSinkId?.(_preferredCallSpeakerId).catch(() => {});
            remoteVideo.setSinkId?.(_preferredCallSpeakerId).catch(() => {});
        }
        resumeRemoteCallPlayback();
        updateRemoteVideoState();
    };
    _peerConnection.onconnectionstatechange = () => {
        if (!_peerConnection || _finishingCall) return;
        if (_peerConnection.connectionState === 'connected') {
            clearCallRecovery();
            setCallStatus('Verbunden');
            startCallTimer();
        } else if (_peerConnection.connectionState === 'failed') {
            scheduleCallRecovery();
        } else if (_peerConnection.connectionState === 'disconnected') {
            scheduleCallRecovery();
        }
    };
    _peerConnection.oniceconnectionstatechange = () => {
        if (!_peerConnection || _finishingCall) return;
        if (['connected', 'completed'].includes(_peerConnection.iceConnectionState)) clearCallRecovery();
        else if (['disconnected', 'failed'].includes(_peerConnection.iceConnectionState)) scheduleCallRecovery();
    };
    return _peerConnection;
}

async function flushLocalIce() {
    if (!_currentCall?.id || !_pendingLocalIce.length) return;
    const candidates = _pendingLocalIce.splice(0);
    for (const candidate of candidates) await postCallSignal('ice', candidate).catch(() => {});
}

async function flushRemoteIce() {
    if (!_peerConnection?.remoteDescription || !_queuedIceCandidates.length) return;
    const candidates = _queuedIceCandidates.splice(0);
    for (const candidate of candidates) {
        try { await _peerConnection.addIceCandidate(candidate); } catch {}
    }
}

async function postCallSignal(kind, payload) {
    if (!_currentCall?.id) return;
    return api('/chat/calls/' + _currentCall.id + '/signals', 'POST', { kind, payload });
}

async function startGoogleMeetCall() {
    if (_googleMeetBusy) return;
    if (!_activeGroupId || !activeCallPeer() || _activeMembers.length !== 2) {
        toast('Google-Meet-Anrufe sind nur in privaten Chats mit genau 2 Mitgliedern verfügbar.', 'err');
        return;
    }
    if (!window.google?.accounts?.oauth2?.initTokenClient) {
        toast('Google-Anmeldung ist noch nicht geladen. Bitte Seite neu laden und erneut versuchen.', 'err');
        return;
    }

    _googleMeetBusy = true;
    // Open a tab during the click gesture so the browser is less likely to
    // block navigation after the OAuth/API requests finish.
    const meetWindow = window.open('about:blank', '_blank');
    if (meetWindow) {
        try { meetWindow.opener = null; } catch {}
        try { meetWindow.document.title = 'Ehoser – Google Meet wird vorbereitet'; } catch {}
    }

    try {
        const clientId = await getChatGoogleClientId();
        if (!clientId) throw new Error('Die Google OAuth Client-ID fehlt in der Ehoser-Konfiguration.');

        const accessToken = await new Promise((resolve, reject) => {
            let settled = false;
            const finish = (fn, value) => {
                if (settled) return;
                settled = true;
                fn(value);
            };
            const tokenClient = window.google.accounts.oauth2.initTokenClient({
                client_id: clientId,
                scope: 'https://www.googleapis.com/auth/meetings.space.created',
                callback: (response) => {
                    if (response?.error || !response?.access_token) {
                        finish(reject, new Error('Google Meet wurde nicht autorisiert. Bitte erlaube den angefragten Zugriff.'));
                        return;
                    }
                    finish(resolve, response.access_token);
                },
                error_callback: () => finish(reject, new Error('Das Google-Anmeldefenster konnte nicht geöffnet werden. Bitte Pop-ups für Ehoser erlauben.'))
            });
            tokenClient.requestAccessToken();
        });

        const response = await fetch('https://meet.googleapis.com/v2/spaces', {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + accessToken,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({})
        });
        const meeting = await response.json().catch(() => ({}));
        if (!response.ok) {
            const detail = meeting?.error?.message;
            if (response.status === 403) {
                throw new Error('Google Meet hat den Zugriff abgelehnt. Prüfe, ob die Meet API aktiviert und der OAuth-Zugriff eingerichtet ist.' + (detail ? ' ' + detail : ''));
            }
            throw new Error(detail || ('Google Meet konnte keinen Anruf erstellen (HTTP ' + response.status + ').'));
        }
        const meetingUri = String(meeting?.meetingUri || '');
        if (!/^https:\/\/meet\.google\.com\//i.test(meetingUri)) {
            throw new Error('Google Meet hat keinen gültigen Besprechungslink zurückgegeben.');
        }

        const groupId = _activeGroupId;
        const inviteText = '📹 Google-Meet-Anruf von ' + (_me?.username || 'Ehoser-Nutzer') + ': ' + meetingUri;
        const plainContent = JSON.stringify({ t: 'txt', v: inviteText });
        const storedContent = await encryptChatContent(groupId, plainContent);
        const saved = await api('/chat/messages', 'POST', { groupId, content: storedContent });
        const message = {
            id: saved.id,
            sender: _me.username,
            created_at: saved.created_at || new Date().toISOString(),
            content: storedContent
        };
        appendMessage(message, plainContent);
        persistMessages(groupId, [message]);
        _lastMsgId[groupId] = saved.id || _lastMsgId[groupId] || 0;
        const area = document.getElementById('messagesArea');
        if (area) area.scrollTop = area.scrollHeight;

        if (meetWindow && !meetWindow.closed) {
            meetWindow.location.href = meetingUri;
        } else {
            toast('Google-Meet-Link wurde in den Chat gesendet. Öffne die Nachricht, um beizutreten.', 'ok');
        }
    } catch (error) {
        if (meetWindow && !meetWindow.closed) {
            try { meetWindow.close(); } catch {}
        }
        toast(error?.message || 'Google-Meet-Anruf konnte nicht gestartet werden.', 'err');
    } finally {
        _googleMeetBusy = false;
    }
}

async function startCall(mediaType = 'audio') {
    if (_currentCall || _incomingCall) return;
    if (mediaType === 'video') {
        await startGoogleMeetCall();
        return;
    }
    const peerName = activeCallPeer();
    if (!_activeGroupId || !peerName || _activeMembers.length !== 2) {
        toast('Anrufe gehen nur in Chats mit genau 2 Mitgliedern.', 'err');
        return;
    }
    _callFacingMode = 'user';
    _currentCall = { id: null, role: 'caller', peerName, mediaType, remoteVideoEnabled: mediaType === 'video' };
    updateCallButtons();
    openCallUi(peerName, mediaType === 'video' ? 'Kamera und Mikrofon werden gestartet…' : 'Mikrofon wird gestartet…', mediaType === 'video');
    try {
        await ensureCallRtcConfig();
        _localCallStream = await getCallMedia(mediaType === 'video');
        document.getElementById('localVideo').srcObject = _localCallStream;
        refreshCallDevices();
        const peer = createPeerConnection();
        _localCallStream.getTracks().forEach((track) => peer.addTrack(track, _localCallStream));
        updateCallControlState();
        const offer = await peer.createOffer();
        await peer.setLocalDescription(offer);
        const created = await api('/chat/calls', 'POST', {
            groupId: _activeGroupId,
            callee: peerName,
            mediaType,
            offer: peer.localDescription.toJSON ? peer.localDescription.toJSON() : peer.localDescription
        });
        _currentCall = { ...created.call, role: 'caller', peerName, mediaType, remoteVideoEnabled: mediaType === 'video' };
        _lastCallSignalId = 0;
        _finishingCall = false;
        setCallStatus('Es klingelt bei ' + peerName + ' …');
        await flushLocalIce();
        updateCallButtons();
    } catch (error) {
        const message = error?.name === 'NotAllowedError'
            ? 'Mikrofon oder Kamera wurde nicht erlaubt.'
            : (error?.message || 'Anruf konnte nicht gestartet werden.');
        toast(message, 'err');
        await endCallLocally(message);
    }
}

function showIncomingCall(call) {
    _incomingCall = call;
    const caller = call.caller || 'Unbekannt';
    document.getElementById('incomingCallName').textContent = caller;
    replaceAvatarElement(document.getElementById('incomingCallAvatar'), renderPersonAvatar(caller, 'incoming-avatar'));
    document.getElementById('incomingCallKind').textContent = call.media_type === 'video' ? 'Eingehender Videoanruf' : 'Eingehender Audioanruf';
    document.getElementById('incomingCallOverlay').style.display = 'flex';
    if (_notifiedIncomingCallId !== call.id) {
        _notifiedIncomingCallId = call.id;
        notifyChat('Eingehender ' + (call.media_type === 'video' ? 'Videoanruf' : 'Anruf'), caller + ' ruft dich an', 'chat-call-' + call.id);
    }
    startRingtone();
    updateCallButtons();
}

function startRingtone() {
    if (_ringTimer) return;
    const pulse = () => {
        try { navigator.vibrate?.([100, 80, 100, 90, 130]); } catch {}
        playZuDuDumDum(.09);
    };
    pulse();
    _ringTimer = setInterval(pulse, 1600);
}

function stopRingtone() {
    clearInterval(_ringTimer);
    _ringTimer = null;
    // Closing the context immediately silences notes that are already playing.
    // A later incoming call creates a fresh context in playZuDuDumDum().
    const context = _ringAudioContext;
    _ringAudioContext = null;
    if (context && context.state !== 'closed') context.close().catch(() => {});
    try { navigator.vibrate?.(0); } catch {}
}

async function rejectIncomingCall() {
    const call = _incomingCall;
    if (!call) return;
    stopRingtone();
    document.getElementById('incomingCallOverlay').style.display = 'none';
    _incomingCall = null;
    updateCallButtons();
    try { await api('/chat/calls/' + call.id + '/reject', 'POST'); } catch {}
}

async function acceptIncomingCall() {
    const call = _incomingCall;
    if (!call || _currentCall) return;
    stopRingtone();
    document.getElementById('incomingCallOverlay').style.display = 'none';
    _incomingCall = null;
    const withVideo = call.media_type === 'video';
    _callFacingMode = 'user';
    openCallUi(call.caller, withVideo ? 'Kamera und Mikrofon werden gestartet…' : 'Mikrofon wird gestartet…', withVideo);
    try {
        await ensureCallRtcConfig();
        _localCallStream = await getCallMedia(withVideo);
        document.getElementById('localVideo').srcObject = _localCallStream;
        refreshCallDevices();
        _currentCall = { ...call, role: 'callee', peerName: call.caller, mediaType: call.media_type, remoteVideoEnabled: withVideo };
        _lastCallSignalId = 0;
        _finishingCall = false;
        const peer = createPeerConnection();
        _localCallStream.getTracks().forEach((track) => peer.addTrack(track, _localCallStream));
        updateCallControlState();
        await peer.setRemoteDescription(parseRtcValue(call.offer));
        await flushRemoteIce();
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        await api('/chat/calls/' + call.id + '/answer', 'POST', {
            answer: peer.localDescription.toJSON ? peer.localDescription.toJSON() : peer.localDescription
        });
        await flushLocalIce();
        setCallStatus('Verbindung wird aufgebaut…');
        updateCallButtons();
    } catch (error) {
        try { await api('/chat/calls/' + call.id + '/reject', 'POST'); } catch {}
        const message = error?.name === 'NotAllowedError'
            ? 'Mikrofon oder Kamera wurde nicht erlaubt.'
            : (error?.message || 'Anruf konnte nicht angenommen werden.');
        toast(message, 'err');
        await endCallLocally(message);
    }
}

async function pollCalls() {
    if (!_chatStarted || _callPollBusy) return;
    _callPollBusy = true;
    try {
        if (_currentCall?.id) {
            await pollCurrentCall();
            return;
        }
        if (_currentCall) return;
        const { call } = await api('/chat/calls/pending');
        if (call) {
            if (!_incomingCall || _incomingCall.id !== call.id) showIncomingCall(call);
        } else if (_incomingCall) {
            stopRingtone();
            document.getElementById('incomingCallOverlay').style.display = 'none';
            _incomingCall = null;
            updateCallButtons();
        }
    } catch {
        // Call polling is non-fatal; chat continues to work.
    } finally {
        _callPollBusy = false;
    }
}

async function pollCurrentCall() {
    if (!_currentCall?.id || _finishingCall) return;
    const data = await api('/chat/calls/' + _currentCall.id + '?after=' + _lastCallSignalId);
    const call = data.call;
    if (!call) return;
    if (['rejected', 'missed', 'ended'].includes(call.status)) {
        const labels = { rejected: 'Anruf wurde abgelehnt.', missed: 'Nicht erreichbar.', ended: 'Anruf beendet.' };
        await endCallLocally(labels[call.status]);
        return;
    }
    if (_currentCall.role === 'caller' && call.status === 'accepted' && !_peerConnection?.remoteDescription) {
        const answer = parseRtcValue(call.answer);
        if (answer) {
            await _peerConnection.setRemoteDescription(answer);
            await flushRemoteIce();
            setCallStatus('Verbindung wird aufgebaut…');
        }
    }
    for (const signal of data.signals || []) {
        _lastCallSignalId = Math.max(_lastCallSignalId, Number(signal.id) || 0);
        if (signal.sender === _me?.username) continue;
        await handleCallSignal(signal);
    }
}

async function handleCallSignal(signal) {
    if (!_peerConnection || _finishingCall) return;
    const payload = parseRtcValue(signal.payload);
    if (signal.kind === 'ice') {
        if (!_peerConnection.remoteDescription) _queuedIceCandidates.push(payload);
        else {
            try { await _peerConnection.addIceCandidate(payload); } catch {}
        }
        return;
    }
    if (signal.kind === 'offer' && payload) {
        await _peerConnection.setRemoteDescription(payload);
        await flushRemoteIce();
        const answer = await _peerConnection.createAnswer();
        await _peerConnection.setLocalDescription(answer);
        await postCallSignal('answer', _peerConnection.localDescription.toJSON ? _peerConnection.localDescription.toJSON() : _peerConnection.localDescription);
        return;
    }
    if (signal.kind === 'answer' && payload && _peerConnection.signalingState === 'have-local-offer') {
        await _peerConnection.setRemoteDescription(payload);
        await flushRemoteIce();
        return;
    }
    if (signal.kind === 'media') {
        if (_currentCall) _currentCall.remoteVideoEnabled = Boolean(payload?.video);
        updateRemoteVideoState();
    }
}

function toggleCallMute() {
    const track = _localCallStream?.getAudioTracks?.()[0];
    if (!track) return;
    track.enabled = !track.enabled;
    updateCallControlState();
}

async function toggleCallVideo() {
    if (!_currentCall || !_peerConnection) return;
    let track = _localCallStream?.getVideoTracks?.()[0];
    try {
        if (!track) {
            let cameraStream;
            try {
                cameraStream = await navigator.mediaDevices.getUserMedia({ video: cameraVideoConstraints(_callFacingMode, _preferredCallCameraId), audio: false });
            } catch (error) {
                if (!['NotFoundError', 'OverconstrainedError'].includes(error?.name) || !_preferredCallCameraId) throw error;
                _preferredCallCameraId = '';
                localStorage.removeItem('ehoserCallCameraId');
                cameraStream = await navigator.mediaDevices.getUserMedia({ video: cameraVideoConstraints(_callFacingMode), audio: false });
            }
            track = cameraStream.getVideoTracks()[0];
            _localCallStream.addTrack(track);
            _peerConnection.addTrack(track, _localCallStream);
            document.getElementById('localVideo').srcObject = _localCallStream;
            const offer = await _peerConnection.createOffer();
            await _peerConnection.setLocalDescription(offer);
            await postCallSignal('offer', _peerConnection.localDescription.toJSON ? _peerConnection.localDescription.toJSON() : _peerConnection.localDescription);
        } else {
            track.enabled = !track.enabled;
        }
        await postCallSignal('media', { video: Boolean(track.enabled) });
        updateCallControlState();
        refreshCallDevices();
    } catch (error) {
        toast(error?.name === 'NotAllowedError' ? 'Kamera wurde nicht erlaubt.' : 'Kamera konnte nicht gestartet werden.', 'err');
    }
}

async function switchCallCamera() {
    const oldTrack = _localCallStream?.getVideoTracks?.()[0];
    if (!oldTrack?.enabled || !_peerConnection || _cameraSwitchBusy) return;
    _cameraSwitchBusy = true;
    updateCallControlState();
    const nextFacingMode = _callFacingMode === 'user' ? 'environment' : 'user';
    let replacement = null;
    let installed = false;
    try {
        replacement = await acquireOtherCamera(oldTrack, nextFacingMode);
        if (replacement.track !== oldTrack) {
            const sender = _peerConnection.getSenders().find((item) => item.track?.kind === 'video');
            if (!sender) throw new Error('Videoverbindung ist noch nicht bereit.');
            await sender.replaceTrack(replacement.track);
            _localCallStream.removeTrack(oldTrack);
            _localCallStream.addTrack(replacement.track);
            oldTrack.stop();
            installed = true;
        }
        _callFacingMode = nextFacingMode;
        _preferredCallCameraId = replacement.track.getSettings?.().deviceId || _preferredCallCameraId;
        if (_preferredCallCameraId) localStorage.setItem('ehoserCallCameraId', _preferredCallCameraId);
        const localVideo = document.getElementById('localVideo');
        localVideo.srcObject = _localCallStream;
        await localVideo.play().catch(() => {});
        postCallSignal('media', { video: true }).catch(() => {});
        refreshCallDevices();
        setCallStatus(nextFacingMode === 'environment' ? 'Rückkamera aktiv' : 'Vorderkamera aktiv');
    } catch (error) {
        if (!installed && replacement?.track && replacement.track !== oldTrack) replacement.track.stop();
        toast(error?.message || 'Kamera konnte nicht gewechselt werden.', 'err');
    } finally {
        _cameraSwitchBusy = false;
        updateCallControlState();
    }
}

async function hangUpCall(message = 'Anruf beendet.') {
    const callId = _currentCall?.id;
    if (callId && !_finishingCall) {
        try { await api('/chat/calls/' + callId + '/end', 'POST'); } catch {}
    }
    await endCallLocally(message);
}

async function endCallLocally(message = 'Anruf beendet.') {
    if (_finishingCall) return;
    _finishingCall = true;
    stopRingtone();
    clearCallRecovery();
    clearInterval(_callTimerTick);
    _callTimerTick = null;
    _callStartedAt = null;
    if (_localCallStream) _localCallStream.getTracks().forEach((track) => track.stop());
    if (_remoteCallStream) _remoteCallStream.getTracks().forEach((track) => track.stop());
    try { _peerConnection?.close(); } catch {}
    _peerConnection = null;
    _localCallStream = null;
    _remoteCallStream = null;
    _queuedIceCandidates = [];
    _pendingLocalIce = [];
    _lastCallSignalId = 0;
    _callFacingMode = 'user';
    _cameraSwitchBusy = false;
    _callDevicePanelOpen = false;
    document.getElementById('callDevicePanel').style.display = 'none';
    document.getElementById('deviceSettingsCallBtn')?.classList.remove('active');
    document.getElementById('localVideo').srcObject = null;
    document.getElementById('remoteVideo').srcObject = null;
    document.getElementById('remoteAudio').srcObject = null;
    document.getElementById('callOverlay').classList.remove('video-active');
    setCallStatus(message);
    await new Promise((resolve) => setTimeout(resolve, 900));
    document.getElementById('callOverlay').style.display = 'none';
    _currentCall = null;
    _finishingCall = false;
    updateCallControlState();
    updateCallButtons();
}

// Some mobile browsers defer unmuted playback even after a call was accepted.
// Any tap inside the active-call UI retries playback without changing the call.
document.getElementById('callOverlay')?.addEventListener('click', () => {
    if (_currentCall) resumeRemoteCallPlayback();
});

document.addEventListener('keydown', (event) => {
    if (!_currentCall || document.getElementById('callOverlay')?.style.display === 'none') return;
    const target = event.target;
    if (target?.matches?.('input, textarea, select') || target?.isContentEditable) return;
    if (event.key === 'Escape' && _callDevicePanelOpen) {
        event.preventDefault();
        toggleCallDevicePanel(false);
    } else if (event.key.toLowerCase() === 'm') {
        event.preventDefault();
        toggleCallMute();
    } else if (event.key.toLowerCase() === 'v') {
        event.preventDefault();
        toggleCallVideo();
    } else if (event.key.toLowerCase() === 'c' && _callVideoInputCount > 1) {
        event.preventDefault();
        switchCallCamera();
    }
});

navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (_currentCall) refreshCallDevices();
});

window.addEventListener('online', () => {
    if (_currentCall) scheduleCallRecovery();
});

async function fetchProBadges(usernames) {
    const unique = [...new Set((usernames || []).filter(Boolean))].filter((u) => !_proBadgeCache[u]);
    if (!unique.length) return;
    try {
        const data = await api('/users/pro-badges?usernames=' + encodeURIComponent(unique.join(',')));
        const users = data?.users || {};
        Object.keys(users).forEach((username) => {
            _proBadgeCache[username] = users[username];
        });
    } catch {
        // non-fatal
    }
}

async function sendProSticker() {
    toggleAttachMenu();
    if (!_meProfile?.isPro) {
        toast('Nur mit PRO verfügbar.', 'err');
        return;
    }
    await sendMediaMessage({ t: 'pro_sticker', label: 'ehoser PRO Sticker' });
}

// ─── Chat settings ───────────────────────────────────────────────────────────
function setGoogleDriveBackupStatus(message, error = false) {
    const status = document.getElementById('settingsGoogleDriveStatus');
    if (!status) return;
    status.textContent = message;
    status.style.color = error ? '#ff9aa2' : '#9ecfc1';
}

function renderGoogleDriveBackupSettings() {
    const section = document.getElementById('settingsGoogleDriveSection');
    if (!section) return;
    // Drive can be connected to any signed-in ehoser account. It does not have to be the same Google account used for login.
    const signedIn = Boolean(_token && _me?.username);
    section.hidden = !signedIn;
    if (!signedIn) return;
    const mode = document.getElementById('settingsGoogleStorageMode');
    if (mode) mode.value = _meProfile?.settings?.googleDriveStorageMode === 'google_one' ? 'google_one' : 'free';
    const connect = document.getElementById('settingsGoogleDriveConnect');
    const files = document.getElementById('settingsGoogleDriveFiles');
    if (connect) connect.textContent = _googleDriveAccessToken ? 'Google Drive verbunden' : 'Google Drive verbinden';
    if (files) files.disabled = !_googleDriveAccessToken;
    setGoogleDriveBackupStatus(_googleDriveAccessToken
        ? 'Google Drive ist für diese Sitzung verbunden. Du kannst Dateien auswählen.'
        : 'Google Drive noch nicht verbunden. Google fragt dich vor dem ersten Upload nach deiner Zustimmung.');
}

async function waitForGoogleDriveAuthorization() {
    const until = Date.now() + 5000;
    while (!window.google?.accounts?.oauth2 && Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 120));
    }
    if (!window.google?.accounts?.oauth2) throw new Error('Google Drive konnte nicht geladen werden. Bitte prüfe deine Internetverbindung.');
}

async function requestGoogleDriveAccessToken() {
    const clientId = await getChatGoogleDriveClientId();
    if (!clientId) throw new Error('Google-Backups sind noch nicht eingerichtet.');
    await waitForGoogleDriveAuthorization();
    return new Promise((resolve, reject) => {
        let finished = false;
        const complete = (callback) => (value) => {
            if (finished) return;
            finished = true;
            callback(value);
        };
        try {
            const client = window.google.accounts.oauth2.initTokenClient({
                client_id: clientId,
                scope: GOOGLE_DRIVE_SCOPE,
                callback: complete((response) => {
                    if (response?.error || !response?.access_token) {
                        reject(new Error(response?.error_description || 'Google Drive wurde nicht freigegeben.'));
                        return;
                    }
                    resolve(response.access_token);
                })
            });
            client.requestAccessToken({ prompt: 'consent' });
        } catch (error) {
            reject(error);
        }
    });
}

async function googleDriveRequest(url, token, options = {}) {
    const headers = new Headers(options.headers || {});
    headers.set('Authorization', 'Bearer ' + token);
    const response = await fetch(url, { ...options, headers });
    if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const message = data?.error?.message || data?.error?.errors?.[0]?.message || response.statusText || 'Google Drive Fehler';
        throw new Error(message);
    }
    return response;
}

async function ensureGoogleDriveBackupFolder() {
    if (_googleDriveFolderId) return _googleDriveFolderId;
    const query = encodeURIComponent("mimeType='application/vnd.google-apps.folder' and name='ehoser Dateien' and trashed=false");
    const listed = await googleDriveRequest('https://www.googleapis.com/drive/v3/files?q=' + query + '&spaces=drive&pageSize=1&fields=files(id,name)', _googleDriveAccessToken);
    const existing = (await listed.json()).files?.[0];
    if (existing?.id) {
        _googleDriveFolderId = existing.id;
        return _googleDriveFolderId;
    }
    const created = await googleDriveRequest('https://www.googleapis.com/drive/v3/files?fields=id,name', _googleDriveAccessToken, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'ehoser Dateien', mimeType: 'application/vnd.google-apps.folder' })
    });
    const folder = await created.json();
    if (!folder?.id) throw new Error('Backup-Ordner konnte nicht erstellt werden.');
    _googleDriveFolderId = folder.id;
    return _googleDriveFolderId;
}

async function uploadFileToGoogleDrive(file, folderId, onProgress) {
    const total = Number(file?.size || 0);
    if (!total) throw new Error('Leere Dateien können nicht hochgeladen werden.');

    const safeName = String(file.name || 'ehoser-Datei').slice(0, 180);
    const mimeType = String(file.type || 'application/octet-stream');
    const metadata = { name: safeName, parents: [folderId] };

    // A resumable upload keeps memory use low and also works for files that are
    // much larger than a normal chat attachment.
    const start = await googleDriveRequest(
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,size,mimeType,webViewLink,webContentLink',
        _googleDriveAccessToken,
        {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json; charset=UTF-8',
                'X-Upload-Content-Type': mimeType,
                'X-Upload-Content-Length': String(total)
            },
            body: JSON.stringify(metadata)
        }
    );
    const uploadUrl = start.headers.get('location');
    if (!uploadUrl) throw new Error('Google Drive hat keine Upload-Adresse zurückgegeben.');

    const chunkSize = 8 * 1024 * 1024;
    let offset = 0;
    while (offset < total) {
        const chunk = file.slice(offset, Math.min(offset + chunkSize, total));
        const end = offset + chunk.size - 1;
        const response = await fetch(uploadUrl, {
            method: 'PUT',
            headers: {
                Authorization: 'Bearer ' + _googleDriveAccessToken,
                'Content-Type': mimeType,
                'Content-Range': 'bytes ' + offset + '-' + end + '/' + total
            },
            body: chunk
        });

        if (response.status === 308) {
            offset += chunk.size;
            if (onProgress) onProgress(offset, total);
            continue;
        }
        if (!response.ok) {
            const data = await response.json().catch(() => ({}));
            throw new Error(data?.error?.message || response.statusText || 'Google-Drive-Upload fehlgeschlagen.');
        }

        if (onProgress) onProgress(total, total);
        return response.json();
    }
    throw new Error('Google-Drive-Upload wurde nicht abgeschlossen.');
}


// Chat attachments use the owner's Drive directly. The chat stores an unlisted
// direct-download URL only, never an OAuth token or a Google Drive page URL.
async function uploadChatAttachmentToGoogleDrive(file, onLabel) {
    if (!_token || !_me?.username) throw new Error('Bitte melde dich zuerst an.');
    const overlay = document.getElementById('uploadOverlay');
    if (onLabel) document.getElementById('uploadLabel').textContent = onLabel;
    if (overlay) overlay.style.display = 'flex';

    try {
        if (!_googleDriveAccessToken) {
            _googleDriveAccessToken = await requestGoogleDriveAccessToken();
            _googleDriveFolderId = '';
        }
        const folderId = await ensureGoogleDriveBackupFolder();
        const uploaded = await uploadFileToGoogleDrive(file, folderId, (done, total) => {
            const percent = total ? Math.round((done / total) * 100) : 0;
            const label = document.getElementById('uploadLabel');
            if (label) label.textContent = 'Wird in Google Drive hochgeladen… ' + percent + '%';
        });
        if (!uploaded?.id) throw new Error('Google Drive hat keine Datei-ID zurückgegeben.');

        // The user explicitly selected this attachment for the chat. Anyone
        // possessing the unlisted direct URL can download this one file.
        await googleDriveRequest(
            'https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(uploaded.id) + '/permissions',
            _googleDriveAccessToken,
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ type: 'anyone', role: 'reader', allowFileDiscovery: false })
            }
        );

        return {
            // Keep the original Drive URL for an explicit download. Image and
            // video messages use the same-origin preview route below.
            url: 'https://drive.google.com/uc?export=download&confirm=t&id=' + encodeURIComponent(uploaded.id),
            driveId: String(uploaded.id),
            name: uploaded.name || file.name || 'ehoser-Datei',
            size: Number(uploaded.size || file.size || 0),
            mime: uploaded.mimeType || file.type || 'application/octet-stream'
        };
    } finally {
        if (overlay) overlay.style.display = 'none';
    }
}

async function connectGoogleDriveBackup() {
    if (!_token || !_me?.username) {
        toast('Bitte melde dich zuerst an.', 'err');
        return;
    }
    const connect = document.getElementById('settingsGoogleDriveConnect');
    if (connect) connect.disabled = true;
    setGoogleDriveBackupStatus('Google-Zustimmung wird geöffnet…');
    try {
        _googleDriveAccessToken = await requestGoogleDriveAccessToken();
        _googleDriveFolderId = '';
        await ensureGoogleDriveBackupFolder();
        renderGoogleDriveBackupSettings();
        toast('Google Drive ist verbunden.', 'ok');
    } catch (error) {
        _googleDriveAccessToken = '';
        _googleDriveFolderId = '';
        setGoogleDriveBackupStatus(error?.message || 'Google Drive konnte nicht verbunden werden.', true);
    } finally {
        if (connect) connect.disabled = false;
    }
}

function openGoogleDriveBackupPicker() {
    if (!_googleDriveAccessToken) {
        toast('Richte zuerst Google Drive ein.', 'err');
        return;
    }
    document.getElementById('settingsGoogleDriveFilesInput')?.click();
}

async function uploadGoogleDriveBackups() {
    const input = document.getElementById('settingsGoogleDriveFilesInput');
    const files = [...(input?.files || [])];
    if (!files.length || !_googleDriveAccessToken) return;
    try {
        const folderId = await ensureGoogleDriveBackupFolder();
        let completed = 0;
        for (const file of files) {
            completed += 1;
            setGoogleDriveBackupStatus('Lädt ' + completed + ' von ' + files.length + ' hoch: ' + file.name);
            await uploadFileToGoogleDrive(file, folderId, (uploaded, total) => {
                const percent = total ? Math.min(100, Math.round((uploaded / total) * 100)) : 0;
                setGoogleDriveBackupStatus('Lädt ' + completed + ' von ' + files.length + ' hoch: ' + file.name + ' (' + percent + '%)');
            });
        }
        setGoogleDriveBackupStatus('✓ ' + files.length + ' Datei' + (files.length === 1 ? '' : 'en') + ' in „ehoser Dateien“ hochgeladen.');
        toast('Backup abgeschlossen.', 'ok');
    } catch (error) {
        if (/401|invalid credentials|unauthenticated/i.test(String(error?.message || ''))) {
            _googleDriveAccessToken = '';
            _googleDriveFolderId = '';
            renderGoogleDriveBackupSettings();
        }
        setGoogleDriveBackupStatus(error?.message || 'Upload zu Google Drive fehlgeschlagen.', true);
    } finally {
        if (input) input.value = '';
    }
}

async function openChatSettings() {
    const settings = _meProfile?.settings || {};
    const username = _me?.username || 'Nutzer';
    document.getElementById('settingsUsername').textContent = username;
    document.getElementById('settingsEmail').textContent = 'Kontodaten werden geladen…';
    document.getElementById('settingsAvatarUrl').value = settings.avatarUrl || '';
    document.getElementById('settingsAvatarHint').textContent = 'JPG, PNG, GIF oder WebP · maximal 8 MB';
    refreshChatAvatarPreview();
    document.getElementById('settingsPlan').textContent = _meProfile?.isPremium ? 'Premium' : (_meProfile?.isPro ? 'PRO' : 'Gratis');
    document.getElementById('settingsLanguage').value = chatLanguage();
    document.getElementById('settingsEnterToSend').checked = settings.chatEnterToSend !== false;
    document.getElementById('settingsCompactMode').checked = Boolean(settings.chatCompactMode);
    document.getElementById('settingsShowPreviews').checked = settings.chatShowPreviews !== false;
    renderGoogleDriveBackupSettings();
    const isEhoserOwner = String(username).toLowerCase() === 'meisterlool_707';
    const presenceSection = document.getElementById('settingsPresenceOverrideSection');
    if (presenceSection) presenceSection.hidden = !isEhoserOwner;
    if (isEhoserOwner) document.getElementById('settingsPresenceOverride').value = settings.presenceOverride || 'automatic';
    const permission = IS_EHOSER_ANDROID_APP
        ? (hasChatNotificationPermission() ? 'granted' : 'denied')
        : window.Notification?.permission;
    document.getElementById('settingsNotificationState').textContent = permission === 'granted'
        ? 'Aktiv für Nachrichten und Anrufe'
        : permission === 'denied'
            ? (IS_EHOSER_ANDROID_APP ? 'In Android blockiert' : 'Im Browser blockiert')
            : 'Noch nicht erlaubt';
    const code = document.getElementById('settingsLoginCode');
    code.textContent = '••••••';
    code.dataset.revealed = 'false';
    document.getElementById('settingsRevealCode').textContent = 'Anzeigen';
    document.getElementById('settingsSaveStatus').textContent = '';
    _chatSettingsLoginCode = null;
    // A stale request from a previously closed settings dialog must never
    // prevent the freshly opened presence list from updating.
    _settingsOnlineRequestId += 1;
    _settingsOnlineRefreshBusy = false;
    openModal('chatSettingsModal');
    loadSettingsOnlineList();
    startSettingsOnlineRefresh();

    const [accountResult, codeResult, mailboxResult] = await Promise.allSettled([
        api('/me'),
        api('/me/login-code'),
        api('/mailbox')
    ]);
    if (accountResult.status === 'fulfilled') {
        const account = accountResult.value;
        _meProfile = account.profile || _meProfile;
        document.getElementById('settingsAvatarUrl').value = _meProfile?.settings?.avatarUrl || document.getElementById('settingsAvatarUrl').value;
        refreshChatAvatarPreview();
        document.getElementById('settingsPlan').textContent = _meProfile?.isPremium ? 'Premium' : (_meProfile?.isPro ? 'PRO' : 'Gratis');
        renderGoogleDriveBackupSettings();
    } else {
        document.getElementById('settingsEmail').textContent = 'Kontodaten konnten nicht geladen werden';
    }
    if (mailboxResult.status === 'fulfilled') {
        const mailboxData = mailboxResult.value;
        _mailbox = mailboxData.mailbox || _mailbox;
        _mailboxMessages = Array.isArray(mailboxData.messages) ? mailboxData.messages : _mailboxMessages;
        setMailboxUnreadBadge(mailboxData.unreadCount || 0);
        document.getElementById('settingsEmail').textContent = _mailbox?.configured
            ? _mailbox.address
            : 'Noch kein @ehoser.de-Postfach angelegt';
    } else if (accountResult.status === 'fulfilled') {
        document.getElementById('settingsEmail').textContent = 'Postfach konnte nicht geladen werden';
    }
    if (codeResult.status === 'fulfilled') {
        _chatSettingsLoginCode = codeResult.value.loginCode || null;
    }
}

function startSettingsOnlineRefresh() {
    clearInterval(_settingsOnlineRefreshTimer);
    _settingsOnlineRefreshTimer = setInterval(() => {
        const modal = document.getElementById('chatSettingsModal');
        if (!modal || modal.style.display === 'none') {
            clearInterval(_settingsOnlineRefreshTimer);
            _settingsOnlineRefreshTimer = null;
            return;
        }
        loadSettingsOnlineList(true);
    }, PRESENCE_REFRESH_INTERVAL_MS);
}

async function loadSettingsOnlineList(silent = false) {
    const list = document.getElementById('settingsOnlineList');
    const count = document.getElementById('settingsOnlineCount');
    if (!list || !count || _settingsOnlineRefreshBusy) return;
    const requestId = ++_settingsOnlineRequestId;
    _settingsOnlineRefreshBusy = true;
    if (!silent) {
        count.textContent = 'Kontakte werden geladen…';
        list.innerHTML = '<li class="settings-online-loading">Online-Liste wird geladen…</li>';
    }
    try {
        // A slow heartbeat must never hold this settings panel on “Lädt…”.
        // It updates separately while the contact request starts immediately.
        void sendChatHeartbeat(true);
        const data = await apiWithTimeout('/chat/contacts', 8_000);
        if (requestId !== _settingsOnlineRequestId) return;
        const contacts = Array.isArray(data.contacts) ? data.contacts : [];
        const ownUsername = String(_me?.username || '').trim();
        const ownKey = ownUsername.toLowerCase();
        // /chat/contacts intentionally only contains *other* accounts so it
        // can be used for opening private chats. The status view is different:
        // it must also show the currently signed-in account. Otherwise the UI
        // can say "0 online" while the chat itself correctly says "online".
        const ownPresence = ownUsername ? {
            username: ownUsername,
            last_seen: new Date().toISOString(),
            presence_override: _meProfile?.settings?.presenceOverride || 'automatic',
            display_name: _meProfile?.settings?.displayName || '',
            avatar_url: _meProfile?.settings?.avatarUrl || ''
        } : null;
        const users = [
            ...(ownPresence ? [ownPresence] : []),
            ...contacts.filter((user) => String(user?.username || '').trim().toLowerCase() !== ownKey)
        ];
        rememberChatProfiles(users);
        const onlineCount = users.filter((user) => isUserOnline(user?.last_seen, user?.presence_override)).length;
        const contactCount = Math.max(0, users.length - (ownPresence ? 1 : 0));
        count.textContent = `${onlineCount} online · ${contactCount} Kontakte`;
        if (!users.length) {
            list.innerHTML = '<li class="settings-online-empty">Noch keine anderen Nutzer vorhanden.</li>';
            return;
        }
        list.innerHTML = users.map((user) => {
            const username = String(user?.username || 'Gast');
            const online = isUserOnline(user?.last_seen, user?.presence_override);
            const isMe = ownKey && username.trim().toLowerCase() === ownKey;
            const state = isMe ? (online ? 'Du · online' : 'Du · offline') : lastSeenLabel(user?.last_seen, user?.presence_override);
            return `<li${isMe ? ' class="is-me"' : ''}>
                ${renderPersonAvatar(username, 'settings-online-avatar', user)}
                <span class="settings-online-user">${esc(username)}<small>${esc(state)}</small></span>
                <i class="${online ? '' : 'offline'}" aria-label="${online ? 'online' : 'zuletzt online'}"></i>
            </li>`;
        }).join('');
    } catch (error) {
        if (requestId !== _settingsOnlineRequestId) return;
        count.textContent = 'Online-Liste vorübergehend nicht erreichbar';
        list.innerHTML = '<li class="settings-online-empty">Die Liste konnte gerade nicht geladen werden. Sie versucht es automatisch erneut.</li>';
    } finally {
        _settingsOnlineRefreshBusy = false;
    }
}

async function loadChatSettingsLoginCode() {
    if (_chatSettingsLoginCode) return _chatSettingsLoginCode;
    try {
        const data = await api('/me/login-code');
        _chatSettingsLoginCode = data.loginCode || null;
    } catch {}
    return _chatSettingsLoginCode;
}

async function toggleChatLoginCode() {
    const display = document.getElementById('settingsLoginCode');
    const button = document.getElementById('settingsRevealCode');
    if (display.dataset.revealed === 'true') {
        display.textContent = '••••••';
        display.dataset.revealed = 'false';
        button.textContent = 'Anzeigen';
        return;
    }
    button.disabled = true;
    const loginCode = await loadChatSettingsLoginCode();
    button.disabled = false;
    if (!loginCode) {
        toast('Login-Code konnte nicht geladen werden.', 'err');
        return;
    }
    display.textContent = loginCode;
    display.dataset.revealed = 'true';
    button.textContent = 'Verbergen';
}

async function copyChatLoginCode() {
    const loginCode = await loadChatSettingsLoginCode();
    if (!loginCode) {
        toast('Login-Code konnte nicht geladen werden.', 'err');
        return;
    }
    try {
        await navigator.clipboard.writeText(loginCode);
        toast('Login-Code kopiert.', 'ok');
    } catch {
        toast('Kopieren wurde vom Browser blockiert.', 'err');
    }
}

function chatExportMessageText(message) {
    const raw = readStoredMessage(message?.content);
    if (!raw) return '[Ältere verschlüsselte Nachricht kann nicht angezeigt werden]';
    const item = safeJsonParse(raw, null);
    if (!item || typeof item !== 'object') return String(raw).trim();
    switch (item.t) {
        case 'txt': return String(item.v || '');
        case 'deleted': return '[Nachricht gelöscht]';
        case 'img': return '[Foto' + (item.name ? ': ' + item.name : '') + ']' + (item.url ? ' ' + item.url : '');
        case 'vid': return '[Video' + (item.name ? ': ' + item.name : '') + ']' + (item.url ? ' ' + item.url : '');
        case 'aud': return '[Sprachnachricht' + (item.name ? ': ' + item.name : '') + ']' + (item.url ? ' ' + item.url : '');
        case 'file': return '[Datei' + (item.name ? ': ' + item.name : '') + ']' + (item.url ? ' ' + item.url : '');
        case 'fw': return '[Face Warp]' + (item.url ? ' ' + item.url : '');
        case 'pro_sticker': return '[Sticker: ' + String(item.label || 'ehoser PRO') + ']';
        case 'ai_summary': return '[ehoser AI Zusammenfassung] ' + String(item.summary || '');
        case 'tic_tac_toe': return '[Tic-Tac-Toe] ' + String(item.text || '');
        default: return String(raw).trim();
    }
}

function chatExportFilePart(value) {
    return String(value || 'chat').replace(/[^a-z0-9äöüß_-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'chat';
}

async function exportActiveChat() {
    const button = document.getElementById('settingsExportButton');
    const hint = document.getElementById('settingsExportHint');
    if (!_activeGroupId) {
        if (hint) hint.textContent = 'Öffne zuerst einen Chat, den du sichern möchtest.';
        toast('Bitte zuerst einen Chat öffnen.', 'err');
        return;
    }
    const group = _groups.find((entry) => String(entry.id) === String(_activeGroupId));
    const groupName = group?.name || 'ehoser Chat';
    if (button) { button.disabled = true; button.textContent = 'Export wird erstellt…'; }
    if (hint) hint.textContent = 'Alle Nachrichten werden vorbereitet…';
    try {
        const response = await api('/chat/messages/' + encodeURIComponent(_activeGroupId) + '/export');
        const messages = Array.isArray(response?.messages) ? response.messages : [];
        const createdAt = new Date();
        const lines = [
            'Ehoser Safety Certificate',
            '---------------------------------------------',
            '',
            'ehoser Chat-Export',
            'Chat: ' + groupName,
            'Erstellt: ' + createdAt.toLocaleString('de-DE'),
            'Nachrichten: ' + messages.length,
            '',
            '----------------------------------------',
            ''
        ];
        for (const message of messages) {
            const date = new Date(message?.created_at || Date.now());
            const when = Number.isNaN(date.valueOf()) ? 'Unbekannte Zeit' : date.toLocaleString('de-DE');
            const sender = String(message?.sender || 'ehoser AI');
            lines.push('[' + when + '] ' + sender + ': ' + chatExportMessageText(message));
        }
        lines.push(
            '',
            '---------------------------------------------',
            'Safety conditions by Ehoser safety certificate Thank you for using your ehoser.de team',
            '',
            'Ehoser Copyright 2026',
            '',
            'Do not share this chat under any circumstances for data protection reasons, we ask for your understanding your ehoser team',
            '',
            'Warning: This export contains deleted-message notices; deleted message content is not included.'
        );
        const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = 'ehoser-chat-' + chatExportFilePart(groupName) + '-' + createdAt.toISOString().slice(0, 10) + '.txt';
        document.body.appendChild(link);
        link.click();
        link.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 1000);
        if (hint) hint.textContent = '✓ ' + messages.length + ' Nachrichten wurden heruntergeladen.';
        toast('Chat exportiert.', 'ok');
    } catch (error) {
        if (hint) hint.textContent = error?.message || 'Chat-Export fehlgeschlagen.';
        toast('Chat-Export fehlgeschlagen: ' + (error?.message || 'Unbekannter Fehler'), 'err');
    } finally {
        if (button) { button.disabled = false; button.textContent = 'Aktuellen Chat herunterladen'; }
    }
}

async function saveChatSettings() {
    const button = document.getElementById('settingsSaveButton');
    const status = document.getElementById('settingsSaveStatus');
    button.disabled = true;
    status.className = 'status-msg';
    status.textContent = 'Wird gespeichert…';
    try {
        const payload = {
            language: document.getElementById('settingsLanguage').value,
            chatEnterToSend: document.getElementById('settingsEnterToSend').checked,
            chatCompactMode: document.getElementById('settingsCompactMode').checked,
            chatShowPreviews: document.getElementById('settingsShowPreviews').checked,
            avatarUrl: document.getElementById('settingsAvatarUrl').value.trim(),
        };
        if (String(_me?.username || '').toLowerCase() === 'meisterlool_707') {
            payload.presenceOverride = document.getElementById('settingsPresenceOverride').value;
        }
        const data = await api('/me/settings', 'PUT', payload);
        _meProfile = data.profile || _meProfile;
        document.getElementById('settingsAvatarUrl').value = _meProfile?.settings?.avatarUrl || '';
        rememberChatProfiles([{ username: _me?.username, avatar_url: _meProfile?.settings?.avatarUrl || '' }]);
        refreshChatAvatarPreview();
        applyChatPreferences();
        renderGoogleDriveBackupSettings();
        status.textContent = '✓ Gespeichert';
        toast('Einstellungen gespeichert.', 'ok');
    } catch (error) {
        status.className = 'status-msg error';
        status.textContent = error.message || 'Speichern fehlgeschlagen';
    } finally {
        button.disabled = false;
    }
}

async function requestAccountDeletion() {
    const confirmation = window.prompt('Das Konto wird nach 72 Stunden endgültig gelöscht. Tippe KONTO LÖSCHEN zur Bestätigung:');
    if (confirmation === null) return;
    try {
        const data = await api('/me/delete-request', 'POST', { confirmation });
        _meProfile = data.profile || _meProfile;
        closeModal('chatSettingsModal');
        showAccountDeletionWall();
    } catch (error) {
        toast(error?.message || 'Konto-Löschung konnte nicht vorgemerkt werden.', 'err');
    }
}

// ─── Groups: New ─────────────────────────────────────────────────────────────
function openNewGroupModal() {
    _ngMembers = {};
    document.getElementById('ngName').value = '';
    document.getElementById('ngSearch').value = '';
    document.getElementById('ngResults').style.display = 'none';
    document.getElementById('ngChips').innerHTML = '';
    openModal('newGroupModal');
}

async function toggleNgMember(username) {
    if (_ngMembers[username]) { delete _ngMembers[username]; }
    else _ngMembers[username] = true;
    renderNgChips();
    searchUsers(document.getElementById('ngSearch').value, 'ngResults');
}

function renderNgChips() {
    document.getElementById('ngChips').innerHTML = Object.keys(_ngMembers).map(u =>
        `<div class="chip">${esc(u)}<button class="chip-x" onclick="removeNgMember('${esc(u)}')">✕</button></div>`
    ).join('');
}

function removeNgMember(u) { delete _ngMembers[u]; renderNgChips(); }

async function createGroup() {
    const name = document.getElementById('ngName').value.trim();
    if (!name) { toast('Bitte einen Namen eingeben', 'err'); return; }
    try {
        const members = Object.keys(_ngMembers);
        if (members.length < 2) {
            toast('Wähle mindestens zwei weitere Kontakte für eine Gruppe. Für einen einzelnen Kontakt tippst du ihn direkt in der Chatliste an.', 'err');
            return;
        }
        const { id, name: gname } = await api('/chat/groups', 'POST', { name, members });
        closeModal('newGroupModal');
        toast('Gruppe "' + gname + '" erstellt', 'ok');
        await loadGroups();
        selectGroup(id);
    } catch (e) { toast('Fehler: ' + e.message, 'err'); }
}

// ─── Groups: Add Member ───────────────────────────────────────────────────────
function openAddMemberModal() {
    document.getElementById('amSearch').value = '';
    document.getElementById('amResults').style.display = 'none';
    document.getElementById('amStatus').textContent = '';
    document.getElementById('amStatus').className = 'status-msg';
    openModal('addMemberModal');
}

async function addMember(username) {
    const st = document.getElementById('amStatus');
    document.getElementById('amResults').style.display = 'none';
    st.textContent = username + ' wird hinzugefügt…';
    try {
        await api('/chat/groups/' + _activeGroupId + '/members', 'POST', { username });
        st.textContent = '✓ ' + username + ' hinzugefügt';
        const { members } = await api('/chat/groups/' + _activeGroupId + '/members');
        _activeMembers = members || [];
        document.getElementById('topbarMeta').textContent = members.length + ' Mitglieder';
        updateCallButtons();
        toast(username + ' zur Gruppe hinzugefügt', 'ok');
    } catch (e) { st.textContent = 'Fehler: ' + e.message; st.className = 'status-msg error'; }
}

// ─── Members List ─────────────────────────────────────────────────────────────
async function openMembersModal() {
    document.getElementById('membersList').innerHTML = '<li style="color:var(--muted);padding:10px">Lade…</li>';
    openModal('membersModal');
    try {
        const { members } = await api('/chat/groups/' + _activeGroupId + '/members');
        _activeMembers = members || [];
        const g = _groups.find(x => x.id === _activeGroupId);
        document.getElementById('membersList').innerHTML = members.map(m =>
            `<li>${renderPersonAvatar(m.username, 'member-av')}<span>${esc(m.username)}</span>${g?.created_by === m.username ? '<span class="creator-badge">Ersteller</span>' : ''}</li>`
        ).join('') || '<li style="color:var(--muted)">Keine Mitglieder</li>';
    } catch { document.getElementById('membersList').innerHTML = '<li style="color:#c05050">Fehler</li>'; }
}

// ─── User Search ──────────────────────────────────────────────────────────────
let _searchT = null;
function searchUsers(q, resultsId) {
    const c = document.getElementById(resultsId);
    clearTimeout(_searchT);
    if (!q || q.length < 2) { c.innerHTML = ''; c.style.display = 'none'; return; }
    _searchT = setTimeout(async () => {
        try {
            const { users } = await api('/chat/users/search?q=' + encodeURIComponent(q));
            if (!users.length) { c.innerHTML = '<div class="sd-item" style="color:var(--muted)">Keine Treffer</div>'; c.style.display = 'block'; return; }
            c.style.display = 'block';
            if (resultsId === 'ngResults') {
                c.innerHTML = users.map(u => `<div class="sd-item" onclick="toggleNgMember('${esc(u)}')">${esc(u)}<span class="sd-add">${_ngMembers[u] ? '✓' : '+'}</span></div>`).join('');
            } else if (resultsId === 'amResults') {
                c.innerHTML = users.map(u => `<div class="sd-item" onclick="addMember('${esc(u)}')">${esc(u)}<span class="sd-add">+ Hinzufügen</span></div>`).join('');
            }
        } catch { c.style.display = 'none'; }
    }, 280);
}

// ─── Modal Helpers ────────────────────────────────────────────────────────────
function openModal(id) { document.getElementById(id).style.display = 'flex'; }
function closeModal(id) {
    document.getElementById(id).style.display = 'none';
    if (id === 'chatSettingsModal') {
        clearInterval(_settingsOnlineRefreshTimer);
        _settingsOnlineRefreshTimer = null;
    }
}
function closeIfOverlay(e, id) { if (e.target === e.currentTarget) closeModal(id); }

// ─── Toast ────────────────────────────────────────────────────────────────────
let _toastT = null;
function toast(msg, type = '') {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'toast' + (type ? ' ' + type : '') + ' show';
    clearTimeout(_toastT);
    _toastT = setTimeout(() => t.classList.remove('show'), 3500);
}

// ─── Image Viewer ─────────────────────────────────────────────────────────────
function viewImg(src) {
    const ov = document.createElement('div');
    ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.92);z-index:9999;display:flex;align-items:center;justify-content:center;cursor:zoom-out';
    ov.onclick = () => ov.remove();
    const img = document.createElement('img');
    img.src = src;
    img.style.cssText = 'max-width:90vw;max-height:90vh;border-radius:12px;box-shadow:0 20px 60px rgba(0,0,0,.8)';
    ov.appendChild(img);
    document.body.appendChild(ov);
}

// ─── Profile pictures ───────────────────────────────────────────────────────
function profileKey(username) {
    return String(username || '').trim().toLowerCase();
}

function rememberChatProfiles(profiles) {
    for (const profile of profiles || []) {
        const username = String(profile?.username || '').trim();
        if (!username) continue;
        _chatProfiles.set(profileKey(username), {
            avatarUrl: safeChatAvatarUrl(profile.avatar_url || profile.avatarUrl || ''),
            displayName: String(profile.display_name || profile.displayName || '').trim().slice(0, 40)
        });
    }
}

function safeChatAvatarUrl(value) {
    try {
        const url = new URL(String(value || '').trim());
        return url.protocol === 'https:' ? url.toString() : '';
    } catch {
        return '';
    }
}

function profileForChatUser(username, supplied = null) {
    const key = profileKey(username);
    if (supplied) {
        const avatarUrl = safeChatAvatarUrl(supplied.avatar_url || supplied.avatarUrl || '');
        const displayName = String(supplied.display_name || supplied.displayName || '').trim().slice(0, 40);
        if (avatarUrl || displayName) return { avatarUrl, displayName };
    }
    if (key && key === profileKey(_me?.username)) {
        return {
            avatarUrl: safeChatAvatarUrl(_meProfile?.settings?.avatarUrl || ''),
            displayName: String(_meProfile?.settings?.displayName || '').trim().slice(0, 40)
        };
    }
    return _chatProfiles.get(key) || { avatarUrl: '', displayName: '' };
}

function avatarInitials(username) {
    const clean = String(username || '?').trim();
    const words = clean.split(/[\s_-]+/).filter(Boolean);
    return (words.length > 1 ? words.slice(0, 2).map((word) => word[0]).join('') : clean.slice(0, 2)).toUpperCase();
}

function renderPersonAvatar(username, className, suppliedProfile = null) {
    const profile = profileForChatUser(username, suppliedProfile);
    const image = profile.avatarUrl
        ? '<img class="chat-avatar-image" src="' + esc(profile.avatarUrl) + '" alt="" loading="lazy" onerror="this.remove();this.parentElement.classList.remove(\'has-avatar-image\')">'
        : '';
    return '<span class="' + className + (image ? ' has-avatar-image' : '') + '" title="' + esc(profile.displayName || username) + '">' + image + '<span class="chat-avatar-fallback">' + esc(avatarInitials(username)) + '</span></span>';
}

function renderConversationAvatar(group, className) {
    if (group?.type === 'private') return renderPersonAvatar(group.peer_username || group.name, className);
    const photoUrl = safeChatAvatarUrl(group?.photo_url || '');
    const image = photoUrl
        ? '<img class="chat-avatar-image" src="' + esc(photoUrl) + '" alt="" loading="lazy" onerror="this.remove();this.parentElement.classList.remove(\'has-avatar-image\')">'
        : '';
    return '<span class="' + className + (image ? ' has-avatar-image' : '') + '">' + image + '<span class="chat-avatar-fallback">👥</span></span>';
}

function replaceAvatarElement(element, markup) {
    if (!element) return;
    const holder = document.createElement('div');
    holder.innerHTML = markup;
    const replacement = holder.firstElementChild;
    if (!replacement) return;
    replacement.id = element.id;
    element.replaceWith(replacement);
}

function setConversationAvatar(element, group) {
    replaceAvatarElement(element, renderConversationAvatar(group, 'topbar-group-icon'));
}

function refreshChatAvatarPreview() {
    const preview = document.getElementById('settingsAvatar');
    if (!preview) return;
    const username = _me?.username || 'Nutzer';
    replaceAvatarElement(preview, renderPersonAvatar(username, 'settings-avatar', {
        avatar_url: document.getElementById('settingsAvatarUrl')?.value || ''
    }));
}

async function uploadChatAvatar() {
    const input = document.getElementById('settingsAvatarFile');
    const hint = document.getElementById('settingsAvatarHint');
    const file = input?.files?.[0];
    if (!file) return;
    const supportedTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
    if (!supportedTypes.has(file.type) || file.size > 8 * 1024 * 1024) {
        hint.textContent = 'Bitte JPG, PNG, GIF oder WebP bis maximal 8 MB auswählen.';
        input.value = '';
        return;
    }
    hint.textContent = 'Profilbild wird hochgeladen…';
    try {
        const result = await uploadFile(file);
        document.getElementById('settingsAvatarUrl').value = result.url || '';
        refreshChatAvatarPreview();
        hint.textContent = 'Bild bereit – zum Übernehmen unten speichern.';
    } catch (error) {
        hint.textContent = error?.message || 'Bild konnte nicht hochgeladen werden.';
    } finally {
        input.value = '';
    }
}

function clearChatAvatar() {
    document.getElementById('settingsAvatarUrl').value = '';
    document.getElementById('settingsAvatarHint').textContent = 'Profilbild wird beim Speichern entfernt.';
    refreshChatAvatarPreview();
}

// ─── Helpers ──────────────────────────────────────────────────────────────────
function esc(s) { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;'); }
function fmtTime(secs) { const m=Math.floor(secs/60),s=Math.round(secs%60); return m+':'+String(s).padStart(2,'0'); }
function fmtSize(bytes) { if (bytes<1024) return bytes+'B'; if (bytes<1024*1024) return Math.round(bytes/1024)+'KB'; return (bytes/(1024*1024)).toFixed(1)+'MB'; }
