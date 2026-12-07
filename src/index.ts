// @ts-nocheck
import { CheckinWeb, checkinCall, checkinWebRequest, isCheckinWebRoom, PRACTICE_TENANT } from './checkin-web';
export { CheckinWeb };
import { PARKING_GUIDE_HTML } from './parking-guide-page';
import { AsyncLocalStorage } from 'node:async_hooks';
import { handleInboxRequest, maidLoginStart, maidLoginPoll, maidMe, inboxStaff, isInboxPath, issueInboxToken, inboxContactType, inboxContactInfo, payRentCommandInWindow, screeningAskedRecently, bookingLinkSent, recordInboxEvent, recordInboxOutbound, leadOnHold } from './inbox';

/* =========================
 * 0) Small utilities
 * ========================= */
function isIsoDate(str) { return /^\d{4}-\d{2}-\d{2}$/.test(str); } // YYYY-MM-DD
function getChatId(ev) { return ev?.source?.groupId || ev?.source?.roomId || ev?.source?.userId || ''; }
function getStateKey(ev) {
  const chat = getChatId(ev) || 'unknown';
  const uid = ev?.source?.userId || 'anon';
  return `${chat}:${uid}`;
}
const DEFAULT_OWNER_GROUP_IDS = [];
const DEFAULT_RENEWAL_ADMIN_GROUP_IDS = [
  'C07e625728aee936d59df1bca18bed149'
];
const DEFAULT_KEY_RENT_MANAGER_GROUP_ID = 'C8f4b1a7266e9d9e9367cab548f0491cc';

function getConfiguredGroupIds(rawValue, defaultIds = []) {
  const raw = String(rawValue || '').trim();
  const envIds = raw
    ? raw.split(',').map((id) => String(id || '').trim()).filter(Boolean)
    : [];
  return Array.from(new Set([...envIds, ...defaultIds]));
}

function getOwnerGroupIds(env) {
  return getConfiguredGroupIds(env?.OWNER_GROUP_ID, DEFAULT_OWNER_GROUP_IDS);
}

function isOwnerGroupChat(env, chatId) {
  if (!chatId) return false;
  return getOwnerGroupIds(env).includes(chatId);
}

function getRenewalAdminGroupIds(env) {
  return getConfiguredGroupIds(env?.RENEWAL_ADMIN_GROUP_ID, DEFAULT_RENEWAL_ADMIN_GROUP_IDS);
}

function isRenewalAdminGroupChat(env, chatId) {
  if (!chatId) return false;
  return getRenewalAdminGroupIds(env).includes(chatId);
}

function getKeyRentManagerGroupId(env) {
  const configured = String(env?.KEY_RENT_MANAGER_GROUP_ID || '').trim();
  return configured || DEFAULT_KEY_RENT_MANAGER_GROUP_ID;
}

function pushToOwnerGroups(env, messages) {
  const ownerGroupIds = getOwnerGroupIds(env);
  if (!ownerGroupIds.length) return Promise.resolve([]);
  return Promise.allSettled(ownerGroupIds.map((groupId) => linePush(env.LINE_ACCESS_TOKEN, groupId, messages)));
}

function pushTextToOwnerGroups(env, text) {
  const ownerGroupIds = getOwnerGroupIds(env);
  if (!ownerGroupIds.length) return Promise.resolve([]);
  return Promise.allSettled(ownerGroupIds.map((groupId) => linePushText(env.LINE_ACCESS_TOKEN, groupId, text)));
}

const ROOM_RENT_DRIVE_IMAGE_IDS = [
  '1RV-pLYdoZXCpB_h6oyAryQKRsMcMsiVu',
  '1Os-hVZgZ47l7AJwEpY8UKw7Jd9t624Cz',
  '1WLAPvEo9ZXnELZjQ8smVcOTNbTaw-WtN'
];

const ROOM_RENT_IMG_WIDTH_ORIGINAL = 1600;
const ROOM_RENT_IMG_WIDTH_PREVIEW = 640;
const LINE_IMAGE_MAX_ORIGINAL_BYTES = 10 * 1024 * 1024;
const LINE_IMAGE_MAX_PREVIEW_BYTES = 1 * 1024 * 1024;
const ROOM_RENT_IMAGE_REVISION = '20260727-1';

// Drive image 1 is the old rate sheet (old second phone number). The owner's
// new sheet on mm-v2 replaces it; images 2-3 (room cards with floor plans)
// still come through the Drive proxy.
function buildRoomRentImageMessages(origin) {
  const roomCards = ROOM_RENT_DRIVE_IMAGE_IDS.slice(1).map((_, idx) => {
    const originalUrl = `${origin}/media/room-rent/${idx + 2}?v=orig&rev=${ROOM_RENT_IMAGE_REVISION}`;
    const previewUrl = `${origin}/media/room-rent/${idx + 2}?v=preview&rev=${ROOM_RENT_IMAGE_REVISION}`;
    return {
      type: 'image',
      originalContentUrl: originalUrl,
      previewImageUrl: previewUrl
    };
  });
  return [ROOM_PRICE_SHEET_IMAGE, ...roomCards];
}

function resolveRoomRentVariant(url) {
  return String(url.searchParams.get('v') || '').toLowerCase() === 'preview' ? 'preview' : 'orig';
}

async function fetchGoogleDriveImage(fileId, variant = 'orig') {
  const width = variant === 'preview' ? ROOM_RENT_IMG_WIDTH_PREVIEW : ROOM_RENT_IMG_WIDTH_ORIGINAL;
  const maxBytes = variant === 'preview' ? LINE_IMAGE_MAX_PREVIEW_BYTES : LINE_IMAGE_MAX_ORIGINAL_BYTES;
  const candidates = [
    `https://lh3.googleusercontent.com/d/${encodeURIComponent(fileId)}=w${width}`,
    `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`,
    `https://drive.google.com/uc?export=view&id=${encodeURIComponent(fileId)}`
  ];

  for (const sourceUrl of candidates) {
    let res;
    try {
      res = await fetch(sourceUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: {
          'Accept': 'image/*,*/*;q=0.8',
          'User-Agent': 'Mozilla/5.0 (compatible; MamaMansionImageProxy/1.0)'
        }
      });
    } catch (err) {
      console.warn('drive_image_fetch_network_error', { fileId, sourceUrl, err: String(err) });
      continue;
    }

    if (!res.ok) {
      console.warn('drive_image_fetch_bad_status', { fileId, sourceUrl, status: res.status });
      continue;
    }

    const ctRaw = String(res.headers.get('content-type') || '').toLowerCase();
    const contentLength = Number(res.headers.get('content-length') || '0');
    if (contentLength && contentLength > maxBytes) {
      console.warn('drive_image_fetch_too_large', { fileId, variant, sourceUrl, contentLength, maxBytes });
      continue;
    }

    if (ctRaw.startsWith('image/')) {
      const contentType = ctRaw.split(';')[0] || 'image/jpeg';
      return { res, contentType };
    }
  }

  throw new Error(`drive image unavailable for fileId=${fileId}, variant=${variant}`);
}

async function serveRoomRentImage(request, url) {
  const seg = url.pathname.split('/').filter(Boolean).pop() || '';
  const index = Number(seg);
  if (!Number.isInteger(index) || index < 1 || index > ROOM_RENT_DRIVE_IMAGE_IDS.length) {
    return new Response('Not found', { status: 404 });
  }

  const fileId = ROOM_RENT_DRIVE_IMAGE_IDS[index - 1];
  const variant = resolveRoomRentVariant(url);
  try {
    const { res, contentType } = await fetchGoogleDriveImage(fileId, variant);
    const headers = new Headers();
    headers.set('Content-Type', contentType || 'image/jpeg');
    headers.set('Cache-Control', variant === 'preview' ? 'public, max-age=604800' : 'public, max-age=86400');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('Access-Control-Allow-Origin', '*');

    if (request.method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }

    return new Response(res.body, { status: 200, headers });
  } catch (err) {
    console.error('serve_room_rent_image_failed', { fileId, variant, err: String(err) });
    return new Response('Image unavailable', { status: 502, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
}

function formatDateBangkok(date = new Date()) {
  const inBkk = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const y = inBkk.getFullYear();
  const m = String(inBkk.getMonth() + 1).padStart(2, '0');
  const d = String(inBkk.getDate()).padStart(2, '0');
  return `${d}/${m}/${y}`;
}

function formatTimeBangkok(date = new Date()) {
  const inBkk = new Date(date.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }));
  const h = String(inBkk.getHours()).padStart(2, '0');
  const m = String(inBkk.getMinutes()).padStart(2, '0');
  return `${h}:${m}`;
}

const PHONE_RE = /^0\d{9}$/; // 10 digits, starts with 0
const maskPhone = (p) => (p || '').replace(/^(\d{3})\d{4}(\d{3})$/, '$1••••$2');
const QUESTION_WORD_RE = /(ไหม|มั้ย|มั๊ย|หรือไม่|หรือเปล่า|รึเปล่า|ปะ|ป่ะ|\?)/i;
const PARKING_KEYWORD_RE = /(ที่จอด|ลานจอด|จอดรถ|จอดมอ|ค่าจอด|โรงจอด|ซองจอด)/i;
const PARKING_INTENT_RE = /(บริการ|อยาก|ต้องการ|สนใจ|รายละเอียด|เช่า|ขอ|หา|สอบถาม|ข้อมูล|ราคา|กี่บาท|เท่าไหร่|ว่าง|เต็ม|เอารถมา|นำรถมา)/i;
const PARKING_AVAILABILITY_RE = /(มี|พอมี|เหลือ|ว่าง|เต็ม|มั้ย|ไหม)/i;
const URGENT_CONTACT_RE = /(ด่วน|ฉุกเฉิน|ช่วยด้วย|ไฟไหม้|ตำรวจ|ขโมย|urgent|emergency|help|sos|call|phone|เบอร์|แอดมิน|admin|manager|ผู้จัดการ|นิติ|เจ้าหน้าที่|staff|human)/i;
const WAIT_ROOM_STATE = 'WAIT_ROOM';
const TENANT_CHANGE_KEY_PREFIX = 'changeLine:';
// คำหลักเกี่ยวกับ "ตู้เย็น"
const FRIDGE_KEYWORD_RE = /(ตู้เย็น|ตู้แช่เย็น|ตู้แช่|fridge|refrigerator)/i;

// กลุ่มคำว่า "เพิ่ม/ขอเช่า/อยากใช้" → เจตนาขอใช้/เพิ่มตู้เย็น
const FRIDGE_ADD_VERB_RE =
  /(เพิ่ม|ขอเพิ่ม|อยาก(?:ได้|ใช้)?|เอาด้วย|เอาเพิ่ม|ขอใช้|ขอเช่า|เช่า|เปิดใช้|ใช้(?:ตู้เย็น)?)/i;

// กลุ่มคำว่า "ยกเลิก/ไม่เอาแล้ว/คืน" → เจตนายกเลิกตู้เย็น
const FRIDGE_CANCEL_VERB_RE =
  /(ไม่เอา(?:แล้ว)?|ไม่เอาตู้เย็น|ยกเลิก|เลิก(?:ใช้|เช่า)?|เอาออก|คืน(?:ตู้เย็น)?|หยุดใช้)/i;

// ถามข้อมูล/ราคา
const FRIDGE_QUESTION_RE =
  /(ราคา|เท่าไหร่|คิดยังไง|คิดเงินยังไง|คิดตังยังไง|มี(?:ไหม|มั้ย|มั๊ย)|มีหรือเปล่า|พร้อมไหม|ว่างไหม|ว่างมั้ย)/i;
const KMITL_TRAVEL_GUIDE_URL = 'https://mm-v2.pages.dev/kmitl-guide';
const LEAD_ROOM_TALK_RE = /(ห้องว่าง|ห้องพัก|มัดจำ|ค่าเช่า|ค่าแรกเข้า|ประกัน|เข้าพัก|เข้าอยู่|สัตว์เลี้ยง|สถานศึกษา|สถานที่ทำงาน)/;

const DEFAULT_FRIDGE_CANCEL_NOTIFY_ID = 'Ue90558b73d62863e2287ac32e69541a3';

function getFridgeCancelNotifyId(env) {
  return env.FRIDGE_CANCEL_NOTIFY_ID || DEFAULT_FRIDGE_CANCEL_NOTIFY_ID;
}
const UTILITY_THAI_KEYWORDS = [
  'ค่าน้ำ',
  'ค่าไฟ',
  'ค่าน้ำ-ไฟ',
  'ค่าน้ำค่าไฟ',
  'ค่าน้ำไฟ',
  'น้ำไฟ',
  'ค่าไฟฟ้า',
  'ค่าน้ำประปา'
];
const UTILITY_EN_KEYWORDS = [
  'utility bill',
  'utility fee',
  'utilities',
  'utility',
  'water bill',
  'electric bill',
  'electricity bill',
  'water & electric',
  'water/electric'
];
const CHECKIN_CHANGE_KEYWORDS = [
  'เปลี่ยนวันเช็คอิน',
  'เปลี่ยนวันที่เช็คอิน',
  'เปลี่ยนวันทีเช็คอิน',
  'เปลี่ยนวันเชคอิน',
  'เปลี่ยนเวลาเช็คอิน',
  'เปลี่ยนเวลาเชคอิน',
  'changecheckindate',
  'changecheckintime'
];
const CHECKIN_COMMAND_RE = /^\s*เช็[คก]อินห้อง\s+([^\s]+)\s*$/i;
// พิมพ์คำสั่งเดิมซ้ำ = สร้างแถวใหม่ในชีท CheckIn ทุกครั้ง (B101 12/09/2026 ได้ 2 แถว)
// จึงกันซ้ำต่อห้องไว้ และเปิดทางเริ่มใหม่จริง ๆ ด้วยคำว่า "ใหม่" ต่อท้าย
const CHECKIN_RESTART_COMMAND_RE = /^\s*เช็[คก]อินห้อง\s+([^\s]+)\s+(?:ใหม่|เริ่มใหม่|restart|force)\s*$/i;
const CHECKIN_FLOW_TTL_SECONDS = 30 * 60;
const CHECKIN_FLOW_TTL_MS = CHECKIN_FLOW_TTL_SECONDS * 1000;
const CHECKIN_KEYCARD_PHOTO_TTL_SECONDS = 20 * 60;
const CHECKIN_KEYCARD_PHOTO_TTL_MS = CHECKIN_KEYCARD_PHOTO_TTL_SECONDS * 1000;

const BOOKING_SLIP_TTL_SECONDS = 60 * 60;       // 60 minutes to send slip
const BOOKING_SLIP_TTL_MS = BOOKING_SLIP_TTL_SECONDS * 1000;
const BOOKING_PAYMENT_FLOW_TTL_SECONDS = 24 * 60 * 60; // GAS payment window
// The customer opens this window themselves by tapping "ส่งบัตรประชาชนตอนนี้",
// so it is short on purpose — and reopenable at any time from the same button.
const BOOKING_ID_TTL_SECONDS = 30 * 60;         // 30 minutes after tapping the button
const BOOKING_ID_TTL_MS = BOOKING_ID_TTL_SECONDS * 1000;
const PENALTY_FLOW_TTL_SECONDS = 15 * 60;
const PENALTY_FLOW_TTL_MS = PENALTY_FLOW_TTL_SECONDS * 1000;
const CHECKOUT_FLOW_TTL_SECONDS = 10 * 60;
const CHECKOUT_CASH_FLOW_TTL_SECONDS = 15 * 60;
const CHECKOUT_CASH_FLOW_TTL_MS = CHECKOUT_CASH_FLOW_TTL_SECONDS * 1000;
const CHECKOUT_CASH_ACTION = 'CHECKOUT_CASH';
const CHECKOUT_CASH2_ACTION = 'CHECKOUT_CASH2';
const CHECKOUT_CASH_ACTIONS = new Set([CHECKOUT_CASH_ACTION, CHECKOUT_CASH2_ACTION]);
const CHECKOUT_CASH_WAIT_AMOUNT = 'WAIT_CHECKOUT_CASH_AMOUNT';
const CHECKOUT_CASH_WAIT_IMAGE = 'WAIT_CHECKOUT_CASH_IMAGE';
const KEY_RENT_FLOW_TTL_SECONDS = 15 * 60;
const KEY_RENT_START_TAP_GUARD_TTL_SECONDS = 45;
const KEY_RENT_START_EVENT_TTL_SECONDS = 24 * 60 * 60;
const KEY_RENT_WAITING_PHOTO_TTL_SECONDS = 10 * 60;
const PAY_RENT_WINDOW_SECONDS = 24 * 60 * 60;
const PAY_RENT_WINDOW_MS = PAY_RENT_WINDOW_SECONDS * 1000;
const PAY_RENT_SLIP_PROMPT = '2️⃣ แนบสลิปในแชท LINE นี้ได้เลยค่ะ\nกดปุ่ม “เลือกรูปสลิป” ด้านล่าง 👇';
const KEY_RENT_WAITING_PHOTO_KEY_PREFIX = 'keyrent:waiting-photo:';
const CHECKIN_KEYCARD_WAITING_PHOTO_KEY_PREFIX = 'checkin:keycard:waiting-photo:';
const CHECKOUT2_GROUP_WAITING_SLIP_KEY_PREFIX = 'checkout2:waiting-slip:';
const checkinKeycardWaitingPhotoMemory = new Map();

function getKeyRentWaitingPhotoKey(groupId) {
  return `${KEY_RENT_WAITING_PHOTO_KEY_PREFIX}${String(groupId || '').trim()}`;
}

function getCheckout2GroupWaitingSlipKey(event) {
  const groupId = String(event?.source?.groupId || '').trim();
  return groupId ? `${CHECKOUT2_GROUP_WAITING_SLIP_KEY_PREFIX}${groupId}` : '';
}

function isCheckout2SlipFlow(flow) {
  return String(flow?.reason || flow?.categories || '').trim().toUpperCase() === 'CHECKOUT2';
}

function isCheckoutTransferSlipFlow(flow) {
  const reason = String(flow?.reason || flow?.categories || '').trim().toUpperCase();
  return reason === 'CHECKOUT' || reason === 'CHECKOUT2';
}

function selectPenaltyFlowForImage(directFlow, checkout2GroupFlow, chatId, now = Date.now()) {
  const isActive = (flow) => !!(
    flow &&
    flow.ts &&
    (now - flow.ts < PENALTY_FLOW_TTL_MS)
  );
  const directActive = isActive(directFlow);
  const checkout2GroupActive = !!(
    isActive(checkout2GroupFlow) &&
    isCheckoutTransferSlipFlow(checkout2GroupFlow) &&
    String(checkout2GroupFlow?.chatId || '') === String(chatId || '')
  );
  return {
    flow: directActive ? directFlow : (checkout2GroupActive ? checkout2GroupFlow : directFlow),
    active: directActive || checkout2GroupActive,
    directActive,
    checkout2GroupActive
  };
}

function isKeyRentWaitingPhotoStateForUser(state, userId) {
  if (!state || state.mode !== 'WAITING_KEY_PHOTO') return false;
  const startedByUserId = String(state.startedByUserId || '').trim();
  const senderUserId = String(userId || '').trim();
  return !(startedByUserId && senderUserId && startedByUserId !== senderUserId);
}

function getCheckinKeycardWaitingPhotoKey(groupId, userId) {
  return `${CHECKIN_KEYCARD_WAITING_PHOTO_KEY_PREFIX}${String(groupId || '').trim()}:${String(userId || '').trim()}`;
}

function getCheckinKeycardWaitingPhotoGroupKey(groupId) {
  return `${CHECKIN_KEYCARD_WAITING_PHOTO_KEY_PREFIX}${String(groupId || '').trim()}:_latest`;
}

function getCheckinKeycardWaitingPhotoUserKey(userId) {
  return `${CHECKIN_KEYCARD_WAITING_PHOTO_KEY_PREFIX}user:${String(userId || '').trim()}`;
}

function getCheckinKeycardWaitingPhotoMemoryKey(groupId, userId) {
  return `${String(groupId || '').trim()}:${String(userId || '').trim()}`;
}

function rememberCheckinKeycardWaitingPhotoState(groupId, userId, state) {
  const now = Date.now();
  const entries = [
    getCheckinKeycardWaitingPhotoMemoryKey(groupId, userId),
    getCheckinKeycardWaitingPhotoMemoryKey(groupId, '_latest')
  ];
  for (const key of entries) {
    if (key.replace(':', '')) {
      checkinKeycardWaitingPhotoMemory.set(key, { ...state, memoryTs: now });
    }
  }
}

function forgetCheckinKeycardWaitingPhotoState(groupId, userId) {
  checkinKeycardWaitingPhotoMemory.delete(getCheckinKeycardWaitingPhotoMemoryKey(groupId, userId));
  checkinKeycardWaitingPhotoMemory.delete(getCheckinKeycardWaitingPhotoMemoryKey(groupId, '_latest'));
}

function getRememberedCheckinKeycardWaitingPhotoState(groupId, userId) {
  const now = Date.now();
  const keys = [
    getCheckinKeycardWaitingPhotoMemoryKey(groupId, userId),
    getCheckinKeycardWaitingPhotoMemoryKey(groupId, '_latest')
  ];
  for (const key of keys) {
    const state = checkinKeycardWaitingPhotoMemory.get(key);
    if (!state) continue;
    if (state.memoryTs && now - state.memoryTs < CHECKIN_KEYCARD_PHOTO_TTL_MS) {
      return state;
    }
    checkinKeycardWaitingPhotoMemory.delete(key);
  }
  return null;
}

function isCheckinKeycardWaitingPhotoStateForEvent(state, groupId, userId) {
  if (!state) return false;
  const stateGroupId = String(state.groupId || '').trim();
  const stateManagerUserId = String(state.managerUserId || '').trim();
  const eventGroupId = String(groupId || '').trim();
  const eventUserId = String(userId || '').trim();

  // Keycard-photo mode must always be group-scoped. Reject legacy/malformed
  // states (missing groupId) so they cannot hijack unrelated image flows.
  if (!stateGroupId) return false;
  // Never apply keycard state to 1:1/private events.
  if (!eventGroupId) return false;
  if (stateGroupId !== eventGroupId) return false;
  if (stateManagerUserId && eventUserId && stateManagerUserId !== eventUserId) return false;
  return true;
}

// พี่เจ้าหน้าที่กดปุ่มคีย์การ์ด "หลัง" ปุ่มใบคำนวณ/เงินสด → รูปถัดไปเป็นของคีย์การ์ด
// เทียบเฉพาะ state ของคนส่งรูปเอง คนอื่นในกลุ่มกดปุ่มคีย์การ์ดไม่เกี่ยว
function isCheckinKeycardPressedAfterPhotoWait(keycardState, photoWait, userId, now = Date.now()) {
  if (!keycardState || !photoWait) return false;
  if (keycardState.mode !== 'WAITING_CHECKIN_KEYCARD_PHOTO') return false;
  if (!userId || String(keycardState.managerUserId || '').trim() !== String(userId).trim()) return false;
  const keycardTs = Number(keycardState.ts || 0);
  if (!keycardTs || now - keycardTs >= CHECKIN_KEYCARD_PHOTO_TTL_MS) return false;
  return keycardTs > Number(photoWait.ts || 0);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getCheckinKeycardWaitingPhotoState(env, userKey, groupKey, userOnlyKey, groupId, userId) {
  const readState = async () => {
    const stateFromUser = userKey ? await kvGet(env, userKey) : null;
    const stateFromGroup = groupKey ? await kvGet(env, groupKey) : null;
    const stateFromUserOnly = userOnlyKey ? await kvGet(env, userOnlyKey) : null;
    const stateFromMemory = getRememberedCheckinKeycardWaitingPhotoState(groupId, userId);
    return {
      stateFromUser,
      stateFromGroup,
      stateFromUserOnly,
      stateFromMemory,
      state: [stateFromUser, stateFromGroup, stateFromUserOnly, stateFromMemory]
        .find((state) => isCheckinKeycardWaitingPhotoStateForEvent(state, groupId, userId)) || null
    };
  };

  let result = await readState();
  if (result.state) return result;

  // The keycard-photo workflow is group-only. Private images must never pay
  // the 2.9 second KV consistency retry cost before reaching their owner flow.
  if (!String(groupId || '').trim()) return result;

  // Workers KV is eventually consistent. A manager often sends the photo
  // immediately after pressing the postback button, so retry briefly before
  // falling through to the generic image handlers.
  for (const delayMs of [400, 900, 1600]) {
    await sleep(delayMs);
    result = await readState();
    if (result.state) {
      return { ...result, retryDelayMs: delayMs };
    }
  }

  return result;
}

function getKeyRentPaymentFlowByStartAction(action) {
  const normalized = String(action || '').trim().toUpperCase();
  if (normalized === 'KEY_MB_START_PHOTO') return 'MOBILE_BANKING';
  return 'CASH';
}

function isCheckout2PaymentPostback(data) {
  const action = String(
    data?.act ||
    data?.action ||
    data?.type ||
    data?.eventType ||
    data?.postbackType ||
    data?.Category ||
    data?.category ||
    ''
  ).trim().toUpperCase();
  return action === 'CHECKOUT2';
}

function buildCheckout2PaymentFlowState(data, event, postbackDataString, ts = Date.now()) {
  const roomId = String(data?.roomId || data?.RoomID || data?.room || '').trim().toUpperCase();
  return {
    ts,
    chatId: getChatId(event),
    userId: event?.source?.userId || String(data?.lineUserId || data?.LINEUserId || data?.LineUserId || ''),
    type: 'Others_payment',
    reason: 'CHECKOUT2',
    categories: 'CHECKOUT2',
    roomId,
    postbackData: String(postbackDataString || '')
  };
}

function parseCheckoutPaymentText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const roomId = extractRoomId(raw);
  const optionalRoom = String.raw`(?:\s+(?:ห้อง|room)?\s*[ab]\d{3,4})?`;
  const checkout2Re = new RegExp(
    String.raw`^\s*(ชำระค่าเช็คเอ้าท์สอง|จ่ายค่าเช็คเอ้าท์สอง|ชำระค่าเช็คเอาท์สอง|จ่ายค่าเช็คเอาท์สอง|ชำระค่าcheckout2|จ่ายค่าcheckout2|checkout2 payment)` + optionalRoom + String.raw`\s*$`,
    'i'
  );
  if (checkout2Re.test(raw)) return { reason: 'CHECKOUT2', roomId };

  const checkoutRe = new RegExp(
    String.raw`^\s*(ชำระค่าเช็คเอาท์|จ่ายค่าเช็คเอาท์|ชำระค่าcheckout|จ่ายค่าcheckout|checkout payment)` + optionalRoom + String.raw`\s*$`,
    'i'
  );
  if (checkoutRe.test(raw)) return { reason: 'CHECKOUT', roomId };

  return null;
}

async function armCheckoutTransferSlipFlow(env, event, checkoutPayment, postbackData = '') {
  const reason = String(checkoutPayment?.reason || '').trim().toUpperCase();
  if (reason !== 'CHECKOUT' && reason !== 'CHECKOUT2') return null;

  const roomId = String(checkoutPayment?.roomId || '').trim().toUpperCase();
  const chatId = getChatId(event);
  const userId = String(event?.source?.userId || '').trim();
  const penaltyKey = `${getStateKey(event)}:penalty_flow`;
  const groupKey = getCheckout2GroupWaitingSlipKey(event);
  const flow = {
    ts: Date.now(),
    chatId,
    userId,
    type: 'Others_payment',
    reason,
    categories: reason,
    ...(roomId ? { roomId, room: roomId } : {}),
    ...(postbackData ? { postbackData: String(postbackData) } : {})
  };

  await clearPaymentStatesForEvent(env, event);
  await Promise.all([
    kvPut(env, penaltyKey, flow, PENALTY_FLOW_TTL_SECONDS),
    groupKey ? kvPut(env, groupKey, flow, PENALTY_FLOW_TTL_SECONDS) : Promise.resolve()
  ]);

  return { flow, penaltyKey, groupKey };
}

async function replyOrPushMessages(env, replyToken, chatId, messages, logLabel = 'line_reply_or_push_failed') {
  let replied = false;
  if (replyToken) {
    try {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages);
      replied = true;
    } catch (err) {
      console.error(`${logLabel}_reply`, err);
    }
  }
  if (!replied && chatId) {
    try {
      await linePush(env.LINE_ACCESS_TOKEN, chatId, messages);
      return true;
    } catch (err) {
      console.error(`${logLabel}_push`, {
        to: chatId,
        error: String(err?.message || err)
      });
      return false;
    }
  }
  return replied;
}

async function replyOrPushText(env, replyToken, chatId, text, logLabel = 'line_reply_or_push_failed') {
  return replyOrPushMessages(
    env,
    replyToken,
    chatId,
    [{ type: 'text', text }],
    logLabel
  );
}

// Polite endings tenants add to a command ("ชำระค่าห้องค่ะ", "จ่ายค่าเช่านะครับ").
const COMMAND_POLITE_SUFFIX_RE = /\s*(นะ)?\s*(ค่ะ|คะ|ค่า|ครับ|คับ|ครับผม|จ้า|จ้ะ)\s*$/i;

function stripCommandPoliteSuffix(text) {
  return normalizeCommandText(text).replace(COMMAND_POLITE_SUFFIX_RE, '').trim();
}

// Rent payment typed by hand, not just the rich-menu label. Seen in the chat
// log: "ชำระค่าห้อง", "จ่ายค่าเช่า a408", "#ชำระค่าเช่า A508",
// "ชำระค่าเช่า\nห้อง B105", "แจ้งชำระค่าห้อง", "ชำระบิลค่าเช่า". The room is
// not needed: the pay-rent flow resolves it from the LINE account.
// Sentences about rent ("ต้องจ่ายค่าห้องมั้ยคะ") stay with the admin.
const PAY_RENT_COMMAND_RE = /^#?\s*(แจ้ง\s*)?(ส่ง\s*สลิป|ชำระ|จ่าย|โอน)\s*(บิล\s*)?ค่า\s*(เช่า\s*(ห้อง|หอ)?|ห้อง|หอ)(\s*(ห้อง)?\s*[AaBb]\s*-?\s*\d{3,4})?(\s*(เดือน\s*นี้|เดือน\s*\S{1,12}))?$/;

// A rent-slip form some tenants fill in and send every month right before the
// slip: "เดือน: พฤศจิกายน 2026\nพิมพ์เบอร์ห้อง A414" (also "(เช่น A414)" left
// unfilled). "เบอร์" used to route it to the contact-number card, so the slip
// that followed fell through to AUTO_IMG and nobody answered.
const PAY_RENT_MONTH_FORM_RE = /^เดือน\s*:?\s*\S+\s*\d{4}\s*พิมพ์\s*เบอร์\s*ห้อง/;

function isPayRentCommand(text) {
  const raw = stripCommandPoliteSuffix(text).replace(/\s+/g, ' ');
  if (!raw) return false;
  if (/^(send\s*rent\s*slip|pay\s*rent)$/i.test(raw)) return true;
  if (PAY_RENT_MONTH_FORM_RE.test(raw)) return true;
  return PAY_RENT_COMMAND_RE.test(raw);
}

function detectPresetOtherPaymentReason(text, checkoutPaymentShortcut = null) {
  if (checkoutPaymentShortcut?.reason) return checkoutPaymentShortcut.reason;

  const compact = stripCommandPoliteSuffix(text).replace(/\s+/g, '');
  if (/^(จ่ายค่าทำความสะอาด|ชำระค่าทำความสะอาด)$/i.test(compact)) return 'CLEANING_PAYMENT';
  if (/^(จ่ายค่าเช่าที่จอดรถ|ชำระค่าเช่าที่จอดรถ)$/i.test(compact)) return 'CAR';
  if (/^(จ่ายเงินค่ายืมกุญแจ|จ่ายเงินค่าเช่ากุญแจ|จ่ายค่าเช่ากุญแจ|ชำระค่าเช่ากุญแจ|เช่ากุญแจเพิ่ม|เช่าคีย์การ์ดเพิ่ม|เช่าชุดกุญแจเพิ่ม)$/i.test(compact)) {
    return 'KEY_RENT';
  }
  if (/^(จ่ายเงินค่าลืมกุญแจ|จ่ายเงินค่าลืมคีย์การ์ด|จ่ายเงินค่ากุญแจหาย|จ่ายค่าลืมกุญแจ|จ่ายค่าลืมคีย์การ์ด|จ่ายค่ากุญแจหาย|ชำระค่าลืมกุญแจ|ชำระค่าลืมคีย์การ์ด|ชำระค่ากุญแจหาย|ลืม\/ทำกุญแจหาย|ลืมทำกุญแจหาย|กุญแจหาย|คีย์การ์ดหาย)$/i.test(compact)) {
    return 'KEY_FORGOT';
  }
  return null;
}

function getCheckoutCashFlowKey(event) {
  return `${getStateKey(event)}:checkout_cash_flow`;
}

function getPaymentStateKeys(event) {
  const stateKey = getStateKey(event);
  const lineUserId = String(event?.source?.userId || '').trim();
  return [
    `${stateKey}:penalty_flow`,
    `${stateKey}:payrent_flow`,
    `${stateKey}:keyrent_flow`,
    `${stateKey}:checkout_cash_flow`,
    lineUserId ? getBillManualPaymentStateKey(lineUserId) : '',
    lineUserId ? getRenewalDepositStateKey(lineUserId) : '',
    getCheckout2GroupWaitingSlipKey(event)
  ].filter(Boolean);
}

async function getClearablePaymentStateKeys(env, event) {
  const keys = getPaymentStateKeys(event);
  const groupKey = getCheckout2GroupWaitingSlipKey(event);
  if (!groupKey || !keys.includes(groupKey)) return keys;

  const groupState = await kvGet(env, groupKey);
  const currentUserId = String(event?.source?.userId || '').trim();
  const ownerUserId = String(
    groupState?.userId ||
    groupState?.startedByUserId ||
    groupState?.operatorLineUserId ||
    ''
  ).trim();

  // A group fallback state may belong to another operator. Never let a new
  // command from this sender erase another sender's in-progress image flow.
  if (!groupState || !ownerUserId || !currentUserId || ownerUserId !== currentUserId) {
    return keys.filter((key) => key !== groupKey);
  }
  return keys;
}

async function clearPaymentStatesForEvent(env, event, keepKeys = []) {
  const keepSet = new Set((keepKeys || []).filter(Boolean));
  const clearableKeys = await getClearablePaymentStateKeys(env, event);
  const keys = clearableKeys.filter((key) => !keepSet.has(key));
  await Promise.all(keys.map((key) => kvDel(env, key)));
  return keys;
}

function normalizeCheckoutCashAction(data) {
  const action = String(
    data?.act ||
    data?.action ||
    data?.type ||
    data?.eventType ||
    data?.postbackType ||
    ''
  ).trim().toUpperCase();
  return CHECKOUT_CASH_ACTIONS.has(action) ? action : '';
}

function isCheckoutCashPaymentPostback(data) {
  return !!normalizeCheckoutCashAction(data);
}

function getCheckoutCashType(action) {
  return String(action || '').trim().toUpperCase() === CHECKOUT_CASH2_ACTION ? 'CHECKOUT2' : 'CHECKOUT';
}

function buildCheckoutCashFlowState(data, event, postbackDataString, ts = Date.now()) {
  const roomId = String(data?.roomId || data?.RoomID || data?.room || '').trim().toUpperCase();
  const tenantLineUserId = String(data?.lineUserId || data?.tenantLineUserId || data?.LINEUserId || data?.LineUserId || '').trim();
  const action = normalizeCheckoutCashAction(data) || CHECKOUT_CASH_ACTION;
  const checkoutType = getCheckoutCashType(action);
  return {
    mode: CHECKOUT_CASH_WAIT_AMOUNT,
    ts,
    chatId: getChatId(event),
    userId: String(event?.source?.userId || '').trim(),
    tenantLineUserId,
    roomId,
    action,
    checkoutType,
    categories: checkoutType,
    paymentMethod: 'CASH',
    postbackData: String(postbackDataString || '')
  };
}

function parseCheckoutCashAmount(text) {
  const normalized = String(text || '')
    .trim()
    .replace(/บาท/gi, '')
    .replace(/thb/gi, '')
    .replace(/[, ]+/g, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const amount = Number(normalized);
  if (!Number.isFinite(amount) || amount <= 0) return null;
  return amount;
}

function formatCheckoutCashAmount(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '';
  return value.toLocaleString('en-US', {
    minimumFractionDigits: Number.isInteger(value) ? 0 : 2,
    maximumFractionDigits: 2
  });
}

function buildCheckoutCashAmountState(flow, amount, ts = Date.now()) {
  return {
    ...flow,
    mode: CHECKOUT_CASH_WAIT_IMAGE,
    amount,
    amountText: formatCheckoutCashAmount(amount),
    ts
  };
}

function isCheckoutCashFlowActive(flow, mode = '') {
  if (!flow || !flow.ts) return false;
  if (mode && flow.mode !== mode) return false;
  return Date.now() - flow.ts < CHECKOUT_CASH_FLOW_TTL_MS;
}

function buildCheckoutCashAmountPrompt(flow) {
  const roomText = flow?.roomId ? `ห้อง ${flow.roomId} ` : '';
  return `กรุณาพิมพ์ยอดเงินสดค่าเช็คเอาท์${roomText}เช่น 1500`;
}

function buildCheckoutCashImagePrompt(flow) {
  const roomText = flow?.roomId ? `ห้อง ${flow.roomId} ` : '';
  const amountText = flow?.amountText || formatCheckoutCashAmount(flow?.amount);
  return `บันทึกยอดเงินสด${roomText}${amountText ? `${amountText} บาท` : ''}แล้ว กรุณาส่งรูปหลักฐานเงินสดในแชทนี้`;
}

function buildCheckoutCashImagePayload(event, flow, receivedAt = new Date().toISOString()) {
  const source = event?.source || {};
  const action = String(flow?.action || CHECKOUT_CASH_ACTION).trim().toUpperCase();
  const checkoutType = String(flow?.checkoutType || getCheckoutCashType(action)).trim().toUpperCase();
  return {
    source: 'line_message',
    intent: 'checkout_cash_payment_image',
    action,
    channel: 'checkout_cash',
    checkoutType,
    categories: String(flow?.categories || checkoutType),
    paymentMethod: 'CASH',
    roomId: String(flow?.roomId || '').trim(),
    room: String(flow?.roomId || '').trim(),
    amount: Number(flow?.amount || 0),
    amountText: String(flow?.amountText || formatCheckoutCashAmount(flow?.amount)),
    tenantLineUserId: String(flow?.tenantLineUserId || ''),
    lineUserId: String(source?.userId || ''),
    operatorLineUserId: String(flow?.userId || source?.userId || ''),
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    imageMessageId: String(event?.message?.id || ''),
    postbackData: String(flow?.postbackData || ''),
    webhookEventId: String(event?.webhookEventId || ''),
    event,
    receivedAt
  };
}

async function handlePenaltyPaymentImage(env, ctx, options = {}) {
  const {
    event,
    replyToken,
    chatId,
    penaltyFlow,
    penaltyStateKeys = [],
    activeFlow = null
  } = options;
  const stateKeys = Array.from(new Set((penaltyStateKeys || []).filter(Boolean)));

  if (!penaltyFlow?.reason) {
    const askReason = (penaltyFlow?.type || '') === 'Others_payment'
      ? 'โปรดระบุว่าเป็นค่าอะไร เช่น ค่าคีย์การ์ด, ค่าน้ำดื่ม ฯลฯ'
      : 'โปรดระบุว่าค่าปรับเรื่องอะไร เช่น เสียงดัง, จอดรถ, สูบบุหรี่ ฯลฯ';
    let replied = false;
    if (replyToken) {
      try {
        await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: askReason }]);
        replied = true;
      } catch (err) {
        console.error('penalty_reason_reply_failed', err);
      }
    }
    if (!replied && chatId) {
      await safeLinePushText(env.LINE_ACCESS_TOKEN, chatId, askReason, 'penalty_reason_push_failed');
    }
    ctx.waitUntil(Promise.all(
      stateKeys.map((key) => kvPut(env, key, { ...penaltyFlow, ts: Date.now() }, PENALTY_FLOW_TTL_SECONDS))
    ));
    return true;
  }

  const typeLabel = penaltyFlowPaymentLabel(penaltyFlow);
  const slipPayload = {
    source: 'line_message',
    intent: 'penalty_payment_slip',
    channel: 'penalty',
    event,
    lineUserId: event?.source?.userId || penaltyFlow?.userId || null,
    chatId,
    imageMessageId: event?.message?.id || null,
    type: normalizePenaltySlipType(penaltyFlow?.type || 'penalty'),
    reason: normalizePenaltySlipReason(penaltyFlow?.type || 'penalty', penaltyFlow?.reason || ''),
    categories: penaltyFlow?.categories || penaltyFlow?.reason || '',
    roomId: penaltyFlow?.roomId || penaltyFlow?.room || '',
    room: penaltyFlow?.roomId || penaltyFlow?.room || '',
    building: penaltyFlow?.building || '',
    amount: penaltyFlow?.amount ?? null,
    flowId: activeFlow?.flowId || penaltyFlow?.flowId || '',
    flowVersion: activeFlow?.version || activeFlow?.flowVersion || penaltyFlow?.version || '',
    version: activeFlow?.version || activeFlow?.flowVersion || penaltyFlow?.version || '',
    receivedAt: new Date().toISOString()
  };

  // Acknowledge LINE before waiting for n8n. LINE reply tokens are short-lived,
  // and the downstream workflow can be slow or temporarily unavailable.
  const receivedText = `รับสลิปชำระ${typeLabel}แล้ว กำลังส่งต่อให้เจ้าหน้าที่ตรวจสอบค่ะ`;
  let replied = false;
  if (replyToken) {
    try {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: receivedText }]);
      replied = true;
    } catch (err) {
      console.error('penalty_slip_immediate_reply_failed', err);
    }
  }
  if (!replied && chatId) {
    await safeLinePushText(env.LINE_ACCESS_TOKEN, chatId, receivedText, 'penalty_slip_immediate_push_failed');
  }

  ctx.waitUntil((async () => {
    let ok = false;
    try {
      ok = await Penalty_webhook(env, slipPayload, {
        target: penaltyFlow?.webhookTarget || ''
      });
    } catch (err) {
      console.error('Penalty_webhook failed', err);
    }

    const activeFlowStillOwnsImage = async () => {
      if (!activeFlow) return true;
      const current = await getActiveFlow(
        env,
        activeFlow.userId || event?.source?.userId || '',
        activeFlow
      );
      return isSameActiveFlow(current, activeFlow);
    };

    if (!(await activeFlowStillOwnsImage())) {
      console.log('penalty_slip_stale_callback_ignored', {
        flowId: activeFlow?.flowId || '',
        version: activeFlow?.version || ''
      });
      return;
    }

    if (ok) {
      for (const key of stateKeys) {
        if (!(await activeFlowStillOwnsImage())) return;
        const stored = await kvGet(env, key);
        if (activeFlow && !isSameActiveFlow(
            { flowId: stored?.flowId, version: stored?.version || stored?.flowVersion },
            activeFlow
          )) continue;
        await kvDel(env, key);
      }
      if (activeFlow) {
        await clearActiveFlowIfCurrent(env, activeFlow.userId || event?.source?.userId || '', activeFlow);
      }
      return;
    }

    let retryActiveFlow = activeFlow;
    if (activeFlow) {
      retryActiveFlow = await updateActiveFlowIfCurrent(
        env,
        activeFlow.userId || event?.source?.userId || '',
        activeFlow,
        { phase: 'await_slip', ttlSeconds: PENALTY_FLOW_TTL_SECONDS }
      );
      if (!retryActiveFlow) return;
      // The Durable Object remains the authoritative retry state. Rewriting a
      // legacy KV mirror here could resurrect this old flow after a newer
      // command has already replaced it.
    } else {
      await Promise.all(
        stateKeys.map((key) => kvPut(env, key, {
          ...penaltyFlow,
          ts: Date.now()
        }, PENALTY_FLOW_TTL_SECONDS))
      );
    }
    if (chatId) {
      await safeLinePushText(
        env.LINE_ACCESS_TOKEN,
        chatId,
        `รับรูปแล้ว แต่ระบบปลายทางยังไม่ตอบรับสลิปชำระ${typeLabel} กรุณาลองส่งอีกครั้งค่ะ`,
        'penalty_slip_failure_push_failed'
      );
    }
  })());

  return true;
}

function buildCheckinFlowKey(userId, chatId) {
  if (userId) {
    return `checkin_flow:${userId}`;
  }
  if (chatId) {
    return `checkin_flow:${chatId}`;
  }
  return 'checkin_flow:unknown';
}

// กันคำสั่งเช็คอินห้องเดิมซ้ำ — คนละตัวกับ checkin_flow: ตัวนั้นถูกลบทันทีที่สลิปเข้ามา
// จึงกันซ้ำไม่ได้ ตัวนี้ผูกกับ "ห้อง" ไม่ใช่คนพิมพ์ เพราะเจ้าหน้าที่คนละคนก็ยิงซ้ำได้
function buildCheckinStartGuardKey(roomId) {
  return `checkin_started:${String(roomId || '').toUpperCase()}`;
}

function isCheckinStartGuardActive(state, now = Date.now()) {
  return !!(state && state.ts && (now - state.ts < CHECKIN_FLOW_TTL_MS));
}

function isCheckinFlowStateActive(state, now = Date.now()) {
  return !!(
    state &&
    state.ts &&
    (now - state.ts < CHECKIN_FLOW_TTL_MS)
  );
}

async function clearUserWorkflowStatesForEvent(env, event, reason = 'new_command', options = {}) {
  const userId = String(event?.source?.userId || '').trim();
  const chatId = getChatId(event);
  if (!userId) return [];

  const stateKey = getStateKey(event);
  const groupId = String(event?.source?.groupId || '').trim();
  const clearablePaymentKeys = await getClearablePaymentStateKeys(env, event);
  const keys = new Set([
    ...clearablePaymentKeys,
    options?.preserveActiveFlow ? '' : buildActiveFlowKey(userId),
    buildBookingFlowKey(userId, chatId),
    buildCheckinFlowKey(userId, chatId),
    `reg_id:${userId}`,
    `${TENANT_CHANGE_KEY_PREFIX}${userId}`,
    parkingOutsiderPhoneFlowKey(userId),
    repairFlowKey(userId),
    `${stateKey}:moveout_flow`,
    getCheckinKeycardWaitingPhotoUserKey(userId)
  ].filter(Boolean));

  if (groupId) {
    keys.add(getCheckinKeycardWaitingPhotoKey(groupId, userId));

    const keycardGroupKey = getCheckinKeycardWaitingPhotoGroupKey(groupId);
    const keycardGroupState = await kvGet(env, keycardGroupKey);
    if (String(keycardGroupState?.managerUserId || '').trim() === userId) {
      keys.add(keycardGroupKey);
    }

    const keyRentWaitingPhotoKey = getKeyRentWaitingPhotoKey(groupId);
    const keyRentWaitingPhotoState = await kvGet(env, keyRentWaitingPhotoKey);
    if (String(keyRentWaitingPhotoState?.startedByUserId || '').trim() === userId) {
      keys.add(keyRentWaitingPhotoKey);
    }

    checkinKeycardWaitingPhotoMemory.delete(
      getCheckinKeycardWaitingPhotoMemoryKey(groupId, userId)
    );
    const latestMemoryKey = getCheckinKeycardWaitingPhotoMemoryKey(groupId, '_latest');
    const latestMemoryState = checkinKeycardWaitingPhotoMemory.get(latestMemoryKey);
    if (String(latestMemoryState?.managerUserId || '').trim() === userId) {
      checkinKeycardWaitingPhotoMemory.delete(latestMemoryKey);
    }
  }

  const clearedKeys = [...keys];
  if (!options?.preserveActiveFlow) {
    await clearActiveFlow(env, userId, event);
  }
  const deleteResults = await Promise.allSettled(clearedKeys.map(async (key) => {
    if (!hasKV(env)) return;
    // Do not use the best-effort kvDel wrapper here: cleanup needs to expose
    // individual failures for observability while never blocking the command.
    await env.KV.delete(key);
  }));
  const failedDeletes = deleteResults.flatMap((result, index) => (
    result.status === 'rejected'
      ? [{ key: clearedKeys[index], error: String(result.reason?.message || result.reason) }]
      : []
  ));
  if (failedDeletes.length) {
    console.warn('user_workflow_state_cleanup_partial_failure', {
      reason,
      userId,
      chatId,
      failedDeletes
    });
  }
  console.log('user_workflow_states_cleared', {
    reason,
    userId,
    chatId,
    clearedKeys
  });
  return clearedKeys;
}

async function clearUserWorkflowStatesForCheckin(env, event) {
  return clearUserWorkflowStatesForEvent(env, event, 'checkin');
}

function hasRealCheckinWebRooms(env) {
  return String(env.CHECKIN_WEB_ROOMS ?? 'A999').split(',').some((room) => room.trim() === '*' || (room.trim() && room.trim().toUpperCase() !== 'A999'));
}

async function startCheckinFlow(env, ctx, event, replyToken, text, roomId, activeFlowExpected = null) {
  const userId = String(event?.source?.userId || '').trim();
  const chatId = getChatId(event);
  const webRoom = env.CHECKIN_WEB && isCheckinWebRoom(env, roomId) && (roomId !== 'A999' || chatId === PRACTICE_TENANT);
  if (webRoom) {
    const practice = roomId === 'A999';
    const notice = practice
      ? 'วันเข้าอยู่ 19 ธ.ค. 69\nวันเริ่มคิดค่าเช่า 15 ธ.ค. 69\nคิดค่าเช่า 15–31 ธ.ค. รวม 17 วัน (ข้อมูลห้องฝึก)'
      : await Promise.race([
          readCheckinRentNotice(env, roomId, userId),
          new Promise<string>((resolve) => setTimeout(() => resolve('⚠️ กรุณาตรวจวันเข้าอยู่และวันเริ่มคิดค่าเช่าจากประวัติการจองก่อนทำใบคำนวณ'), 8000))
        ]);
    const result = await checkinCall(env, 'start', {
      room: roomId,
      chatId,
      userId,
      receivedAt: new Date(event.timestamp || Date.now()).toISOString(),
      restart: parseCheckinRestartCommand(text) === roomId,
      notice,
    }).catch((err) => { console.error('checkin_web_start_failed', err); return null; });
    const ok = !!result?.ok;
    const message = ok
      ? (practice ? 'ห้องฝึก A999 · ' : '') + 'กรุณารอเจ้าหน้าที่ทำใบคำนวณก่อนชำระเงินค่ะ'
      : 'เปิดเช็กอินไม่สำเร็จ กรุณาลองอีกครั้งค่ะ';
    await replyOrPushText(env, replyToken, chatId, message, 'checkin_web_start_reply_failed');
    return;
  }
  await clearUserWorkflowStatesForEvent(
    env,
    event,
    'checkin',
    { preserveActiveFlow: !!activeFlowExpected }
  );
  if (activeFlowExpected && userId) {
    await updateActiveFlowIfCurrent(env, userId, activeFlowExpected, {
      flowType: 'checkin',
      kind: 'checkin',
      phase: 'await_slip',
      context: { roomId },
      preserveVersion: true,
      ttlSeconds: CHECKIN_FLOW_TTL_SECONDS
    });
  }

  const payload = {
    source: 'line_message',
    intent: 'checkin_start',
    channel: 'checkin',
    event,
    text,
    roomId,
    lineUserId: userId || null,
    chatId,
    receivedAt: new Date().toISOString()
  };

  ctx.waitUntil(
    notifyN8nCheckinFlow(env, payload).catch((err) => console.error('checkin notify failed', err))
  );

  if (hasKV(env)) {
    const checkinFlowKey = buildCheckinFlowKey(userId, chatId);
    const checkinFlowState = {
      roomId,
      chatId,
      lineUserId: userId || null,
      ts: Date.now()
    };
    try {
      await env.KV.put(
        checkinFlowKey,
        JSON.stringify(checkinFlowState),
        { expirationTtl: CHECKIN_FLOW_TTL_SECONDS }
      );
    } catch (err) {
      console.error('checkin flow kv put failed', err);
    }

    await kvPut(
      env,
      buildCheckinStartGuardKey(roomId),
      { roomId, chatId, lineUserId: userId || null, ts: Date.now() },
      CHECKIN_FLOW_TTL_SECONDS
    );
  }

  const ackMsg =
    `รับทราบแล้วค่ะ กำลังแจ้งเจ้าหน้าที่ให้ดำเนินงานเช็คอินห้อง ${roomId} ต่อทันที\n\n` +
    '💳 โอนเงิน — ส่งสลิปในแชทนี้ภายใน 30 นาที\n' +
    '💵 เงินสด — ชำระกับเจ้าหน้าที่ได้เลย ไม่ต้องส่งสลิป';
  // Prepare the staff card independently so the tenant can send the slip immediately.
  ctx.waitUntil(
    readCheckinRentNotice(env, roomId, userId).then((notice) =>
      linePush(env.LINE_ACCESS_TOKEN, CHECKIN_CASH_STAFF_GROUP_ID, [
        buildCheckinStaffStartCard(roomId, formatTimeBangkok(new Date(payload.receivedAt)), notice)
      ])
    ).catch((err) => console.error('checkin_staff_card_push_failed', err))
  );
  await replyOrPushText(env, replyToken, chatId, ackMsg, 'checkin_start_ack_failed');
}

function parseCheckinCommand(text) {
  if (!text) return null;
  const match = CHECKIN_COMMAND_RE.exec(text);
  if (!match) return null;
  return match[1].toUpperCase();
}

function parseCheckinRestartCommand(text) {
  if (!text) return null;
  const match = CHECKIN_RESTART_COMMAND_RE.exec(text);
  if (!match) return null;
  return match[1].toUpperCase();
}

const CHECKOUT_TRIGGER_RE = /(เช็ค\s*เอ[้๊]?[า]?ท์?|checkout)/i;
function parseCheckoutTrigger(text) {
  if (!text) return null;
  const raw = String(text || '').trim();
  if (!CHECKOUT_TRIGGER_RE.test(raw)) return null;

  const compact = raw.replace(/\s+/g, '');
  const roomMatchSpaced = raw.match(/(?:เช็ค\s*เอ[้๊]?[า]?ท์?|checkout)\s*(?:ห้อง|room)?\s*([ab]\d{3,4})\b/i);
  const roomMatchCompact = compact.match(/(?:เช็คเอ[้๊]?[า]?ท์?|checkout)(?:ห้อง|room)?([ab]\d{3,4})\b/i);
  const roomToken = (roomMatchSpaced?.[1] || roomMatchCompact?.[1] || '').toUpperCase();
  if (!roomToken) return null;
  if (!/^[AB]\d{3,4}$/.test(roomToken)) return null;
  return roomToken;
}
const RETURN_KEY_TRIGGER_RE = /(คืน\s*กุญแจ|return\s*key)/i;
function parseReturnKeyTrigger(text) {
  if (!text) return null;
  const raw = String(text || '').trim();
  if (!RETURN_KEY_TRIGGER_RE.test(raw)) return null;

  const compact = raw.replace(/\s+/g, '');
  const roomMatchSpaced = raw.match(/(?:คืน\s*กุญแจ|return\s*key)\s*(?:ห้อง|room)?\s*([ab]\d{3,4})\b/i);
  const roomMatchCompact = compact.match(/(?:คืนกุญแจ|returnkey)(?:ห้อง|room)?([ab]\d{3,4})\b/i);
  const roomToken = (roomMatchSpaced?.[1] || roomMatchCompact?.[1] || '').toUpperCase();
  if (!roomToken) return null;
  if (!/^[AB]\d{3,4}$/.test(roomToken)) return null;
  return roomToken;
}

// Commands that decide money or close a flow: `co <room> no|forfeit|waive` gives up
// a tenant's deposit and `co done <room>` ends the checkout. Kept to the three people
// who answer for those decisions.
const CO_ADMIN_ALLOWED_LINE_USER_IDS = new Set([
  'Ue90558b73d62863e2287ac32e69541a3', // Ma
  'U2855d93e108ccebbef7d1b55ec8827e5', // P'Koy
  'U9293d43980e98649e20c8759a2c2d7f0'  // P'Yu
]);

// `ready <room>` only reports that a room has been cleaned, so the housekeeping staff
// hold it too. Granting it through the list above would have handed them the deposit
// decisions as well, which is not the same job.
const READY_ALLOWED_LINE_USER_IDS = new Set([
  'Ue90558b73d62863e2287ac32e69541a3', // Ma
  'U193cae8dd9197f7d4bd6ada8046fd98b', // KP
  'U2855d93e108ccebbef7d1b55ec8827e5', // P'Koy
  'U9293d43980e98649e20c8759a2c2d7f0', // P'Yu
  'Ua3e2f84505daa64ee21b8608e8857c33'  // POCO
]);
const RETURN_KEY_ALLOWED_LINE_USER_IDS = new Set([
  'Ue90558b73d62863e2287ac32e69541a3', // Ma
  'U193cae8dd9197f7d4bd6ada8046fd98b', // KP
  'U2855d93e108ccebbef7d1b55ec8827e5', // P'Koy
  'U9293d43980e98649e20c8759a2c2d7f0', // P'Yu
  'Ua3e2f84505daa64ee21b8608e8857c33'  // POCO
]);
const CLEANING_MANAGEMENT_ALLOWED_LINE_USER_IDS = new Set([
  'Ue90558b73d62863e2287ac32e69541a3', // Ma
  'U193cae8dd9197f7d4bd6ada8046fd98b', // KP
  'U2855d93e108ccebbef7d1b55ec8827e5', // P'Koy
  'U9293d43980e98649e20c8759a2c2d7f0'  // P'Yu
]);
const CO_ADMIN_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/co-admin';
const DEFAULT_N8N_CHECKOUT_START_WEBHOOK = 'https://n8n.srv1112305.hstgr.cloud/webhook/checkout';
const DEFAULT_N8N_RETURN_KEY_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/Return_Key';
const DEFAULT_N8N_RETURN_KEY_DECISION_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/Return_Key_Desicion';
const DEFAULT_N8N_PREBOOK_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/prebook';
const DEFAULT_N8N_CHECKIN_KEYCARD_PHOTO_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/c157057d-5a43-4f6d-96ad-5655c7ebf76e';
const DEFAULT_N8N_CHECKIN_HORGANICE_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/checkin-horganice';
const CHECKIN_CASH_STAFF_GROUP_ID = 'C355d5b5c8a01d88bf61296b4e10f1575'; // MM เจ้าหน้าที่
const DEFAULT_N8N_CLEANING_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/cleaning_mm';
const DEFAULT_N8N_BILL_MANUAL_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/bill-manual-received';
const BILL_MANUAL_PAY_CLICK_ACTION = 'BILL_PAY_CLICK';
const BILL_MANUAL_PAYMENT_TTL_SECONDS = 10 * 60;
const BILL_MANUAL_PAYMENT_KEY_PREFIX = 'bill-manual:payment:';

// Renewal deposit top-up (ค่าประกันส่วนต่าง). n8n Renewal_Deposit sends the tenant a card with
// action=RENEWAL_DEPOSIT_PAY; tapping it opens a window for the next image, which goes to the
// same workflow for EasySlip + ledger. A slip it cannot pass reaches the contract group with
// action=RENEWAL_DEPOSIT_APPROVE.
const DEFAULT_N8N_RENEWAL_DEPOSIT_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/renewal-deposit';
const RENEWAL_DEPOSIT_PAY_ACTION = 'RENEWAL_DEPOSIT_PAY';
const RENEWAL_DEPOSIT_APPROVE_ACTION = 'RENEWAL_DEPOSIT_APPROVE';
const RENEWAL_DEPOSIT_PAYMENT_TTL_SECONDS = 30 * 60;
const RENEWAL_DEPOSIT_KEY_PREFIX = 'renewal-deposit:payment:';
// Who may approve a held slip: the contract group, and Ma's own chat (test runs land there).
const RENEWAL_DEPOSIT_APPROVER_CHATS = [
  'C07e625728aee936d59df1bca18bed149',
  'Ue90558b73d62863e2287ac32e69541a3'
];
const CLEANING_TENANT_CONFIRM_ACT = 'CLEANING_TENANT_CONFIRM';
const CO_ADMIN_OUTCOME_SET = new Set(['no', 'forfeit', 'waive']);
const CO_MOVE_OUT_REASON_MAX = 200;
// `co a101` alone no longer starts a checkout: it answers with a card that asks which
// kind (owner 2026-12-06, after staff typed the refund form for B209, a room move).
// Typed `co a101 no` still starts straight away for whoever remembers it.
const CO_MODE_ACT = 'co_mode';
const CO_MODE_TTL_SECONDS = 30 * 60;
const CO_MODE_LOCK_TTL_SECONDS = 120;
const CO_MODE_KEY_PREFIX = 'co_mode:';
const CO_MODE_LOCK_PREFIX = 'co_mode_lock:';
// A room move is a checkout that keeps the deposit for the new room. n8n treats it as
// NO_REFUND; the reason starting with this word is what tells the card to say "ย้ายห้อง".
const CO_MODE_MOVE_REASON = 'ย้ายห้อง';
const DEFAULT_N8N_CO_NOTICE_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/co-notice';
const DEFAULT_N8N_FLOOD_ALERT_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/flood-alert';
const DEFAULT_FLOOD_ALERT_GROUP_ID = 'Cdf017804cb8d6f4a8e02c831d700e4b5'; // LINE group "MM API"
const DEFAULT_N8N_FLOOD_SURVEY_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/flood-survey-line';
const FLOOD_SURVEY_POSTBACK_ACT = 'FSV';
// "แจ้งออก a101 ย้ายไปทำงานต่างจังหวัด" — staff note why a tenant is leaving,
// usually days before anyone types `co a101`. The reason is optional so the
// date the tenant gave notice is kept even when staff are in a hurry.
// A bare "แจ้งออก" used to open the tenant move-out form (GAS magic link). That
// form is retired: tenants now tell staff in chat. The bare word is answered
// here and never forwarded, so GAS cannot keep sending the old link.
// 1:1 chats: the bare word is tagged `moveout_bare` and left to n8n
// MM_MoveOut_Intent (via MM_LOG), which knows whether the sender is a current
// tenant and answers with a pick-date card. Groups keep the fixed reply.
const MOVE_OUT_BARE_RE = /^\s*(?:แจ้ง\s*(?:ย้าย\s*)?ออก|ย้าย\s*ออก)\s*(?:ค่ะ|คะ|ครับ|นะคะ|นะครับ)?\s*$/;
const MOVE_OUT_BARE_REPLY = 'รับทราบค่ะ 🙏 พิมพ์วันที่จะย้ายออกไว้ในแชทนี้ได้เลย แอดมินจะติดต่อกลับค่ะ';
const MOVE_OUT_NOTICE_RE = /^\s*แจ้ง\s*ออก\s*(?:ห้อง\s*)?([AB]\d{3,4})(?!\d)\s*([\s\S]*)$/i;

// เหตุผลย้ายออก — คำถาม 1 ข้อ ต่อท้ายข้อความยืนยันไม่ต่อสัญญา (Renewal Main → Build Tenant Final Confirmation)
// ปุ่ม quick reply ยิง postback action=LEAVE_REASON&inq=..&room=..&r=<CODE>
// ปุ่ม "อื่น ๆ" เปิดคีย์บอร์ดพร้อมคำนำ "เหตุผลย้ายออก A310: " แล้วข้อความที่พิมพ์ต่อถูกส่งเป็น detail
// ทั้งคู่ส่งเข้า n8n Renewal_LeaveReason ซึ่งเขียน Renewal_Inquiries.LeaveReason / LeaveReasonDetail
// รหัสต้องตรงกับ LEAVE_REASONS ใน Renewal Main และ REASONS ใน Renewal_LeaveReason
const DEFAULT_N8N_LEAVE_REASON_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/renewal-leave-reason';
const LEAVE_REASON_CODES = new Set([
  'JOB', 'BOUGHT_HOME', 'FAMILY', 'RENT', 'ROOM_TYPE', 'ROOM_ISSUE',
  'NOISE_SAFETY', 'PARKING_COMMUTE', 'SERVICE', 'OTHER', 'SKIP'
]);
const LEAVE_REASON_TEXT_RE = /^\s*เหตุผล\s*ย้าย\s*ออก\s*(?:ห้อง\s*)?([AB]\d{3,4})(?!\d)\s*[:：]?\s*([\s\S]*)$/i;
const LEAVE_REASON_DETAIL_MAX = 500;
const LEAVE_REASON_THANKS = 'ขอบคุณสำหรับคำตอบค่ะ 🙏 ข้อมูลนี้จะนำไปปรับปรุงหอให้ดีขึ้นค่ะ';
const LEAVE_REASON_OTHER_PROMPT = 'พิมพ์เหตุผลต่อท้ายข้อความที่ขึ้นให้ แล้วกดส่งได้เลยค่ะ';
const LEAVE_REASON_SKIP_REPLY = 'ไม่เป็นไรค่ะ ขอบคุณที่อยู่กับเรานะคะ 🙏';
const LEAVE_REASON_FAIL_REPLY = 'บันทึกคำตอบไม่สำเร็จ รบกวนลองใหม่อีกครั้งค่ะ';

function parseLeaveReasonPostback(data) {
  if (String(data?.action || '').trim().toUpperCase() !== 'LEAVE_REASON') return null;
  const reason = String(data.r || '').trim().toUpperCase();
  const inquiryId = String(data.inq || '').trim();
  const roomId = parseRoomToken(data.room);
  if (!LEAVE_REASON_CODES.has(reason) || !inquiryId || !roomId) return { invalid: true };
  return { reason, inquiryId, roomId };
}

function parseLeaveReasonText(text) {
  const m = String(text || '').match(LEAVE_REASON_TEXT_RE);
  if (!m) return null;
  const roomId = parseRoomToken(m[1]);
  if (!roomId) return null;
  const detail = m[2].replace(/\s+/g, ' ').trim().slice(0, LEAVE_REASON_DETAIL_MAX);
  return { roomId, detail };
}

async function notifyN8nLeaveReason(env, payload) {
  const url = env.N8N_LEAVE_REASON_URL || DEFAULT_N8N_LEAVE_REASON_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) console.error('leave_reason_forward_non_200', res.status);
    return res.ok;
  } catch (err) {
    console.error('leave_reason_forward_error', String(err));
    return false;
  }
}

// เหตุผลจ่ายค่าเช่าช้า — quick reply ใต้การ์ดทวงวันที่ 6/8 (n8n MM_RentReminder)
// postback action=LATE_REASON&bill=2026-11-A203&r=<CODE>
// "อื่น ๆ" เปิดคีย์บอร์ดพร้อมคำนำ "เหตุผลจ่ายช้า A203: " ข้อความที่พิมพ์ต่อส่งเป็น detail
// ทั้งคู่ส่งเข้า n8n Rent_LateReason → Revenue Master!Rent_LateReasons (บันทึกอย่างเดียว ไม่เลื่อนกำหนด ไม่ยกค่าปรับ)
// รหัสต้องตรงกับ LATE_REASONS ใน MM_RentReminder และ Rent_LateReason
const DEFAULT_N8N_LATE_REASON_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/rent-late-reason';
const LATE_REASON_CODES = new Set(['INCOME', 'FAMILY', 'TODAY', 'PAID_APP', 'OTHER']);
// ปุ่ม "แจ้งเหตุผล" ในการ์ด (r=ASK) — quick reply ใต้การ์ดหายเมื่อมีข้อความใหม่ ปุ่มนี้ดึงตัวเลือกกลับมา
const LATE_REASON_CHOICES = [
  ['INCOME', '💼 รายได้ยังไม่เข้า', 'รายได้/เงินเดือนยังไม่เข้า'],
  ['FAMILY', '👪 รอเงินจากครอบครัว', 'รอเงินจากครอบครัว'],
  ['TODAY', '⏰ ลืม จะโอนวันนี้', 'ลืม จะโอนวันนี้'],
  ['PAID_APP', '✅ จ่ายในแอปแล้ว', 'จ่ายในแอปแล้ว ลืมส่งสลิป']
];

function lateReasonAskMessage(billId, roomId) {
  return {
    type: 'text',
    text: 'กรุณาเลือกเหตุผลที่ชำระค่าเช่าล่าช้า 1 ข้อด้านล่างค่ะ 👇',
    quickReply: {
      items: [
        ...LATE_REASON_CHOICES.map(([code, label, full]) => ({
          type: 'action',
          action: { type: 'postback', label, data: `action=LATE_REASON&bill=${billId}&r=${code}`, displayText: full }
        })),
        {
          type: 'action',
          action: {
            type: 'postback', label: '✏️ อื่น ๆ (พิมพ์เอง)', data: `action=LATE_REASON&bill=${billId}&r=OTHER`,
            displayText: 'อื่น ๆ', inputOption: 'openKeyboard', fillInText: `เหตุผลจ่ายช้า ${roomId}: `
          }
        }
      ]
    }
  };
}
const LATE_REASON_TEXT_RE = /^\s*เหตุผล\s*จ่าย\s*ช้า\s*(?:ห้อง\s*)?([AB]\d{3,4})(?!\d)\s*[:：]?\s*([\s\S]*)$/i;
const LATE_REASON_BILL_RE = /^(\d{4}-\d{2})-([AB]\d{3,4})$/i;
const LATE_REASON_THANKS = 'รับทราบค่ะ 🙏 ค่าปรับยังคิดวันละ 50 บาทจนกว่าจะชำระ\nโอนแล้วกดปุ่ม “แนบสลิป” ในการ์ด หรือพิมพ์ “ชำระค่าเช่า” แล้วส่งสลิปได้เลยค่ะ';
const LATE_REASON_OTHER_PROMPT = 'พิมพ์เหตุผลต่อท้ายข้อความที่ขึ้นให้ แล้วกดส่งได้เลยค่ะ';
const LATE_REASON_FAIL_REPLY = 'บันทึกคำตอบไม่สำเร็จ รบกวนลองใหม่อีกครั้งค่ะ';

function parseLateReasonPostback(data) {
  if (String(data?.action || '').trim().toUpperCase() !== 'LATE_REASON') return null;
  const reason = String(data.r || '').trim().toUpperCase();
  const m = String(data.bill || '').trim().match(LATE_REASON_BILL_RE);
  if ((!LATE_REASON_CODES.has(reason) && reason !== 'ASK') || !m) return { invalid: true };
  return { reason, billId: `${m[1]}-${m[2].toUpperCase()}`, roomId: m[2].toUpperCase() };
}

function parseLateReasonText(text) {
  const m = String(text || '').match(LATE_REASON_TEXT_RE);
  if (!m) return null;
  const roomId = parseRoomToken(m[1]);
  if (!roomId) return null;
  const detail = m[2].replace(/\s+/g, ' ').trim().slice(0, 500);
  return { roomId, detail };
}

async function notifyN8nLateReason(env, payload) {
  const url = env.N8N_LATE_REASON_URL || DEFAULT_N8N_LATE_REASON_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) console.error('late_reason_forward_non_200', res.status);
    return res.ok;
  } catch (err) {
    console.error('late_reason_forward_error', String(err));
    return false;
  }
}

// ข้อความ "ส่งสลิปได้เลย" ของค่าเช่า + ปุ่มคลังรูป/กล้อง ผู้เช่าไม่ต้องหาไอคอนแนบรูปเอง
function payRentSlipPromptMessage() {
  return {
    type: 'text',
    text: PAY_RENT_SLIP_PROMPT,
    quickReply: {
      items: [
        { type: 'action', action: { type: 'cameraRoll', label: '🖼 เลือกรูปสลิป' } },
        { type: 'action', action: { type: 'camera', label: '📷 ถ่ายรูป' } }
      ]
    }
  };
}

function parseMoveOutNoticeCommand(text) {
  const t = String(text || '').replace(/เเ/g, 'แ');
  const m = t.match(MOVE_OUT_NOTICE_RE);
  if (!m) return null;
  const roomId = parseRoomToken(m[1]);
  if (!roomId) return null;
  const reason = m[2].replace(/\s+/g, ' ').trim().slice(0, CO_MOVE_OUT_REASON_MAX);
  return { roomId, reason };
}

// "moveout a101" — staff pick the move-out day from LINE's date picker and it
// lands on the mamamansion99 Google Calendar as an all-day event. n8n
// MoveOut_Calendar (H1J0qvTn64nSydJy) keys the event by room, so picking again
// moves the existing event instead of adding a second one.
const DEFAULT_N8N_MOVEOUT_CALENDAR_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/moveout-calendar';
const MOVEOUT_CALENDAR_ACT = 'MOVEOUT_DATE';
const MOVEOUT_CALENDAR_RE = /^\s*move\s*-?\s*out\s*(?:ห้อง\s*)?([AB]\d{3,4})(?!\d)\s*$/i;
// Tenant self-service move-out (n8n MM_MoveOut_Intent). The card comes from
// n8n; its buttons post back act=MOVEOUT_TENANT&step=confirm|pick|cancel and
// n8n checks the presser is the room's tenant, writes Leases/MoveOut_Notices/
// calendar and answers with the messages to reply.
const DEFAULT_N8N_MOVEOUT_TENANT_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/moveout-tenant';
const MOVEOUT_TENANT_ACT = 'MOVEOUT_TENANT';
const MOVEOUT_TENANT_FAIL = '❗ระบบบันทึกการแจ้งย้ายออกไม่สำเร็จ รบกวนลองกดใหม่อีกครั้ง หรือพิมพ์วันที่จะย้ายออกไว้ในแชทนี้ เจ้าหน้าที่จะติดต่อกลับค่ะ';
const MOVEOUT_CALENDAR_DENIED = 'คำสั่งนี้ใช้ได้เฉพาะเจ้าหน้าที่ค่ะ';
const MOVEOUT_CALENDAR_FAIL = '❗ลงปฏิทินไม่สำเร็จ ลองกดเลือกวันใหม่อีกครั้งค่ะ';
const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

function parseMoveOutCalendarCommand(text) {
  const m = String(text || '').match(MOVEOUT_CALENDAR_RE);
  if (!m) return null;
  const roomId = parseRoomToken(m[1]);
  return roomId ? { roomId } : null;
}

function parseMoveOutCalendarPostback(data, params) {
  if (String(data?.act || '').trim().toUpperCase() !== MOVEOUT_CALENDAR_ACT) return null;
  const roomId = parseRoomToken(data.room);
  const date = String(params?.date || '').trim();
  if (!roomId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return { invalid: true };
  return { roomId, date };
}

function isoDateBangkok(date = new Date()) {
  return new Date(date.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

const ROOM_TRANSFER_PREFIX = /^ย้ายห้อง(?:\s|$)/;
const DEFAULT_ROOM_TRANSFER_URL = 'https://script.google.com/macros/s/AKfycbx0AOgMJkZyJc1pm60S9TeLVIKDSUjU1DiR1XUTr8WouT3kO5OTtHIBIdpKsB4qTuKO/exec';
const ROOM_TRANSFER_USAGE = 'พิมพ์ ย้ายห้อง <ห้องเดิม> <ห้องใหม่> <วัน/เดือน> เช่น ย้ายห้อง A999 B999 4/12 สำหรับฝึก';

function parseRoomTransferCommand(text, now = new Date()) {
  const match = /^ย้ายห้อง\s+(\S+)\s+(\S+)\s+(\d{1,2})\/(\d{1,2})$/.exec(text);
  if (!match) return null;
  const from = parseRoomToken(match[1].replace('-', ''));
  const to = parseRoomToken(match[2].replace('-', ''));
  if (!from || !to || from === to) return null;
  const today = isoDateBangkok(now);
  const monthDay = `${match[4].padStart(2, '0')}-${match[3].padStart(2, '0')}`;
  const thisYear = Number(today.slice(0, 4));
  const year = monthDay < today.slice(5) ? thisYear + 1 : thisYear;
  const date = `${year}-${monthDay}`;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return null;
  return { from, to, date };
}

async function handleRoomTransferCommand(env, event, replyToken, chatId, text) {
  if (event?.source?.type !== 'group' || !isCheckinStaffChat(chatId)) return;
  const userId = event.source.userId;
  let reply = 'คำสั่งย้ายห้องใช้ได้เฉพาะเจ้าหน้าที่';
  if (chatLogStaffIds(env).has(userId) || Object.prototype.hasOwnProperty.call(CHECKIN_STAFF_THAI_NAMES, userId)) {
    const command = parseRoomTransferCommand(text);
    reply = command ? await scheduleRoomTransfer(env, command) : ROOM_TRANSFER_USAGE;
  }
  await replyOrPushText(env, replyToken, chatId, reply, 'room_transfer_reply_failed');
}

async function scheduleRoomTransfer(env, command) {
  const { from, to, date } = command;
  const key = String(env.ROOM_TRANSFER_KEY || '').trim();
  if (!key) return 'ระบบย้ายห้องยังตั้งค่าไม่ครบ';

  let result;
  try {
    const response = await fetch(env.ROOM_TRANSFER_URL || DEFAULT_ROOM_TRANSFER_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'room_transfer', key, ...command }),
      signal: AbortSignal.timeout(26000)
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    result = await response.json();
  } catch (err) {
    console.error('room_transfer_request_failed', String(err));
    return 'ระบบยังยืนยันผลการย้ายห้องไม่ได้ ลองพิมพ์คำสั่งเดิมอีกครั้งได้ ระบบจะใช้ใบจองเดิมถ้าบันทึกไปแล้ว';
  }

  if (!result?.ok) {
    const errors = {
      invalid_transfer: ROOM_TRANSFER_USAGE,
      practice_rooms: 'สำหรับฝึกให้ใช้ A999 → B999 เท่านั้น',
      room_not_found: `ไม่พบห้อง ${to}`,
      active_lease_missing: `ไม่พบสัญญาปัจจุบันของห้อง ${from}`,
      line_user_missing: `ห้อง ${from} ยังไม่มีบัญชี LINE ผู้เช่าสำหรับเช็กอิน`,
      room_occupied: `ห้อง ${to} ยังมีผู้เช่าในวันย้าย`,
      room_not_ready: `ห้อง ${to} พร้อมเข้า ${formatThaiDateFromIso(result?.detail)}`,
      reservation_conflict: `มีใบจองที่ชนกับรายการนี้ ${result?.detail || ''}`.trim(),
      room_locked: `ห้อง ${to} ถูกล็อกอยู่ (${result?.detail || ''})`
    };
    if (Object.prototype.hasOwnProperty.call(errors, result?.error)) return errors[result.error];
    console.error('room_transfer_failed', result?.error);
    return 'ระบบยังบันทึกการย้ายห้องไม่สำเร็จ ลองพิมพ์คำสั่งเดิมอีกครั้ง';
  }

  const heading = `${from} → ${to} วันที่ ${formatThaiDateFromIso(date)} เวลา 13:00`;
  if (result.practice) return `🧪 ห้องฝึก ${heading}\nจำลองสร้างใบจอง ล็อกห้องใหม่ และลงวันย้ายออกผ่านแล้ว ไม่มีการบันทึกจริง`;
  const calendar = await notifyN8nMoveOutCalendar(env, { roomId: from, date, byName: 'MM เจ้าหน้าที่' });
  return [
    `ย้ายห้อง ${heading}`,
    `ใบจอง ${result.reservationId} · ล็อกห้องใหม่และลงวันย้ายออกแล้ว`,
    calendar ? 'ลงปฏิทินแล้ว' : 'ยังลงปฏิทินไม่ได้ พิมพ์คำสั่งเดิมซ้ำเพื่อลองอีกครั้ง',
    `วันย้าย เจ้าหน้าที่พิมพ์ co ${from} no แล้วตรวจห้องและเก็บของคืน`,
    `ผู้เช่าพิมพ์ เช็คอินห้อง ${to} จาก LINE ตัวเอง`,
    'คิดยอดตามคู่มือ https://maid-webapp-umber.vercel.app/#/guide/room-transfer'
  ].join('\n');
}

function formatThaiDateFromIso(iso) {
  const [y, m, d] = String(iso || '').split('-').map(Number);
  if (!y || !m || !d) return String(iso || '');
  return `${d} ${THAI_MONTHS_SHORT[m - 1]} ${y + 543}`;
}

function buildMoveOutDatePicker(roomId, now = new Date()) {
  const day = 86400000;
  return {
    type: 'template',
    altText: `เลือกวันย้ายออก ห้อง ${roomId}`,
    template: {
      type: 'buttons',
      text: `🚪 ห้อง ${roomId}\nเลือกวันย้ายออก แล้วระบบจะลง Google Calendar ให้`,
      actions: [{
        type: 'datetimepicker',
        label: '📅 เลือกวันย้ายออก',
        data: `act=${MOVEOUT_CALENDAR_ACT}&room=${roomId}`,
        mode: 'date',
        initial: isoDateBangkok(now),
        min: isoDateBangkok(new Date(now.getTime() - 30 * day)),
        max: isoDateBangkok(new Date(now.getTime() + 365 * day))
      }]
    }
  };
}

function buildMoveOutCalendarReply(result) {
  if (!result?.ok) return MOVEOUT_CALENDAR_FAIL;
  const when = formatThaiDateFromIso(result.date);
  if (result.updated && result.previousDate && result.previousDate !== result.date) {
    return `✅ เลื่อนวันย้ายออก ห้อง ${result.room} ในปฏิทินแล้ว\n${formatThaiDateFromIso(result.previousDate)} → ${when}`;
  }
  return `✅ ลงปฏิทินแล้ว\nห้อง ${result.room} ย้ายออก ${when}`;
}

async function notifyN8nMoveOutCalendar(env, payload) {
  const url = env.N8N_MOVEOUT_CALENDAR_URL || DEFAULT_N8N_MOVEOUT_CALENDAR_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok !== true) {
      console.error('moveout_calendar_failed', res.status);
      return null;
    }
    return data;
  } catch (err) {
    console.error('moveout_calendar_error', String(err));
    return null;
  }
}

async function notifyN8nMoveOutTenant(env, payload) {
  const url = env.N8N_MOVEOUT_TENANT_URL || DEFAULT_N8N_MOVEOUT_TENANT_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(25000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !Array.isArray(data?.messages) || !data.messages.length) {
      console.error('moveout_tenant_failed', res.status);
      return null;
    }
    return data.messages.slice(0, 5);
  } catch (err) {
    console.error('moveout_tenant_error', String(err));
    return null;
  }
}

function parseRoomToken(token) {
  const room = String(token || '').trim().toUpperCase();
  if (!/^[AB]\d{3,4}$/.test(room)) return null;
  return room;
}

// Outsiders rent a parking slot without renting a room, so they have no room
// number to key a command off. VehicleID is the only identifier they own, and
// MM_CarSticker's Prepare node already looks a row up by it.
// Accepts VEH-00041 / VEH41 / veh-41 and normalises to the sheet's own format.
const CAR_VEHICLE_TOKEN_RE = /^VEH-?(\d{1,5})$/i;

function parseVehicleToken(token) {
  const match = String(token || '').trim().match(CAR_VEHICLE_TOKEN_RE);
  if (!match) return null;
  return `VEH-${match[1].padStart(5, '0')}`;
}

function parseCleaningCommand(text) {
  const raw = String(text || '').trim();
  const compact = raw.replace(/\s+/g, '');

  if (raw === 'บริการทำความสะอาด') {
    return { act: 'tenant', roomId: '' };
  }

  const match =
    raw.match(/^ทำความสะอาด\s+([AB]\d{3,4})$/i) ||
    compact.match(/^ทำความสะอาด([AB]\d{3,4})$/i);

  if (match) {
    return { act: 'management', roomId: match[1].toUpperCase() };
  }

  return null;
}

function isCleaningManagementAllowedLineUserId(userId) {
  return CLEANING_MANAGEMENT_ALLOWED_LINE_USER_IDS.has(String(userId || '').trim());
}

function buildCleaningManagementAckText(roomId) {
  const room = String(roomId || '').trim().toUpperCase() || '-';
  return `รับคำสั่งทำความสะอาดห้อง ${room} แล้วค่ะ กำลังส่งงานให้ทีมทำความสะอาด`;
}

function buildCleaningTenantConfirmFlex() {
  return {
    type: 'flex',
    altText: 'บริการทำความสะอาด 300-500 บาท',
    contents: {
      type: 'bubble',
      size: 'mega',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#155E75',
        paddingAll: '16px',
        contents: [
          {
            type: 'text',
            text: 'บริการทำความสะอาด',
            color: '#FFFFFF',
            weight: 'bold',
            size: 'lg'
          },
          {
            type: 'text',
            text: 'สำหรับผู้เช่ามามาแมนชั่น',
            color: '#CFFAFE',
            size: 'sm',
            margin: 'sm'
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'text',
            text: 'ค่าบริการประมาณ 300-500 บาท',
            weight: 'bold',
            size: 'md',
            color: '#0F172A',
            wrap: true
          },
          {
            type: 'text',
            text: 'ราคาขึ้นอยู่กับขนาดห้องและสภาพหน้างาน ทีมงานจะติดต่อกลับเพื่อแจ้งรายละเอียดและนัดหมาย',
            size: 'sm',
            color: '#475569',
            wrap: true
          },
          {
            type: 'text',
            text: 'หากต้องการให้แอดมินรับเรื่อง กรุณากดยืนยันด้านล่าง',
            size: 'sm',
            color: '#64748B',
            wrap: true
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#155E75',
            action: {
              type: 'postback',
              label: 'ยืนยันขอใช้บริการ',
              data: `act=${CLEANING_TENANT_CONFIRM_ACT}`,
              displayText: 'ยืนยันขอใช้บริการทำความสะอาด'
            }
          }
        ]
      }
    }
  };
}

function extractRoomId(value) {
  const raw = String(value || '').trim().toUpperCase();
  const match = raw.match(/\b([AB]\d{3,4})\b/);
  return match ? match[1] : '';
}

function parseCoAdminShortcut(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const tokens = raw.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  if (tokens[0] === 'co') {
    if (tokens[1] === 'done') {
      if (tokens.length < 3 || tokens.length > 4) return null;
      const roomId = parseRoomToken(tokens[2]);
      if (!roomId) return null;
      const outcome = tokens.length === 4 ? tokens[3] : '';
      if (outcome && !CO_ADMIN_OUTCOME_SET.has(outcome)) return null;
      return {
        type: 'co_done',
        roomId,
        outcome: outcome || null,
        normalizedCommand: outcome ? `co done ${roomId.toLowerCase()} ${outcome}` : `co done ${roomId.toLowerCase()}`
      };
    }

    if (tokens[1] === 'status') {
      if (tokens.length !== 3) return null;
      const roomId = parseRoomToken(tokens[2]);
      if (!roomId) return null;
      return {
        type: 'co_status',
        roomId,
        outcome: null,
        normalizedCommand: `co status ${roomId.toLowerCase()}`
      };
    }

    // co <room> [no|forfeit|waive] [move-out reason...]
    // Anything after the room (and the optional outcome keyword) is a free-text
    // reason the tenant gave for leaving. It is kept in its original case and
    // never part of normalizedCommand, which n8n still matches strictly.
    const roomId = parseRoomToken(tokens[1]);
    if (!roomId) return null;
    const outcome = CO_ADMIN_OUTCOME_SET.has(tokens[2]) ? tokens[2] : '';
    const rawTokens = raw.split(/\s+/).filter(Boolean);
    const reason = rawTokens.slice(outcome ? 3 : 2).join(' ').slice(0, CO_MOVE_OUT_REASON_MAX);
    return {
      type: 'co',
      roomId,
      outcome: outcome || null,
      reason: reason || null,
      normalizedCommand: outcome ? `co ${roomId.toLowerCase()} ${outcome}` : `co ${roomId.toLowerCase()}`
    };
  }

  if (tokens[0] === 'ready') {
    if (tokens.length !== 2) return null;
    const roomId = parseRoomToken(tokens[1]);
    if (!roomId) return null;
    return {
      type: 'ready',
      roomId,
      outcome: null,
      normalizedCommand: `ready ${roomId.toLowerCase()}`
    };
  }

  return null;
}

function buildCoModeCard(roomId, reason) {
  const btn = (label, mode, color) => ({
    type: 'button',
    style: 'primary',
    height: 'sm',
    color,
    action: {
      type: 'postback',
      label,
      data: `act=${CO_MODE_ACT}&room=${roomId}&mode=${mode}`,
      displayText: `co ${roomId} · ${label}`
    }
  });
  const hint = (text) => ({ type: 'text', text, size: 'xs', color: '#888888', wrap: true, margin: 'xs' });
  return {
    type: 'flex',
    altText: `เช็คเอาท์ ห้อง ${roomId} — เลือกแบบ`,
    contents: {
      type: 'bubble',
      size: 'mega',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: `🚪 เช็คเอาท์ ห้อง ${roomId}`, weight: 'bold', size: 'lg' },
          { type: 'text', text: 'ห้องนี้ออกแบบไหนคะ? กดเลือก 1 ปุ่ม', size: 'sm', wrap: true },
          ...(reason ? [{ type: 'text', text: `เหตุผล: ${reason}`, size: 'xs', color: '#666666', wrap: true }] : []),
          { type: 'separator', margin: 'md' },
          hint('✅ อยู่ครบสัญญา → คืนเงินประกัน'),
          hint('⛔ ออกก่อนครบสัญญา → ไม่คืนเงินประกัน'),
          hint('🔁 ย้ายไปห้องอื่นในหอ → ประกันยกไปห้องใหม่')
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          btn('✅ ครบสัญญา คืนประกัน', 'refund', '#2b8a3e'),
          btn('⛔ ออกก่อน ไม่คืนประกัน', 'no', '#c92a2a'),
          btn('🔁 ย้ายห้อง', 'move', '#1c7ed6')
        ]
      }
    }
  };
}

function isCheckoutStartShortcut(shortcut) {
  if (!shortcut || shortcut.type !== 'co') return false;
  return !shortcut.outcome;
}

function requiresCoAdminShortcutPermission(shortcut) {
  return !!shortcut && !isCheckoutStartShortcut(shortcut);
}

function isCoAdminAllowedLineUserId(userId) {
  const normalized = String(userId || '').trim();
  if (!normalized) return false;
  return CO_ADMIN_ALLOWED_LINE_USER_IDS.has(normalized);
}

function isReadyAllowedLineUserId(userId) {
  const normalized = String(userId || '').trim();
  if (!normalized) return false;
  return READY_ALLOWED_LINE_USER_IDS.has(normalized);
}

/** Which roster a co/ready shortcut has to appear on. */
function isShortcutAllowedForUser(shortcut, userId) {
  if (shortcut?.type === 'ready') return isReadyAllowedLineUserId(userId);
  return isCoAdminAllowedLineUserId(userId);
}

// --- Car slot / parking sticker staff commands ---
// Every command below is staff-only. Tenants use the existing parking rich menu.
const CAR_STICKER_BARE_RE = /^\s*(MM-\d{1,4})\s*$/i;
const CAR_STICKER_LABELLED_RE = /^\s*สติกเกอร์\s*(MM[-\s]?\d{1,4})\s*$/i;
const CAR_STICKER_RECEIVE_RE = /^\s*รับสติกเกอร์\s+(\S+)\s*$/i;
const CAR_STICKER_ISSUE_RE = /^\s*ออกสติกเกอร์\s+(\S+)(?:\s+(เงินสด|โอน|ผ่านสลิป|cash|transfer))?\s*$/i;
const CAR_PAYMENT_METHOD_MAP = {
  'ผ่านสลิป': 'SLIP_APPROVED',
  เงินสด: 'CASH',
  cash: 'CASH',
  โอน: 'MOBILE_BANKING',
  transfer: 'MOBILE_BANKING'
};
const CAR_SLOT_REQUEST_RE = /^\s*ขอที่จอด\s+(\S+)(?:\s+(ยืนยัน|confirm))?\s*$/i;
// Outsiders have no room number, so this one takes no argument at all.
// Must be tested before CAR_SLOT_REQUEST_RE, which would otherwise capture
// "คนนอก" as a room token and then quietly fail to parse it.
const CAR_OUTSIDER_REQUEST_RE = /^\s*ขอที่จอด\s*คนนอก\s*$/i;
// Releasing a slot has no trigger of its own today. MM_CarCheckoutWatch only
// notices people leaving a room, so it can never see the two cases that matter
// here: an outsider (who has no room to check out of) and a tenant who sold
// their car but stays. Both leave the permit held forever.
const CAR_RELEASE_RE = /^\s*เลิกจอด\s+(\S+)\s*$/i;
const CAR_HORGANICE_RE = /^\s*horganice\s+(เปิด|ปิด|open|close)\s+(\S+)\s*$/i;
const CAR_HORGANICE_ACTION_MAP = {
  เปิด: 'open',
  open: 'open',
  ปิด: 'close',
  close: 'close'
};
const CAR_PLATE_LOOKUP_RE = /^\s*รถ\s+(.{2,24})$/i;

// ชื่อผู้รับผิดชอบ ตรงกับแท็บ Manager_Id ใน MM_V2
// เก็บชื่อลงชีทแทน LINE ID ดิบ เพราะคอลัมน์พวก StickerIssuedBy มีไว้ให้คนอ่าน
// ส่วน ID ดิบยังถูกเก็บไว้ที่ Vehicle_Events.ActorLineUserId สำหรับตรวจย้อน
const CAR_STAFF_NAMES = {
  Ue90558b73d62863e2287ac32e69541a3: 'Ma',
  U193cae8dd9197f7d4bd6ada8046fd98b: 'KP',
  U2855d93e108ccebbef7d1b55ec8827e5: "P'Koy",
  U9293d43980e98649e20c8759a2c2d7f0: "P'Yu"
};

function carStaffName(userId) {
  return CAR_STAFF_NAMES[String(userId || '').trim()] || '';
}

function isCarAdminAllowedLineUserId(env, userId) {
  const normalized = String(userId || '').trim();
  if (!normalized) return false;
  const configured = String(env?.CAR_ADMIN_LINE_USER_IDS || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (configured.length) return configured.includes(normalized);
  return CO_ADMIN_ALLOWED_LINE_USER_IDS.has(normalized);
}

// Order matters: the specific sticker verbs are checked before the generic
// "รถ <plate>" lookup so a plate search never swallows an issue command.
function parseCarCommand(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const labelled = raw.match(CAR_STICKER_LABELLED_RE);
  if (labelled) {
    return { kind: 'car_lookup', query: labelled[1].replace(/\s+/g, '').toUpperCase() };
  }

  // A bare sticker number must carry the dash, otherwise "MM414" collides with
  // the reservation codes handled by parseBookingCodeCommand.
  const bare = raw.match(CAR_STICKER_BARE_RE);
  if (bare) {
    return { kind: 'car_lookup', query: bare[1].toUpperCase() };
  }

  const issue = raw.match(CAR_STICKER_ISSUE_RE);
  if (issue) {
    // Room first: a room number can never look like a VehicleID, so trying it
    // first keeps the tenant path untouched.
    const roomId = parseRoomToken(issue[1]);
    const vehicleId = roomId ? null : parseVehicleToken(issue[1]);
    if (roomId || vehicleId) {
      // Cash changes hands at the counter at the same moment the sticker does,
      // so the payment method rides along with the issue command instead of
      // living in a separate flow the staff would have to remember.
      const methodToken = String(issue[2] || '').toLowerCase();
      return {
        kind: 'car_sticker',
        action: 'issue',
        roomId,
        vehicleId,
        paymentMethod: CAR_PAYMENT_METHOD_MAP[methodToken] || null
      };
    }
  }

  const receive = raw.match(CAR_STICKER_RECEIVE_RE);
  if (receive) {
    const roomId = parseRoomToken(receive[1]);
    const vehicleId = roomId ? null : parseVehicleToken(receive[1]);
    if (roomId || vehicleId) return { kind: 'car_sticker', action: 'lookup', roomId, vehicleId };
  }

  // ยืนยันว่าไปตั้ง (หรือหยุด) เก็บค่าที่จอดในแอป Horganice แล้ว
  // Horganice ไม่มี API จึงต้องให้คนกดยืนยันกลับมาเอง ไม่งั้นชีทไม่มีทางรู้
  const horganice = raw.match(CAR_HORGANICE_RE);
  if (horganice) {
    const action = CAR_HORGANICE_ACTION_MAP[String(horganice[1]).toLowerCase()];
    const vehicleId = String(horganice[2] || '').trim();
    if (action && vehicleId) return { kind: 'car_horganice', action, vehicleId };
  }

  if (CAR_OUTSIDER_REQUEST_RE.test(raw)) {
    return { kind: 'car_outsider_request' };
  }

  const release = raw.match(CAR_RELEASE_RE);
  if (release) {
    const roomId = parseRoomToken(release[1]);
    const vehicleId = roomId ? null : parseVehicleToken(release[1]);
    if (roomId || vehicleId) return { kind: 'car_release', roomId, vehicleId };
  }

  const request = raw.match(CAR_SLOT_REQUEST_RE);
  if (request) {
    const roomId = parseRoomToken(request[1]);
    // A room can legitimately hold two permits, so a second request is a
    // confirmation prompt rather than a hard block.
    if (roomId) return { kind: 'car_slot_request', roomId, confirm: !!request[2] };
  }

  const plate = raw.match(CAR_PLATE_LOOKUP_RE);
  if (plate) {
    const query = plate[1].trim();
    if (query) return { kind: 'car_lookup', query };
  }

  return null;
}

// ยืนยันว่าไปตั้งเก็บเงินรายเดือนของห้องในแอป Horganice แล้ว — ค่าเช่า + ค่าส่วนกลาง
// 200 บาท/เดือน (และที่จอด/ตู้เย็นถ้ามี) หลังผู้เช่าจ่ายค่าเช็คอินเข้ามา
//
// แยกคำสั่งจาก CAR_HORGANICE_RE ที่รับเฉพาะ VehicleID เพราะคนละของกัน: อันนั้นคือ
// ค่าที่จอดของรถคันหนึ่ง อันนี้คือบิลประจำเดือนของห้อง คำว่า "ห้อง" คั่นไว้ให้ regex
// ทั้งสองตัวไม่มีทางกินคำสั่งของกันเอง
const CHECKIN_HORGANICE_RE = /^\s*horganice\s+(?:ห้อง|room)\s+([A-Za-z]\d{3,4})\s*(.*)$/i;

function parseCheckinHorganiceCommand(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const match = CHECKIN_HORGANICE_RE.exec(raw);
  if (!match) return null;

  const roomId = String(match[1] || '').trim().toUpperCase();
  if (!/^[AB]\d{3,4}$/.test(roomId)) return null;

  return { kind: 'checkin_horganice', roomId, note: String(match[2] || '').trim() };
}

// เช็คอิน: ผู้เช่าพิมพ์ "เช็คอินห้อง X" เอง → การ์ดเด้งเข้ากลุ่มเจ้าหน้าที่ มี 2 ปุ่ม
//   📷 ส่งใบคำนวณ — รูปถัดไปของคนกด = ใบคำนวณของห้องนั้น (ใช้ทั้งจ่ายสลิปและเงินสด เป็นข้อมูลอ้างอิงเท่านั้น)
//   💵 รับเงินสด   — พิมพ์ยอด → ถ่ายรูปเงินสด → ปุ่มยืนยัน → n8n ลง Cash_Entry แล้วเดินสายเช็คอินต่อ
// ใช้ได้เฉพาะในกลุ่มเจ้าหน้าที่ ใครในกลุ่มกดก็ได้ (เหมือนปุ่มรูปคีย์การ์ด)
const CHECKIN_CASH_RE = /^\s*เงินสด\s*เช็คอิน\s*(?:ห้อง\s*)?([A-Za-z]\d{3,4})(?:\s+([\d,]+(?:\.\d{1,2})?))?\s*(?:บาท)?\s*$/i;
const CHECKIN_CASH_TTL_SECONDS = 20 * 60;
const CHECKIN_CASH_MIN_AMOUNT = 500;
const CHECKIN_CASH_MAX_AMOUNT = 100000;
const CHECKIN_CASH_OK_ACT = 'checkin_cash_ok';
const CHECKIN_CASH_NO_ACT = 'checkin_cash_no';
const CHECKIN_CASH_START_ACT = 'checkin_cash_start';
const CHECKIN_CALC_START_ACT = 'checkin_calc_start';

// เช็คเอาท์ใช้กลไกเดียวกับเช็คอิน (KV เดียวกัน ปุ่มยืนยันเดียวกัน) ต่างกันที่ state มี flow: 'checkout'
// แล้วส่งเข้า n8n CheckOut_Settle (webhook co-settle) แทน CheckIn
//   📷 ใบคำนวณ — รูปถัดไปของคนกด → Checkout_Flows.CalcPhotoUrl
//   💵 เงินสด   — พิมพ์ยอด → รูปเงินสด → ยืนยัน → Cash_Entry (CHECKOUT_RENT_CASH) + Checkout_Flows.Paid*
// ยอดเช็คเอาท์มักเป็นค่าน้ำไฟ/ค่าเช่ารายวันไม่กี่ร้อย จึงรับตั้งแต่ 1 บาท
const CHECKOUT_CASH_TEXT_RE = /^\s*เงินสด\s*(?:เช็[คก]\s*เอา?[ทต]์|checkout)\s*(?:ห้อง\s*)?([A-Za-z]\d{3,4})(?:\s+([\d,]+(?:\.\d{1,2})?))?\s*(?:บาท)?\s*$/i;
const CHECKOUT_CALC_START_ACT = 'checkout_calc_start';
const CHECKOUT_CASHIN_START_ACT = 'checkout_cashin_start';
// คำถามท้ายการ์ดเช็คเอาท์ "ผู้เช่าต้องจ่ายเพิ่มไหม" — ถามทีละขั้นให้แม่บ้านไม่ต้องจำลำดับ
//   ต้องจ่ายเพิ่ม → รอรูปใบคำนวณ → ได้รูปแล้ว worker ส่งปุ่มเงินสด/โอนต่อให้
//   หอต้องคืนเงิน → รอรูปใบคำนวณ → คืนประกันตามขั้นตอนเดิม
//   ไม่ต้องจ่ายเพิ่ม → n8n บันทึก PaidMethod=NONE
const CHECKOUT_CHARGE_YES_ACT = 'checkout_charge_yes';
const CHECKOUT_CHARGE_REFUND_ACT = 'checkout_charge_refund';
const CHECKOUT_CHARGE_NONE_ACT = 'checkout_charge_none';
// ลิงก์ฟอร์มจากการ์ดในกลุ่มไม่รู้ว่าใครกด (ปุ่ม uri ไม่ส่ง userId) จึงให้กดผ่าน worker ก่อน
// worker รู้ userId → ตอบลิงก์ที่ต่อ &by=<ชื่อ> ให้ ฟอร์มตรวจห้องกรอกชื่อผู้ตรวจเอง
const CHECKOUT_FORM_OPEN_ACT = 'checkout_form_open';

// รับเฉพาะ https บน vercel.app (ฟอร์มเช็คเอาท์ทุกตัวอยู่ที่นั่น) กันปุ่มถูกใช้เป็นตัวเด้งไปเว็บอื่น
function buildStaffFormUrl(rawUrl, staffName) {
  let url;
  try {
    url = new URL(String(rawUrl || ''));
  } catch {
    return '';
  }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.vercel.app')) return '';
  const name = String(staffName || '').trim().slice(0, 40);
  if (name) url.searchParams.set('by', name);
  return url.toString();
}

function buildStaffFormLinkMessage(roomId, label, url, staffName) {
  return {
    type: 'flex',
    altText: `${label} ห้อง ${roomId}`,
    contents: {
      type: 'bubble',
      size: 'kilo',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          { type: 'text', text: `${label} ห้อง ${roomId}`, weight: 'bold', size: 'lg', wrap: true },
          { type: 'text', text: `ผู้ตรวจ: ${staffName}`, size: 'md', color: '#555555', wrap: true },
          {
            type: 'button',
            style: 'primary',
            color: '#2f6fed',
            action: { type: 'uri', label: 'กดเปิดฟอร์ม', uri: url }
          }
        ]
      }
    }
  };
}
const CHECKOUT_SETTLE_MIN_AMOUNT = 1;
const DEFAULT_N8N_CHECKOUT_SETTLE_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/co-settle';

// คืนประกันจากกลุ่มรายจ่าย (n8n CheckOut_Refund j2F3hnhThiaugkLf, webhook co-refund)
// การ์ดห้องละใบ: 📩 ส่งฟอร์มบัญชีให้ผู้เช่า · 📋 คัดลอกเลขบัญชี (clipboard ไม่ผ่าน worker) · 📎 ส่งสลิปคืนเงิน
// ส่งสลิป = อนุมัติ + จ่ายในขั้นเดียว (เจ้าของสั่ง 2026-11-21) รูปถัดไปของคนกดไม่เข้า AI รายจ่าย
const REFUND_SLIP_START_ACT = 'refund_slip_start';
const REFUND_FORM_RESEND_ACT = 'refund_form_resend';
const REFUND_SLIP_TTL_SECONDS = 20 * 60;
const REFUND_EXPENSE_GROUP_ID = 'C2190a9a8cbde42b097a9d2fd0c1599bc';
const REFUND_TEST_GROUP_ID = 'Ce27a96b5397dbdad51077d0ccc2c1d4c'; // กลุ่มส่วนตัว ใช้กับห้องทดสอบ A999
const DEFAULT_N8N_CHECKOUT_REFUND_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/co-refund';
const REFUND_FLOW_ID_RE = /^CO-[A-Z]\d{3,4}-[A-Z0-9-]{4,40}$/;

function isRefundChat(env, chatId) {
  const id = String(chatId || '');
  return !!id && (id === (env.EXPENSE_GROUP_ID || REFUND_EXPENSE_GROUP_ID) || id === REFUND_TEST_GROUP_ID);
}

function buildRefundSlipWaitKey(groupId, userId) {
  return `refund_slip_wait:${groupId}:${userId}`;
}

function refundRoomFromFlowId(flowId) {
  return String(flowId || '').split('-')[1] || '';
}

function buildRefundSlipPrompt(roomId) {
  return {
    type: 'text',
    text: `📎 ส่งรูปสลิปโอนคืนประกันห้อง ${roomId} มาได้เลยค่ะ\nรูปถัดไปของคุณจะบันทึกเป็นสลิปคืนประกัน (ไม่ลงรายจ่าย) และแจ้งผู้เช่าให้เอง`,
    quickReply: {
      items: [
        { type: 'action', action: { type: 'cameraRoll', label: '🖼️ เลือกสลิปจากอัลบั้ม' } },
        { type: 'action', action: { type: 'camera', label: '📷 ถ่ายรูป' } }
      ]
    }
  };
}

async function notifyN8nCheckoutRefund(env, payload) {
  const url = env.N8N_CHECKOUT_REFUND_URL || DEFAULT_N8N_CHECKOUT_REFUND_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) console.error('checkout_refund_forward_non_200', res.status, payload?.intent || '');
    return res.ok;
  } catch (err) {
    console.error('checkout_refund_forward_error', String(err));
    return false;
  }
}

// ถ่ายใบคำนวณ: ปุ่ม quick reply เปิดกล้อง/อัลบั้มทันที ไม่ต้องหาไอคอนกล้องเอง (ใช้ได้บนมือถือ)
function buildCheckoutCalcPhotoPrompt(roomId) {
  return {
    type: 'text',
    text: `📷 กดปุ่ม "ถ่ายใบคำนวณ" ด้านล่าง แล้วถ่ายรูปใบคำนวณห้อง ${roomId} ส่งมาได้เลยค่ะ`,
    quickReply: {
      items: [
        { type: 'action', action: { type: 'camera', label: '📷 ถ่ายใบคำนวณ' } },
        { type: 'action', action: { type: 'cameraRoll', label: '🖼️ เลือกจากอัลบั้ม' } }
      ]
    }
  };
}

function buildCheckoutPayMethodMessage(roomId) {
  const pb = (label, data, displayText, style, color) => ({
    type: 'button',
    style,
    ...(color ? { color } : {}),
    action: { type: 'postback', label, data, displayText }
  });
  return {
    type: 'flex',
    altText: `ห้อง ${roomId} ผู้เช่าจ่ายยังไง`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          { type: 'text', text: `✅ ได้ใบคำนวณห้อง ${roomId} แล้ว`, weight: 'bold', size: 'md', wrap: true },
          { type: 'text', text: 'ผู้เช่าจ่ายยังไงคะ?', weight: 'bold', size: 'xl', wrap: true },
          pb('💵 จ่ายเงินสด', `act=${CHECKOUT_CASHIN_START_ACT}&room=${roomId}`, `💵 ห้อง ${roomId} จ่ายเงินสด`, 'primary', '#2b8a3e'),
          pb(
            '🏦 โอน (ส่งสลิป)',
            `act=CHECKOUT2&Category=CHECKOUT2&paymentMethod=TRANSFER&room=${roomId}&roomId=${roomId}`,
            `ชำระค่าเช็คเอาท์2 ${roomId}`,
            'primary',
            '#2f6fed'
          )
        ]
      }
    }
  };
}

function staffCashFlowLabel(flow) {
  return flow === 'checkout' ? 'เช็คเอาท์' : 'เช็คอิน';
}

function parseStaffCashAmount(text, flow) {
  if (flow !== 'checkout') return parseCheckinCashAmount(text);
  const raw = String(text || '').trim().replace(/[,\s]/g, '').replace(/บาท$/, '');
  if (!/^\d{1,6}$/.test(raw)) return null;
  const amount = Number(raw);
  if (amount < CHECKOUT_SETTLE_MIN_AMOUNT || amount > CHECKIN_CASH_MAX_AMOUNT) return null;
  return amount;
}

function staffCashAmountHint(flow) {
  const min = flow === 'checkout' ? CHECKOUT_SETTLE_MIN_AMOUNT : CHECKIN_CASH_MIN_AMOUNT;
  return `${min.toLocaleString('en-US')}–${CHECKIN_CASH_MAX_AMOUNT.toLocaleString('en-US')}`;
}

// ชื่อที่โชว์ในการ์ด/ชีต ตาม LINE userId — ไม่อยู่ในนี้ใช้ชื่อ LINE ในกลุ่มแทน
const CHECKIN_STAFF_THAI_NAMES = {
  Ue90558b73d62863e2287ac32e69541a3: 'Ma',
  U193cae8dd9197f7d4bd6ada8046fd98b: 'KP',
  U49a9caf429472da9881a4dc9f403e988: 'KK',
  U2855d93e108ccebbef7d1b55ec8827e5: 'พี่ก้อย',
  U9293d43980e98649e20c8759a2c2d7f0: 'พี่ยุ'
};

async function checkinStaffName(env, ev) {
  const userId = String(ev?.source?.userId || '').trim();
  return CHECKIN_STAFF_THAI_NAMES[userId] || (await getLineDisplayName(env, ev)) || 'เจ้าหน้าที่';
}

function isCheckinStaffChat(chatId) {
  return String(chatId || '') === CHECKIN_CASH_STAFF_GROUP_ID;
}

function parseCheckinCashCommand(text) {
  const raw = String(text || '').trim();
  const checkinMatch = CHECKIN_CASH_RE.exec(raw);
  const match = checkinMatch || CHECKOUT_CASH_TEXT_RE.exec(raw);
  if (!match) return null;
  const flow = checkinMatch ? 'checkin' : 'checkout';
  const roomId = String(match[1] || '').trim().toUpperCase();
  if (!/^[AB]\d{3,4}$/.test(roomId)) return null;
  const amount = match[2] ? parseStaffCashAmount(match[2], flow) : null;
  return { kind: 'checkin_cash', roomId, amount, flow };
}

// null = ไม่ใช่ตัวเลขที่รับได้ (ตัวเลขล้วน ไม่มีทศนิยม ในช่วงที่สมเหตุสมผล)
function parseCheckinCashAmount(text) {
  const raw = String(text || '').trim().replace(/[,\s]/g, '').replace(/บาท$/, '');
  if (!/^\d{3,6}$/.test(raw)) return null;
  const amount = Number(raw);
  if (amount < CHECKIN_CASH_MIN_AMOUNT || amount > CHECKIN_CASH_MAX_AMOUNT) return null;
  return amount;
}

function buildCheckinCashWaitKey(userId, chatId) {
  return `checkin_cash_wait:${userId || chatId || 'unknown'}`;
}

// รอรูปจากคนกดปุ่ม: { kind: 'calc' | 'cash', roomId, amount? }
function buildCheckinPhotoWaitKey(groupId, userId) {
  return `checkin_photo_wait:${groupId}:${userId}`;
}

function buildCheckinCashConfirmKey(nonce) {
  return `checkin_cash_confirm:${nonce}`;
}

async function signedLineImageUrls(env, messageId) {
  const origin = currentWorkerOrigin();
  if (!origin || !messageId) return { imageUrl: '', previewUrl: '' };
  return {
    imageUrl: await repairMediaUrl(env, origin, messageId, 'content'),
    previewUrl: await repairMediaUrl(env, origin, messageId, 'preview')
  };
}

async function readCheckinRentNotice(env, roomId, lineUserId) {
  const manualCheck = '⚠️ กรุณาตรวจวันเข้าอยู่และวันเริ่มคิดค่าเช่าจากประวัติการจองก่อนทำใบคำนวณ';
  const url = getWebhookGas(env);
  const workerSecret = getWorkerForwardSecret(env);
  if (!url || !workerSecret) return manualCheck;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ act: 'checkin_rent_notice', roomId, lineUserId, workerSecret }),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) return manualCheck;
    const data = await res.json() as { ok?: boolean; change?: { moveIn: string; rentStart: string } | null };
    if (data?.ok !== true) return manualCheck;
    if (data.change === null) return '';
    const { moveIn, rentStart } = data.change || {};
    if (!isIsoDate(moveIn) || !isIsoDate(rentStart) || rentStart > moveIn) return manualCheck;
    const start = new Date(rentStart + 'T00:00:00Z');
    if (start.toISOString().slice(0, 10) !== rentStart ||
        new Date(moveIn + 'T00:00:00Z').toISOString().slice(0, 10) !== moveIn) return manualCheck;
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    const days = end.getUTCDate() - start.getUTCDate() + 1;
    return [
      '📅 เข้าอยู่ตามนัดใหม่ ' + formatThaiDateFromIso(moveIn),
      '💰 เริ่มคิดค่าเช่า ' + formatThaiDateFromIso(rentStart),
      'ค่าเช่าเดือนแรกถึง ' + formatThaiDateFromIso(end.toISOString().slice(0, 10)) + ' รวม ' + days + ' วัน'
    ].join('\n');
  } catch (err) {
    console.warn('checkin_rent_notice_unavailable', { roomId, error: String(err) });
    return manualCheck;
  }
}

// ห้องฝึกของแม่บ้าน: n8n ข้ามบัญชีรายรับ/เงินสด/สัญญา และส่งข้อความถึงผู้เช่าเข้ากลุ่ม "ผู้เช่าห้อง A999"
const PRACTICE_ROOM_ID = 'A999';
function isPracticeRoom(roomId) {
  return String(roomId || '').trim().toUpperCase() === PRACTICE_ROOM_ID;
}

function buildCheckinStaffStartCard(roomId, startedAtText, rentNotice = '') {
  const button = (label, act, style, color = undefined) => ({
    type: 'button',
    style,
    height: 'sm',
    ...(color ? { color } : {}),
    action: {
      type: 'postback',
      label,
      data: `act=${act}&room=${roomId}`,
      displayText: `${label} ${roomId}`
    }
  });
  return {
    type: 'flex',
    altText: `เริ่มเช็คอิน ห้อง ${roomId}`,
    contents: {
      type: 'bubble',
      size: 'kilo',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          ...(isPracticeRoom(roomId)
            ? [{ type: 'text', text: '🧪 ห้องฝึก — ไม่ลงบัญชี ไม่สร้างสัญญา', size: 'xs', weight: 'bold', color: '#7C3AED', wrap: true }]
            : []),
          { type: 'text', text: `🧾 เริ่มเช็คอิน ห้อง ${roomId}`, weight: 'bold', size: 'md' },
          { type: 'text', text: `เริ่มเมื่อ ${startedAtText} น.`, size: 'sm', color: '#666666' },
          ...(rentNotice ? [{ type: 'text', text: rentNotice, size: 'sm', weight: 'bold', wrap: true, color: '#854D0E' }] : []),
          { type: 'text', text: 'จ่ายเงินสด: รับเงินแล้วกด 💵 · ทุกห้องส่งใบคำนวณด้วย 📷', size: 'xs', color: '#888888', wrap: true }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          button('📷 ส่งใบคำนวณ', CHECKIN_CALC_START_ACT, 'primary', '#2f6fed'),
          button('💵 รับเงินสด', CHECKIN_CASH_START_ACT, 'secondary')
        ]
      }
    }
  };
}

function buildCheckinCashConfirmMessage(roomId, amount, nonce, flow = 'checkin') {
  const amountText = amount.toLocaleString('en-US');
  return {
    type: 'flex',
    altText: `ยืนยันรับเงินสด${staffCashFlowLabel(flow)} ห้อง ${roomId} ${amountText} บาท`,
    contents: {
      type: 'bubble',
      size: 'kilo',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'text', text: `ยืนยันรับเงินสด${staffCashFlowLabel(flow)}`, weight: 'bold', size: 'md' },
          { type: 'text', text: `ห้อง ${roomId}`, size: 'sm', color: '#666666' },
          { type: 'text', text: `${amountText} บาท`, weight: 'bold', size: 'xxl' },
          { type: 'text', text: '📷 รูปเงินสดแนบแล้ว\nตรวจยอดกับเงินที่รับจริงก่อนกด', size: 'sm', color: '#666666', wrap: true }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            action: {
              type: 'postback',
              label: `ยืนยัน ${amountText}`.slice(0, 20),
              data: `act=${CHECKIN_CASH_OK_ACT}&n=${nonce}`,
              displayText: `ยืนยันรับเงินสด ${roomId} ${amountText}`
            }
          },
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: {
              type: 'postback',
              label: 'ยกเลิก',
              data: `act=${CHECKIN_CASH_NO_ACT}&n=${nonce}`,
              displayText: 'ยกเลิก'
            }
          }
        ]
      }
    }
  };
}

function isReturnKeyAllowedLineUserId(userId) {
  const normalized = String(userId || '').trim();
  if (!normalized) return false;
  return RETURN_KEY_ALLOWED_LINE_USER_IDS.has(normalized);
}

function buildBookingFlowKey(userId, chatId) {
  if (userId) return `booking_flow:${userId}`;
  if (chatId) return `booking_flow:${chatId}`;
  return 'booking_flow:unknown';
}

const ACTIVE_FLOW_KEY_PREFIX = 'active_flow:';
const ACTIVE_FLOW_CONTRACT_VERSION = 'latest-command-v2';
const RESERVATION_ACTIVE_FLOW_PHASES = new Set(['await_confirm', 'await_slip', 'confirm_slip', 'await_id', 'confirm_id']);
const RESERVATION_TERMINAL_FLOW_PHASES = new Set(['done', 'completed']);
const ACTIVE_FLOW_OWNER_BINDING = 'ACTIVE_FLOW_OWNER';

function buildActiveFlowOwnerKey(userId, scopeHint = null) {
  const uid = String(userId || '').trim();
  if (!uid) return '';
  const explicitOwnerKey = String(scopeHint?.ownerKey || '').trim();
  if (explicitOwnerKey) return explicitOwnerKey;

  const source = scopeHint?.source || scopeHint?.event?.source || {};
  const scopeType = String(scopeHint?.scopeType || source?.type || 'user').trim().toLowerCase();
  const scopeId = String(
    scopeHint?.scopeId ||
    (scopeType === 'group' ? source?.groupId : (scopeType === 'room' ? source?.roomId : '')) ||
    ''
  ).trim();
  if ((scopeType === 'group' || scopeType === 'room') && scopeId) {
    return `${scopeType}:${scopeId}:user:${uid}`;
  }
  return `user:${uid}`;
}

function hasActiveFlowOwner(env) {
  const namespace = env?.[ACTIVE_FLOW_OWNER_BINDING];
  return !!(
    namespace &&
    typeof namespace.idFromName === 'function' &&
    typeof namespace.get === 'function'
  );
}

async function callActiveFlowOwner(env, ownerKey, action, payload = {}) {
  if (!hasActiveFlowOwner(env) || !ownerKey) return null;
  const namespace = env[ACTIVE_FLOW_OWNER_BINDING];
  const stub = namespace.get(namespace.idFromName(ownerKey));
  const response = await stub.fetch('https://active-flow-owner.internal/state', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ownerKey, ...payload })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result?.ok === false) {
    throw new Error(`active_flow_owner_${action}_failed:${result?.error || response.status}`);
  }
  return result;
}

function buildActiveFlowKey(userId) {
  return `${ACTIVE_FLOW_KEY_PREFIX}${String(userId || '').trim()}`;
}

function createActiveFlowIdentity(event, flowType = 'reservation') {
  const commandTs = Number(event?.timestamp || Date.now());
  const eventId = String(event?.webhookEventId || event?.message?.id || event?.replyToken || '').trim();
  const randomId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const suffix = eventId || randomId;
  return {
    flowId: `${String(flowType || 'flow').trim().toLowerCase()}:${suffix}`,
    // GAS uses an incrementing numeric generation for booking buttons. Keep
    // the command identity in flowId and start every new command at version 1.
    version: '1',
    commandTs
  };
}

function isSameActiveFlow(current, expected) {
  if (!current || !expected) return false;
  const expectedFlowId = String(expected.flowId || '').trim();
  const expectedVersion = String(expected.version || expected.flowVersion || '').trim();
  if (expectedFlowId && String(current.flowId || '').trim() !== expectedFlowId) return false;
  if (expectedVersion && String(current.version || current.flowVersion || '').trim() !== expectedVersion) return false;
  return !!(expectedFlowId || expectedVersion);
}

function getReservationFlowTtlSecondsByPhase(phase) {
  const p = String(phase || '').trim().toLowerCase();
  if (p === 'await_id' || p === 'confirm_id') return BOOKING_ID_TTL_SECONDS;
  return BOOKING_PAYMENT_FLOW_TTL_SECONDS;
}

function parseFlowExpiresAt(value) {
  if (value === null || value === undefined || value === '') return 0;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && numeric > 0) {
    // Accept both epoch seconds and epoch milliseconds at the boundary.
    return numeric < 1e12 ? Math.trunc(numeric * 1000) : Math.trunc(numeric);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isReservationActiveFlowPhase(phase) {
  return RESERVATION_ACTIVE_FLOW_PHASES.has(String(phase || '').trim().toLowerCase());
}

function isReservationFlowScopeMatchEvent(flow, ev) {
  if (!flow || !ev) return false;
  const source = ev.source || {};
  const sourceType = String(source.type || '').trim();
  const userId = String(source.userId || '').trim();
  const flowUserId = String(flow.userId || '').trim();
  const flowScopeType = String(flow.scopeType || '').trim();
  const flowScopeId = String(flow.scopeId || '').trim();
  if (flowUserId && userId && flowUserId !== userId) return false;
  if (!flowScopeType) return true;
  if (flowScopeType === 'user') return sourceType === 'user';
  if (flowScopeType === 'group') return sourceType === 'group' && String(source.groupId || '').trim() === flowScopeId;
  if (flowScopeType === 'room') return sourceType === 'room' && String(source.roomId || '').trim() === flowScopeId;
  return true;
}

async function setActiveFlow(env, userId, flow) {
  const uid = String(userId || '').trim();
  if (!uid || !flow || typeof flow !== 'object') return null;
  const now = Date.now();
  const phase = String(flow.phase || '').trim().toLowerCase() || 'await_slip';
  const ttl = Math.max(1, Number(flow.ttlSeconds) || getReservationFlowTtlSecondsByPhase(phase));
  const requestedExpiresAt = parseFlowExpiresAt(flow.expiresAt);
  const expiresAt = requestedExpiresAt || (now + (ttl * 1000));
  const identity = (flow.flowId && (flow.version || flow.flowVersion))
    ? {
      flowId: String(flow.flowId),
      version: String(flow.version || flow.flowVersion),
      commandTs: Number(flow.commandTs || now)
    }
    : createActiveFlowIdentity(flow.event, flow.flowType || flow.kind || 'reservation');
  const ownerKey = buildActiveFlowOwnerKey(uid, flow);
  const state = {
    flowType: String(flow.flowType || 'reservation').trim().toLowerCase(),
    kind: String(flow.kind || flow.flowType || 'reservation').trim().toLowerCase(),
    phase,
    code: flow.code ? String(flow.code).trim().toUpperCase() : '',
    scopeType: String(flow.scopeType || 'user').trim(),
    scopeId: String(flow.scopeId || '').trim(),
    userId: uid,
    ownerKey,
    flowId: identity.flowId,
    version: identity.version,
    flowVersion: identity.version,
    commandTs: identity.commandTs,
    commandEventId: String(flow.commandEventId || flow.event?.webhookEventId || '').trim(),
    context: flow.context && typeof flow.context === 'object' ? flow.context : {},
    ts: now,
    expiresAt
  };
  if (hasActiveFlowOwner(env)) {
    // A newly delivered LINE event is the user's latest explicit command and
    // must be allowed to replace poisoned/future-dated state left by an older
    // deployment. Only redeliveries retain timestamp-based stale protection.
    const force = flow.event?.deliveryContext?.isRedelivery !== true;
    const result = await callActiveFlowOwner(env, ownerKey, 'replace', { flow: state, force });
    return result?.accepted === false ? null : (result?.flow || state);
  }

  // Local/unit-test fallback. Production is configured with the Durable
  // Object above; KV remains only a backwards-compatible development path.
  const current = await kvGet(env, buildActiveFlowKey(uid));
  if (
    current &&
    String(current.commandEventId || '') !== String(state.commandEventId || '') &&
    Number(current.commandTs || 0) > Number(state.commandTs || 0)
  ) return null;
  // KV requires a minimum 60-second storage TTL; expiresAt remains exact and
  // is enforced on every read. Production ownership uses the Durable Object.
  const storageTtl = Math.max(60, Math.ceil((expiresAt - now) / 1000));
  await kvPutStrict(env, buildActiveFlowKey(uid), state, storageTtl);
  return state;
}

async function replaceWithReservationFlow(env, event, flow, options = {}) {
  const userId = String(event?.source?.userId || '').trim();
  if (!userId) return null;

  const scopeType = String(event?.source?.type || '').trim() || 'user';
  const scopeId = scopeType === 'group'
    ? String(event?.source?.groupId || '').trim()
    : (scopeType === 'room' ? String(event?.source?.roomId || '').trim() : '');

  const activeFlow = await setActiveFlow(env, userId, {
    ...flow,
    flowType: 'reservation',
    kind: 'reservation',
    event,
    scopeType,
    scopeId
  });
  if (!activeFlow) return null;

  const cleanupPromise = clearUserWorkflowStatesForEvent(
    env,
    event,
    'reservation',
    { preserveActiveFlow: true }
  );
  if (options?.deferLegacyCleanup) {
    return { ...activeFlow, cleanupPromise };
  }
  await cleanupPromise;
  return getActiveFlow(env, userId, activeFlow);
}

async function getActiveFlow(env, userId, scopeHint = null) {
  const uid = String(userId || '').trim();
  if (!uid) return null;
  const ownerKey = buildActiveFlowOwnerKey(uid, scopeHint);
  if (hasActiveFlowOwner(env)) {
    const result = await callActiveFlowOwner(env, ownerKey, 'get');
    return result?.flow || null;
  }
  const key = buildActiveFlowKey(uid);
  const flow = await kvGet(env, key);
  if (!flow) return null;
  const expiresAt = Number(flow.expiresAt || 0);
  if (expiresAt && Date.now() > expiresAt) {
    await kvDel(env, key);
    return null;
  }
  return flow;
}

async function clearActiveFlow(env, userId, scopeHint = null) {
  const uid = String(userId || '').trim();
  if (!uid) return;
  const ownerKey = buildActiveFlowOwnerKey(uid, scopeHint);
  if (hasActiveFlowOwner(env)) {
    await callActiveFlowOwner(env, ownerKey, 'clear');
    return;
  }
  await kvDel(env, buildActiveFlowKey(uid));
}

async function updateActiveFlowIfCurrent(env, userId, expected, patch = {}) {
  const uid = String(userId || '').trim();
  const ownerKey = buildActiveFlowOwnerKey(uid, expected);
  if (hasActiveFlowOwner(env)) {
    const now = Date.now();
    const ttl = Math.max(
      1,
      Number(patch.ttlSeconds) || getReservationFlowTtlSecondsByPhase(patch.phase || expected?.phase)
    );
    const requestedExpiresAt = parseFlowExpiresAt(patch.expiresAt);
    const expiresAt = requestedExpiresAt || (now + (ttl * 1000));
    const result = await callActiveFlowOwner(env, ownerKey, 'updateIfCurrent', {
      expected: {
        flowId: String(expected?.flowId || ''),
        version: String(expected?.version || expected?.flowVersion || '')
      },
      patch: {
        ...patch,
        version: String(patch.version || patch.flowVersion || (
          patch.preserveVersion
            ? expected?.version
            : String(Math.max(1, Number(expected?.version || 1)) + 1)
        )),
        flowVersion: String(patch.version || patch.flowVersion || (
          patch.preserveVersion
            ? expected?.version
            : String(Math.max(1, Number(expected?.version || 1)) + 1)
        )),
        ts: now,
        expiresAt
      }
    });
    return result?.updated ? (result.flow || null) : null;
  }

  const current = await getActiveFlow(env, uid, expected);
  if (!isSameActiveFlow(current, expected)) return null;
  return setActiveFlow(env, userId, {
    ...current,
    ...patch,
    flowId: current.flowId,
    version: String(patch.version || patch.flowVersion || (
      patch.preserveVersion
        ? current.version
        : String(Math.max(1, Number(current.version || 1)) + 1)
    )),
    commandTs: current.commandTs,
    ttlSeconds: patch.ttlSeconds || getReservationFlowTtlSecondsByPhase(patch.phase || current.phase)
  });
}

async function clearActiveFlowIfCurrent(env, userId, expected) {
  const uid = String(userId || '').trim();
  const ownerKey = buildActiveFlowOwnerKey(uid, expected);
  if (hasActiveFlowOwner(env)) {
    const result = await callActiveFlowOwner(env, ownerKey, 'clearIfCurrent', {
      expected: {
        flowId: String(expected?.flowId || ''),
        version: String(expected?.version || expected?.flowVersion || '')
      }
    });
    return !!result?.cleared;
  }
  const current = await getActiveFlow(env, userId, expected);
  if (!isSameActiveFlow(current, expected)) return false;
  await clearActiveFlow(env, userId, expected);
  return true;
}

function buildReservationForwardPayload(event, flow) {
  const version = String(flow?.version || flow?.flowVersion || '').trim();
  const code = String(flow?.code || '').trim().toUpperCase();
  const phase = String(flow?.phase || '').trim().toLowerCase();
  const lineUserId = String(event?.source?.userId || flow?.userId || '').trim();
  const metadata = {
    contract: ACTIVE_FLOW_CONTRACT_VERSION,
    flowType: 'reservation',
    kind: 'reservation',
    flowId: String(flow?.flowId || '').trim(),
    flowVersion: version,
    version,
    phase,
    flowPhase: phase,
    lineUserId,
    bookingCode: code,
    reservationId: code,
    webhookEventId: String(event?.webhookEventId || '').trim(),
    messageId: String(event?.message?.id || '').trim()
  };
  const forwardedEvent = {
    ...event,
    // GAS forwarded-event handlers consume event-local metadata. Keeping the
    // same fields at the request root preserves compatibility with admin APIs.
    reservationFlow: metadata,
    workerFlow: metadata,
    flowId: metadata.flowId,
    flowVersion: metadata.flowVersion,
    version: metadata.version,
    phase: metadata.phase,
    bookingCode: metadata.bookingCode,
    reservationId: metadata.reservationId
  };
  return {
    events: [forwardedEvent],
    reservationFlow: metadata,
    flowId: metadata.flowId,
    flowVersion: version,
    version,
    phase,
    lineUserId,
    bookingCode: code,
    reservationId: code,
    webhookEventId: metadata.webhookEventId,
    messageId: metadata.messageId
  };
}

function getReservationFlowAck(data) {
  const ack = data?.reservationFlow && typeof data.reservationFlow === 'object'
    ? data.reservationFlow
    : data;
  if (!ack || typeof ack !== 'object') return null;
  const phase = String(ack.flowPhase || ack.phase || '').trim().toLowerCase();
  const flowExpiresAt = parseFlowExpiresAt(ack.flowExpiresAtMs || ack.flowExpiresAt || ack.expiresAt);
  const expiredByAbsoluteDeadline = flowExpiresAt > 0 && flowExpiresAt <= Date.now();
  const clearActiveFlow = ack.clearActiveFlow === true ||
    String(ack.clearActiveFlow || '').trim().toLowerCase() === 'true' ||
    expiredByAbsoluteDeadline;
  const terminal = RESERVATION_TERMINAL_FLOW_PHASES.has(phase) || clearActiveFlow;
  if (!isReservationActiveFlowPhase(phase) && !terminal) return null;
  const ttlHint = Number(ack.flowTtlSeconds);
  const ttlSeconds = flowExpiresAt > Date.now()
    ? Math.max(1, Math.ceil((flowExpiresAt - Date.now()) / 1000))
    : (Number.isFinite(ttlHint) && ttlHint > 0
      ? ttlHint
      : getReservationFlowTtlSecondsByPhase(phase));
  return {
    phase,
    terminal,
    clearActiveFlow,
    outcome: String(ack.outcome || ack.result || ack.status || '').trim().toLowerCase(),
    flowId: String(ack.flowId || '').trim(),
    version: String(ack.flowVersion || ack.version || '').trim(),
    code: String(ack.reservationId || ack.bookingCode || ack.code || '').trim().toUpperCase(),
    ttlSeconds,
    expiresAt: flowExpiresAt || 0
  };
}

async function syncReservationFlowFromGasAck(env, userId, expected, data, fallbackPhase = '') {
  if (!userId || !expected) return null;
  const ack = getReservationFlowAck(data);
  // Phase inference from HTTP success was the source of state loss. A booking
  // transition is accepted only when GAS returns its structured flow result.
  if (!ack) return null;
  const phase = ack.phase || String(fallbackPhase || '').trim().toLowerCase();
  if (ack.terminal) return null;
  if (!isReservationActiveFlowPhase(phase)) return null;
  if (ack?.flowId && ack.flowId !== String(expected.flowId || '')) return null;
  if (!ack?.flowId || !ack?.version) return null;
  if (ack?.code && expected?.code && ack.code !== String(expected.code).trim().toUpperCase()) return null;
  return updateActiveFlowIfCurrent(env, userId, expected, {
    phase,
    code: ack?.code || expected.code || '',
    version: ack?.version || expected.version,
    preserveVersion: !ack?.version,
    ttlSeconds: ack?.ttlSeconds || getReservationFlowTtlSecondsByPhase(phase),
    expiresAt: ack?.expiresAt || undefined
  });
}

// GAS owns the booking flow. When its ack names a different flow identity
// than the worker holds (the customer acted on a GAS push before the worker
// stored the previous ack), adopt GAS's flow instead of rejecting — as long
// as it is the same booking and not an older version of the stored flow.
async function adoptReservationFlowFromGasAck(env, userId, ev, gasAck, codeHint = '') {
  const uid = String(userId || '').trim();
  if (!uid || !gasAck || gasAck.terminal || !gasAck.flowId || !gasAck.version) return null;
  if (!isReservationActiveFlowPhase(gasAck.phase)) return null;
  const code = gasAck.code || String(codeHint || '').trim().toUpperCase();
  if (!code) return null;
  const current = await getActiveFlow(env, uid, ev);
  if (current) {
    const kind = String(current.kind || current.flowType || '').trim().toLowerCase();
    if (kind !== 'reservation') return null;
    if (current.code && String(current.code).trim().toUpperCase() !== code) return null;
    if (
      String(current.flowId || '') === gasAck.flowId &&
      Number(current.version || current.flowVersion || 0) > Number(gasAck.version || 0)
    ) return null;
  }
  return setActiveFlow(env, uid, {
    flowType: 'reservation',
    kind: 'reservation',
    phase: gasAck.phase,
    code,
    event: ev,
    flowId: gasAck.flowId,
    version: gasAck.version,
    flowVersion: gasAck.version,
    ttlSeconds: gasAck.ttlSeconds || getReservationFlowTtlSecondsByPhase(gasAck.phase),
    ...(gasAck.expiresAt ? { expiresAt: gasAck.expiresAt } : {})
  });
}

const COMMAND_INVISIBLE_CHAR_RE = /[\u200B-\u200D\u2060\uFEFF\u202A-\u202E\u2066-\u2069]/g;

function normalizeCommandText(text) {
  return String(text || '')
    .normalize('NFKC')
    // NFKC decomposes Thai SARA AM (ำ) into NIKHAHIT + SARA AA. Recompose it
    // so normalized input still matches the Thai command literals below.
    .replace(/\u0E4D\u0E32/g, '\u0E33')
    .replace(COMMAND_INVISIBLE_CHAR_RE, '')
    .replace(/\u00A0/g, ' ')
    .trim();
}

function parseBookingCodeCommand(text) {
  const compact = normalizeCommandText(text).replace(/\s+/g, '').toUpperCase();
  const match = /^#?MM(\d{3,})$/.exec(compact);
  return match ? `#MM${match[1]}` : null;
}

function extractBookingCode(text) {
  const normalized = normalizeCommandText(text).replace(/\s+/g, '');
  const match = /MM\d{3,}/i.exec(normalized);
  if (!match) return null;
  const code = match[0].toUpperCase();
  return code.startsWith('#') ? code : `#${code}`;
}

function withCanonicalTextEvent(event, text) {
  return {
    ...event,
    message: {
      ...(event?.message || {}),
      text
    }
  };
}

const PREBOOK_BIND_TTL_SECONDS = 180 * 24 * 60 * 60;

function extractPrebookCode(text) {
  const match = /PB\d{3,}/i.exec(text || '');
  if (!match) return null;
  const code = match[0].toUpperCase();
  return code.startsWith('#') ? code : `#${code}`;
}

function buildPrebookUserKey(userId) {
  return `prebook_user:${String(userId || '').trim()}`;
}

function buildPrebookCodeKey(code) {
  const normalized = String(code || '').trim().replace(/^#/, '').toUpperCase();
  return `prebook_code:${normalized}`;
}

const OWNER_APPROVAL_KEYWORD_RE = /^(?:อนุมัติ|ไม่อนุมัติ)\s*(?:เปลี่ยนไลน์|เปลี่ยนไอดีผู้เช่า|line\s*id\s*change)/i;

const AVAILABILITY_REGEXES = [
  /(ห้อง|ตึก)[\s\S]{0,10}(ยัง)?ว่าง/i,
  /(ยัง)?มีห้อง/i,
  /เหลือห้อง/i,
  /ห้องเต็มไหม/i,
  /(ห้อง|ห้องพัก)[\s\S]{0,10}เต็ม[\s\S]{0,10}(รึยัง|หรือยัง|ยัง|ไหม|มั้ย|มั๊ย)/i,
  /เช็ค.*ห้อง/i,
  /ว่างวันไหน/i,
  /ห้อง(วันนี้|พรุ่งนี้)/i
];

// Looser phrasings found in the chat log that never mention ห้อง:
// "มีว่างไหมครับ", "ตอนนี้พอมีว่างไหมครับ", "ยังว่างอยู่ไหมครับ",
// "หอพักเต็มรึยังครับ", "เต็มยังครับ", "ยังมีก้องว่างไหมคะ" (typo). Because
// they are loose they carry their own exclusions for scheduling talk.
const AVAILABILITY_LOOSE_REGEXES = [
  /(มี|ยัง|พอ|เหลือ)[^\n]{0,8}ว่าง[^\n]{0,8}(ไหม|มั้ย|มั๊ย|ม้าย|ป่าว|เปล่า|รึยัง|หรือยัง|อยู่|บ้าง|กี่)/i,
  /(หอ|หอพัก|ก้อง)[^\n]{0,12}(ว่าง|เต็ม)[^\n]{0,8}(ไหม|มั้ย|มั๊ย|ยัง|รึยัง|หรือยัง|อยู่|หรอ|หรือ)/i,
  /^(ยัง)?เต็ม\s*(ยัง|รึยัง|หรือยัง|อยู่|ไหม|มั้ย)/i
];

const AVAILABILITY_EXCLUDE_KEYWORDS = [
  'ห้องกี่คืน',
  'ราคา',
  'เรท',
  'ห้องเดี่ยว',
  'เตียงคู่',
  'สูท',
  'เช็คอิน',
  'เช็คเอาท์',
  'จองเลย',
  'ขอเบอร์จอง'
];

const AVAILABILITY_LOOSE_EXCLUDE_RE = /(ไม่ว่าง|(พี่|ช่าง|แม่บ้าน|ผู้จัดการ|เจ้าของ)(?:(?!ห้อง)\S){0,6}ว่าง|ว่าง(ช่วง|ตอน|กี่โมง)|ที่จอด|จอดรถ|เครื่องซักผ้า|ตู้เย็น)/;

function isAvailabilityQuestion(text) {
  const t = String(text || '');
  if (AVAILABILITY_REGEXES.some((re) => re.test(t))) return true;
  return AVAILABILITY_LOOSE_REGEXES.some((re) => re.test(t)) && !AVAILABILITY_LOOSE_EXCLUDE_RE.test(t);
}

const AVAILABILITY_EXCLUDE_REGEXES = [
  // "พี่ก้อยว่างวันไหนบ้างคะ" asks when a person is free, not about rooms.
  /(พี่|ช่าง|แม่บ้าน|ผู้จัดการ|เจ้าของ)(?:(?!ห้อง)\S){0,6}ว่าง/,
  /room\s*available/i,
  /\bavailability\b/i,
  /book\s*room/i,
  /room\s*(tonight|tomorrow)/i
];

const ROOM_VISIT_REPLY_TEXT = 'สามารถมาเยี่ยมชมมามา แมนชั่นได้ทุกวัน 08:00 น. ถึง 17:00 น. ครับผม';
const ROOM_VISIT_KEYWORDS = new Set([
  'ดูห้อง',
  'ชมห้อง',
  'เข้าไปดู',
  'เข้ามาดู',
  'ชมหอ',
  'ดูหอ'
]);
const ROOM_VISIT_INTENT_RE = /(ดูห้อง|ชมห้อง|เข้าไปดู(?:ห้อง|หอ)?|เข้ามาดู(?:ห้อง|หอ)?|ชมหอ|ดูหอ|ดูห้องตัวอย่าง|ชมห้องตัวอย่าง|นัดดูห้อง|นัดชมห้อง)/i;
const ROOM_VISIT_VERB_RE = /(ดู|ชม|เยี่ยมชม|นัดดู|นัดชม|ขอดู|ขอชม|อยากดู|อยากชม|visit|view|see|tour|walk-?in)/i;
const ROOM_VISIT_TARGET_RE = /(ห้องตัวอย่าง|ห้องพัก|ห้อง|หอ|แมนชั่น|sample\s*room|show\s*room|showroom|room|dorm|mansion)/i;
const ROOM_VISIT_EXCLUDE_RE = /(ห้องน้ำ|ห้องครัว|ห้องเก็บของ|ห้องเครื่อง|ห้องซักผ้า|ห้องแม่บ้าน)/i;

function isRoomVisitIntent(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  const compact = raw.replace(/\s+/g, '');
  const lower = raw.toLowerCase();

  if (ROOM_VISIT_KEYWORDS.has(compact)) return true;
  if (ROOM_VISIT_INTENT_RE.test(compact) || ROOM_VISIT_INTENT_RE.test(lower)) return true;
  if (ROOM_VISIT_EXCLUDE_RE.test(compact) || ROOM_VISIT_EXCLUDE_RE.test(lower)) return false;

  const hasVerb =
    ROOM_VISIT_VERB_RE.test(raw) ||
    ROOM_VISIT_VERB_RE.test(compact) ||
    ROOM_VISIT_VERB_RE.test(lower);
  if (!hasVerb) return false;

  const hasTarget =
    ROOM_VISIT_TARGET_RE.test(raw) ||
    ROOM_VISIT_TARGET_RE.test(compact) ||
    ROOM_VISIT_TARGET_RE.test(lower);
  return hasTarget;
}

// "ขอดูรูปห้อง" also satisfies isRoomVisitIntent (ขอดู + ห้อง), so this must be
// checked first or leads asking for photos get visiting hours instead.
// Phrasings below come from LINE_CHAT_LOGS (Apr–Sep 2026).
const ROOM_TOUR_BASE_URL = 'https://mm-v2.pages.dev';
const ROOM_TOUR_360_URL = `${ROOM_TOUR_BASE_URL}/tour`;
const ROOM_PHOTO_MEDIA_RE = /(รูป|(?<!ส)ภาพ|360|photo|pic|picture|image|วิดีโอ|วีดีโอ|คลิป|video)/i;
const ROOM_PHOTO_TARGET_RE = /(ห้อง|หอ|แมนชั่น|room|dorm|mansion)/i;
// A third of the requests never say ห้อง: "มีรูปไหมคะ", "ขอดูรูปหน่อยคะ",
// "มีภาพภายในมั้ยคะ". Without a target, require asking for a photo as a question.
const ROOM_PHOTO_ASK_RE = /(มี|ขอ|อยากดู|อยากเห็น)[^\n]{0,12}?(รูป|(?<!ส)ภาพ)/;
const ROOM_PHOTO_ASK_END_RE = /(ไหม|มั้ย|มัย|ม้าย|มั๊ย|หน่อย|เพิ่มเติม|ก่อน)/;
// Real untargeted asks are short; a long message mentioning a photo is a
// tenant describing something ("มีรูปว่าส่งแล้ว แต่ไม่มีของ…มั้ยคะ").
const ROOM_PHOTO_ASK_MAX_LENGTH = 45;
// "ถ่ายห้องมาให้ดูคร่าวๆมั้ยคะ" asks for photos; "จะถ่ายให้ดูนะคะ" is a tenant.
const ROOM_PHOTO_TAKE_FOR_ME_RE = /ถ่าย[^\n]{0,12}ให้ดู/;
// Tenants and staff talk about photos they take or attach (inspection, repair,
// slips); those are not requests to see the rooms. "ถ่ายภาพห้องให้ดูได้มั้ย" is.
const ROOM_PHOTO_EXCLUDE_RE = /(ถ่าย(?![^\n]{0,12}ให้ดู)|แนบ|ส่ง(?:รูป|ภาพ|คลิป)[^?]*แล้ว|ไม่มี(?:รูป|ภาพ)|สลิป|ใบเสร็จ|บัตร|พัสดุ|ตู้เย็น|ทองคำรูปพรรณ)/i;
// "ขอดูห้องหน่อยค่ะ" in chat is as often a photo request as a visit. Only a
// date, time or coming-over word makes it clearly a visit.
const ROOM_VIEW_REQUEST_RE = /(ขอ|อยาก)ดู(?:ตัวอย่าง|รายละเอียด|ภายใน)?(?:ใน)?(?:ห้อง|หอ)/;
const ROOM_VISIT_IN_PERSON_RE = /(เข้า|ไป|(?<!ประ)มา|นัด|แวะ|วัน|พรุ่งนี้|เสาร์|อาทิตย์|จันทร์|ตอนนี้|เช้า|บ่าย|เย็น|โมง|จริง|\d)/;

function isRoomPhotoIntent(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;
  const compact = raw.replace(/\s+/g, '');
  if (ROOM_PHOTO_EXCLUDE_RE.test(compact)) return false;
  if (ROOM_PHOTO_TAKE_FOR_ME_RE.test(compact)) {
    return ROOM_PHOTO_TARGET_RE.test(compact) && ROOM_PHOTO_ASK_END_RE.test(compact);
  }
  if (ROOM_PHOTO_MEDIA_RE.test(compact) && ROOM_PHOTO_TARGET_RE.test(compact)) return true;
  return compact.length <= ROOM_PHOTO_ASK_MAX_LENGTH &&
    ROOM_PHOTO_ASK_RE.test(compact) &&
    ROOM_PHOTO_ASK_END_RE.test(compact);
}

function isAmbiguousRoomViewRequest(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  return ROOM_VIEW_REQUEST_RE.test(compact) && !ROOM_VISIT_IN_PERSON_RE.test(compact);
}

// Stills live on the website (images/line) as JPEG: Flex cannot show WebP.
// Prices follow the official rate sheet; keep them in step with ROOM_RENT and
// the /tour page.
const ROOM_PHOTO_CARDS = [
  { image: 'std-1', title: 'ห้องมาตรฐาน · 22 m²', price: '4,000 บาท/เดือน', text: 'เฟอร์นิเจอร์ครบ ห้องน้ำในตัว', anchor: 'standard', tour: true },
  { image: 'corner-1', title: 'ห้องหัวมุม · 23 m²', price: '4,500 บาท/เดือน', text: 'หน้าต่างบานใหญ่ รับแสงธรรมชาติ', anchor: 'corner', tour: true },
  { image: 'bath-1', title: 'ห้องน้ำ', text: 'ห้องน้ำในตัว พร้อมเครื่องทำน้ำอุ่น', anchor: 'bath' },
  { image: 'building-1', title: 'อาคาร & ที่จอดรถ', text: 'ตัวอาคารและลานจอดรถ', anchor: 'building' }
];

function buildRoomPhotoBubble(card) {
  const pageUrl = `${ROOM_TOUR_360_URL}#${card.anchor}`;
  return {
    type: 'bubble',
    size: 'kilo',
    hero: {
      type: 'image',
      url: `${ROOM_TOUR_BASE_URL}/images/line/${card.image}-1024.jpg`,
      size: 'full',
      aspectRatio: '3:2',
      aspectMode: 'cover',
      action: { type: 'uri', label: 'ดูรูปเพิ่ม', uri: pageUrl }
    },
    body: {
      type: 'box',
      layout: 'vertical',
      spacing: 'xs',
      contents: [
        { type: 'text', text: card.title, weight: 'bold', size: 'md', wrap: true },
        ...(card.price ? [{ type: 'text', text: card.price, weight: 'bold', size: 'sm', color: '#3f5fe0' }] : []),
        { type: 'text', text: card.text, size: 'sm', color: '#596b83', wrap: true }
      ]
    },
    footer: {
      type: 'box',
      layout: 'vertical',
      contents: [
        {
          type: 'button',
          style: card.tour ? 'primary' : 'link',
          color: card.tour ? '#3f5fe0' : undefined,
          height: 'sm',
          action: { type: 'uri', label: card.tour ? 'ดูรูปเพิ่ม + 360°' : 'ดูรูปเพิ่ม', uri: pageUrl }
        }
      ]
    }
  };
}

// The rate sheet (rent, deposit, fees, booking) goes last so the photos lead.
// A reply holds at most 5 messages; the visit-hours variant uses 3.
const ROOM_PRICE_SHEET_IMAGE = {
  type: 'image',
  originalContentUrl: `${ROOM_TOUR_BASE_URL}/images/line/price-sheet-v2.jpg`,
  previewImageUrl: `${ROOM_TOUR_BASE_URL}/images/line/price-sheet-v2-preview.jpg`
};

// No intro text: the cards speak for themselves (owner's call, 2026-09-25).
function buildRoomPhotoReply() {
  return [
    {
      type: 'flex',
      altText: `รูปห้องและภาพจำลอง 360° ${ROOM_TOUR_360_URL}`,
      contents: {
        type: 'carousel',
        contents: ROOM_PHOTO_CARDS.map(buildRoomPhotoBubble)
      }
    },
    ROOM_PRICE_SHEET_IMAGE
  ];
}

function isKmitlTravelGuideIntent(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;

  const normalized = raw
    .toLowerCase()
    .replace(/[“”"'`]/g, '')
    .replace(/\s+/g, '');

  const mentionsCampus =
    /(kmitl|สจล|พระจอมเกล้า(?:เจ้าคุณทหาร)?ลาดกระบัง|ลาดกระบัง|ม\.?ลาดกระบัง)/i.test(raw) ||
    /(kmitl|สจล|พระจอมเกล้า(?:เจ้าคุณทหาร)?ลาดกระบัง|ลาดกระบัง|มลาดกระบัง)/i.test(normalized);

  const mentionsSongthaew =
    /(สองแถว|2แถว|รถสองแถว|รถแดง)/i.test(raw) ||
    /(สองแถว|2แถว|รถสองแถว|รถแดง)/i.test(normalized);

  const asksFare =
    /(ราคา|ค่าโดยสาร|กี่บาท|เท่าไหร่|เท่าไร)/i.test(raw) ||
    /(ราคา|ค่าโดยสาร|กี่บาท|เท่าไหร่|เท่าไร)/i.test(normalized);

  const asksDistance =
    /(ระยะทาง|ห่าง|กี่กิโล|กี่โล|กิโลเมตร|ไกลไหม)/i.test(raw) ||
    /(ระยะทาง|ห่าง|กี่กิโล|กี่โล|กิโลเมตร|ไกลไหม)/i.test(normalized);

  const asksRouteOrTransit =
    /(เดินทาง|ไปยังไง|ไปไง|ไปยังงัย|วิธีไป|ทางไป|นั่งอะไร|ขึ้นอะไร|วิ่งผ่าน|ผ่านแถว|ถึงมอ)/i.test(raw) ||
    /(เดินทาง|ไปยังไง|ไปไง|ไปยังงัย|วิธีไป|ทางไป|นั่งอะไร|ขึ้นอะไร|วิ่งผ่าน|ผ่านแถว|ถึงมอ)/i.test(normalized);

  if (mentionsCampus && (asksRouteOrTransit || asksDistance || asksFare || mentionsSongthaew)) return true;
  if (mentionsSongthaew && (asksFare || asksRouteOrTransit || normalized.includes('ถึงมอ'))) return true;

  return false;
}

// Detects general parking interest by requiring the parking keyword plus a basic intent verb.
function isParkingIntent(text) {
  const normalized = (text || '').trim();
  if (!normalized) return false;
  if (/^\s*บริการ\s*ที่จอดรถ\s*$/i.test(normalized)) return true;
  if (/^ขอเช่าที่จอด/i.test(normalized)) return true;
  if (!PARKING_KEYWORD_RE.test(normalized)) return false;
  if (PARKING_INTENT_RE.test(normalized)) return true;
  const hasQuestionWord = QUESTION_WORD_RE.test(normalized);
  const hasAvailabilityWord = PARKING_AVAILABILITY_RE.test(normalized);
  if (hasQuestionWord || hasAvailabilityWord) return true;
  return false;
}

function detectFridgeIntent(text) {
  const raw = (text || '').trim();
  if (!raw) {
    return { matches: false, isAdd: false, isCancel: false, isQuestion: false, isShort: false, hasFridgeWord: false };
  }

  if (/^\s*บริการ\s*ตู้เย็น\s*$/i.test(raw)) {
    return { matches: true, isAdd: false, isCancel: false, isQuestion: true, isShort: false, hasFridgeWord: true };
  }

  const lower = raw.toLowerCase();
  const collapsed = lower.replace(/\s+/g, '');
  const hasFridgeWord =
    FRIDGE_KEYWORD_RE.test(raw) ||
    FRIDGE_KEYWORD_RE.test(lower) ||
    FRIDGE_KEYWORD_RE.test(collapsed);
  if (!hasFridgeWord) {
    return { matches: false, isAdd: false, isCancel: false, isQuestion: false, isShort: false, hasFridgeWord: false };
  }

  const addNearFridge =
    /(เพิ่ม|ขอเพิ่ม|อยากได้|อยากใช้|เอาด้วย|เอาเพิ่ม).{0,12}(ตู้เย็น|ตู้แช่เย็น|ตู้แช่)/i.test(raw) ||
    /(ตู้เย็น|ตู้แช่เย็น|ตู้แช่).{0,12}(เพิ่ม|เอาเพิ่ม|เอาด้วย)/i.test(raw);

  const hasAddVerb = FRIDGE_ADD_VERB_RE.test(raw) || addNearFridge;
  const hasCancelVerb = FRIDGE_CANCEL_VERB_RE.test(raw);
  const hasQuestionVerb = QUESTION_WORD_RE.test(raw) || FRIDGE_QUESTION_RE.test(raw);
  const isShort = raw.length <= 25;

  const matches = hasAddVerb || hasCancelVerb || hasQuestionVerb || isShort;

  return {
    matches,
    isAdd: hasAddVerb,
    isCancel: hasCancelVerb,
    isQuestion: hasQuestionVerb,
    isShort,
    hasFridgeWord
  };
}

function isFridgeIntent(text) {
  return detectFridgeIntent(text).matches;
}

async function pushFridgeCancelNotification(env, ev, text) {
  const to = getFridgeCancelNotifyId(env);
  if (!to) {
    console.warn('pushFridgeCancelNotification: missing target id');
    return false;
  }

  const userId = ev?.source?.userId || 'unknown';
  const chatId = getChatId(ev) || 'unknown';
  const chatType = ev?.source?.type || 'unknown';
  const messageLines = [
    'ผู้เช่าขอยกเลิกตู้เย็น',
    text || '[ไม่ระบุข้อความ]',
    `ผู้ส่ง: ${userId}`,
    `แชท: ${chatId} (${chatType})`
  ].filter(Boolean);

  try {
    await linePushText(env.LINE_ACCESS_TOKEN, to, messageLines.join('\n'));
    return true;
  } catch (err) {
    console.error('pushFridgeCancelNotification error', err);
    return false;
  }
}

function isUtilityInquiry(text) {
  const normalized = (text || '').trim();
  if (!normalized) return false;
  const lower = normalized.toLowerCase();
  const collapsed = lower.replace(/\s+/g, '');

  if (UTILITY_THAI_KEYWORDS.some((kw) => lower.includes(kw))) return true;
  const joinedThaiHints = ['ค่าน้ำค่าไฟ', 'ค่าน้ำไฟ', 'น้ำค่าไฟ', 'น้ำไฟ'];
  if (joinedThaiHints.some((kw) => collapsed.includes(kw))) return true;

  if (UTILITY_EN_KEYWORDS.some((kw) => lower.includes(kw))) return true;
  const englishPair = lower.includes('water') && (lower.includes('electric') || lower.includes('electricity'));
  return englishPair;
}

const UTILITY_RATE_ASK_RE = /(เท่าไ|กี่บาท|คิดยังไง|คิดอย่างไร|คิดแบบไหน|หน่วยละ|ต่อหน่วย|เรท|เรต|อัตรา|ราคา|rate|how much)/i;
// Words that make a utility message about a bill, not the rate.
const UTILITY_BILL_TOPIC_RE = /(บิล|ยอด|เดือนนี้|เดือนก่อน|เดือนที่แล้ว|ทำไม|แพง|เยอะ|เกิน|มิเตอร์|จ่าย|โอน|สลิป|ค้าง|หัก|ผิด|ใบแจ้ง|bill|meter)/i;
const UTILITY_FILLER_RE = /(ค่าน้ำ|ค่าไฟฟ้า|ค่าไฟ|ค่าน้ำประปา|น้ำ|ไฟ|ค่า|สอบถาม|ขอ|ทราบ|หน่อย|ด้วย|ครับผม|ครับ|คับ|ค่ะ|คะ|ค่า|นะ|จ้า|และ|กับ|utilities|utility|[\s\-\/&?.!,ๆ])/gi;

// The canned rate card only answers the rate: "ค่าน้ำค่าไฟเท่าไหร่" or the bare
// keyword. Anything else that mentions ค่าน้ำ/ค่าไฟ is a different question.
function isUtilityRateAsk(text) {
  const normalized = String(text || '').trim();
  if (UTILITY_BILL_TOPIC_RE.test(normalized)) return false;
  if (UTILITY_RATE_ASK_RE.test(normalized)) return true;
  return normalized.replace(UTILITY_FILLER_RE, '') === '';
}

function isRoomRentInquiry(text) {
  const normalized = (text || '').trim().toLowerCase();
  if (!normalized) return false;
  if (/ราคา(?:ห้อง|ห้องพัก)?|(?:ห้อง|ห้องพัก)[\s\S]{0,20}ราคา|ค่าเช่า(?:ห้อง|ห้องพัก)?|(?:ห้อง|ห้องพัก)[\s\S]{0,20}ค่าเช่า/i.test(normalized)) return true;
  if (/(?:ห้อง|ห้องพัก)[\s\S]{0,30}(เท่าไหร่|กี่บาท|ต่อเดือน|เดือนละ)/i.test(normalized)) return true;
  return ['room price', 'room rent', 'rent per month', 'monthly rent'].some((kw) => normalized.includes(kw));
}

function isCheckinChangeIntent(text) {
  const normalized = (text || '').toLowerCase().replace(/\s+/g, '');
  if (!normalized) return false;
  return CHECKIN_CHANGE_KEYWORDS.some(keyword => normalized.includes(keyword));
}

const KEY_RENT_MOBILE_BANKING_TEXT = [
  '📌 กรุณาโอนเงินเข้าบัญชีนี้เท่านั้น',
  '',
  '🏦 ธนาคารทีทีบี (TTB)',
  'เลขที่บัญชี: 760-7258-188',
  'ชื่อบัญชี: ธิมา สุภานุรัตน์',
  ''
].join('\n');

const KEY_RENT_MODE_LABELS = {
  KEY: 'กุญแจ',
  KEYCARD: 'คีย์การ์ด',
  SET: 'ชุดกุญแจ'
};

function normalizeKeyRentMode(modeRaw) {
  const mode = String(modeRaw || '').trim().toUpperCase();
  if (mode === 'KEY' || mode === 'KEYCARD' || mode === 'SET') return mode;
  return '';
}

function keyRentModeLabel(modeRaw) {
  const mode = normalizeKeyRentMode(modeRaw);
  return KEY_RENT_MODE_LABELS[mode] || 'กุญแจ';
}

function normalizeKeyRentPaymentMethod(paymentRaw) {
  const payment = String(paymentRaw || '').trim().toUpperCase();
  if (payment === 'CASH' || payment === 'MOBILE_BANKING') return payment;
  return '';
}

function parseKeyRentPaymentMethod(textRaw) {
  const raw = String(textRaw || '').trim();
  if (!raw) return '';

  const compactLower = raw.toLowerCase().replace(/\s+/g, '');
  if (
    compactLower.endsWith('เงินสด') ||
    compactLower.endsWith('สด') ||
    compactLower.endsWith('cash')
  ) {
    return 'CASH';
  }
  if (
    compactLower.endsWith('โอนจ่าย') ||
    compactLower.endsWith('โอนเงิน') ||
    compactLower.endsWith('โอน') ||
    compactLower.endsWith('bank') ||
    compactLower.endsWith('mobilebanking')
  ) {
    return 'MOBILE_BANKING';
  }
  return '';
}

function buildKeyRentStartInstructionText(env) {
  const override = String(env?.KEY_RENT_START_INSTRUCTION_TEXT || '').trim();
  if (override) return override;
  return [
    'ขั้นตอนขอเช่ากุญแจเพิ่ม',
    '1) เลือกประเภทกุญแจที่ต้องการเช่าจากปุ่มด้านล่าง',
    '2) ระบบจะส่งคำขอไปยังเจ้าหน้าที่อัตโนมัติ',
    '3) เจ้าหน้าที่จะส่งขั้นตอนถัดไปให้ในแชตนี้'
  ].join('\n');
}

function buildKeyRentStartOptionsMessage() {
  return {
    type: 'flex',
    altText: 'เลือกประเภทการเช่ากุญแจ',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '14px',
        backgroundColor: '#0F4C81',
        contents: [
          {
            type: 'text',
            text: 'เช่ากุญแจเพิ่ม',
            color: '#FFFFFF',
            size: 'lg',
            weight: 'bold'
          },
          {
            type: 'text',
            text: 'เลือกแบบที่ต้องการ แล้วระบบจะพาไปขั้นตอนชำระเงินทันที',
            color: '#D6E7F6',
            size: 'xs',
            wrap: true,
            margin: 'sm'
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            cornerRadius: '12px',
            paddingAll: '10px',
            backgroundColor: '#F8FAFC',
            borderColor: '#D9E2EC',
            borderWidth: '1px',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: '🔑 กุญแจ', size: 'sm', weight: 'bold', color: '#0F172A', flex: 4 },
                  { type: 'text', text: '500 บาท', size: 'sm', align: 'end', color: '#0F172A', weight: 'bold', flex: 2 }
                ]
              },
              {
                type: 'text',
                text: 'เหมาะกับผู้ที่ต้องการกุญแจเพิ่มอย่างเดียว',
                size: 'xs',
                color: '#475569',
                wrap: true,
                margin: 'sm'
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            cornerRadius: '12px',
            paddingAll: '10px',
            backgroundColor: '#F8FAFC',
            borderColor: '#D9E2EC',
            borderWidth: '1px',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: '💳 คีย์การ์ด', size: 'sm', weight: 'bold', color: '#0F172A', flex: 4 },
                  { type: 'text', text: '100 บาท', size: 'sm', align: 'end', color: '#0F172A', weight: 'bold', flex: 2 }
                ]
              },
              {
                type: 'text',
                text: 'สำหรับขอคีย์การ์ดเพิ่ม',
                size: 'xs',
                color: '#475569',
                wrap: true,
                margin: 'sm'
              }
            ]
          },
          {
            type: 'box',
            layout: 'vertical',
            cornerRadius: '12px',
            paddingAll: '10px',
            backgroundColor: '#FFF7ED',
            borderColor: '#FDBA74',
            borderWidth: '1px',
            contents: [
              {
                type: 'box',
                layout: 'baseline',
                contents: [
                  { type: 'text', text: '🧩 ชุดกุญแจ', size: 'sm', weight: 'bold', color: '#7C2D12', flex: 4 },
                  { type: 'text', text: '600 บาท', size: 'sm', align: 'end', color: '#7C2D12', weight: 'bold', flex: 2 }
                ]
              },
              {
                type: 'text',
                text: 'รวมกุญแจ + คีย์การ์ด ในครั้งเดียว',
                size: 'xs',
                color: '#9A3412',
                wrap: true,
                margin: 'sm'
              }
            ]
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'secondary',
            action: { type: 'postback', label: 'เช่ากุญแจ', data: 'act=KEY_RENT_START&mode=KEY', displayText: 'เช่ากุญแจ' }
          },
          {
            type: 'button',
            style: 'secondary',
            action: { type: 'postback', label: 'เช่าคีย์การ์ด', data: 'act=KEY_RENT_START&mode=KEYCARD', displayText: 'เช่าคีย์การ์ด' }
          },
          {
            type: 'button',
            style: 'primary',
            color: '#C2410C',
            action: { type: 'postback', label: 'เช่าชุดกุญแจ', data: 'act=KEY_RENT_START&mode=SET', displayText: 'เช่าชุดกุญแจ' }
          }
        ]
      }
    }
  };
}

function buildKeyRentAckText(keyRent) {
  const modeLabel = keyRent?.mode === 'SET'
    ? 'ชุดกุญแจ'
    : (keyRent?.mode === 'KEYCARD' ? 'คีย์การ์ด' : 'กุญแจ');
  const roomLabel = keyRent?.room ? ` ห้อง ${keyRent.room}` : '';
  return `รับคำขอเช่า${modeLabel}${roomLabel} เรียบร้อยแล้ว โปรดรอการตรวจสอบและสร้างบิลสักครู่ค่ะ`;
}

function buildKeyRentSlipPrompt(keyRent) {
  const modeLabel = keyRent?.mode === 'SET'
    ? 'ชุดกุญแจ'
    : (keyRent?.mode === 'KEYCARD' ? 'คีย์การ์ด' : 'กุญแจ');
  const roomLabel = keyRent?.room ? ` ห้อง ${keyRent.room}` : '';
  return `หากชำระค่า${modeLabel}${roomLabel}แล้ว กรุณาส่งสลิปในแชตนี้ได้เลยค่ะ`;
}

function buildKeyRentPaymentMessage(keyRent) {
  const amount = Number(keyRent?.amount || 0);
  const room = keyRent?.room ? `ห้อง ${keyRent.room}` : '';
  const amountLabel = amount > 0 ? `${amount} บาท` : 'ตรวจสอบยอดกับเจ้าหน้าที่';
  const modeLabel = keyRentModeLabel(keyRent?.mode);

  return {
    type: 'flex',
    altText: 'เลือกวิธีชำระค่าเช่ากุญแจ',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        paddingAll: '14px',
        backgroundColor: '#0B4F6C',
        contents: [
          {
            type: 'text',
            text: 'เลือกวิธีชำระเงิน',
            color: '#FFFFFF',
            weight: 'bold',
            size: 'lg'
          },
          {
            type: 'text',
            text: `ค่าเช่า${modeLabel}`,
            color: '#D5EAF2',
            size: 'sm',
            margin: 'sm'
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            spacing: 'sm',
            contents: [
              {
                type: 'box',
                layout: 'vertical',
                flex: 3,
                cornerRadius: '12px',
                paddingAll: '10px',
                backgroundColor: '#F8FAFC',
                borderColor: '#D9E2EC',
                borderWidth: '1px',
                contents: [
                  { type: 'text', text: 'รายการ', size: 'xs', color: '#64748B' },
                  { type: 'text', text: modeLabel, size: 'sm', weight: 'bold', color: '#0F172A', margin: 'xs' }
                ]
              },
              {
                type: 'box',
                layout: 'vertical',
                flex: 3,
                cornerRadius: '12px',
                paddingAll: '10px',
                backgroundColor: '#FFF7ED',
                borderColor: '#FDBA74',
                borderWidth: '1px',
                contents: [
                  { type: 'text', text: 'ยอดชำระ', size: 'xs', color: '#9A3412' },
                  { type: 'text', text: amountLabel, size: 'sm', weight: 'bold', color: '#7C2D12', margin: 'xs' }
                ]
              }
            ]
          },
          room
            ? {
              type: 'box',
              layout: 'horizontal',
              cornerRadius: '10px',
              paddingAll: '10px',
              backgroundColor: '#EEF2FF',
              contents: [
                { type: 'text', text: 'ห้อง', size: 'sm', color: '#3730A3', flex: 2 },
                { type: 'text', text: room.replace(/^ห้อง\s*/, ''), size: 'sm', color: '#1E1B4B', weight: 'bold', align: 'end', flex: 3 }
              ]
            }
            : {
              type: 'text',
              text: 'เลือกรูปแบบการชำระด้านล่างได้เลย',
              size: 'sm',
              color: '#475569',
              wrap: true
            }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'secondary',
            action: { type: 'postback', label: 'เงินสด', data: 'act=KEY_RENT_CASH', displayText: 'ชำระเงินสด' }
          },
          {
            type: 'button',
            style: 'primary',
            color: '#0369A1',
            action: { type: 'postback', label: 'โอนจ่าย', data: 'act=KEY_RENT_BANK', displayText: 'โอนจ่าย' }
          },
          {
            type: 'button',
            style: 'secondary',
            action: { type: 'postback', label: 'ยกเลิก', data: 'act=KEY_RENT_CANCEL', displayText: 'ยกเลิก' }
          }
        ]
      }
    }
  };
}

function parseBuildingRoomToken(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const compact = raw.replace(/\s+/g, '');
  const match = compact.match(/^((?:a|b)|(?:เอ)|(?:บี))(\d{2,4})$/i);
  if (!match) return null;

  const buildingToken = match[1] || '';
  const building = /^a$/i.test(buildingToken) || /^เอ$/i.test(buildingToken)
    ? 'A'
    : (/^b$/i.test(buildingToken) || /^บี$/i.test(buildingToken) ? 'B' : null);
  if (!building) return null;

  return `${building}${match[2]}`;
}

function buildKeyRentDetails(mode, room, rawText) {
  const items = [];
  if (mode === 'SET' || mode === 'KEYCARD') {
    items.push({ assetType: 'KEYCARD', qty: 1, unitPrice: 100, amount: 100 });
  }
  if (mode === 'SET' || mode === 'KEY') {
    items.push({ assetType: 'KEY', qty: 1, unitPrice: 500, amount: 500 });
  }
  if (!items.length) return null;

  const amount = items.reduce((sum, item) => sum + item.amount, 0);
  return { mode, room, items, amount, rawText: rawText || `${mode} ${room}` };
}

// Rent key/keycard/set commands
function parseKeyRent(textRaw) {
  const raw = String(textRaw || '').trim();
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, '');
  const compactNormalized = compact.replace(/^ขอ/, '');

  let mode = null;
  if (compactNormalized.startsWith('เช่าชุดกุญแจ')) mode = 'SET';
  else if (compactNormalized.startsWith('เช่าคีย์การ์ด')) mode = 'KEYCARD';
  else if (compactNormalized.startsWith('เช่ากุญแจ')) mode = 'KEY';
  else return null; // not a rent-key trigger

  const roomMatch = compactNormalized.match(/((?:a|b)|(?:เอ)|(?:บี))(\d{2,4})/i);
  if (!roomMatch) return { error: 'MISSING_ROOM' };
  const room = parseBuildingRoomToken(`${roomMatch[1]}${roomMatch[2]}`);
  if (!room) return { error: 'MISSING_ROOM' };
  const keyRent = buildKeyRentDetails(mode, room, raw);
  if (!keyRent) return null;
  const paymentMethod = parseKeyRentPaymentMethod(raw);
  if (paymentMethod) keyRent.paymentMethod = paymentMethod;
  return keyRent;
}

// Legacy "key A101 20" parser for forgot-key flow
function parseKeyKeyword(text) {
  const raw = normalizeCommandText(text);
  if (!raw) return null;
  if (!/^(คีย์|key)/i.test(raw)) return null;

  const remainder = raw.replace(/^(คีย์|key)/i, '').trim();
  if (!remainder) return null;

  const tokens = remainder.split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return null;

  const amountToken = tokens[tokens.length - 1];
  if (!/^\d+$/.test(amountToken)) return null;
  const amount = parseInt(amountToken, 10);
  if (!Number.isFinite(amount)) return null;

  const buildingRoomRaw = tokens.slice(0, -1).join('');
  const match = buildingRoomRaw.match(/^((?:a|b)|(?:เอ)|(?:บี))(\d{1,4})$/i);
  if (!match) return null;

  const buildingToken = match[1] || '';
  let building = null;
  if (/^a$/i.test(buildingToken) || /^เอ$/i.test(buildingToken)) {
    building = 'A';
  } else if (/^b$/i.test(buildingToken) || /^บี$/i.test(buildingToken)) {
    building = 'B';
  }
  if (!building) return null;

  const room = match[2];
  if (!room) return null;

  return { building, room, amount };
}

async function handleKeyForgotTextCommand(
  env,
  ev,
  replyToken,
  rawText,
  keyForgotPayload,
  onStateReady = () => {}
) {
  const chatId = getChatId(ev);
  const userId = String(ev?.source?.userId || '').trim();
  const stateKey = getStateKey(ev);
  const penaltyKey = `${stateKey}:penalty_flow`;
  const timestamp = new Date().toISOString();
  const commandOwner = userId ? await setActiveFlow(env, userId, {
    flowType: 'key_forgot',
    kind: 'key_forgot',
    phase: 'starting',
    event: ev,
    scopeType: String(ev?.source?.type || '').trim() || 'user',
    scopeId: String(ev?.source?.groupId || ev?.source?.roomId || '').trim(),
    ttlSeconds: PENALTY_FLOW_TTL_SECONDS
  }) : null;

  if (userId && !commandOwner) {
    onStateReady(false);
    console.log('stale_text_command_ignored', {
      kind: 'key_forgot',
      userId,
      webhookEventId: ev?.webhookEventId || ''
    });
    return false;
  }

  const ackText = [
    `รับข้อมูลคีย์ตึก ${keyForgotPayload.building} ห้อง ${keyForgotPayload.room} จำนวน ${keyForgotPayload.amount} แล้วค่ะ กำลังส่งให้เจ้าหน้าที่`,
    'หากชำระแล้ว กรุณาส่งสลิปในแชตนี้ได้เลยค่ะ'
  ].join('\n');
  const ackPromise = replyOrPushText(
    env,
    replyToken,
    chatId,
    ackText,
    'key_forgot_ack_failed'
  );

  const workflowPromise = (async () => {
    const clearedKeys = await clearUserWorkflowStatesForEvent(
      env,
      ev,
      'text_command:key_forgot',
      { preserveActiveFlow: true }
    );
    console.log('text_command_classified', {
      kind: 'key_forgot',
      statePolicy: TEXT_COMMAND_REPLACE_FLOW,
      userId,
      chatId,
      clearedStateCount: clearedKeys.length,
      webhookEventId: ev?.webhookEventId || ''
    });

    const roomId = `${keyForgotPayload.building || ''}${keyForgotPayload.room || ''}`.trim().toUpperCase();
    const penaltyContext = {
      ts: Date.now(),
      chatId,
      userId,
      type: 'Others_payment',
      reason: 'KEY_FORGOT',
      ...(roomId ? { roomId, room: roomId } : {}),
      ...(keyForgotPayload.building
        ? { building: String(keyForgotPayload.building).trim().toUpperCase() }
        : {}),
      amount: Number(keyForgotPayload.amount)
    };
    const activeFlow = userId
      ? await updateActiveFlowIfCurrent(env, userId, commandOwner, {
        flowType: 'key_forgot',
        kind: 'key_forgot',
        phase: 'await_slip',
        context: { penaltyFlow: penaltyContext },
        preserveVersion: true,
        ttlSeconds: PENALTY_FLOW_TTL_SECONDS
      })
      : null;

    if (userId && !activeFlow) {
      onStateReady(false);
      console.log('key_forgot_state_update_stale_ignored', {
        userId,
        chatId,
        flowId: commandOwner?.flowId || ''
      });
      return false;
    }

    const flow = {
      ...penaltyContext,
      ...(activeFlow ? {
        flowId: activeFlow.flowId,
        version: activeFlow.version,
        flowVersion: activeFlow.version
      } : {})
    };
    const mirrorResult = await Promise.allSettled([
      kvPutStrict(env, penaltyKey, flow, PENALTY_FLOW_TTL_SECONDS)
    ]);
    if (mirrorResult[0]?.status === 'rejected') {
      console.warn('key_forgot_kv_mirror_partial_failure', {
        userId,
        chatId,
        flowId: activeFlow?.flowId || '',
        failedMirrors: [{
          key: penaltyKey,
          error: String(mirrorResult[0].reason?.message || mirrorResult[0].reason)
        }]
      });
    }
    onStateReady(true);

    // Legacy n8n contract from 8da308e. Keep this as the unwrapped request
    // body and preserve the field names; the receiver reads them directly.
    const payload = {
      ...keyForgotPayload,
      text: rawText,
      userId: userId || null,
      chatId: chatId || null,
      sourceType: ev?.source?.type || null,
      messageId: ev?.message?.id || null,
      flowId: activeFlow?.flowId || '',
      flowVersion: activeFlow?.version || '',
      version: activeFlow?.version || '',
      receivedAt: timestamp
    };
    const ok = await notifyN8nKeyForgotWebhook(env, payload);
    if (!ok && chatId) {
      const current = userId ? await getActiveFlow(env, userId, activeFlow || ev) : null;
      if (!activeFlow || isSameActiveFlow(current, activeFlow)) {
        await safeLinePushText(
          env.LINE_ACCESS_TOKEN,
          chatId,
          'รับข้อมูลลืมกุญแจแล้ว แต่ระบบแจ้งเจ้าหน้าที่ยังไม่ตอบ กรุณาพิมพ์คำสั่งเดิมอีกครั้งค่ะ',
          'key_forgot_webhook_failure_push_failed'
        );
      }
    }
    return ok;
  })();

  const [, workflowResult] = await Promise.allSettled([ackPromise, workflowPromise]);
  if (workflowResult.status === 'rejected') throw workflowResult.reason;
  return workflowResult.value;
}

const TEXT_COMMAND_REPLACE_FLOW = 'replace_flow';
const TEXT_COMMAND_BYPASS_FLOW = 'bypass_flow';
const TEXT_STATE_CHECKOUT_AMOUNT = 'checkout_cash_amount';
const TEXT_STATE_CHECKOUT_IMAGE = 'checkout_cash_image';
const TEXT_STATE_PARKING_PHONE = 'parking_phone';
const TEXT_STATE_REGISTRATION_ROOM = 'registration_room';
const TEXT_STATE_TENANT_CHANGE_ROOM = 'tenant_change_room';
const TEXT_STATE_PENALTY_REASON = 'penalty_reason';
const TEXT_STATE_PAYMENT_IMAGE = 'payment_image';

// This is the single routing policy for text that represents a new command.
// A known command must never be consumed as input for an older workflow state.
// Commands that start a new workflow replace the sender's old state; information
// commands bypass the old state without canceling it.
function classifyTextCommand(text, options = {}) {
  const raw = String(text || '').trim();
  if (!raw) return null;

  const checkoutPayment = parseCheckoutPaymentText(raw);
  if (checkoutPayment) {
    return { kind: 'checkout_payment', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseCheckinCommand(raw) || parseCheckinRestartCommand(raw)) {
    return { kind: 'checkin', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  // คำสั่งเงินสดเช็คอินต้องไม่ล้าง checkin_flow ที่กำลังรอสลิปของห้องเดียวกัน
  if (parseCheckinCashCommand(raw)) {
    return { kind: 'checkin_cash', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (parseCleaningCommand(raw)) {
    return { kind: 'cleaning', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (options.isOwnerGroup && /โหมดคัดกรอง/i.test(raw)) {
    return { kind: 'screening_config', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (parseRepairCommand(raw)) {
    return { kind: 'repair', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }

  const coAdminShortcut = parseCoAdminShortcut(raw);
  if (coAdminShortcut) {
    return {
      kind: 'co_admin',
      statePolicy: isCheckoutStartShortcut(coAdminShortcut)
        ? TEXT_COMMAND_REPLACE_FLOW
        : TEXT_COMMAND_BYPASS_FLOW
    };
  }

  // Staff confirming a Horganice setup must never disturb whatever flow the
  // group is in the middle of, so it bypasses instead of replacing.
  if (parseCheckinHorganiceCommand(raw)) {
    return { kind: 'checkin_horganice', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }

  // Must be classified before isParkingIntent below, which would otherwise
  // swallow "ขอที่จอด <room>" as a generic parking enquiry.
  const carCommand = parseCarCommand(raw);
  if (carCommand) {
    return {
      kind: carCommand.kind,
      statePolicy: carCommand.kind === 'car_lookup'
        ? TEXT_COMMAND_BYPASS_FLOW
        : TEXT_COMMAND_REPLACE_FLOW
    };
  }

  if (/^\s*จ่าย\s*เงิน\s*มามา\s*แมนชั่น\s*$/i.test(raw)) {
    return { kind: 'payment_menu', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }

  const presetPaymentReason = detectPresetOtherPaymentReason(raw, checkoutPayment);
  if (presetPaymentReason) {
    return { kind: 'preset_payment', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseKeyRent(raw)) {
    return { kind: 'key_rent', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseKeyKeyword(raw)) {
    return { kind: 'key_forgot', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (/เปลี่ยนไอดีผู้เช่า/i.test(raw)) {
    return { kind: 'tenant_id_change', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (raw === 'ลงทะเบียนไอดี') {
    return { kind: 'registration', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseMoveOutCalendarCommand(raw)) {
    return { kind: 'moveout_calendar', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (parseMoveOutNoticeCommand(raw) || MOVE_OUT_BARE_RE.test(raw.replace(/เเ/g, 'แ'))) {
    return { kind: 'moveout_notice', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (parseLeaveReasonText(raw)) {
    return { kind: 'leave_reason', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (parseLateReasonText(raw)) {
    return { kind: 'late_reason', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (isPayRentCommand(raw)) {
    return { kind: 'pay_rent', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (/^\s*(ชำระค่าปรับ|ชำระค่าอื่นๆ)\s*$/i.test(raw)) {
    return { kind: 'penalty_payment', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseCheckoutTrigger(raw)) {
    return { kind: 'checkout', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseReturnKeyTrigger(raw)) {
    return { kind: 'return_key', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (isCheckinChangeIntent(raw)) {
    return { kind: 'checkin_change', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (/^#?\s*PB\d{3,}$/i.test(raw)) {
    return { kind: 'prebook_code', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }
  if (parseBookingCodeCommand(raw)) {
    return { kind: 'booking_code', statePolicy: TEXT_COMMAND_REPLACE_FLOW };
  }

  // Held lead: booking codes above still work, canned info answers do not.
  if (options.leadOnHold) return null;

  const fridgeIntent = detectFridgeIntent(raw);
  if (fridgeIntent.matches) {
    return { kind: 'fridge_info', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (isParkingIntent(raw)) {
    return { kind: 'parking_info', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (ROOM_LABEL_MAP[raw] || FIX_LABEL_MAP[raw]) {
    return { kind: 'menu_label', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }
  if (options.fastReply) {
    return { kind: 'quick_keyword', statePolicy: TEXT_COMMAND_BYPASS_FLOW };
  }

  return null;
}

// A state is allowed to consume text only when the text matches the exact
// input type that state is waiting for. Waiting-for-image states never own text.
function shouldTextStateConsumeInput(stateType, text, commandRoute = null) {
  if (commandRoute) return false;
  const raw = String(text || '').trim();

  if (stateType === TEXT_STATE_CHECKOUT_AMOUNT) {
    return !!parseCheckoutCashAmount(raw);
  }
  if (stateType === TEXT_STATE_PARKING_PHONE) {
    return isValidParkingPhone(normalizeParkingPhone(raw));
  }
  if (stateType === TEXT_STATE_REGISTRATION_ROOM) {
    if (raw === 'ยกเลิก' || raw.toLowerCase() === 'cancel') return true;
    return /^([AB])(\d{3,4})$/i.test(raw.replace(/\s+/g, ''));
  }
  if (stateType === TEXT_STATE_TENANT_CHANGE_ROOM) {
    return !!parseRoomToken(raw.replace(/\s+/g, ''));
  }
  if (stateType === TEXT_STATE_PENALTY_REASON) {
    return !!raw;
  }
  if (stateType === TEXT_STATE_CHECKOUT_IMAGE || stateType === TEXT_STATE_PAYMENT_IMAGE) {
    return false;
  }

  return false;
}

/* =========================
 * 1) KV + Loading helpers
 * ========================= */
function hasKV(env) { return !!(env && env.KV && typeof env.KV.get === 'function'); }
async function kvGet(env, k) { try { if (!hasKV(env)) return null; return await env.KV.get(k, 'json'); } catch (_) { return null; } }
async function kvPutStrict(env, k, v, ttlSeconds) {
  if (!hasKV(env)) throw new Error('missing_kv_binding');
  await env.KV.put(k, JSON.stringify(v), { expirationTtl: ttlSeconds || 7200 });
}
async function kvPut(env, k, v, ttlSeconds) { try { if (!hasKV(env)) return; await env.KV.put(k, JSON.stringify(v), { expirationTtl: ttlSeconds || 7200 }); } catch (_) { /* no-op */ } }
async function kvDel(env, k) { try { if (!hasKV(env)) return; await env.KV.delete(k); } catch (_) { /* no-op */ } }

const SCREENING_CFG_KEY = 'cfg:screening_enabled';

async function cfgGet(env, k) {
  try {
    if (!hasKV(env)) return null;
    return await env.KV.get(k, 'json');
  } catch (_) {
    return null;
  }
}

async function cfgPut(env, k, v) {
  try {
    if (!hasKV(env)) return;
    await env.KV.put(k, JSON.stringify(v));
  } catch (_) {
    // no-op
  }
}

async function getScreeningEnabled(env) {
  const v = await cfgGet(env, SCREENING_CFG_KEY);
  if (typeof v === 'boolean') return v;
  if (v && typeof v.enabled === 'boolean') return v.enabled;
  return false;
}

async function setScreeningEnabled(env, enabled) {
  await cfgPut(env, SCREENING_CFG_KEY, { enabled: !!enabled, updatedAt: Date.now() });
}

const LEAD_TTL_SECONDS = 7 * 24 * 60 * 60;
const leadKey = (userId) => `lead:${userId}`;

async function getLead(env, userId) {
  if (!userId) return null;
  return await kvGet(env, leadKey(userId));
}

async function saveLead(env, userId, lead) {
  if (!userId) return;
  await kvPut(env, leadKey(userId), lead, LEAD_TTL_SECONDS);
}

async function clearLead(env, userId) {
  if (!userId) return;
  await kvDel(env, leadKey(userId));
}

function nowBkkString() {
  return `${formatDateBangkok()} ${formatTimeBangkok()}`;
}

async function lineStartLoading(token, chatId, seconds = 7) {
  if (!chatId) return;
  const secs = Math.max(5, Math.min(seconds, 60));
  await fetch('https://api.line.me/v2/bot/chat/loading/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token },
    body: JSON.stringify({ chatId, loadingSeconds: secs })
  }).catch(console.error);
}

// ---- LINE helpers ----
async function linePushText(channelToken, to, text) {
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${channelToken}`,
    },
    body: JSON.stringify({
      to,                     // userId, groupId, or roomId
      messages: [{ type: 'text', text }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LINE push failed ${res.status} ${res.statusText}: ${body}`);
  }
  logOutboundMessages('push', to, [{ type: 'text', text }], await sentMessagesOf(res));
}

async function safeLinePushText(channelToken, to, text, logLabel = 'line_push_failed') {
  if (!channelToken || !to || !text) return false;
  try {
    await linePushText(channelToken, to, text);
    return true;
  } catch (err) {
    console.error(logLabel, {
      to,
      error: String(err?.message || err)
    });
    return false;
  }
}

async function linePush(channelToken, to, messages) {
  const res = await fetch('https://api.line.me/v2/bot/message/push', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${channelToken}`,
    },
    body: JSON.stringify({ to, messages })
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LINE push failed ${res.status} ${res.statusText}: ${body}`);
  }
  logOutboundMessages('push', to, messages, await sentMessagesOf(res));
}

async function fetchWithRedirect(url, init, bodyString, maxRedirects = 3) {
  let currentUrl = url;
  let options = { ...init };
  if (bodyString !== undefined) {
    options.body = bodyString;
  }

  for (let i = 0; i <= maxRedirects; i += 1) {
    const res = await fetch(currentUrl, options);
    if (![301, 302, 303, 307, 308].includes(res.status)) {
      return res;
    }
    const location = res.headers.get('location');
    if (!location) {
      return res;
    }

    currentUrl = new URL(location, currentUrl).toString();
    options = { ...options };
    if (bodyString !== undefined) {
      options.body = bodyString;
    }
  }

  return fetch(currentUrl, options);
}


// GAS #1: your existing “MM_LineWebhook” (used for LINE webhook traffic)
function getWebhookGas(env) {
  return env.MM_WEBHOOK_URL || '';
}

function getReservationGas(env) {
  // Booking flow endpoint
  return env.CONFIRMBOOKING_URL || '';
}

function getReservationAdminKey(env) {
  return String(env?.ADMIN_API_KEY || '').trim();
}

function getWorkerForwardSecret(env) {
  return String(env?.WORKER_SECRET || env?.MM_WORKER_SECRET || '').trim();
}

// GAS #2: new Move-out API (resolve_token / status / moveout_upsert)
function getMoveoutGas(env) {
  return env.MOVEOUT_GAS_URL || '';
}

function getAutoImgGas(env) {
  return env.AUTO_IMG_URL || '';
}

function getGitRepo(env) {
  return String(env.GITHUB_REPO || env.GIT_REPO || '').trim();
}

function getGitBranch(env) {
  return String(env.GITHUB_BRANCH || env.GIT_BRANCH || 'main').trim() || 'main';
}

function getGitToken(env) {
  return String(env.GITHUB_TOKEN || env.GIT_TOKEN || '').trim();
}

function normalizeGitRepo(repo) {
  const value = String(repo || '').trim();
  if (!value) return '';
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)) {
    throw new Error('invalid GitHub repo format; expected owner/repo');
  }
  return value;
}

async function fetchLatestGitCommit(env, options = {}) {
  const repo = normalizeGitRepo(options.repo || getGitRepo(env));
  if (!repo) {
    throw new Error('missing GITHUB_REPO (expected owner/repo)');
  }

  const branch = String(options.branch || getGitBranch(env)).trim() || 'main';
  const token = getGitToken(env);
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'fragrant-term-4318-worker'
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const endpoint = `https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`;
  const res = await fetch(endpoint, { method: 'GET', headers });
  const bodyText = await res.text();
  let data: Record<string, any> = {};
  try {
    data = JSON.parse(bodyText || '{}');
  } catch (_) {
    data = {};
  }

  if (!res.ok) {
    const message = typeof data?.message === 'string' ? data.message : bodyText.slice(0, 200);
    throw new Error(`github_api_error:${res.status}:${message || 'unknown error'}`);
  }

  const message = String(data?.commit?.message || '');
  const sha = String(data?.sha || '');
  return {
    repo,
    branch,
    sha,
    shortSha: sha ? sha.slice(0, 7) : '',
    message,
    messageTitle: message.split('\n')[0] || '',
    authorName: String(data?.commit?.author?.name || ''),
    authorEmail: String(data?.commit?.author?.email || ''),
    authoredAt: String(data?.commit?.author?.date || ''),
    committedAt: String(data?.commit?.committer?.date || ''),
    url: String(data?.html_url || '')
  };
}


function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Vary': 'Origin'
  };
}

function getN8nPayRentUrl(env) {
  return env.N8N_PAYRENT_URL || '';
}

const DEFAULT_N8N_RENT_KEY_RECEIVER_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/rent-key-receiver';
function getRentKeyReceiverUrl(env) {
  // Env var: N8N_RENT_KEY_RECEIVER_URL (optional). If unset, the default webhook URL above is used.
  return env.N8N_RENT_KEY_RECEIVER_URL || DEFAULT_N8N_RENT_KEY_RECEIVER_URL;
}

async function notifyRentKeyReceiver(env, payload) {
  const url = getRentKeyReceiverUrl(env);
  if (!url) {
    console.warn('notifyRentKeyReceiver: missing webhook URL');
    return false;
  }

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const workerSecret = String(env?.WORKER_SECRET || env?.MM_WORKER_SECRET || '').trim();
  if (workerSecret) {
    headers['x-worker-secret'] = workerSecret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('notifyRentKeyReceiver non-200', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyRentKeyReceiver error', err);
    return false;
  }
}

const DEFAULT_N8N_CONTINUE_TERM_REPLY_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/CONTINUE_TERM_REPLY';
function normalizeRenewalAction(action) {
  const normalized = String(action || '').trim().toUpperCase();
  if (normalized === 'RENEWAL_ADMIN_PICK_SIGNING_FOLLOWUP') {
    return 'RENEWAL_ADMIN_PICK_SIGNING';
  }
  return normalized;
}

function isContinueTermReplyAction(action) {
  const normalized = normalizeRenewalAction(action);
  return (
    normalized === 'RENEWAL_ACCEPT_TERMS' ||
    normalized === 'RENEWAL_ASK_MORE' ||
    normalized === 'RENEWAL_SIGN_SLOT_CONFIRM' ||
    normalized === 'RENEWAL_SIGN_SLOT_CHANGE' ||
    normalized === 'RENEWAL_ADMIN_PICK_SIGNING'
  );
}

// นัดเซ็นต่อสัญญา: ผู้เช่ายืนยันนัด (RENEWAL_ATT_CONFIRM) + เจ้าหน้าที่/แม่บ้านตอบผลนัด (RENEWAL_ATT_OK / _FORM_ISSUE / _NOSHOW)
const DEFAULT_N8N_RENEWAL_ATTENDANCE_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/RENEWAL_ATTENDANCE';
function isRenewalAttendanceAction(action) {
  return String(action || '').trim().toUpperCase().startsWith('RENEWAL_ATT_');
}

function getRenewalPostbackWebhookUrl(env, action) {
  if (isRenewalAttendanceAction(action)) {
    return env.N8N_RENEWAL_ATTENDANCE_URL || DEFAULT_N8N_RENEWAL_ATTENDANCE_URL;
  }
  if (isContinueTermReplyAction(action)) {
    return env.N8N_CONTINUE_TERM_REPLY_URL || DEFAULT_N8N_CONTINUE_TERM_REPLY_URL;
  }
  return env.N8N_RENEWAL_POSTBACK_URL || '';
}

async function fetchLineImageAsDataUrl(channelToken, messageId) {
  if (!channelToken || !messageId) throw new Error('missing token or messageId');
  const res = await fetch(`https://api-data.line.me/v2/bot/message/${messageId}/content`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${channelToken}` }
  });
  if (!res.ok) throw new Error(`line media fetch failed ${res.status}`);
  const ct = res.headers.get('content-type') || 'image/jpeg';
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  const base64 = btoa(binary);
  return `data:${ct};base64,${base64}`;
}

async function reservationAdminCall(env, action, payload) {
  const urlBase = getReservationGas(env);
  const key = getReservationAdminKey(env);
  if (!urlBase || !key) throw new Error('missing reservation admin config');
  const url = `${urlBase}?action=${encodeURIComponent(action)}`;
  const body = JSON.stringify({ ...(payload || {}), key });
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body
  });
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  const data = ct.includes('application/json') ? await res.json().catch(() => ({})) : { text: await res.text() };
  return { ok: res.ok && (data.ok !== false), data };
}

async function reservationAdminCallWithAuthGuard(env, action, payload) {
  const urlBase = getReservationGas(env);
  const key = getReservationAdminKey(env);
  if (!urlBase || !key) {
    throw new Error('missing_reservation_config');
  }
  const res = await reservationAdminCall(env, action, payload);
  if (!res.ok) {
    const err = (res.data && res.data.error) || '';
    if (err === 'unauthorized') throw new Error('reservation_admin_unauthorized');
    if (err && typeof err === 'string' && err.includes('missing_MM_V2_SPREADSHEET_ID')) {
      throw new Error('reservation_missing_sheet');
    }
  }
  return res;
}

// Does this customer still owe a document on an open booking row, and which
// one? Answering this lets a late photo be met with the right button instead
// of vanishing into generic OCR.
async function getPendingDocReservation(env, userId) {
  const uid = String(userId || '').trim();
  if (!uid) return null;
  if (!getReservationGas(env) || !getReservationAdminKey(env)) return null;
  try {
    const res = await reservationAdminCall(env, 'reservation_pending_id', { line_user_id: uid });
    if (!res.ok || res.data?.pending !== true) return null;
    const code = String(res.data?.reservationId || res.data?.code || '').trim().toUpperCase();
    if (!code) return null;
    const kind = String(res.data?.kind || 'id').trim().toLowerCase() === 'slip' ? 'slip' : 'id';
    return { code, kind, room: String(res.data?.room || '').trim() };
  } catch (err) {
    console.error('reservation_pending_id_failed', err);
    return null;
  }
}

// Mirror of the GAS-side prompts: same postback contract, same promise.
function buildSendDocPromptFlex(codeRaw, kindRaw = 'id') {
  const kind = String(kindRaw || 'id').trim().toLowerCase() === 'slip' ? 'slip' : 'id';
  const docLabel = kind === 'slip' ? 'สลิป' : 'รูปบัตรประชาชน';
  const raw = String(codeRaw || '').trim().toUpperCase();
  const displayCode = raw.startsWith('#') ? raw : (raw ? `#${raw}` : '');
  const minutes = Math.round(BOOKING_ID_TTL_SECONDS / 60);
  const windowNote = kind === 'slip'
    ? 'กดปุ่มด้านล่างก่อน แล้วส่งรูปสลิปในแชทนี้ได้เลยค่ะ\nกดปุ่มนี้ตอนไหนก็ได้ก่อนหมดเวลาชำระเงิน'
    : `กดปุ่มด้านล่างก่อน แล้วส่งรูปบัตรประชาชนในแชทนี้ภายใน ${minutes} นาที\nไม่ต้องรีบ กดปุ่มนี้ตอนไหนก็ได้ค่ะ`;
  return {
    type: 'flex',
    altText: `ส่ง${docLabel} ${displayCode}`,
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        paddingAll: '20px',
        contents: [
          { type: 'text', text: `ส่ง${docLabel}`, weight: 'bold', size: 'lg', wrap: true, color: '#333333' },
          {
            type: 'text',
            text: displayCode ? `รหัสจอง ${displayCode}` : 'รหัสจองของคุณ',
            size: 'sm',
            color: '#9CA3AF',
            wrap: true
          },
          {
            type: 'text',
            text: windowNote,
            size: 'sm',
            color: '#666666',
            wrap: true
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#22A844',
            action: {
              type: 'postback',
              label: kind === 'slip' ? 'ส่งสลิปตอนนี้' : 'ส่งบัตรประชาชนตอนนี้',
              data: `act=${kind === 'slip' ? 'send_slip' : 'send_id'}&code=${encodeURIComponent(displayCode.replace(/^#/, ''))}`,
              displayText: kind === 'slip' ? 'ขอส่งสลิปค่ะ' : 'ขอส่งรูปบัตรประชาชนค่ะ'
            }
          }
        ]
      }
    }
  };
}

async function forwardToSpecificGasResult(env, gasUrl, body) {
  const secret = getWorkerForwardSecret(env);
  const payload = { ...body, workerSecret: secret };

  if (!gasUrl || !secret) {
    console.error('forwardToSpecificGas: missing config', { hasUrl: !!gasUrl, hasSecret: !!secret });
    return { ok: false, status: 0, data: {}, text: '', error: 'missing_config' };
  }

  let ok = false, status = 0, text = '', data = {};
  try {
    const bodyString = JSON.stringify(payload);
    const res = await fetchWithRedirect(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Worker-Secret': secret
      },
      body: bodyString
    }, bodyString);
    status = res.status;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const j = await res.json().catch(() => ({}));
      data = j;
      ok = res.ok && (Object.prototype.hasOwnProperty.call(j, 'ok') ? !!j.ok : true);
      text = JSON.stringify(j);
    } else {
      text = await res.text();
      ok = res.ok && text.trim() === 'OK';
    }
  } catch (e) {
    console.error('forwardToSpecificGas error', String(e));
  }
  console.log('forwardToSpecificGas result', { url: (new URL(gasUrl)).host, status, ok, text: ('' + text).slice(0, 200) });
  return { ok, status, data, text };
}

async function forwardToSpecificGas(env, gasUrl, body) {
  const result = await forwardToSpecificGasResult(env, gasUrl, body);
  return !!result.ok;
}

/** Forward any payload to GAS with header+body secret. Returns boolean ok. */
async function forwardToGas(env, body) {
  const gasUrl = getWebhookGas(env);
  const secret = getWorkerForwardSecret(env);
  const payload = { ...body, workerSecret: secret }; // body secret for edge calls

  if (!gasUrl || !secret) {
    console.error('forwardToGas: missing config', { hasUrl: !!gasUrl, hasSecret: !!secret });
    return false;
  }

  let ok = false, status = 0, text = '';
  try {
    const bodyString = JSON.stringify(payload);
    const res = await fetchWithRedirect(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Worker-Secret': secret // header secret for forwarded LINE events
      },
      body: bodyString
    }, bodyString);
    status = res.status;
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const j = await res.json().catch(() => ({}));
      ok = !!j.ok;
      text = JSON.stringify(j);
    } else {
      text = await res.text();
      ok = res.ok && text.trim() === 'OK';
    }
  } catch (e) {
    console.error('forwardToGas fetch error', String(e));
  }
  console.log('forwardToGas result', { status, ok, text: ('' + text).slice(0, 200) });
  return ok;
}

/* =========================
 * 3) Move-out postback @ Edge
 * ========================= */
async function handleMoveoutPostback(env, event, data) {
  const chatId = getChatId(event);
  const replyToken = event?.replyToken || '';
  const stateKey = getStateKey(event);

  const send = async (messages) => {
    if (!replyToken) { console.error('NO_REPLYTOKEN moveout; skip push'); return; }
    try { await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages); }
    catch (e) { console.error('LINE_REPLY_FAIL', String(e)); }
  };

  if (data.act === 'moveout_cancel') {
    try { await kvDel(env, stateKey + ':moveout_flow'); } catch { }
    await send([{ type: 'text', text: 'ยกเลิกขั้นตอนแจ้งออกแล้วค่ะ' }]);
    return true;
  }

  if (data.act === 'moveout_yes') {
    // ❗ Don’t trust postback params. Read from KV.
    const flow = await kvGet(env, stateKey + ':moveout_flow');
    const room = String(flow?.room || '').toUpperCase().trim();
    const iso = String(flow?.dateISO || '').trim();
    const phone = String(flow?.phone || '').trim();

    if (!room || !isIsoDate(iso) || !PHONE_RE.test(phone)) {
      console.error('moveout_yes: invalid or missing KV state', { hasRoom: !!room, hasDate: isIsoDate(iso), hasPhone: PHONE_RE.test(phone) });
      await send([{ type: 'text', text: 'ไม่สามารถยืนยันข้อมูลได้ กรุณาเริ่มขั้นตอนใหม่อีกครั้งค่ะ' }]);
      try { await kvDel(env, stateKey + ':moveout_flow'); } catch { }
      return true;
    }

    // 1) show loading immediately (no text yet)
    await lineStartLoading(env.LINE_ACCESS_TOKEN, chatId, 15);

    // 2) fire GAS synchronously (NO push used)
    const ok = await forwardToGas(env, { act: 'moveout', roomId: room, dateISO: iso, phone, lineUserId: (event?.source?.userId || '') });

    // 3) clear flow state
    try { await kvDel(env, stateKey + ':moveout_flow'); } catch { }

    // 4) single reply with final result (within 1 minute)
    const finalMsg = ok
      ? `✅ รับแจ้งออกแล้ว\nห้อง ${room} จะว่างตั้งแต่ ${iso.split('-').reverse().join('/')}\nเบอร์ติดต่อ: ${maskPhone(phone)}`
      : '❗บันทึกไม่สำเร็จ โปรดลองใหม่หรือติดต่อผู้ดูแลค่ะ';

    await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: finalMsg }]);
    return true;
  }

  return false;
}

/**
 * Strongly-consistent owner for the latest command in one conversation scope.
 * Every mutation is serialized in one Durable Object, so an async callback
 * from an older command cannot clear or overwrite the latest flow.
 */
export class ActiveFlowOwner {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  json(body, status = 200) {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8' }
    });
  }

  async readCurrent(storage = this.state.storage) {
    const current = await storage.get('flow');
    if (!current) return null;
    const expiresAt = Number(current.expiresAt || 0);
    if (expiresAt && expiresAt <= Date.now()) {
      await storage.delete('flow');
      return null;
    }
    return current;
  }

  async fetch(request) {
    if (request.method !== 'POST') return this.json({ ok: false, error: 'method_not_allowed' }, 405);
    let body = {};
    try {
      body = await request.json();
    } catch (_) {
      return this.json({ ok: false, error: 'invalid_json' }, 400);
    }

    const action = String(body?.action || '').trim();
    try {
      if (action === 'get') {
        return this.json({ ok: true, flow: await this.readCurrent() });
      }

      if (action === 'replace') {
        const incoming = body?.flow;
        const force = body?.force === true;
        if (!incoming?.flowId || !incoming?.version) {
          return this.json({ ok: false, error: 'invalid_flow' }, 400);
        }
        const result = await this.state.storage.transaction(async (txn) => {
          const current = await this.readCurrent(txn);
          const sameEvent = !!(
            current?.commandEventId && incoming?.commandEventId &&
            String(current.commandEventId) === String(incoming.commandEventId)
          );
          const sameIdentity = isSameActiveFlow(current, incoming);
          if (sameEvent || sameIdentity) {
            return { accepted: true, idempotent: true, flow: current };
          }
          if (!force && current && Number(current.commandTs || 0) > Number(incoming.commandTs || 0)) {
            return { accepted: false, stale: true, flow: current };
          }
          await txn.put('flow', incoming);
          return { accepted: true, idempotent: false, flow: incoming };
        });
        const expiresAt = Number(result?.flow?.expiresAt || 0);
        if (result?.accepted && expiresAt > Date.now()) {
          await this.state.storage.setAlarm(expiresAt).catch(() => {});
        }
        return this.json({ ok: true, ...result });
      }

      if (action === 'updateIfCurrent') {
        const expected = body?.expected || {};
        const patch = body?.patch || {};
        const result = await this.state.storage.transaction(async (txn) => {
          const current = await this.readCurrent(txn);
          if (!isSameActiveFlow(current, expected)) {
            return { updated: false, flow: current };
          }
          const next = {
            ...current,
            ...patch,
            ownerKey: current.ownerKey,
            userId: current.userId,
            flowId: current.flowId,
            commandTs: current.commandTs,
            commandEventId: current.commandEventId
          };
          await txn.put('flow', next);
          return { updated: true, flow: next };
        });
        const expiresAt = Number(result?.flow?.expiresAt || 0);
        if (result?.updated && expiresAt > Date.now()) {
          await this.state.storage.setAlarm(expiresAt).catch(() => {});
        }
        return this.json({ ok: true, ...result });
      }

      if (action === 'clearIfCurrent') {
        const expected = body?.expected || {};
        const result = await this.state.storage.transaction(async (txn) => {
          const current = await this.readCurrent(txn);
          if (!isSameActiveFlow(current, expected)) {
            return { cleared: false, flow: current };
          }
          await txn.delete('flow');
          return { cleared: true, flow: null };
        });
        if (result.cleared) await this.state.storage.deleteAlarm().catch(() => {});
        return this.json({ ok: true, ...result });
      }

      if (action === 'claimPayRentSlip') {
        const commandTs = Number(body?.commandTs);
        if (!Number.isFinite(commandTs) || commandTs <= 0 || Date.now() - commandTs >= PAY_RENT_WINDOW_MS) {
          return this.json({ ok: true, claimed: false });
        }
        // KV reads and inbox logging can lag. Only one image may claim this command.
        const claimed = await this.state.storage.transaction(async (txn) => {
          const lastClaim = Number(await txn.get('payRentSlipClaim') || 0);
          if (lastClaim >= commandTs) return false;
          await txn.put('payRentSlipClaim', commandTs);
          return true;
        });
        return this.json({ ok: true, claimed });
      }

      if (action === 'clear') {
        await this.state.storage.delete('flow');
        await this.state.storage.deleteAlarm().catch(() => {});
        return this.json({ ok: true, cleared: true, flow: null });
      }

      return this.json({ ok: false, error: 'unknown_action' }, 400);
    } catch (err) {
      console.error('active_flow_owner_error', { action, error: String(err?.message || err) });
      return this.json({ ok: false, error: 'storage_failure' }, 500);
    }
  }

  async alarm() {
    const current = await this.readCurrent();
    if (current?.expiresAt && Number(current.expiresAt) > Date.now()) {
      await this.state.storage.setAlarm(Number(current.expiresAt));
    }
  }
}

/* =========================
 * Room relay: a staff member types "B214 <message>" in the staff group and the
 * message goes 1:1 to the tenant who lives in that room. n8n (MM_Maid_Relay_Lookup)
 * finds the occupant in MM_V2 Overview; the worker pushes it and posts a receipt.
 * ========================= */
const MAID_RELAY_GROUP_IDS = ['C355d5b5c8a01d88bf61296b4e10f1575']; // MM เจ้าหน้าที่
const DEFAULT_N8N_MAID_RELAY_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/maid_relay';
const MAID_RELAY_LOOKUP_TIMEOUT_MS = 15 * 1000;
const MAID_ROOM_RELAY_RE = /^([AB])\s*-?\s*(\d{3})\s+([\s\S]+)$/i;

function parseMaidRoomRelay(text) {
  const match = MAID_ROOM_RELAY_RE.exec(String(text || '').trim());
  if (!match) return null;
  const building = match[1].toUpperCase();
  return { building, roomId: `${building}${match[2]}`, message: match[3].trim() };
}

// Only the MM เจ้าหน้าที่ group may send room relays. 1:1 chats and other groups never match.
function isMaidRelayGroup(ev, chatId) {
  return ev?.source?.type === 'group' && MAID_RELAY_GROUP_IDS.includes(String(ev.source.groupId || ''));
}

/* =========================
 * Staff job list: "จด ..." writes building and repair work to Management!Staff_Tasks
 * through the maid board's Apps Script, "เสร็จ 12" closes it. Must run before the
 * urgent-repair check, or "จด ตู้ไฟมีควัน" would alert the owner as a tenant emergency.
 * ========================= */
const STAFF_TASK_ADD_RE = /^จด(?:งาน)?\s+([\s\S]+)$/;
const STAFF_TASK_SET_RE = /^(เสร็จ|รอช่าง|ไว้ก่อน|ต้องทำ)\s+#?(\d+(?:[\s,]+#?\d+)*)\s*$/;
const STAFF_TASK_STATUS_BY_WORD = { เสร็จ: 'DONE', รอช่าง: 'WAITING', ไว้ก่อน: 'LATER', ต้องทำ: 'TODO' };
const STAFF_TASK_STATUS_REPLY = { DONE: '✅ ปิดงานแล้ว', WAITING: '🔧 ย้ายไปรอช่าง', LATER: '🗂 ย้ายไปไว้ก่อน', TODO: '📌 ย้ายกลับมาต้องทำ' };
const STAFF_TASK_MAX_LINES = 10;
const STAFF_TASK_TIMEOUT_MS = 20 * 1000;
// Only one or two digits: a bare "203 ประตู" is a room number, not list numbering.
const STAFF_TASK_NUMBERING_RE = /^\d{1,2}(?:[.)]\s*|\s+)/;
const STAFF_TASK_ROOM_RE = /^([ABab])\s*-?\s*(\d{3,4})(?![\d])\s*(.*)$/;

function parseStaffTaskItem(line, batch) {
  const room = STAFF_TASK_ROOM_RE.exec(line);
  if (!room) return { room: '', detail: line, batch };
  return { room: `${room[1].toUpperCase()}${room[2]}`, detail: room[3].trim() || line, batch };
}

function parseStaffTaskAdd(text) {
  const match = STAFF_TASK_ADD_RE.exec(String(text || '').trim());
  if (!match) return null;
  const lines = match[1].split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const isListItem = (l) => STAFF_TASK_NUMBERING_RE.test(l) || STAFF_TASK_ROOM_RE.test(l);
  // A first line that is neither numbered nor a room heads the list: "งานมุ้งลวดตึก B".
  const hasHeading = lines.length > 1 && !isListItem(lines[0]) && lines.slice(1).every(isListItem);
  const batch = hasHeading ? lines[0].slice(0, 60) : '';
  const items = (hasHeading ? lines.slice(1) : lines)
    .map((l) => l.replace(STAFF_TASK_NUMBERING_RE, '').trim())
    .filter(Boolean)
    .map((l) => parseStaffTaskItem(l, batch));
  return items.length ? { items } : null;
}

function parseStaffTaskSet(text) {
  const match = STAFF_TASK_SET_RE.exec(String(text || '').trim());
  if (!match) return null;
  const nos = match[2].split(/[\s,]+/).map((n) => Number(n.replace('#', ''))).filter((n) => n > 0);
  return nos.length ? { status: STAFF_TASK_STATUS_BY_WORD[match[1]], nos } : null;
}

function canUseStaffTasks(env, ev, chatId, userId) {
  if (ev?.source?.type === 'user') return chatLogStaffIds(env).has(userId);
  return isMaidRelayGroup(ev, chatId);
}

async function callStaffTaskApi(env, body) {
  const res = await fetch(getMaidApiUrl(env), {
    method: 'POST',
    redirect: 'follow',
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(STAFF_TASK_TIMEOUT_MS)
  });
  const data = JSON.parse(await res.text());
  if (!res.ok || !data?.ok) throw new Error(`staff task api ${res.status} ${data?.error || ''}`);
  return data;
}

const staffTaskLine = (item) => `#${item.no} ${item.room ? `${item.room} ` : ''}${item.detail}`;
const staffTaskListUrl = (env) => `${getMaidBoardUrl(env)}/?src=line#/issues`;

function buildStaffTaskAddReply(env, added) {
  const shown = added.slice(0, STAFF_TASK_MAX_LINES).map(staffTaskLine);
  if (added.length > shown.length) shown.push(`และอีก ${added.length - shown.length} งาน`);
  return [`📝 จดแล้ว ${added.length} งาน`, ...shown, '', `ปิดงานพิมพ์ เสร็จ ${added[0].no}`, staffTaskListUrl(env)].join('\n');
}

function buildStaffTaskSetReply(env, data) {
  const lines = [];
  if (data.items?.length) lines.push(STAFF_TASK_STATUS_REPLY[data.status], ...data.items.slice(0, STAFF_TASK_MAX_LINES).map(staffTaskLine));
  if (data.missing?.length) lines.push(`❗ ไม่พบงาน ${data.missing.map((n) => `#${n}`).join(' ')}`);
  return lines.join('\n') || `❗ ไม่พบงานนี้ ดูเลขงานที่ ${staffTaskListUrl(env)}`;
}

async function handleStaffTaskCommand(env, ev, replyToken, chatId, command) {
  const by = await checkinStaffName(env, ev);
  let text;
  try {
    if (command.add) {
      const data = await callStaffTaskApi(env, { action: 'staffTaskAdd', items: command.add.items, by, source: 'LINE' });
      text = buildStaffTaskAddReply(env, data.items);
    } else {
      const data = await callStaffTaskApi(env, { action: 'staffTaskSet', nos: command.set.nos, status: command.set.status, by });
      text = buildStaffTaskSetReply(env, data);
    }
  } catch (err) {
    console.error('staff_task_failed', err);
    text = command.add ? '❗ จดไม่สำเร็จ ลองพิมพ์ใหม่อีกครั้งค่ะ' : '❗ เปลี่ยนสถานะไม่สำเร็จ ลองพิมพ์ใหม่อีกครั้งค่ะ';
  }
  await replyOrPushText(env, replyToken, chatId, text, 'staff_task_reply_failed');
}

async function lookupRoomOccupant(env, roomId) {
  const url = env.N8N_MAID_RELAY_WEBHOOK_URL || DEFAULT_N8N_MAID_RELAY_WEBHOOK_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ roomId }),
    signal: AbortSignal.timeout(MAID_RELAY_LOOKUP_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`maid relay lookup http ${res.status}`);
  return res.json();
}

async function relayRoomMessageToTenant(env, replyToken, chatId, relay) {
  let occupant;
  try {
    occupant = await lookupRoomOccupant(env, relay.roomId);
  } catch (err) {
    console.error('maid_relay_lookup_failed', { roomId: relay.roomId, error: String(err?.message || err) });
    return replyOrPushText(env, replyToken, chatId, `ค้นข้อมูลห้อง ${relay.roomId} ไม่สำเร็จค่ะ ลองใหม่อีกครั้ง`, 'maid_relay_lookup_reply_failed');
  }

  if (!occupant || occupant.ok !== true || !occupant.lineUserId) {
    return replyOrPushText(
      env,
      replyToken,
      chatId,
      `ส่งไม่ได้ค่ะ ห้อง ${relay.roomId} ยังไม่มีผู้เช่าที่ผูก LINE`,
      'maid_relay_no_tenant_reply_failed'
    );
  }

  let delivered = true;
  try {
    await linePush(env.LINE_ACCESS_TOKEN, occupant.lineUserId, [
      { type: 'text', text: `📢 แจ้งจาก Mama Mansion (ห้อง ${relay.roomId})\n${relay.message}` }
    ]);
  } catch (err) {
    delivered = false;
    console.error('maid_relay_push_failed', { roomId: relay.roomId, error: String(err?.message || err) });
  }

  const receipt = delivered
    ? `ส่งถึงห้อง ${relay.roomId} (${occupant.tenantName || 'ผู้เช่า'}) แล้วค่ะ`
    : `ส่งถึงห้อง ${relay.roomId} ไม่สำเร็จค่ะ ลองใหม่อีกครั้ง`;
  return replyOrPushText(env, replyToken, chatId, receipt, 'maid_relay_receipt_failed');
}

/* =========================
 * Maid task board
 *
 * A group chat cannot carry a LINE rich menu, so the board is reached by
 * typing a command. The reply summarises what is still open and links to
 * the board itself, which is where the work actually gets done.
 * ========================= */
const DEFAULT_MAID_BOARD_URL = 'https://maid-webapp-umber.vercel.app';
const DEFAULT_MAID_API_URL =
  'https://script.google.com/macros/s/AKfycbzCexFdfNouI2ru_4Hiia7B8cf0mZNhEVzj8EPOYfcxUykN1zoJ3j2Dlsr75tSZqX2evw/exec';
const MAID_BOARD_COMMANDS = new Set(['งาน', 'งานค้าง', 'task', 'tasks', 'board']);
const MAID_BOARD_TIMEOUT_MS = 12 * 1000;
const MAID_BOARD_MAX_ROOMS = 10;

function isMaidBoardCommand(text) {
  return MAID_BOARD_COMMANDS.has(String(text || '').trim().toLowerCase());
}

function getMaidBoardUrl(env) {
  return env.MAID_BOARD_URL || DEFAULT_MAID_BOARD_URL;
}

function getMaidApiUrl(env) {
  return env.MAID_API_URL || DEFAULT_MAID_API_URL;
}

async function fetchMaidBoard(env) {
  const url = `${getMaidApiUrl(env)}?action=maidBoard`;
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(MAID_BOARD_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`maid board http ${res.status}`);
  const data = await res.json();
  if (!data || data.ok !== true) throw new Error(`maid board error ${data && data.error}`);
  return data;
}

/**
 * The next 7 days from the board's agenda, counted by kind. Shown on the card so
 * that a quiet "nothing open" still says what is coming, and so the board has a
 * reason to be opened before the work lands.
 */
function summariseMaidWeek(data) {
  const agenda = Array.isArray(data && data.agenda) ? data.agenda : [];
  const today = String((data && data.today) || '');
  if (!today) return null;
  const end = new Date(Date.parse(`${today}T00:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  const inWeek = agenda.filter(item => item && item.date >= today && item.date < end);
  const count = kind => inWeek.filter(item => item.kind === kind).length;
  return { moveout: count('moveout'), signing: count('signing'), movein: count('movein') };
}

function summariseMaidRooms(rooms) {
  const out = [];
  let total = 0;
  for (const room of rooms) {
    const tasks = Array.isArray(room.tasks) ? room.tasks : [];
    const open = tasks.filter(t => t && t.state !== 'done');
    if (open.length === 0) continue;
    total += open.length;
    out.push({
      room: String(room.room || room.id || '-'),
      process: String(room.process || ''),
      openCount: open.length,
      labels: open.map(t => String(t.label || '')).filter(Boolean)
    });
  }
  out.sort((a, b) => b.openCount - a.openCount || a.room.localeCompare(b.room));
  return { rows: out, total };
}

async function buildMaidBoardMessage(env) {
  const boardUrl = getMaidBoardUrl(env);

  let summary;
  let week = null;
  try {
    const data = await fetchMaidBoard(env);
    summary = summariseMaidRooms(Array.isArray(data.rooms) ? data.rooms : []);
    week = data.outlookOk === false ? null : summariseMaidWeek(data);
  } catch (err) {
    console.log('maid_board_fetch_failed', { message: String(err) });
    return {
      type: 'text',
      text: `ดึงรายการงานไม่สำเร็จ ลองใหม่อีกครั้งนะคะ\nหรือเปิดบอร์ดโดยตรง: ${boardUrl}`
    };
  }

  const shown = summary.rows.slice(0, MAID_BOARD_MAX_ROOMS);
  const hiddenRooms = summary.rows.length - shown.length;

  const bodyContents = [
    {
      type: 'text',
      text: summary.total === 0
        ? '✅ ตอนนี้ไม่มีงานค้างค่ะ'
        : `ค้างทั้งหมด ${summary.total} งาน · ${summary.rows.length} ห้อง`,
      size: 'sm',
      color: '#666666',
      wrap: true
    },
    { type: 'separator', margin: 'md' }
  ];

  for (const row of shown) {
    bodyContents.push({
      type: 'box',
      layout: 'vertical',
      margin: 'md',
      spacing: 'xs',
      contents: [
        { type: 'text', text: `${row.room} · ค้าง ${row.openCount}`, weight: 'bold', size: 'sm' },
        { type: 'text', text: row.labels.join(' · ') || '-', size: 'xs', color: '#888888', wrap: true }
      ]
    });
  }

  if (hiddenRooms > 0) {
    bodyContents.push({
      type: 'text',
      text: `และอีก ${hiddenRooms} ห้อง — ดูทั้งหมดในบอร์ด`,
      size: 'xs',
      color: '#888888',
      margin: 'md',
      wrap: true
    });
  }

  if (week) {
    bodyContents.push(
      { type: 'separator', margin: 'md' },
      {
        type: 'box',
        layout: 'vertical',
        margin: 'md',
        spacing: 'xs',
        contents: [
          { type: 'text', text: '7 วันข้างหน้า', weight: 'bold', size: 'sm' },
          {
            type: 'text',
            text: `ย้ายออก ${week.moveout} · นัดเซ็น ${week.signing} · เข้าใหม่ ${week.movein}`,
            size: 'xs',
            color: '#888888',
            wrap: true
          }
        ]
      }
    );
  }

  // ?src= tells the board's open log which message got it opened.
  const withParams = (params) => {
    const url = new URL(boardUrl);
    new URLSearchParams(params).forEach((value, key) => url.searchParams.set(key, value));
    return url.toString();
  };

  return {
    type: 'flex',
    altText: summary.total === 0 ? 'ไม่มีงานค้าง' : `งานค้าง ${summary.total} งาน`,
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'text', text: '🧹 งานค้าง', weight: 'bold', size: 'lg' }]
      },
      body: { type: 'box', layout: 'vertical', contents: bodyContents },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            action: { type: 'uri', label: 'เปิดบอร์ดงาน', uri: withParams('src=line') }
          },
          {
            type: 'button',
            style: 'secondary',
            action: { type: 'uri', label: 'ดูเดือนหน้า', uri: withParams('view=month&src=line') }
          }
        ]
      }
    }
  };
}

/* =========================
 * Checkout form tokens
 *
 * n8n cannot mint these itself: its Code node sandbox has no `crypto` global
 * and blocks require('crypto'), and the bundled Crypto node in this n8n
 * version only does symmetric/asymmetric encryption, not random generation.
 * So the worker issues them and n8n stores them on the Checkout_Tasks row.
 * ========================= */
const FORM_TOKEN_TTL_DAYS_DEFAULT = 30;
const FORM_TOKEN_TTL_DAYS_MAX = 365;
const FORM_TOKEN_MAX_BATCH = 50;
const INTERNAL_SECRET_HEADER = 'x-internal-secret';

function constantTimeEquals(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++) {
    diff |= left.charCodeAt(i) ^ right.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });
}

async function issueFormTokens(request, env) {
  const expected = env.INTERNAL_API_SECRET || '';
  const provided = request.headers.get(INTERNAL_SECRET_HEADER) || '';

  if (!expected) {
    return jsonResponse({ ok: false, error: 'secret_not_configured' }, 503);
  }
  if (!constantTimeEquals(expected, provided)) {
    // Say enough to tell a wrong header name from a wrong value, without
    // echoing any secret material back to the caller.
    return jsonResponse({
      ok: false,
      error: 'unauthorized',
      headerPresent: provided.length > 0,
      headerLength: provided.length,
      expectedLength: expected.length
    }, 401);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (_) {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  const rawIds = Array.isArray(body.taskIds)
    ? body.taskIds
    : (body.taskId ? [body.taskId] : []);

  const taskIds = [];
  for (const raw of rawIds) {
    const id = String(raw ?? '').trim();
    if (id && !taskIds.includes(id)) taskIds.push(id);
  }

  if (taskIds.length === 0) {
    return jsonResponse({ ok: false, error: 'missing_taskIds' }, 400);
  }
  if (taskIds.length > FORM_TOKEN_MAX_BATCH) {
    return jsonResponse({ ok: false, error: 'too_many_taskIds', max: FORM_TOKEN_MAX_BATCH }, 400);
  }

  const requestedTtl = Number(body.ttlDays);
  const ttlDays = Number.isFinite(requestedTtl) && requestedTtl > 0
    ? Math.min(Math.floor(requestedTtl), FORM_TOKEN_TTL_DAYS_MAX)
    : FORM_TOKEN_TTL_DAYS_DEFAULT;

  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();

  const tokens = {};
  for (const taskId of taskIds) {
    tokens[taskId] = crypto.randomUUID().replace(/-/g, '');
  }

  return jsonResponse({ ok: true, ttlDays, expiresAt, tokens });
}

/* =========================
 * Signed action links
 *
 * For LINE buttons that mutate state (approve a refund, mark it paid).
 * Nothing is stored: the token carries its own expiry and is signed with
 * the same worker secret, so a leaked link stops working on its own and
 * cannot be forged. Single-use comes from the refund state machine, which
 * only accepts each step from one specific status.
 * ========================= */
const LINK_TOKEN_TTL_MINUTES_DEFAULT = 3 * 24 * 60;
const LINK_TOKEN_TTL_MINUTES_MAX = 30 * 24 * 60;

async function hmacHex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function handleLinkToken(request, env) {
  const expected = env.INTERNAL_API_SECRET || '';
  const provided = request.headers.get(INTERNAL_SECRET_HEADER) || '';

  if (!expected) return jsonResponse({ ok: false, error: 'secret_not_configured' }, 503);
  if (!constantTimeEquals(expected, provided)) {
    return jsonResponse({ ok: false, error: 'unauthorized' }, 401);
  }

  let body = {};
  try {
    body = await request.json();
  } catch (_) {
    return jsonResponse({ ok: false, error: 'invalid_json' }, 400);
  }

  const op = String(body.op || '').trim().toLowerCase();
  const subject = String(body.subject || '').trim();
  if (!subject) return jsonResponse({ ok: false, error: 'missing_subject' }, 400);

  if (op === 'sign') {
    const requested = Number(body.ttlMinutes);
    const ttl = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), LINK_TOKEN_TTL_MINUTES_MAX)
      : LINK_TOKEN_TTL_MINUTES_DEFAULT;
    const expMs = Date.now() + ttl * 60 * 1000;
    const sig = await hmacHex(expected, `${subject}|${expMs}`);
    return jsonResponse({
      ok: true,
      token: `${expMs}.${sig}`,
      expiresAt: new Date(expMs).toISOString()
    });
  }

  if (op === 'verify') {
    const token = String(body.token || '').trim();
    if (!token) return jsonResponse({ ok: true, valid: false, reason: 'missing_token' });

    const dot = token.indexOf('.');
    if (dot <= 0) return jsonResponse({ ok: true, valid: false, reason: 'malformed_token' });

    const expMs = Number(token.slice(0, dot));
    const sig = token.slice(dot + 1);
    if (!Number.isFinite(expMs)) {
      return jsonResponse({ ok: true, valid: false, reason: 'malformed_token' });
    }
    if (Date.now() > expMs) {
      return jsonResponse({ ok: true, valid: false, reason: 'expired' });
    }

    const want = await hmacHex(expected, `${subject}|${expMs}`);
    if (!constantTimeEquals(want, sig)) {
      return jsonResponse({ ok: true, valid: false, reason: 'bad_signature' });
    }

    return jsonResponse({ ok: true, valid: true, reason: 'ok', expiresAt: new Date(expMs).toISOString() });
  }

  return jsonResponse({ ok: false, error: 'unknown_op' }, 400);
}

/* =========================
 * 4) Main Worker Entrypoint
 * ========================= */
const LINE_BACKGROUND_PROCESSING_HEADER = 'x-mama-line-background';

const worker = {
  fetch(request, env, ctx) {
    const origin = (() => { try { return new URL(request.url).origin; } catch (_) { return ''; } })();
    return chatLogContext.run({ env, ctx, origin, eventLog: null }, () => worker.handleFetch(request, env, ctx));
  },

  async handleFetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/maid/checkin-web' || url.pathname === '/maid/checkin-web/workflow') {
      return checkinWebRequest(request, env, req => handleIssuePhotoUpload(req, env), async token => {
        if (!token) return '';
        const authUrl = new URL('/maid/me', url);
        authUrl.searchParams.set('t', token);
        const result = await maidMe(env, authUrl);
        const data = await result.json();
        return result.ok ? data.name : '';
      });
    }

    // CORS preflight for browser
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env.ALLOWED_ORIGIN) });
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/media/room-rent/')) {
      return serveRoomRentImage(request, url);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith('/media/line/')) {
      return serveSignedLineMedia(request, env, url);
    }

    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname === '/guide/parking') {
      return new Response(request.method === 'HEAD' ? null : PARKING_GUIDE_HTML, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'public, max-age=300',
          'x-robots-tag': 'noindex, nofollow'
        }
      });
    }

    if (url.pathname.startsWith(LINE_PROXY_PREFIX) || url.pathname.startsWith(N8N_LINE_PROXY_PREFIX)) {
      return handleLineProxy(request, env, ctx, url);
    }

    if (isInboxPath(url.pathname)) {
      return handleInboxRequest(request, env, url, {
        linePush,
        repairMediaUrl,
        chatLogContext,
        roomDetailMessages: () => [...buildRoomPhotoReply(), { type: 'text', text: buildRoomDetailAllText() }]
      });
    }

    // Frontend API → proxy to GAS #2
    if (url.pathname.startsWith('/api/moveout')) {
      // base GAS #2 URL (must be your Web App /exec)
      const base = new URL(getMoveoutGas(env));

      // Start with the browser’s query string, then add ws (if any)
      const t = new URL(base);
      t.search = url.search; // keep ?action=...&lineId=...
      const ws = env.WORKER_SECRET || '';
      if (ws) t.searchParams.set('ws', ws); // optional GET auth

      // Build fetch init
      const init = { method: request.method, headers: {} };

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        const raw = await request.text();
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch (_) { }
        if (ws) body.workerSecret = ws; // optional body auth
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }

      // Call GAS and pass through content-type as-is
      const res = await fetch(t.toString(), init);
      const bodyText = await res.text();
      const ct = res.headers.get('content-type') || 'application/json';

      return new Response(bodyText, {
        status: res.status,
        headers: { ...corsHeaders(env.ALLOWED_ORIGIN), 'Content-Type': ct }
      });
    }

    if (request.method === 'POST' && url.pathname === '/internal/token/issue') {
      return issueFormTokens(request, env);
    }

    if (request.method === 'POST' && url.pathname === '/internal/link') {
      return handleLinkToken(request, env);
    }


    if (request.method === 'GET' && url.pathname === '/health') {
      const durableOwnerConfigured = hasActiveFlowOwner(env);
      const reservationGasConfigured = !!getReservationGas(env);
      return new Response(JSON.stringify({
        ok: durableOwnerConfigured && reservationGasConfigured,
        service: 'fragrant-term-4318',
        bookingFlowContract: ACTIVE_FLOW_CONTRACT_VERSION,
        activeFlowVersioned: durableOwnerConfigured,
        activeFlowStorage: durableOwnerConfigured ? 'durable-object' : 'missing',
        reservationGasConfigured,
        claimedImageSingleRoute: true,
        healthSignatureRequired: false,
        lineWebhookSignatureRequired: true
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json; charset=utf-8' }
      });
    }

    if (request.method === 'GET' && url.pathname === '/debug/postback') {
      const sample = url.searchParams.get('data') || 'action=CONTINUE&room=A106&end=2026-02-27&inq=INQ_A106_2026-02-27_xxxxxx';
      const parsed = parsePostbackData(sample);
      const body = JSON.stringify({ raw: sample, parsed }, null, 2);
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (request.method === 'GET' && url.pathname === '/debug/checkin-keycard-state') {
      const secret = String(env.WORKER_SECRET || env.MM_WORKER_SECRET || '').trim();
      const providedSecret = String(request.headers.get('x-worker-secret') || url.searchParams.get('key') || '').trim();
      if (!secret || providedSecret !== secret) {
        return new Response('Unauthorized', { status: 401 });
      }

      const groupId = String(url.searchParams.get('groupId') || '').trim();
      const userId = String(url.searchParams.get('userId') || '').trim();
      const userKey = (groupId && userId) ? getCheckinKeycardWaitingPhotoKey(groupId, userId) : '';
      const groupKey = groupId ? getCheckinKeycardWaitingPhotoGroupKey(groupId) : '';
      const userOnlyKey = userId ? getCheckinKeycardWaitingPhotoUserKey(userId) : '';
      const stateResult = await getCheckinKeycardWaitingPhotoState(env, userKey, groupKey, userOnlyKey, groupId, userId);
      const state = stateResult.state || null;
      const ageMs = state?.ts ? Date.now() - state.ts : null;
      const active = !!(
        state &&
        state.mode === 'WAITING_CHECKIN_KEYCARD_PHOTO' &&
        state.ts &&
        ageMs < CHECKIN_KEYCARD_PHOTO_TTL_MS
      );
      const inactiveReason = !state
        ? 'state_not_found'
        : (state.mode !== 'WAITING_CHECKIN_KEYCARD_PHOTO'
          ? `wrong_state_mode:${state.mode || 'missing'}`
          : (ageMs >= CHECKIN_KEYCARD_PHOTO_TTL_MS ? 'waiting_state_expired' : 'waiting_state_invalid'));

      const body = JSON.stringify({
        groupId,
        userId,
        expectedImageEvent: {
          eventType: 'message',
          messageType: 'image',
          sourceType: 'group',
          note: 'Image events do not contain act. The button postback creates mode=WAITING_CHECKIN_KEYCARD_PHOTO.'
        },
        keys: { userKey, groupKey, userOnlyKey },
        found: {
          user: !!stateResult.stateFromUser,
          group: !!stateResult.stateFromGroup,
          userOnly: !!stateResult.stateFromUserOnly,
          memory: !!stateResult.stateFromMemory
        },
        active,
        inactiveReason: active ? '' : inactiveReason,
        ageMs,
        ttlMs: CHECKIN_KEYCARD_PHOTO_TTL_MS,
        state
      }, null, 2);
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }

    if (request.method === 'POST' && url.pathname === '/debug/line-push') {
      const secret = String(env.WORKER_SECRET || env.MM_WORKER_SECRET || '').trim();
      const providedSecret = String(request.headers.get('x-worker-secret') || '').trim();
      if (!secret || providedSecret !== secret) {
        return new Response('Unauthorized', { status: 401 });
      }

      let body = {};
      try {
        body = await request.json();
      } catch (_) {
        body = {};
      }

      const to = String(body?.to || '').trim();
      const text = String(body?.text || '').trim();
      if (!to || !text) {
        return new Response(JSON.stringify({ ok: false, error: 'missing_to_or_text' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        });
      }

      try {
        await linePushText(env.LINE_ACCESS_TOKEN, to, text);
        return new Response(JSON.stringify({ ok: true, to, text }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      } catch (err) {
        return new Response(JSON.stringify({
          ok: false,
          to,
          error: String(err?.message || err)
        }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    }

    if (request.method === 'GET' && url.pathname === '/git/latest-commit') {
      const secret = String(env.WORKER_SECRET || '').trim();
      if (secret && request.headers.get('x-worker-secret') !== secret) {
        return new Response('Unauthorized', { status: 401 });
      }

      const repo = String(url.searchParams.get('repo') || '').trim();
      const branch = String(url.searchParams.get('branch') || '').trim();

      try {
        const latest = await fetchLatestGitCommit(env, { repo, branch });
        return new Response(JSON.stringify({ ok: true, ...latest }), {
          status: 200,
          headers: { ...corsHeaders(env.ALLOWED_ORIGIN), 'Content-Type': 'application/json' }
        });
      } catch (err) {
        console.error('latest_commit_lookup_failed', err);
        return new Response(JSON.stringify({
          ok: false,
          error: String(err?.message || err)
        }), {
          status: 500,
          headers: { ...corsHeaders(env.ALLOWED_ORIGIN), 'Content-Type': 'application/json' }
        });
      }
    }


    // Maid web app: LINE sign-in through the Mama Inbox login and staff list.
    if (request.method === 'GET' && url.pathname === '/maid/auth/start') return maidLoginStart(env, url);
    if (request.method === 'GET' && url.pathname === '/maid/me') return maidMe(env, url);
    if (request.method === 'GET' && url.pathname === '/maid/auth/poll') return maidLoginPoll(env, url);

    // Maid board: photos on ซ่อมบำรุง jobs. Kept in KV because the board's Apps Script has no Drive permission.
    if (request.method === 'POST' && url.pathname === '/maid/issue-photo') {
      return handleIssuePhotoUpload(request, env);
    }
    if ((request.method === 'GET' || request.method === 'HEAD') && url.pathname.startsWith(ISSUE_PHOTO_PATH)) {
      return serveIssuePhoto(request, env, url);
    }

    // Maid board: how the renewal deposit was settled at the signing (โอน / เงินสด / ยังไม่จ่าย).
    if (request.method === 'POST' && url.pathname === '/maid/deposit-payment') {
      return handleMaidDepositPayment(request, env);
    }

    // Maid board: a move-out date the tenant told a maid directly (n8n MM_MoveOut_Intent moveout-staff).
    if (request.method === 'POST' && url.pathname === '/maid/moveout') {
      return handleMaidMoveOut(request, env);
    }

    // Custom callback for tenant ID change completion
    if (request.method === 'POST' && url.pathname === '/tenant-change-complete') {
      const secret = env.WORKER_SECRET || '';
      if (!secret || request.headers.get('x-worker-secret') !== secret) {
        return new Response('Unauthorized', { status: 401 });
      }
      let body = {};
      try { body = await request.json(); } catch (_) { body = {}; }
      const userId = String(body?.userId || '').trim();
      if (userId) {
        await kvDel(env, TENANT_CHANGE_KEY_PREFIX + userId);
      }
      return new Response(JSON.stringify({ cleared: !!userId }), { status: 200 });
    }

    // Everything else is the LINE webhook:
    if (request.method !== 'POST') return new Response('OK', { status: 200 });

    const bodyText = await request.text();
    const sig = request.headers.get('x-line-signature') || '';
    if (!(await verifySig(bodyText, sig, env.LINE_CHANNEL_SECRET))) {
      return new Response('Unauthorized', { status: 401 });
    }

    // LINE closes webhook connections aggressively. Finish signature
    // verification, acknowledge the delivery immediately, then keep the full
    // command workflow alive with waitUntil. Without this boundary, a Durable
    // Object/KV cold start can make LINE disconnect and cancel the command
    // before the keyword handler stores state or sends its reply.
    if (request.headers.get(LINE_BACKGROUND_PROCESSING_HEADER) !== '1') {
      const backgroundHeaders = new Headers(request.headers);
      backgroundHeaders.set(LINE_BACKGROUND_PROCESSING_HEADER, '1');
      const backgroundRequest = new Request(request.url, {
        method: 'POST',
        headers: backgroundHeaders,
        body: bodyText
      });
      ctx.waitUntil(
        worker.fetch(backgroundRequest, env, ctx)
          .then(async (response) => {
            if (!response.ok) {
              console.error('line_background_processing_failed', {
                status: response.status,
                body: (await response.text()).slice(0, 300)
              });
            }
          })
          .catch((err) => {
            console.error('line_background_processing_exception', {
              error: String(err?.message || err)
            });
          })
      );
      return new Response('OK', { status: 200 });
    }

    const payload = JSON.parse(bodyText || '{}');
    const events = Array.isArray(payload.events) ? payload.events : [];
    await rememberLineReplyTokens(env, events).catch((err) => console.error('line_reply_token_store_failed', err));
    const firstEvent = events[0];
    const replyToLine = createReplyToLine(env);

    if (firstEvent?.source?.type === 'group') {
      console.log('GROUP ID:', firstEvent.source.groupId);
    }

    if (events.length > 0 && env.N8N_POSTBACK_URL) {
      if (firstEvent?.type === 'postback' && firstEvent?.postback?.data) {
        let fridgePostback = null;
        try {
          fridgePostback = JSON.parse(firstEvent.postback.data);
        } catch (_) {
          fridgePostback = null;
        }

        if (fridgePostback?.type === 'fridge' && fridgePostback?.action === 'not_ready') {
          ctx.waitUntil(
            fetch(env.N8N_POSTBACK_URL, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload)
            }).catch((err) => console.error('forward fridge not_ready failed', err))
          );
        }
      }
    }

    for (const loggedEvent of events) {
      // Each event gets its own log context so a reply that is still in
      // flight under waitUntil is attributed to the event that caused it,
      // not to whichever event the loop has moved on to. The single-pass
      // inner loop keeps every `continue` in the handler body meaning
      // "done with this event".
      const eventLog = startEventLog(env, loggedEvent);
      await chatLogContext.run({ ...(chatLogContext.getStore() || {}), env, ctx, eventLog }, async () => {
      try {
      for (const ev of [loggedEvent]) {
      const replyToken = ev?.replyToken;
      const receiptChatId = getChatId(ev) || 'unknown';
      const eventReceipt = {
        receivedAt: new Date().toISOString(),
        eventTimestamp: ev?.timestamp || null,
        eventType: ev?.type || '',
        messageType: ev?.message?.type || '',
        messageId: ev?.message?.id || '',
        textPreview: ev?.message?.type === 'text' ? String(ev?.message?.text || '').slice(0, 160) : '',
        sourceType: ev?.source?.type || '',
        groupId: ev?.source?.groupId || '',
        roomId: ev?.source?.roomId || '',
        userId: ev?.source?.userId || '',
        webhookEventId: ev?.webhookEventId || '',
        isRedelivery: !!ev?.deliveryContext?.isRedelivery
      };
      console.log('line_event_received', eventReceipt);
      ctx.waitUntil(kvPut(env, `line:event-receipt:${receiptChatId}`, eventReceipt, 60 * 60));

      /* -----------------------
       * POSTBACK HANDLER
       * --------------------- */
      if (ev.type === 'postback') {
        const postbackDataString = String(ev?.postback?.data || '');
        let data: Record<string, string> = {};
        try {
          if (typeof parsePostbackData === 'function') {
            const parsed = parsePostbackData(postbackDataString);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              for (const [key, value] of Object.entries(parsed)) {
                if (!key) continue;
                data[key] = String(value ?? '');
              }
            }
          }
        } catch (err) {
          console.warn('rent_key_postback_parsePostbackData_failed', err);
        }
        if (Object.keys(data).length === 0) {
          try {
            const qs = postbackDataString.startsWith('?') ? postbackDataString.slice(1) : postbackDataString;
            data = Object.fromEntries(new URLSearchParams(qs));
          } catch (err) {
            console.warn('rent_key_postback_fallback_parse_failed', err);
            data = {};
          }
        }

        const floodAction = FLOOD_POSTBACK_ACTIONS[String(data.act || '').trim()];
        if (floodAction) {
          tagEventLog('flood_alert');
          await handleFloodEvent(env, ev, replyToken, {
            action: floodAction,
            alert_id: String(data.id || ''),
            level: String(data.lv || ''),
            water: String(data.v || '')
          });
          continue;
        }

        const floodSurveyAnswer = parseFloodSurveyPostback(data);
        if (floodSurveyAnswer) {
          tagEventLog('flood_survey');
          await handleFloodSurveyAnswer(env, ev, replyToken, floodSurveyAnswer);
          continue;
        }

        const cleaningPostback = Object.keys(data).length > 0 ? data : parseQueryString(postbackDataString);

        const renewalDeposit = getRenewalDepositAction(cleaningPostback);
        if (renewalDeposit) {
          tagEventLog('renewal_deposit');
          const rdChatId = getChatId(ev);
          const rdReply = async (text) => {
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text }]).catch(console.error);
            } else if (rdChatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, rdChatId, text).catch(console.error));
            }
          };

          if (renewalDeposit.action === RENEWAL_DEPOSIT_PAY_ACTION) {
            const rdUserId = String(ev?.source?.userId || '').trim();
            // The window is keyed by the person, so it only opens in a 1:1 chat.
            if (ev?.source?.type !== 'user' || !rdUserId || !hasKV(env)) {
              await rdReply('กรุณากดปุ่มนี้ในแชทส่วนตัวกับหอครับ');
              continue;
            }
            await clearPaymentStatesForEvent(env, ev);
            await kvPut(
              env,
              getRenewalDepositStateKey(rdUserId),
              buildRenewalDepositState(ev, renewalDeposit),
              RENEWAL_DEPOSIT_PAYMENT_TTL_SECONDS
            );
            await rdReply(`ส่งรูปสลิปค่าประกันส่วนต่าง ห้อง ${renewalDeposit.roomId} ในแชทนี้ได้เลยครับ (ภายใน 30 นาที)`);
            continue;
          }

          if (!RENEWAL_DEPOSIT_APPROVER_CHATS.includes(rdChatId)) {
            await rdReply('ปุ่มนี้ใช้ได้เฉพาะในกลุ่มสัญญาครับ');
            continue;
          }
          const approverName = await getLineDisplayName(env, ev);
          const ok = await notifyN8nRenewalDeposit(env, {
            action: 'APPROVE',
            source: 'LINE_GROUP',
            taskId: renewalDeposit.taskId,
            inquiryId: renewalDeposit.inquiryId,
            roomId: renewalDeposit.roomId,
            by: approverName || String(ev?.source?.userId || ''),
            chatId: rdChatId
          });
          await rdReply(ok
            ? `กำลังลงบัญชีค่าประกัน ห้อง ${renewalDeposit.roomId} ครับ`
            : 'ส่งเข้าระบบไม่สำเร็จ กรุณากดใหม่อีกครั้งครับ');
          continue;
        }

        // ผู้เช่า/คนนอกกดเลือกวิธีจ่ายจากการ์ดที่ส่งให้หลังกรอกทะเบียนในฟอร์ม
        //
        // โอน  → ยิงเข้า car-sticker เส้นเดียวกับที่เจ้าหน้าที่พิมพ์ "ออกสติกเกอร์ <เลข> โอน"
        //        ซึ่งตั้งแต่ 2026-08-18 สร้างบิลอย่างเดียว ไม่ออกสติกเกอร์จนกว่าสลิปจะผ่าน
        //        จึงไม่ต้องมีสาขาใหม่ใน n8n และได้ตัวกันออกบิลซ้ำมาด้วยฟรี ๆ
        // สด   → ไม่แตะระบบ บอกให้มาที่ออฟฟิศ แล้วบอกเจ้าหน้าที่ว่ารายนี้จะจ่ายสด
        if (String(cleaningPostback.action || '').trim() === 'PARK_PAY') {
          const parkChatId = getChatId(ev);
          const parkUserId = String(ev?.source?.userId || '').trim();
          const parkVehicleId = String(cleaningPostback.vehicleId || '').trim();
          const parkMethod = String(cleaningPostback.method || '').trim().toLowerCase();

          const sayToPayer = async (text) => {
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text }]).catch(console.error);
            } else if (parkChatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, parkChatId, text).catch(console.error));
            }
          };

          if (!parkVehicleId) {
            await sayToPayer('ไม่พบเลขรถในปุ่มนี้ กรุณาติดต่อเจ้าหน้าที่ค่ะ');
            continue;
          }

          if (parkMethod === 'transfer') {
            const billOk = await notifyN8nCarSticker(env, {
              source: 'line_postback',
              intent: 'car_sticker',
              action: 'issue',
              vehicleId: parkVehicleId,
              paymentMethod: 'MOBILE_BANKING',
              isCarAdmin: false,
              lineUserId: parkUserId || null,
              actorLineUserId: parkUserId || null,
              actorName: '',
              chatId: parkChatId || null,
              replyToken: replyToken || null,
              eventId: ev?.webhookEventId || null,
              receivedAt: new Date().toISOString()
            });
            // n8n เป็นคนตอบเองเมื่อสำเร็จ worker พูดเฉพาะตอน webhook ล่ม
            if (!billOk) {
              await sayToPayer('ระบบขัดข้องชั่วคราว กรุณากดปุ่มอีกครั้งหรือติดต่อเจ้าหน้าที่ค่ะ');
            }
            continue;
          }

          await sayToPayer(
            'รับทราบค่ะ 🙏\n'
            + 'กรุณาติดต่อเจ้าหน้าที่ที่ห้องนิติเพื่อชำระค่าที่จอดเดือนแรกและรับสติกเกอร์ในเวลาทำการค่ะ'
          );

          // แจ้งเข้ากลุ่มเจ้าหน้าที่ ไม่ใช่คนเดียว — คนที่รับเงินหน้าเคาน์เตอร์กับคนที่ถือสติกเกอร์
          // อาจเป็นคนละคน และกะคนละกะ
          //
          // รายละเอียดรถติดมากับ postback เพราะ worker อ่านชีทไม่ได้
          // เส้นโอนไม่ต้องแจ้งตรงนี้ เพราะ Manual Bill แจ้งให้เองหลังสลิปผ่าน
          const parkStaffGroupId = String(env.CAR_STAFF_GROUP_ID || '').trim()
            || String(env.CAR_ADMIN_LINE_USER_IDS || '').split(',')[0].trim();

          if (parkStaffGroupId) {
            const parkRoom = String(cleaningPostback.room || '').trim();
            const parkPlate = String(cleaningPostback.plate || '').trim();
            const parkBrand = String(cleaningPostback.brand || '').trim();
            const parkRate = String(cleaningPostback.rate || '').trim();

            const cashNotice = [
              '🚗 เลือกจ่ายเงินสด รอมาจ่ายที่ออฟฟิศ',
              `เลขรถ: ${parkVehicleId}`,
              `ผู้เช่า: ${parkRoom ? 'ห้อง ' + parkRoom : 'บุคคลภายนอก'}`,
              `ทะเบียน: ${parkPlate || '-'}`,
              `ยี่ห้อ: ${parkBrand || '-'}`,
              `ยอดที่ต้องเก็บ: ${parkRate || '-'} บาท`,
              '',
              `เก็บเงินแล้วพิมพ์: ออกสติกเกอร์ ${parkVehicleId} เงินสด`
            ].join('\n');

            ctx.waitUntil(
              linePushText(env.LINE_ACCESS_TOKEN, parkStaffGroupId, cashNotice).catch(console.error)
            );
          }
          continue;
        }

        if (isBillManualPayClick(cleaningPostback)) {
          const chatId = getChatId(ev);
          const lineUserId = String(ev?.source?.userId || '').trim();
          const stateKey = getBillManualPaymentStateKey(lineUserId);

          if (!lineUserId || !stateKey || !hasKV(env)) {
            const failText = 'ไม่สามารถเริ่มขั้นตอนรับสลิปได้ กรุณาลองกดปุ่มจ่ายรายการนี้อีกครั้งค่ะ';
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: failText }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, failText).catch(console.error));
            }
            continue;
          }

          const paymentState = buildBillManualPaymentState(ev, cleaningPostback, postbackDataString);
          await clearPaymentStatesForEvent(env, ev);
          await kvPut(env, stateKey, paymentState, BILL_MANUAL_PAYMENT_TTL_SECONDS);

          const roomText = paymentState.room ? `ห้อง ${paymentState.room} ` : '';
          const billText = paymentState.billId ? `เลขอ้างอิง ${paymentState.billId}` : 'รายการนี้';
          const ackText = `เลือกชำระ${roomText}${billText}แล้วค่ะ กรุณาส่งสลิปในแชทนี้ภายใน 10 นาที`;
          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
          }
          continue;
        }

        if (String(cleaningPostback.act || '').trim() === 'CLEANING_MANAGER_PRICE') {
          const billingPayload = buildCleaningBillingPostbackPayload(ev, cleaningPostback, postbackDataString);
          const ackText = buildCleaningBillingAckText(cleaningPostback);
          if (replyToken) {
            ctx.waitUntil(
              lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }])
                .catch((err) => console.error('cleaning_billing_postback_reply_failed', err))
            );
          } else if (billingPayload.chatId) {
            ctx.waitUntil(
              linePushText(env.LINE_ACCESS_TOKEN, billingPayload.chatId, ackText)
                .catch((err) => console.error('cleaning_billing_postback_push_failed', err))
            );
          }
          ctx.waitUntil(
            notifyN8nCleaning(env, billingPayload)
              .catch((err) => console.error('cleaning_billing_postback_forward_failed', err))
          );
          continue;
        }

        if (String(cleaningPostback.act || '').trim() === 'CLEANING_TENANT_PAY_METHOD') {
          const paymentPayload = buildCleaningPaymentMethodPostbackPayload(ev, cleaningPostback, postbackDataString);
          const ackText = buildCleaningPaymentMethodAckText(cleaningPostback);
          if (replyToken) {
            ctx.waitUntil(
              lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }])
                .catch((err) => console.error('cleaning_payment_method_postback_reply_failed', err))
            );
          } else if (paymentPayload.chatId) {
            ctx.waitUntil(
              linePushText(env.LINE_ACCESS_TOKEN, paymentPayload.chatId, ackText)
                .catch((err) => console.error('cleaning_payment_method_postback_push_failed', err))
            );
          }
          ctx.waitUntil(
            notifyN8nCleaning(env, paymentPayload)
              .catch((err) => console.error('cleaning_payment_method_postback_forward_failed', err))
          );
          continue;
        }

        if (String(cleaningPostback.act || '').trim() === 'CLEANING_CASH_CONFIRM') {
          const cashPayload = buildCleaningCashConfirmPostbackPayload(ev, cleaningPostback, postbackDataString);
          const ackText = buildCleaningCashConfirmAckText(cleaningPostback);
          if (replyToken) {
            ctx.waitUntil(
              lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }])
                .catch((err) => console.error('cleaning_cash_confirm_postback_reply_failed', err))
            );
          } else if (cashPayload.chatId) {
            ctx.waitUntil(
              linePushText(env.LINE_ACCESS_TOKEN, cashPayload.chatId, ackText)
                .catch((err) => console.error('cleaning_cash_confirm_postback_push_failed', err))
            );
          }
          ctx.waitUntil(
            notifyN8nCleaning(env, cashPayload)
              .catch((err) => console.error('cleaning_cash_confirm_postback_forward_failed', err))
          );
          continue;
        }

        // BEGIN RENT KEY POSTBACK FORWARD
        const rentKeyAction = String(data.act || data.type || '').trim();
        if (
          rentKeyAction === 'KEY_CASH_START_PHOTO' ||
          rentKeyAction === 'KEY_MB_START_PHOTO' ||
          rentKeyAction === 'KEY_CASH_REJECT' ||
          rentKeyAction === 'KEY_CASH_CONFIRM'
        ) {
          const normalizedRentKeyAction = rentKeyAction === 'KEY_CASH_CONFIRM'
            ? 'KEY_CASH_START_PHOTO'
            : rentKeyAction;
          const isStartPhotoAction =
            normalizedRentKeyAction === 'KEY_CASH_START_PHOTO' ||
            normalizedRentKeyAction === 'KEY_MB_START_PHOTO';
          const paymentFlow = getKeyRentPaymentFlowByStartAction(normalizedRentKeyAction);
          const billId = String(data.billId || '');
          const room = String(data.room || '');
          const groupId = String(ev?.source?.groupId || '');
          const sourceType = String(ev?.source?.type || '');
          const startedByUserId = String(ev?.source?.userId || '');
          const billIdLabel = billId || '-';
          const quickReplyText = isStartPhotoAction
            ? `✅ เริ่มขั้นตอนถ่ายรูปแล้ว กรุณาส่งรูปกุญแจ/คีย์การ์ดในกลุ่มนี้ได้เลย (BillID: ${billIdLabel})`
            : `❌ บันทึกว่า 'ยังไม่ได้รับเงิน' (BillID: ${billIdLabel})`;

          if (isStartPhotoAction) {
            if (sourceType === 'group' && groupId) {
              const waitingPhotoState = {
                mode: 'WAITING_KEY_PHOTO',
                startAction: normalizedRentKeyAction,
                paymentFlow,
                billId,
                room,
                groupId,
                startedByUserId,
                startedAt: new Date().toISOString()
              };
              await kvPut(
                env,
                getKeyRentWaitingPhotoKey(groupId),
                waitingPhotoState,
                KEY_RENT_WAITING_PHOTO_TTL_SECONDS
              );
            } else {
              console.warn('rent_key_start_photo_non_group_source', {
                sourceType,
                hasGroupId: !!groupId
              });
            }
          }

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: quickReplyText }
            ]).catch((err) => console.error('rent_key_postback_reply_failed', err));
          } else {
            const chatId = getChatId(ev);
            if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, quickReplyText).catch((err) => console.error('rent_key_postback_push_failed', err)));
            }
          }

          const parsedPayload = {
            ...data,
            act: normalizedRentKeyAction,
            paymentFlow
          };
          if (rentKeyAction !== normalizedRentKeyAction) {
            parsedPayload.legacyAct = rentKeyAction;
          }
          const payloadToN8n = {
            source: 'line',
            receivedAt: new Date().toISOString(),
            action: normalizedRentKeyAction,
            paymentFlow,
            billId,
            room,
            parsed: parsedPayload,
            event: ev
          };

          ctx.waitUntil(
            notifyRentKeyReceiver(env, payloadToN8n)
              .catch((err) => console.error('rent_key_postback_forward_failed', err))
          );
          continue;
        }
        // END RENT KEY POSTBACK FORWARD

        const act = String(data.act || '').trim();
        const postbackAction = String(data.act || data.action || data.type || data.eventType || data.postbackType || '').trim();
        const postbackActionLower = postbackAction.toLowerCase();
        if (postbackAction.toUpperCase() === 'PAY_REVIEW_ACCEPT') {
          const chatId = getChatId(ev);
          const forwardPayload = buildPayReviewAcceptForwardPayload(data, ev, postbackDataString);
          const roomText = forwardPayload.room ? ` room ${forwardPayload.room}` : '';
          const delivery = await notifyN8nPayReviewAccept(env, forwardPayload);
          const ackText = delivery.ok
            ? `Received payment approval${roomText}. Sent to payrent system.`
            : `Received payment approval${roomText}, but n8n did not accept it (${delivery.status ? `HTTP ${delivery.status}` : delivery.error || 'no webhook URL'}).`;

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
          }
          continue;
        }

        if (isCheckoutCashPaymentPostback(data)) {
          const chatId = getChatId(ev);
          const cashFlowKey = getCheckoutCashFlowKey(ev);
          const flow = buildCheckoutCashFlowState(data, ev, postbackDataString);

          await clearPaymentStatesForEvent(env, ev);
          await kvPut(env, cashFlowKey, flow, CHECKOUT_CASH_FLOW_TTL_SECONDS);

          const prompt = buildCheckoutCashAmountPrompt(flow);
          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: prompt }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, prompt).catch(console.error));
          }
          continue;
        }

        if (act === CO_MODE_ACT) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const roomId = String(data.room || '').trim().toUpperCase();
          const mode = String(data.mode || '').trim();
          if (!/^[AB]\d{3,4}$/.test(roomId) || !['refund', 'no', 'move'].includes(mode)) {
            await replyOrPushText(env, replyToken, chatId, 'ปุ่มนี้ไม่ถูกต้อง พิมพ์ co ตามด้วยเลขห้องใหม่อีกครั้งค่ะ', 'co_mode_bad_failed');
            continue;
          }
          // Not refunding a deposit is a money decision: same three people as typed `co a101 no`.
          if (mode !== 'refund' && !isCoAdminAllowedLineUserId(userId)) {
            await replyOrPushText(env, replyToken, chatId, 'แบบนี้ใช้ได้เฉพาะพี่ก้อย พี่ยุ และ Ma ค่ะ', 'co_mode_unauthorized_failed');
            continue;
          }
          // Two people tapping the same card, or one person tapping twice, must start one checkout.
          const lockKey = `${CO_MODE_LOCK_PREFIX}${roomId}`;
          if (await kvGet(env, lockKey)) {
            await replyOrPushText(env, replyToken, chatId, `ห้อง ${roomId} กำลังเริ่มเช็คเอาท์อยู่แล้ว รอการ์ดสักครู่ค่ะ`, 'co_mode_locked_failed');
            continue;
          }
          await kvPut(env, lockKey, { mode, userId, at: Date.now() }, CO_MODE_LOCK_TTL_SECONDS);
          const saved = await kvGet(env, `${CO_MODE_KEY_PREFIX}${roomId}`);
          const typedReason = String(saved?.reason || '').trim();
          const roomLower = roomId.toLowerCase();
          if (mode === 'refund') {
            await handleCheckoutStart(env, { roomId, text: `co ${roomLower}`, reason: typedReason, event: ev, replyToken });
          } else {
            const reason = mode === 'move'
              ? [CO_MODE_MOVE_REASON, typedReason].filter(Boolean).join(' · ')
              : typedReason;
            await dispatchCoAdminShortcut(env, {
              shortcut: { type: 'co', roomId, outcome: 'no', normalizedCommand: `co ${roomLower} no` },
              reason,
              text: `co ${roomLower} no${reason ? ' ' + reason : ''}`,
              ev,
              replyToken,
              chatId,
              userId
            });
          }
          await kvDel(env, `${CO_MODE_KEY_PREFIX}${roomId}`);
          continue;
        }

        if (act === CHECKOUT_FORM_OPEN_ACT) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const roomId = String(data.room || '').trim().toUpperCase();
          const label = String(data.label || '📝 ตรวจห้อง').slice(0, 30);
          const staffName = userId ? await checkinStaffName(env, ev) : '';
          const formUrl = buildStaffFormUrl(data.u, staffName);
          if (!isCheckinStaffChat(chatId) || !userId || !formUrl) {
            await replyOrPushText(env, replyToken, chatId, 'ปุ่มนี้ใช้ได้ในกลุ่มเจ้าหน้าที่เท่านั้นค่ะ', 'checkout_form_open_wrong_chat_failed');
            continue;
          }
          await replyOrPushMessages(
            env,
            replyToken,
            chatId,
            [buildStaffFormLinkMessage(roomId, label, formUrl, staffName)],
            'checkout_form_open_reply_failed'
          );
          continue;
        }

        if (act === CHECKOUT_CHARGE_NONE_ACT) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const roomId = String(data.room || '').trim().toUpperCase();
          if (!isCheckinStaffChat(chatId) || !userId || !/^[AB]\d{3,4}$/.test(roomId)) {
            await replyOrPushText(env, replyToken, chatId, 'ปุ่มนี้ใช้ได้ในกลุ่มเจ้าหน้าที่เท่านั้นค่ะ', 'checkin_staff_pb_wrong_chat_failed');
            continue;
          }
          // n8n ตอบผลเข้าแชทเอง worker พูดเฉพาะตอน webhook ล่ม
          const noneOk = await notifyN8nCheckoutSettle(env, {
            source: 'line_postback',
            intent: 'checkout_no_charge',
            roomId,
            actorLineUserId: userId,
            actorName: await checkinStaffName(env, ev),
            chatId,
            eventId: ev?.webhookEventId || null,
            receivedAt: new Date().toISOString()
          });
          if (!noneOk) {
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              `ระบบไม่ตอบสนอง ยังไม่ได้บันทึกห้อง ${roomId} กด ✅ ไม่ต้องจ่ายเพิ่ม ใหม่อีกครั้งค่ะ`,
              'checkout_no_charge_webhook_failed'
            );
          }
          continue;
        }

        if (act === REFUND_SLIP_START_ACT || act === REFUND_FORM_RESEND_ACT) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const flowId = String(data.flow || '').trim().toUpperCase();
          const roomId = refundRoomFromFlowId(flowId);
          if (!isRefundChat(env, chatId) || !userId || !REFUND_FLOW_ID_RE.test(flowId)) {
            await replyOrPushText(env, replyToken, chatId, 'ปุ่มนี้ใช้ได้ในกลุ่มรายจ่ายเท่านั้นค่ะ', 'refund_pb_wrong_chat_failed');
            continue;
          }
          if (act === REFUND_SLIP_START_ACT) {
            await kvPut(
              env,
              buildRefundSlipWaitKey(chatId, userId),
              { flowId, roomId, ts: Date.now() },
              REFUND_SLIP_TTL_SECONDS
            );
            await replyOrPushMessages(env, replyToken, chatId, [buildRefundSlipPrompt(roomId)], 'refund_slip_prompt_failed');
            continue;
          }
          const formOk = await notifyN8nCheckoutRefund(env, {
            intent: 'refund_form_resend',
            flowId,
            chatId,
            actorLineUserId: userId,
            actorName: await checkinStaffName(env, ev),
            receivedAt: new Date().toISOString()
          });
          if (!formOk) {
            await replyOrPushText(env, replyToken, chatId, `ระบบไม่ตอบสนอง ยังไม่ได้ส่งฟอร์มให้ห้อง ${roomId} กดใหม่อีกครั้งค่ะ`, 'refund_form_failed');
          }
          continue;
        }

        if (
          act === CHECKIN_CALC_START_ACT ||
          act === CHECKIN_CASH_START_ACT ||
          act === CHECKOUT_CALC_START_ACT ||
          act === CHECKOUT_CASHIN_START_ACT ||
          act === CHECKOUT_CHARGE_YES_ACT ||
          act === CHECKOUT_CHARGE_REFUND_ACT
        ) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const roomId = String(data.room || '').trim().toUpperCase();
          const staffFlow = act === CHECKIN_CALC_START_ACT || act === CHECKIN_CASH_START_ACT ? 'checkin' : 'checkout';
          const flowLabel = staffCashFlowLabel(staffFlow);
          if (!isCheckinStaffChat(chatId) || !userId || !/^[AB]\d{3,4}$/.test(roomId)) {
            await replyOrPushText(env, replyToken, chatId, 'ปุ่มนี้ใช้ได้ในกลุ่มเจ้าหน้าที่เท่านั้นค่ะ', 'checkin_staff_pb_wrong_chat_failed');
            continue;
          }
          if (act === CHECKOUT_CHARGE_YES_ACT || act === CHECKOUT_CHARGE_REFUND_ACT) {
            const outcome = act === CHECKOUT_CHARGE_YES_ACT ? 'charge' : 'refund';
            await kvPut(
              env,
              buildCheckinPhotoWaitKey(chatId, userId),
              { kind: 'calc', roomId, flow: 'checkout', outcome, ts: Date.now() },
              CHECKIN_CASH_TTL_SECONDS
            );
            await replyOrPushMessages(
              env,
              replyToken,
              chatId,
              [buildCheckoutCalcPhotoPrompt(roomId)],
              'checkout_charge_ack_failed'
            );
            continue;
          }
          if (act === CHECKIN_CALC_START_ACT || act === CHECKOUT_CALC_START_ACT) {
            await kvPut(
              env,
              buildCheckinPhotoWaitKey(chatId, userId),
              { kind: 'calc', roomId, flow: staffFlow, ts: Date.now() },
              CHECKIN_CASH_TTL_SECONDS
            );
            await replyOrPushText(env, replyToken, chatId, `ส่งรูปใบคำนวณ${flowLabel}ห้อง ${roomId} ได้เลยค่ะ`, 'checkin_calc_start_ack_failed');
            continue;
          }
          await kvPut(env, buildCheckinCashWaitKey(userId, chatId), { roomId, flow: staffFlow, ts: Date.now() }, CHECKIN_CASH_TTL_SECONDS);
          await replyOrPushText(
            env,
            replyToken,
            chatId,
            staffFlow === 'checkout'
              ? `รับเงินสดเช็คเอาท์ห้อง ${roomId} กี่บาทคะ\nพิมพ์ตัวเลขยอดที่รับจริง (ยอดจ่ายเพิ่มตามใบคำนวณ) เช่น 735`
              : `รับเงินสดห้อง ${roomId} กี่บาทคะ\nพิมพ์ตัวเลขยอดที่รับจริง เช่น 9550`,
            'checkin_cash_start_ack_failed'
          );
          continue;
        }

        if (act === CHECKIN_CASH_OK_ACT || act === CHECKIN_CASH_NO_ACT) {
          const chatId = getChatId(ev);
          const userId = String(ev?.source?.userId || '').trim();
          const cashNonce = String(data.n || '').trim();
          const cashKey = /^[0-9a-f]{12}$/.test(cashNonce) ? buildCheckinCashConfirmKey(cashNonce) : '';
          const pending = cashKey ? await kvGet(env, cashKey) : null;
          const pendingLive =
            pending && Date.now() - Number(pending.ts || 0) < CHECKIN_CASH_TTL_SECONDS * 1000;
          // ยืนยันได้เฉพาะคนที่พิมพ์ยอด และใช้ได้ครั้งเดียว กันกดซ้ำ/ปุ่มเก่าในแชท
          if (!isCheckinStaffChat(chatId) || !pendingLive || pending.userId !== userId) {
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'ปุ่มนี้หมดอายุ ถูกใช้ไปแล้ว หรือไม่ใช่ของคุณค่ะ กด 💵 รับเงินสด ที่การ์ดเช็คอิน/เช็คเอาท์ใหม่อีกครั้ง',
              'checkin_cash_pb_expired_failed'
            );
            continue;
          }
          await kvDel(env, cashKey);
          if (act === CHECKIN_CASH_NO_ACT) {
            await replyOrPushText(env, replyToken, chatId, `ยกเลิกรายการเงินสด${staffCashFlowLabel(pending.flow)}ห้อง ${pending.roomId} แล้วค่ะ`, 'checkin_cash_cancel_ack_failed');
            continue;
          }
          // n8n เป็นคนตอบผลกลับเข้าแชท worker พูดเฉพาะตอน webhook ล่ม
          const cashForward = pending.flow === 'checkout' ? notifyN8nCheckoutSettle : notifyN8nCheckinFlow;
          const cashOk = await cashForward(env, {
            source: 'line_postback',
            intent: pending.flow === 'checkout' ? 'checkout_cash' : 'checkin_cash',
            roomId: pending.roomId,
            amount: pending.amount,
            nonce: cashNonce,
            imageMessageId: pending.imageMessageId || '',
            imageUrl: pending.imageUrl || '',
            previewUrl: pending.previewUrl || '',
            actorLineUserId: userId,
            actorName: await checkinStaffName(env, ev),
            chatId: pending.chatId || chatId || null,
            eventId: ev?.webhookEventId || null,
            receivedAt: new Date().toISOString()
          });
          if (!cashOk) {
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'ระบบบันทึกเงินสดไม่ตอบสนอง ยังไม่ได้บันทึกอะไร กด 💵 รับเงินสด ใหม่อีกครั้งค่ะ',
              'checkin_cash_webhook_failed'
            );
          }
          continue;
        }

        if (isCheckout2PaymentPostback(data)) {
          const chatId = getChatId(ev);
          const stateKey = getStateKey(ev);
          const penaltyKey = stateKey + ':penalty_flow';
          const checkout2GroupKey = getCheckout2GroupWaitingSlipKey(ev);
          const flow = buildCheckout2PaymentFlowState(data, ev, postbackDataString);

          await clearPaymentStatesForEvent(env, ev);
          await Promise.all([
            kvPut(env, penaltyKey, flow, PENALTY_FLOW_TTL_SECONDS),
            checkout2GroupKey
              ? kvPut(env, checkout2GroupKey, flow, PENALTY_FLOW_TTL_SECONDS)
              : Promise.resolve()
          ]);

          const askSlip = flow.roomId
            ? `บันทึกรายการ${paymentReasonLabel(flow.reason)} ห้อง ${flow.roomId} แล้ว โปรดส่งสลิปได้เลยค่ะ`
            : `บันทึกรายการ${paymentReasonLabel(flow.reason)}แล้ว โปรดส่งสลิปได้เลยค่ะ`;
          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: askSlip }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, askSlip).catch(console.error));
          }
          continue;
        }

        if (act === CLEANING_TENANT_CONFIRM_ACT) {
          const chatId = getChatId(ev);
          const userId = ev?.source?.userId || '';
          const cleaningPayload = {
            source: 'line_postback',
            intent: 'cleaning_request',
            act: 'tenant',
            roomId: '',
            text: 'ยืนยันขอใช้บริการทำความสะอาด',
            lineUserId: userId || '',
            chatId: chatId || '',
            sourceType: ev?.source?.type || '',
            replyToken: replyToken || '',
            postbackData: postbackDataString,
            webhookEventId: ev?.webhookEventId || '',
            receivedAt: new Date().toISOString()
          };

          const webhookOk = await notifyN8nCleaning(env, cleaningPayload);
          const ackText = webhookOk
            ? 'รับคำขอใช้บริการทำความสะอาดแล้วค่ะ แอดมินจะติดต่อกลับเพื่อแจ้งรายละเอียดและนัดหมาย'
            : 'รับคำยืนยันแล้วค่ะ แต่ระบบส่งข้อมูลให้แอดมินไม่สำเร็จ กรุณาลองอีกครั้งหรือติดต่อแอดมิน';

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
          }
          continue;
        }

        if (isReturnKeyDecisionAction(postbackAction) || hasReturnKeyDecisionHints(data, postbackDataString)) {
          const chatId = getChatId(ev);
          const roomRaw = String(data.roomId || data.room || data.roomNo || data.room_code || '').trim();
          const roomId = parseRoomToken(roomRaw) || roomRaw.toUpperCase();
          const selectedItem = String(
            data.item || data.option || data.selection || data.selectedItem || data.assetType || ''
          ).trim();
          const decision = normalizeReturnKeyDecision(data);
          const payloadToN8n = {
            source: 'line_postback',
            intent: 'return_key_decision',
            action: postbackAction,
            roomId: roomId || '',
            decision: decision || '',
            selectedItem: selectedItem || '',
            parsed: data,
            postbackData: postbackDataString,
            event: ev,
            receivedAt: new Date().toISOString()
          };

          const ackBits = [
            'รับคำสั่งคืนกุญแจแล้ว',
            roomId ? `ห้อง ${roomId}` : '',
            decision ? `(สถานะ: ${decision})` : ''
          ].filter(Boolean);
          const ackMsg = `${ackBits.join(' ')} กำลังส่งข้อมูลให้เจ้าหน้าที่ค่ะ`;

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackMsg }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackMsg).catch(console.error));
          }

          ctx.waitUntil(
            notifyN8nReturnKeyDecision(env, payloadToN8n).catch((err) => console.error('return_key_decision_postback_forward_failed', err))
          );
          continue;
        }

        if (act === 'KEY_RENT_START') {
          const chatId = getChatId(ev);
          const userId = ev?.source?.userId || null;
          const stateKey = getStateKey(ev);
          const keyRentFlowKey = stateKey + ':keyrent_flow';
          const mode = normalizeKeyRentMode(data.mode || '');
          if (!mode) {
            await errorReplyOrPush(env, replyToken, chatId, 'ไม่พบประเภทการเช่ากุญแจ กรุณาเลือกใหม่อีกครั้งค่ะ');
            continue;
          }

          const eventId = String(ev?.webhookEventId || '');
          if (eventId) {
            const eventDedupeKey = `idem:keyrent_start:event:${eventId}`;
            const eventSeen = await kvGet(env, eventDedupeKey);
            if (eventSeen) {
              await errorReplyOrPush(env, replyToken, chatId, `ได้รับคำขอเช่า${keyRentModeLabel(mode)}แล้ว กำลังดำเนินการค่ะ`);
              continue;
            }
            await kvPut(
              env,
              eventDedupeKey,
              { ts: Date.now(), eventId, mode, userId, chatId },
              KEY_RENT_START_EVENT_TTL_SECONDS
            );
          }

          const tapGuardKey = `idem:keyrent_start:tap:${stateKey}:${mode}`;
          const recentTap = await kvGet(env, tapGuardKey);
          if (recentTap) {
            await errorReplyOrPush(env, replyToken, chatId, `รับคำขอเช่า${keyRentModeLabel(mode)}ล่าสุดแล้ว กรุณารอสักครู่ค่ะ`);
            continue;
          }

          await kvPut(
            env,
            tapGuardKey,
            { ts: Date.now(), mode, eventId, userId, chatId },
            KEY_RENT_START_TAP_GUARD_TTL_SECONDS
          );

          const modeLabel = keyRentModeLabel(mode);
          const keyRent = buildKeyRentDetails(mode, null, `เช่า${modeLabel}`);
          if (!keyRent) {
            await errorReplyOrPush(env, replyToken, chatId, 'ไม่สามารถสร้างรายการเช่ากุญแจได้ กรุณาลองใหม่อีกครั้งค่ะ');
            continue;
          }

          const flow = {
            keyRent,
            userId,
            chatId: chatId || null,
            sourceType: ev?.source?.type || null,
            messageId: null,
            receivedAt: new Date().toISOString(),
            startAction: 'KEY_RENT_START',
            startEventId: eventId || null,
            ts: Date.now()
          };
          await clearPaymentStatesForEvent(env, ev);
          await kvPut(env, keyRentFlowKey, flow, KEY_RENT_FLOW_TTL_SECONDS);

          const messages = [
            { type: 'text', text: `เลือกวิธีชำระค่า${modeLabel}ได้เลยค่ะ` },
            buildKeyRentPaymentMessage(flow.keyRent)
          ];
          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, messages).catch(console.error));
          }
          continue;
        }
        // "ส่งสลิปตอนนี้" / "ส่งบัตรประชาชนตอนนี้" — the customer opens the
        // document window when they are ready. Unlike the other booking buttons
        // these carry no flow identity and must stay tappable for as long as the
        // row is open, so none of the staleness guards below apply to them.
        if (act === 'send_id' || act === 'send_slip') {
          const chatId = getChatId(ev);
          const resvUrl = getReservationGas(env);
          if (!resvUrl) {
            await errorReplyOrPush(env, replyToken, chatId, 'ระบบการจองยังไม่พร้อมใช้งาน กรุณาติดต่อแอดมินค่ะ');
            continue;
          }

          // Resuming a booking rebinds the row to whoever tapped, so this
          // button is only honoured in the customer's own 1:1 chat.
          if (String(ev?.source?.type || '').trim() !== 'user') {
            await errorReplyOrPush(env, replyToken, chatId, 'ปุ่มนี้ใช้ได้เฉพาะในแชทส่วนตัวของผู้จองค่ะ');
            continue;
          }

          const flowUserId = String(ev?.source?.userId || '').trim();
          const codeHint = String(data.code || data.bookingCode || data.resId || '').trim();
          const normalizedCode = extractBookingCode(codeHint) || String(codeHint || '').trim().toUpperCase();
          if (!normalizedCode) {
            await errorReplyOrPush(env, replyToken, chatId, 'ไม่พบรหัสจองของปุ่มนี้ กรุณาพิมพ์รหัส #MM... อีกครั้งค่ะ');
            continue;
          }

          const currentFlow = flowUserId ? await getActiveFlow(env, flowUserId, ev) : null;
          const currentKind = String(currentFlow?.kind || currentFlow?.flowType || '').trim().toLowerCase();
          if (currentFlow && currentKind !== 'reservation') {
            await errorReplyOrPush(env, replyToken, chatId, 'ตอนนี้กำลังทำรายการอื่นอยู่ กรุณาทำรายการนั้นให้เสร็จก่อนค่ะ');
            continue;
          }

          const ackMsg = act === 'send_slip'
            ? 'กำลังเปิดให้ส่งสลิปค่ะ โปรดรอสักครู่'
            : 'กำลังเปิดให้ส่งรูปบัตรประชาชนค่ะ โปรดรอสักครู่';
          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackMsg }]).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackMsg).catch(console.error));
          }

          ctx.waitUntil((async () => {
            const gasResult = await forwardToSpecificGasResult(
              env,
              resvUrl,
              buildReservationForwardPayload(ev, {
                flowId: '',
                version: '',
                flowVersion: '',
                phase: act === 'send_slip' ? 'await_slip' : 'await_id',
                code: normalizedCode,
                userId: flowUserId
              })
            );
            if (!gasResult.ok) {
              if (chatId) {
                await safeLinePushText(
                  env.LINE_ACCESS_TOKEN,
                  chatId,
                  'ระบบการจองยังไม่ตอบรับ กรุณากดปุ่มอีกครั้งค่ะ',
                  'reservation_send_id_failure_push_failed'
                );
              }
              return;
            }
            if (!flowUserId) return;

            const gasAck = getReservationFlowAck(gasResult.data);
            if (!gasAck?.flowId || !gasAck?.version || gasAck.terminal) {
              if (chatId) {
                await safeLinePushText(
                  env.LINE_ACCESS_TOKEN,
                  chatId,
                  'ยังเปิดขั้นตอนส่งเอกสารไม่ได้ กรุณาพิมพ์รหัสจอง #MM... อีกครั้งค่ะ',
                  'reservation_send_id_no_ack_push_failed'
                );
              }
              return;
            }

            await setActiveFlow(env, flowUserId, {
              flowType: 'reservation',
              kind: 'reservation',
              phase: gasAck.phase || (act === 'send_slip' ? 'await_slip' : 'await_id'),
              code: gasAck.code || normalizedCode,
              event: ev,
              flowId: gasAck.flowId,
              version: gasAck.version,
              flowVersion: gasAck.version,
              ...(gasAck.ttlSeconds ? { ttlSeconds: gasAck.ttlSeconds } : {}),
              ...(gasAck.expiresAt ? { expiresAt: gasAck.expiresAt } : {})
            });
          })().catch((err) => console.error('reservation_send_id_failed', err)));
          continue;
        }
        // Booking postbacks → forward to reservation GAS (GAS owns booking flow)
        if (act === 'confirm' || act === 'slip_yes' || act === 'slip_no' || act === 'id_yes' || act === 'id_no' || act === 'booking_confirm') {
          const resvUrl = getReservationGas(env);
          if (resvUrl) {
            const chatId = getChatId(ev);
            const codeHint = String(data.code || data.bookingCode || '').trim();
            const flowUserId = String(ev?.source?.userId || '').trim();
            let currentFlow = flowUserId ? await getActiveFlow(env, flowUserId, ev) : null;
            const buttonFlowId = String(data.flowId || data.flowID || data.flowid || '').trim();
            const buttonVersion = String(data.flowVersion || data.version || '').trim();
            const currentKind = String(currentFlow?.kind || currentFlow?.flowType || '').trim().toLowerCase();

            // A button newer than the stored flow happens when the customer taps
            // a GAS push before the worker stored GAS's ack. GAS owns the flow
            // and rejects truly stale buttons itself, so forward those that
            // carry the booking code instead of refusing them here.
            const buttonFlowMismatch = !!(buttonFlowId || buttonVersion) &&
              !isSameActiveFlow(currentFlow, { flowId: buttonFlowId, version: buttonVersion });
            if (buttonFlowMismatch && !codeHint) {
              await errorReplyOrPush(env, replyToken, chatId, 'ปุ่มนี้เป็นขั้นตอนเก่า กรุณาพิมพ์รหัสจองอีกครั้งค่ะ');
              continue;
            }
            if (currentFlow && currentKind !== 'reservation') {
              await errorReplyOrPush(env, replyToken, chatId, 'ตอนนี้กำลังทำรายการอื่นอยู่ หากต้องการกลับมาจอง กรุณาพิมพ์รหัส #MM อีกครั้งค่ะ');
              continue;
            }

            const normalizedCode = codeHint
              ? extractBookingCode(codeHint) || String(codeHint).trim().toUpperCase()
              : String(currentFlow?.code || '').trim().toUpperCase();
            if (
              currentFlow?.code && normalizedCode &&
              String(currentFlow.code).toUpperCase() !== normalizedCode
            ) {
              await errorReplyOrPush(env, replyToken, chatId, 'ปุ่มนี้ไม่ตรงกับรหัสจองล่าสุด กรุณาพิมพ์รหัสจองอีกครั้งค่ะ');
              continue;
            }

            const expectedFlow = buttonFlowMismatch ? null : currentFlow;
            const resumePhase = (act === 'confirm' || act === 'booking_confirm')
              ? 'await_confirm'
              : (act === 'slip_yes' || act === 'slip_no' ? 'confirm_slip' : 'confirm_id');
            if (
              expectedFlow &&
              String(expectedFlow.phase || '').trim().toLowerCase() !== resumePhase
            ) {
              await errorReplyOrPush(env, replyToken, chatId, 'ปุ่มนี้ไม่ตรงกับขั้นตอนล่าสุด กรุณาทำตามปุ่มล่าสุดในแชตค่ะ');
              continue;
            }
            const forwardFlow = expectedFlow || {
              flowId: buttonFlowId,
              version: buttonVersion,
              flowVersion: buttonVersion,
              phase: resumePhase,
              code: normalizedCode,
              userId: flowUserId
            };
            const ackMsg = (act === 'id_yes' || act === 'id_no')
              ? 'กำลังประมวลผลค่ะ โปรดรอสักครู่'
              : (codeHint
                ? `รับการยืนยันรหัสจอง ${codeHint} แล้วค่ะ กำลังตรวจสอบให้ทันที`
                : 'รับการยืนยันแล้วค่ะ กำลังตรวจสอบให้ทันที');
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
                { type: 'text', text: ackMsg }
              ]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackMsg).catch(console.error));
            }
            ctx.waitUntil((async () => {
              const gasResult = await forwardToSpecificGasResult(
                env,
                resvUrl,
                buildReservationForwardPayload(ev, forwardFlow)
              );
              if (!gasResult.ok) {
                if (chatId) {
                  await safeLinePushText(
                    env.LINE_ACCESS_TOKEN,
                    chatId,
                    'ระบบการจองยังไม่ตอบรับ กรุณากดปุ่มอีกครั้งค่ะ',
                    'reservation_postback_failure_push_failed'
                  );
                }
                return;
              }
              if (!flowUserId) return;
              const gasAck = getReservationFlowAck(gasResult.data);
              if (expectedFlow) {
                const sameAckIdentity = !!(
                  gasAck?.flowId && gasAck?.version &&
                  gasAck.flowId === String(expectedFlow.flowId || '') &&
                  (!gasAck.code || !expectedFlow.code || gasAck.code === String(expectedFlow.code).trim().toUpperCase())
                );
                if (!sameAckIdentity) {
                  if (chatId) {
                    await safeLinePushText(
                      env.LINE_ACCESS_TOKEN,
                      chatId,
                      'ระบบการจองยังไม่ยืนยันขั้นตอนนี้ กรุณากดปุ่มอีกครั้งค่ะ',
                      'reservation_postback_missing_ack_push_failed'
                    );
                  }
                  return;
                }

                if (gasAck.clearActiveFlow) {
                  await clearActiveFlowIfCurrent(env, flowUserId, expectedFlow);
                  return;
                }

                if (gasAck.terminal) {
                  const acceptedOutcomes = new Set(['accepted', 'completed', 'done', 'success', 'succeeded']);
                  if (act === 'id_yes' && acceptedOutcomes.has(gasAck.outcome)) {
                    await clearActiveFlowIfCurrent(env, flowUserId, expectedFlow);
                  } else if (chatId) {
                    await safeLinePushText(
                      env.LINE_ACCESS_TOKEN,
                      chatId,
                      'ระบบยังไม่ยืนยันว่าขั้นตอนเสร็จสมบูรณ์ กรุณากดปุ่มอีกครั้งค่ะ',
                      'reservation_terminal_unconfirmed_push_failed'
                    );
                  }
                  return;
                }

                const synced = await syncReservationFlowFromGasAck(
                  env,
                  flowUserId,
                  expectedFlow,
                  gasResult.data
                );
                if (!synced && chatId) {
                  await safeLinePushText(
                    env.LINE_ACCESS_TOKEN,
                    chatId,
                    'ขั้นตอนถูกเปลี่ยนแล้ว กรุณาทำตามข้อความล่าสุดในแชตค่ะ',
                    'reservation_postback_stale_sync_push_failed'
                  );
                }
                return;
              }

              if (buttonFlowMismatch) {
                if (!gasAck) return;
                if (gasAck.terminal) {
                  const acceptedOutcomes = new Set(['accepted', 'completed', 'done', 'success', 'succeeded']);
                  if (act === 'id_yes' && acceptedOutcomes.has(gasAck.outcome) && currentFlow) {
                    await clearActiveFlowIfCurrent(env, flowUserId, currentFlow);
                  }
                  return;
                }
                await adoptReservationFlowFromGasAck(env, flowUserId, ev, gasAck, normalizedCode);
                return;
              }

              // Legacy buttons may not carry flow identity. Only recreate a
              // reservation owner after GAS accepts the action and only while
              // no newer command has claimed this user.
              if (await getActiveFlow(env, flowUserId, ev)) return;
              if (!gasAck?.flowId || !gasAck?.version || gasAck.terminal) return;
              await setActiveFlow(env, flowUserId, {
                flowType: 'reservation',
                kind: 'reservation',
                phase: gasAck.phase,
                code: gasAck?.code || normalizedCode || '',
                event: ev,
                ...(gasAck?.flowId && gasAck?.version ? {
                  flowId: gasAck.flowId,
                  version: gasAck.version
                } : {}),
                ttlSeconds: gasAck.ttlSeconds || getReservationFlowTtlSecondsByPhase(gasAck.phase)
              });
            })());
            continue;
          }
        }

        // Check-in picker postback routes to legacy MM_WEBHOOK GAS only
        if (act === 'checkin_pick') {
          await forwardToGas(env, { events: [ev] });
          continue;
        }

        if (act === 'checkin_keycard_start' || postbackActionLower === 'checkin_keycard_start') {
          const chatId = getChatId(ev);
          const sourceType = String(ev?.source?.type || '');
          const groupId = String(ev?.source?.groupId || '');
          const managerUserId = String(ev?.source?.userId || '');
          const flowId = String(data.flowId || data.flowID || data.flowid || '').trim();
          const roomRaw = String(data.roomId || data.room || data.roomNo || '').trim();
          const roomId = parseRoomToken(roomRaw) || roomRaw.toUpperCase();

          if (!flowId) {
            await errorReplyOrPush(env, replyToken, chatId, 'ไม่พบ FlowId สำหรับการถ่ายรูปคีย์การ์ด กรุณากดปุ่มใหม่อีกครั้งค่ะ');
            continue;
          }

          if (sourceType !== 'group' || !groupId) {
            await errorReplyOrPush(env, replyToken, chatId, 'คำสั่งนี้ต้องกดจากกลุ่มผู้จัดการเท่านั้นค่ะ');
            continue;
          }

          const key = managerUserId ? getCheckinKeycardWaitingPhotoKey(groupId, managerUserId) : '';
          const groupKey = getCheckinKeycardWaitingPhotoGroupKey(groupId);
          const userOnlyKey = managerUserId ? getCheckinKeycardWaitingPhotoUserKey(managerUserId) : '';
          const now = Date.now();
          const state = {
            mode: 'WAITING_CHECKIN_KEYCARD_PHOTO',
            flowId,
            roomId: roomId || '',
            managerUserId,
            groupId,
            startedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + (CHECKIN_KEYCARD_PHOTO_TTL_SECONDS * 1000)).toISOString(),
            ts: now
          };
          if (key) {
            await kvPut(env, key, state, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
          }
          await kvPut(env, groupKey, state, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
          if (userOnlyKey) {
            await kvPut(env, userOnlyKey, state, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
          }
          rememberCheckinKeycardWaitingPhotoState(groupId, managerUserId, state);

          const roomLabel = roomId ? ('ห้อง ' + roomId) : 'ห้องที่ระบุ';
          const ack = '✅ เริ่มขั้นตอนถ่ายรูปคีย์การ์ดแล้ว (' + roomLabel + ')\nกรุณาส่งรูปคีย์การ์ดในแชทนี้ภายใน 20 นาที';
          await errorReplyOrPush(env, replyToken, chatId, ack);
          continue;
        }

        // ===== Admin switch postbacks (OWNER GROUP only) =====
        if (act === 'CFG_SCREEN_ON' || act === 'CFG_SCREEN_OFF' || act === 'CFG_SCREEN_STATUS') {
          const chatId = getChatId(ev);
          if (!isOwnerGroupChat(env, chatId)) {
            await errorReplyOrPush(env, replyToken, chatId, 'คำสั่งนี้ใช้ได้เฉพาะในกลุ่มผู้จัดการเท่านั้นครับ');
            continue;
          }

          if (act === 'CFG_SCREEN_ON') {
            await setScreeningEnabled(env, true);
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: '✅ เปิดโหมดคัดกรองแล้ว' }]).catch(console.error);
            continue;
          }
          if (act === 'CFG_SCREEN_OFF') {
            await setScreeningEnabled(env, false);
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: '✅ ปิดโหมดคัดกรองแล้ว' }]).catch(console.error);
            continue;
          }
          if (act === 'CFG_SCREEN_STATUS') {
            const enabled = await getScreeningEnabled(env);
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: `📌 สถานะโหมดคัดกรอง: ${enabled ? 'ON ✅' : 'OFF ❌'}` }
            ]).catch(console.error);
            continue;
          }
        }

        // ===== Lead screening flow (user answers) =====
        if (act === 'LEAD_START' || act === 'LEAD_A' || act === 'LEAD_CANCEL') {
          const userId = ev?.source?.userId || '';
          if (!userId) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'ไม่พบข้อมูลผู้ใช้งาน กรุณาลองใหม่ครับ' }
            ]).catch(console.error);
            continue;
          }

          if (act === 'LEAD_START') {
            await clearLead(env, userId);
            const lead = {
              userId,
              createdAt: Date.now(),
              updatedAt: Date.now(),
              submittedAt: null,
              status: 'IN_PROGRESS',
              step: 1,
              answers: {}
            };
            await saveLead(env, userId, lead);
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [leadQuestion(1)]).catch(console.error);
            continue;
          }

          if (act === 'LEAD_CANCEL') {
            await clearLead(env, userId);
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'ยกเลิกการกรอกข้อมูลแล้วครับ ✅' }
            ]).catch(console.error);
            continue;
          }

          if (act === 'LEAD_A') {
            const q = String(data.q || '').trim();
            const v = normalizeLeadAnswer(q, data.v, ev?.postback?.params);
            if (!q || !v) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
                { type: 'text', text: 'ข้อมูลไม่ครบ กรุณาลองใหม่ครับ' }
              ]).catch(console.error);
              continue;
            }

            let lead = await getLead(env, userId);
            if (!lead || lead.status !== 'IN_PROGRESS') {
              lead = {
                userId,
                createdAt: Date.now(),
                updatedAt: Date.now(),
                submittedAt: null,
                status: 'IN_PROGRESS',
                step: 1,
                answers: {}
              };
            }

            lead.answers = lead.answers || {};
            lead.answers[q] = v;
            lead.updatedAt = Date.now();

            const stepMap = { status: 2, movein: 999 };
            let next = stepMap[q] || (Number(lead.step) || 1) + 1;
            if (next > 5) next = 999;

            if (next === 999) {
              lead.status = 'SUBMITTED';
              lead.submittedAt = Date.now();
              await saveLead(env, userId, lead);

              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
                { type: 'text', text: 'ขอบคุณครับ 🙏 ได้รับข้อมูลเรียบร้อยแล้ว\nแอดมินจะตรวจสอบและติดต่อกลับอีกครั้งใน LINE ครับ ✅' }
              ]).catch(console.error);

              if (getOwnerGroupIds(env).length) {
                const a = lead.answers || {};
                const valueMap = {
                  movein: { IN7: 'ภายใน 7 วัน', IN30: 'ภายในเดือนนี้', UNSURE: 'ยังไม่แน่ใจ' },
                  status: { STUDENT: 'นักศึกษา', FACTORY: 'พนักงานโรงงาน', OFFICE: 'พนักงานออฟฟิศ', OTHER: 'อื่น ๆ' }
                };
                const formatAnswer = (key, value) => {
                  if (key === 'movein' && String(value || '').startsWith('DATE:')) {
                    return String(value).slice(5);
                  }
                  return (valueMap[key] && valueMap[key][value]) ? valueMap[key][value] : (value || '-');
                };
                const summary = [
                  '🧾 Booking Lead (SUBMITTED)',
                  `👤 UserId: ${userId}`,
                  `🕒 Time: ${nowBkkString()}`,
                  '',
                  `อาชีพ: ${formatAnswer('status', a.status)}`,
                  `ต้องการเข้าอยู่: ${formatAnswer('movein', a.movein)}`
                ].join('\n');

                const msg = [
                  { type: 'text', text: summary },
                  {
                    type: 'template',
                    altText: 'Approve / Reject Lead',
                    template: {
                      type: 'buttons',
                      text: 'ต้องการทำอะไรกับลูกค้ารายนี้?',
                      actions: [
                        { type: 'postback', label: '✅ ส่งลิงก์ฝากห้อง', data: `act=LEAD_APPROVE&uid=${encodeURIComponent(userId)}` },
                        { type: 'postback', label: '❌ ปฏิเสธสุภาพ', data: `act=LEAD_REJECT&uid=${encodeURIComponent(userId)}` }
                      ]
                    }
                  }
                ];

                ctx.waitUntil(pushToOwnerGroups(env, msg).catch(console.error));
              }
              continue;
            }

            lead.step = next;
            await saveLead(env, userId, lead);
            const nextQuestion = leadQuestion(next);
            if (nextQuestion) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [nextQuestion]).catch(console.error);
              continue;
            }

            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'รับข้อมูลแล้วครับ ✅' }
            ]).catch(console.error);
            continue;
          }
        }

        // ===== Owner Approve / Reject lead =====
        if (act === 'LEAD_APPROVE' || act === 'LEAD_REJECT') {
          const chatId = getChatId(ev);
          if (!isOwnerGroupChat(env, chatId)) {
            await errorReplyOrPush(env, replyToken, chatId, 'คำสั่งนี้ใช้ได้เฉพาะในกลุ่มผู้จัดการเท่านั้นครับ');
            continue;
          }

          const uid = String(data.uid || '').trim();
          if (!uid) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'ไม่พบ uid' }
            ]).catch(console.error);
            continue;
          }

          const lead = await getLead(env, uid);
          if (!lead) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'Lead นี้หมดอายุ/ไม่พบในระบบแล้ว' }
            ]).catch(console.error);
            continue;
          }

          const prebookUrl = getPrebookUrl(env);

          if (act === 'LEAD_APPROVE') {
            await linePush(env.LINE_ACCESS_TOKEN, uid, [
              {
                type: 'text',
                text: [
                  'ขอบคุณที่ให้ข้อมูลครับ ✅',
                  `ฝากข้อมูลรับห้องว่างได้ที่ลิงก์นี้เลยครับ:`,
                  prebookUrl,
                  '',
                  'กดลิงก์แล้วกรอกฟอร์มได้เลย ระบบจะเชื่อม LINE ให้อัตโนมัติ ไม่ต้องพิมพ์รหัสอะไรเพิ่ม',
                  'เมื่อมีห้องว่างตรงกับที่แจ้งไว้ ทีมงานจะทักกลับไปหาคุณใน LINE เองครับ'
                ].join('\n')
              }
            ]).catch(console.error);

            lead.status = 'APPROVED';
            lead.approvedAt = Date.now();
            await saveLead(env, uid, lead);

            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: '✅ ส่งลิงก์ฝากห้องให้ลูกค้าแล้ว' }
            ]).catch(console.error);
            continue;
          }

          if (act === 'LEAD_REJECT') {
            await linePush(env.LINE_ACCESS_TOKEN, uid, [
              { type: 'text', text: 'ขอบคุณที่สนใจนะครับ 🙏 ตอนนี้ห้องที่ตรงเงื่อนไขพอดีเต็มอยู่ครับ หากมีห้องว่างเดี๋ยวจะแจ้งให้ทราบอีกครั้งครับ' }
            ]).catch(console.error);

            lead.status = 'REJECTED';
            lead.rejectedAt = Date.now();
            await saveLead(env, uid, lead);

            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: '✅ ส่งข้อความปฏิเสธสุภาพแล้ว' }
            ]).catch(console.error);
            continue;
          }
        }

        const renewalMeta = buildRenewalPostbackMeta(data, ev, act);
        const {
          room,
          end,
          inq,
          leaseId,
          actionField,
          actionFieldLower,
          renewalEventType,
          normalizedEventType,
          managerDecision,
          actionType,
          action,
          td,
          eventId,
          slotKey,
          slotStart,
          slotEnd,
          actorUserId,
          payloadUserId,
          renewalUserId,
          sourceType,
          groupId,
          lineRoomId,
          chatId,
          managerDecisionBy,
          managerChatId,
          isRenewalPipeEvent,
          isRenewalAdminEvent,
          isManagerDecisionEvent
        } = renewalMeta;
        const postbackLog = {
          eventType: normalizedEventType || '',
          actionField,
          action,
          actionType,
          managerDecision,
          room,
          end,
          inq,
          leaseId,
          actorUserId,
          payloadUserId,
          renewalUserId,
          timestamp: new Date(ev?.timestamp || Date.now()).toISOString()
        };
        console.log('line_postback', postbackLog);

        const moveOutDate = parseMoveOutCalendarPostback(data, ev?.postback?.params);
        if (moveOutDate) {
          const chatIdMO = getChatId(ev);
          const staffId = String(ev?.source?.userId || '');
          let replyText = MOVEOUT_CALENDAR_FAIL;
          if (!chatLogStaffIds(env).has(staffId)) {
            replyText = MOVEOUT_CALENDAR_DENIED;
          } else if (!moveOutDate.invalid) {
            const result = await notifyN8nMoveOutCalendar(env, {
              roomId: moveOutDate.roomId,
              date: moveOutDate.date,
              userId: staffId,
              byName: carStaffName(staffId)
            });
            replyText = buildMoveOutCalendarReply(result);
          }
          await replyOrPushText(env, replyToken, chatIdMO, replyText, 'moveout_calendar_reply_failed');
          continue;
        }

        if (String(data?.act || '').trim().toUpperCase() === MOVEOUT_TENANT_ACT) {
          const chatIdMT = getChatId(ev);
          const messages = await notifyN8nMoveOutTenant(env, {
            userId: String(ev?.source?.userId || ''),
            data,
            params: ev?.postback?.params || {}
          });
          await replyOrPushMessages(
            env,
            replyToken,
            chatIdMT,
            messages || [{ type: 'text', text: MOVEOUT_TENANT_FAIL }],
            'moveout_tenant_reply_failed'
          );
          continue;
        }

        const leaveReason = parseLeaveReasonPostback(data);
        if (leaveReason) {
          const chatIdLR = getChatId(ev);
          if (leaveReason.invalid) {
            await replyOrPushText(env, replyToken, chatIdLR, LEAVE_REASON_FAIL_REPLY, 'leave_reason_reply_failed');
            continue;
          }
          const ok = await notifyN8nLeaveReason(env, {
            inquiryId: leaveReason.inquiryId,
            roomId: leaveReason.roomId,
            reason: leaveReason.reason,
            userId: String(ev?.source?.userId || ''),
            source: 'postback'
          });
          const replyText = !ok
            ? LEAVE_REASON_FAIL_REPLY
            : leaveReason.reason === 'OTHER'
              ? LEAVE_REASON_OTHER_PROMPT
              : leaveReason.reason === 'SKIP'
                ? LEAVE_REASON_SKIP_REPLY
                : LEAVE_REASON_THANKS;
          await replyOrPushText(env, replyToken, chatIdLR, replyText, 'leave_reason_reply_failed');
          continue;
        }

        const lateReason = parseLateReasonPostback(data);
        if (lateReason) {
          const chatIdLT = getChatId(ev);
          const userIdLT = String(ev?.source?.userId || '');
          if (lateReason.invalid) {
            await replyOrPushText(env, replyToken, chatIdLT, LATE_REASON_FAIL_REPLY, 'late_reason_reply_failed');
            continue;
          }
          if (lateReason.reason === 'ASK') {
            await replyOrPushMessages(env, replyToken, chatIdLT, [lateReasonAskMessage(lateReason.billId, lateReason.roomId)], 'late_reason_reply_failed');
            continue;
          }
          const ok = await notifyN8nLateReason(env, {
            billId: lateReason.billId,
            roomId: lateReason.roomId,
            reason: lateReason.reason,
            userId: userIdLT,
            source: 'postback'
          });
          if (!ok) {
            await replyOrPushText(env, replyToken, chatIdLT, LATE_REASON_FAIL_REPLY, 'late_reason_reply_failed');
            continue;
          }
          if (lateReason.reason === 'PAID_APP') {
            // จ่ายในแอปแล้ว → เปิดหน้าต่างรับสลิปค่าเช่าให้เลย เหมือนพิมพ์ "ชำระค่าเช่า"
            const payRentKeyLT = getStateKey(ev) + ':payrent_flow';
            await clearPaymentStatesForEvent(env, ev, [payRentKeyLT]);
            await kvPut(env, payRentKeyLT, { ts: Number(ev.timestamp) || Date.now(), chatId: chatIdLT, userId: userIdLT }, PAY_RENT_WINDOW_SECONDS);
            await replyOrPushMessages(env, replyToken, chatIdLT, [payRentSlipPromptMessage()], 'late_reason_reply_failed');
            continue;
          }
          const replyText = lateReason.reason === 'OTHER' ? LATE_REASON_OTHER_PROMPT : LATE_REASON_THANKS;
          await replyOrPushText(env, replyToken, chatIdLT, replyText, 'late_reason_reply_failed');
          continue;
        }

        // Mark paid → quick ack then forward to n8n
        const markPaidUrl = env.N8N_MMV2_MARK_PAID_URL || '';
        if (action === 'MARK_PAID') {
          const chatId = getChatId(ev);
          const ackText = data.resId
            ? `กำลังดำเนินการรหัส ${data.resId} โปรดรอสักครู่…`
            : 'กำลังดำเนินการ โปรดรอสักครู่…';

          if (replyToken) {
            ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error));
          } else if (chatId) {
            ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
          }

          if (markPaidUrl) {
            const headers = { 'Content-Type': 'application/json' };
            const secret = env.WORKER_SECRET || env.MM_WORKER_SECRET || '';
            if (secret) headers['x-worker-secret'] = secret;

            const forwardPayload = buildMarkPaidForwardPayload(data, ev);
            ctx.waitUntil(
              fetch(markPaidUrl, {
                method: 'POST',
                headers,
                body: JSON.stringify(forwardPayload)
              }).catch((err) => console.error('mark_paid_forward_failed', err))
            );
          } else {
            console.warn('mark_paid: missing N8N_MMV2_MARK_PAID_URL');
          }
          continue;
        }

        const isSignSlot = action === 'SIGN_SLOT';
        const isSignAskAdmin = action === 'SIGN_ASK_ADMIN';
        const isRenewalSignSlotConfirmAction = action === 'RENEWAL_SIGN_SLOT_CONFIRM';
        const isRenewalSignSlotChangeAction = action === 'RENEWAL_SIGN_SLOT_CHANGE';
        const isRenewalAdminPickSigningAction = action === 'RENEWAL_ADMIN_PICK_SIGNING';
        const isLeavePickCheckoutAction = action === 'LEAVE_PICK_CHECKOUT';
        const isRenewalAdminAction =
          action === 'ADMIN_SIGN_TEXT' ||
          action === 'ADMIN_SIGN_CALL' ||
          action === 'ADMIN_SIGN_NOW' ||
          action === 'ADMIN_SEND_SLOT' ||
          action === 'ADMIN_HOLD' ||
          isRenewalAdminPickSigningAction;
        // ปุ่ม "อนุมัติทั้ง N ห้อง" ของการ์ดวันกระจุก (Renewal Main → Build Manager Batch Card)
        // ไม่มี inquiryId เพราะกุญแจของชุดคือวันหมดสัญญา (end) — n8n แยกเส้นทางเองจาก postbackData
        const isManagerBatchAction = action === 'MANAGER_RENEWAL_BATCH';
        const isContractRenewalAction =
          action === 'CONTINUE' ||
          action === 'LEAVE' ||
          action === 'UNDECIDED' ||
          action === 'RENEWAL_ACCEPT_TERMS' ||
          action === 'RENEWAL_ASK_MORE' ||
          isRenewalSignSlotConfirmAction ||
          isRenewalSignSlotChangeAction ||
          isRenewalAdminPickSigningAction ||
          isLeavePickCheckoutAction ||
          isSignSlot ||
          isSignAskAdmin ||
          isRenewalAdminAction ||
          isManagerBatchAction ||
          isRenewalAttendanceAction(action) ||
          isManagerDecisionEvent;
        const looksLikeContractRenewal =
          isContractRenewalAction ||
          isRenewalPipeEvent ||
          isRenewalAdminEvent ||
          isManagerDecisionEvent ||
          Object.prototype.hasOwnProperty.call(data, 'inq') ||
          Object.prototype.hasOwnProperty.call(data, 'inquiry') ||
          Object.prototype.hasOwnProperty.call(data, 'inquiryId');

        const missingRenewalFields = [];
        const inquiryOptionalActions = [
          'RENEWAL_ACCEPT_TERMS',
          'RENEWAL_ASK_MORE',
          'RENEWAL_ADMIN_PICK_SIGNING',
          'MANAGER_RENEWAL_BATCH'
        ];
        const requiresInquiryId = !inquiryOptionalActions.includes(action);
        if (!inq && requiresInquiryId) missingRenewalFields.push('inquiryId');
        if (isManagerDecisionEvent) {
          if (!managerDecision) missingRenewalFields.push('decision');
        } else if (isManagerBatchAction) {
          if (!managerDecision) missingRenewalFields.push('decision');
          if (!String(data.end || '').trim()) missingRenewalFields.push('end');
        } else if (!action && !isSignSlot) {
          missingRenewalFields.push('action');
        }

        if (looksLikeContractRenewal && missingRenewalFields.length > 0) {
          if (!isSignSlot) {
            console.warn('contract_renewal_postback_missing_fields', {
              ...postbackLog,
              missingFields: missingRenewalFields
            });
            try {
              await replyToLine(replyToken, [{ type: 'text', text: 'ข้อมูลไม่ครบ กรุณาลองใหม่อีกครั้ง' }]);
            } catch (err) {
              console.error('contract_renewal_reply_fail', err);
            }
            continue;
          }
        }

        if (isContractRenewalAction) {
          const postbackParams = (ev?.postback?.params && typeof ev.postback.params === 'object' && !Array.isArray(ev.postback.params))
            ? ev.postback.params
            : {};
          const selectedDateTime = String(postbackParams.datetime || '');
          const selectedDate = String(postbackParams.date || '');
          const selectedTime = String(postbackParams.time || '');
          if (isRenewalAdminAction || isManagerBatchAction) {
            if (!isRenewalAdminGroupChat(env, chatId)) {
              await errorReplyOrPush(env, replyToken, chatId, 'คำสั่งนี้ใช้ได้เฉพาะในกลุ่มผู้จัดการเท่านั้น');
              continue;
            }
          }

          const renewalPayload = {
            source: 'line_postback',
            type: ev?.type || '',
            eventTypeRaw: ev?.type || '',
            sourceType,
            eventType: normalizedEventType,
            eventId: ev?.webhookEventId || eventId || ev?.replyToken || '',
            timestamp: ev?.timestamp || Date.now(),
            userId: renewalUserId,
            lineUserId: renewalUserId,
            actorUserId,
            payloadUserId,
            groupId,
            lineRoomId,
            chatId: chatId || '',
            replyToken: replyToken || '',
            postbackData: postbackDataString,
            rawData: postbackDataString,
            postbackParams,
            selectedDateTime,
            selectedDate,
            selectedTime,
            action,
            actionField,
            actionType,
            ActionType: actionType,
            queryActionRaw: actionFieldLower,
            ManagerDecision: managerDecision,
            Decision: managerDecision,
            ManagerDecisionBy: managerDecisionBy,
            ManagerChatId: managerChatId,
            InquiryId: inq,
            LeaseID: leaseId || '',
            RoomID: room || '',
            ContractEndDateISO: end || '',
            TriggerDay: td || '',
            inquiryId: inq,
            leaseId: leaseId || '',
            renewalId: inq || '',
            roomId: room || '',
            contractEnd: end || '',
            td: td || '',
            slotKey: slotKey || '',
            slotStart: slotStart || '',
            slotEnd: slotEnd || ''
          };

          if (isSignSlot) {
            const missingFields = [];
            if (!slotStart) missingFields.push('slotStart');
            if (!slotEnd) missingFields.push('slotEnd');
            if (!inq) missingFields.push('inquiryId');
            if (!room) missingFields.push('roomId');
            if (!renewalUserId) missingFields.push('userId');
            if (missingFields.length > 0) {
              renewalPayload.missingCritical = true;
              renewalPayload.missingFields = missingFields;
            }
          }
          if (action === 'RENEWAL_ADMIN_PICK_SIGNING') {
            console.log('renewal_admin_pick_signing_forward', {
              inquiryId: inq || '',
              roomId: room || '',
              leaseId: leaseId || '',
              selectedDateTime,
              selectedDate,
              selectedTime
            });
          }

          ctx.waitUntil(
            notifyN8nRenewalPostback(env, renewalPayload)
              .catch((err) => console.error('contract_renewal_notify_fail', err))
          );

          if (isLeavePickCheckoutAction) {
            const leaveCheckoutAck = selectedDateTime
              ? `Received your checkout date/time: ${selectedDateTime.replace('T', ' ')}`
              : 'Received your checkout date/time.';
            try {
              await replyToLine(replyToken, [{ type: 'text', text: leaveCheckoutAck }]);
            } catch (err) {
              console.error('contract_renewal_reply_fail', err);
            }
            continue;
          }

          const roomLabel = room || 'ไม่ระบุ';
          const managerReplyMap = {
            APPROVE: `Recorded manager approval for room ${roomLabel}.`,
            REJECT: `Recorded manager rejection for room ${roomLabel}.`,
            HOLD: `Recorded manager hold for room ${roomLabel}.`
          };
          const replyMap = {
            CONTINUE: `รับทราบค่ะ ✅ ห้อง ${roomLabel} แจ้งว่า “อยู่ต่อ” แล้ว`,
            LEAVE: `รับทราบค่ะ 🚚 ห้อง ${roomLabel} แจ้งว่า “ย้ายออก” แล้ว แอดมินจะติดต่อกลับเพื่อขั้นตอนถัดไป`,
            UNDECIDED: `รับทราบค่ะ 🤔 ห้อง ${roomLabel} แจ้งว่า “ยังไม่แน่ใจ” แล้ว หากพร้อมเมื่อไหร่กดเลือกได้อีกครั้ง`,
            RENEWAL_ACCEPT_TERMS: `รับทราบค่ะ ✅ ห้อง ${roomLabel} ยืนยันรับทราบเงื่อนไขต่อสัญญาแล้ว`,
            RENEWAL_ASK_MORE: `รับทราบค่ะ 📝 ห้อง ${roomLabel} ขอรายละเอียดเพิ่มเติมแล้ว แอดมินจะติดต่อกลับ`,
            RENEWAL_SIGN_SLOT_CONFIRM: `รับทราบค่ะ ✅ ยืนยันวันนัดเซ็นสัญญาห้อง ${roomLabel} แล้ว`,
            RENEWAL_SIGN_SLOT_CHANGE: `รับทราบค่ะ 🗓️ รับคำขอเปลี่ยนวันนัดเซ็นสัญญาห้อง ${roomLabel} แล้ว`,
            RENEWAL_ADMIN_PICK_SIGNING: `รับทราบค่ะ ✅ ส่งวันและเวลาใหม่ของห้อง ${roomLabel} แล้ว`,
            RENEWAL_ATT_CONFIRM: `รับทราบค่ะ ✅ ยืนยันนัดเซ็นสัญญาห้อง ${roomLabel} แล้ว ขอบคุณค่ะ`,
            RENEWAL_ATT_OK: `บันทึกแล้ว ✅ ห้อง ${roomLabel} มาตามนัด`,
            RENEWAL_ATT_FORM_ISSUE: `บันทึกแล้ว 📝 ห้อง ${roomLabel} มาตามนัด (ส่งฟอร์มมีปัญหา)`,
            RENEWAL_ATT_NOSHOW: `บันทึกแล้ว ⚠️ ห้อง ${roomLabel} ผิดนัด ระบบกำลังแจ้งผู้เช่า`
          };

          try {
            const ackText = isManagerBatchAction
              ? `รับคำสั่งอนุมัติทั้งชุด (หมดสัญญา ${String(data.end || '').trim()}) แล้ว ระบบกำลังส่งคำถามต่อสัญญาให้ผู้เช่า`
              : isManagerDecisionEvent
                ? (managerReplyMap[managerDecision] || 'Recorded manager decision.')
                : (replyMap[action] || 'รับทราบค่ะ');
            await replyToLine(replyToken, [{ type: 'text', text: ackText }]);
          } catch (err) {
            console.error('contract_renewal_reply_fail', err);
          }

          if (action === 'LEAVE') {
            const leavePushEnabled = String(env.ENABLE_LEAVE_PUSH || '').toLowerCase() === 'true';
            if (getOwnerGroupIds(env).length && leavePushEnabled) {
              const now = `${formatDateBangkok()} ${formatTimeBangkok()}`;
              const summary = [
                '🚚 Tenant plans to leave',
                `Room: ${roomLabel}`,
                `EndDate: ${end || '-'}`,
                `InquiryId: ${inq}`,
                `Time: ${now}`
              ].join('\n');

              ctx.waitUntil(
                pushTextToOwnerGroups(env, summary)
                  .catch((err) => console.error('contract_renewal_leave_push_fail', err))
              );
            }
          }

          continue;
        }

        // Move-out postbacks handled at Edge
        if (data.act === 'moveout_yes' || data.act === 'moveout_cancel') {
          const handled = await handleMoveoutPostback(env, ev, data);
          if (handled) continue;
        }

        // Group approve/reject → instant ack, then forward to GAS
        if (data.act === 'mgr_approve' || data.act === 'mgr_reject') {
          const txt = data.act === 'mgr_approve'
            ? 'รับทราบ ✓ กำลังบันทึกและแจ้งผู้จัดการ…'
            : 'รับทราบ ✓ ส่งเข้า Review Queue แล้ว…';
          ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: txt }]).catch(console.error));
          ctx.waitUntil(forwardToGas(env, { events: [ev] }));
          continue;
        }

        // Pay rent postback → forward to GAS
        if (data.act === 'pay_rent') {
          ctx.waitUntil(forwardToGas(env, { events: [ev] }));
          continue;
        }

        // Cancel rent quick action
        if (data.act === 'rent_cancel') {
          ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
            { type: 'text', text: '❌ ยกเลิกขั้นตอนชำระค่าเช่าแล้วครับ/ค่ะ' }
          ]).catch(console.error));
          ctx.waitUntil(forwardToGas(env, { events: [ev] }));
          continue;
        }

        // Key rent payment method selection
        if (act === 'KEY_RENT_CASH' || act === 'KEY_RENT_BANK' || act === 'KEY_RENT_CANCEL') {
          const chatId = getChatId(ev);
          const stateKey = getStateKey(ev);
          const keyRentFlowKey = stateKey + ':keyrent_flow';
          const penaltyKey = stateKey + ':penalty_flow';
          const keyRentFlow = await kvGet(env, keyRentFlowKey);

          if (!keyRentFlow || !keyRentFlow.keyRent) {
            await errorReplyOrPush(env, replyToken, chatId, 'ไม่พบรายการเช่ากุญแจ กรุณาเริ่มใหม่อีกครั้งค่ะ');
            continue;
          }

          if (act === 'KEY_RENT_CANCEL') {
            ctx.waitUntil(kvDel(env, keyRentFlowKey));
            await errorReplyOrPush(env, replyToken, chatId, 'ยกเลิกคำขอเช่ากุญแจแล้วค่ะ');
            continue;
          }

          const paymentMethod = act === 'KEY_RENT_CASH' ? 'CASH' : 'MOBILE_BANKING';
          const keyRent = keyRentFlow.keyRent || {};
          const eventId = String(ev?.webhookEventId || ev?.replyToken || '');
          const idempotencyKey = eventId
            ? `line:${eventId}`
            : `line:keyrent:payment:${stateKey}:${paymentMethod}:${Date.now()}`;
          const payload = {
            type: 'KEY_RENT',
            intent: 'key_rent_payment',
            room: keyRent.room,
            mode: keyRent.mode || null,
            items: keyRent.items,
            amount: keyRent.amount,
            userId: keyRentFlow.userId || ev?.source?.userId || null,
            chatId: keyRentFlow.chatId || chatId || null,
            sourceType: keyRentFlow.sourceType || ev?.source?.type || null,
            messageId: keyRentFlow.messageId || null,
            receivedAt: keyRentFlow.receivedAt || new Date().toISOString(),
            paymentMethod,
            eventId,
            idempotencyKey
          };

          const messages = [
            { type: 'text', text: buildKeyRentAckText(keyRent) }
          ];

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages).catch(console.error);
          } else if (chatId) {
            ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, messages).catch(console.error));
          }

          ctx.waitUntil(
            notifyN8nKeyWebhook(env, payload).catch((err) => console.error('key webhook failed', err))
          );
          await clearPaymentStatesForEvent(env, ev);
          if (paymentMethod === 'MOBILE_BANKING') {
            ctx.waitUntil(
              kvPut(
                env,
                penaltyKey,
                {
                  ts: Date.now(),
                  chatId: keyRentFlow.chatId || chatId || null,
                  userId: keyRentFlow.userId || ev?.source?.userId || null,
                  type: 'Others_payment',
                  reason: normalizePenaltyReason(keyRent.rawText || 'ค่าเช่ากุญแจ')
                },
                PENALTY_FLOW_TTL_SECONDS
              )
            );
          } else {
            ctx.waitUntil(kvDel(env, penaltyKey));
          }
          continue;
        }

        // Fridge received confirmation (querystring postback)
        const fridgeType = String(data.type || '').trim().toLowerCase();
        const fridgeAction = String(data.action || '').trim().toLowerCase();
        if (fridgeType === 'fridge' && (fridgeAction === 'received_yes' || fridgeAction === 'received_no')) {
          const sanitizedData = {
            ...data,
            type: 'fridge',
            action: fridgeAction,
            lineUserId: ev?.source?.userId || data.lineUserId || null,
            chatId: getChatId(ev) || data.chatId || null
          };

          const fridgePayload = {
            source: 'line_postback',
            channel: 'fridge_received',
            event: ev,
            data: sanitizedData,
            receivedAt: new Date().toISOString()
          };

          ctx.waitUntil(
            notifyN8nFridgeReceived(env, fridgePayload)
              .catch((err) => console.error('fridge received notify failed', err))
          );

          if (replyToken) {
            const ackText = fridgeAction === 'received_yes'
              ? 'รับทราบครับ ✅ บันทึกว่าได้รับตู้เย็นแล้ว'
              : 'รับทราบครับ ❌ เดี๋ยวเจ้าหน้าที่จะติดต่อกลับ';
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: ackText }
            ]).catch(console.error);
          }
          continue;
        }

        if (data.act === 'fridge_rent_request') {
          const sanitizedData = {
            ...data,
            lineUserId: ev?.source?.userId || data.lineUserId || null,
            chatId: getChatId(ev) || data.chatId || null
          };

          const fridgePayload = {
            source: 'line_postback',
            channel: 'fridge',
            event: ev,
            data: sanitizedData,
            receivedAt: new Date().toISOString()
          };

          ctx.waitUntil(
            notifyN8nFridge(env, fridgePayload)
              .catch((err) => console.error('fridge notify failed', err))
          );

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: 'รับคำขอเช่าตู้เย็นแล้วค่ะ กำลังแจ้งเจ้าหน้าที่ต่อให้ทันที' }
            ]).catch(console.error);
          }
          continue;
        }

        if (data.act === 'parking_owner_approve' || data.act === 'parking_owner_reject') {
          const ownerAction = data.act === 'parking_owner_approve' ? 'approve' : 'reject';
          const parkingOwnerPayload = {
            source: 'line_postback',
            channel: 'parking_owner',
            action: ownerAction,
            event: ev,
            data: {
              ...data,
              lineUserId: data.lineUserId || null,
              roomId: data.roomId || null,
              slotId: data.slotId || null,
              actedByLineUserId: ev?.source?.userId || null,
              chatId: getChatId(ev) || data.chatId || null
            },
            receivedAt: new Date().toISOString()
          };

          ctx.waitUntil(
            notifyN8nParking(env, parkingOwnerPayload).catch((err) => console.error('parking owner decision notify failed', err))
          );

          if (replyToken) {
            const ackText = ownerAction === 'approve'
              ? 'บันทึกการอนุมัติที่จอดรถแล้วครับ'
              : 'บันทึกการปฏิเสธที่จอดรถแล้วครับ';
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: ackText }
            ]).catch(console.error);
          }
          continue;
        }

        if (data.act === 'parking_rent_request') {
          const selectedParkingSegment = getParkingSegmentByKey(data.customerType);
          const baseParking = {
            ...data,
            type: 'parking',
            plan: 'parking',
            lineUserId: ev?.source?.userId || data.lineUserId || null,
            chatId: getChatId(ev) || data.chatId || null
          };
          const sanitizedParking = selectedParkingSegment
            ? {
              ...baseParking,
              customerType: selectedParkingSegment.key,
              customerLabel: selectedParkingSegment.label,
              pricePerMonth: selectedParkingSegment.pricePerMonth
            }
            : baseParking;
          const parkingPayload = {
            source: 'line_postback',
            channel: 'parking',
            event: ev,
            data: sanitizedParking,
            receivedAt: new Date().toISOString()
          };
          const shouldWaitForOutsiderPhone = selectedParkingSegment?.key === 'outsider' && !!sanitizedParking.lineUserId;
          if (shouldWaitForOutsiderPhone) {
            await kvPut(
              env,
              parkingOutsiderPhoneFlowKey(sanitizedParking.lineUserId),
              buildParkingOutsiderPhoneState({
                lineUserId: sanitizedParking.lineUserId,
                chatId: sanitizedParking.chatId,
                requestData: sanitizedParking
              }),
              PARKING_OUTSIDER_PHONE_TTL_SECONDS
            );
          }

          if (replyToken) {
            const ackText = shouldWaitForOutsiderPhone
              ? `รับคำขอเช่าที่จอดรถ (${selectedParkingSegment.label} ${selectedParkingSegment.pricePerMonth.toLocaleString('th-TH')} บาท/เดือน) แล้วครับ กรุณาส่งเบอร์โทรศัพท์ภายใน 2 นาที เพื่อให้เจ้าหน้าที่ติดต่อกลับครับ`
              : selectedParkingSegment
              ? `รับคำขอเช่าที่จอดรถ (${selectedParkingSegment.label} ${selectedParkingSegment.pricePerMonth.toLocaleString('th-TH')} บาท/เดือน) แล้วครับ กำลังตรวจสอบความว่างให้ทันที`
              : 'รับคำขอที่จอดรถแล้วครับ กำลังตรวจสอบความว่างให้ทันที';
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: ackText }
            ]).catch(console.error);
          }

          ctx.waitUntil(
            notifyN8nParking(env, parkingPayload).catch((err) => console.error('parking notify failed', err))
          );

          ctx.waitUntil(
            forwardToGas(env, { events: [ev], parking: parkingPayload })
          );
          continue;
        }

        // Ultra-fast postbacks handled here (no GAS)
        // Ultra-fast postbacks handled here (no GAS)
        if (isRoomAct(data.act)) {
          const text = roomDetailByKey(data.act);

          // Special branch: ROOM_RENT_IMG → send 3 images
          if (data.act === 'ROOM_RENT_IMG') {
            const imageMessages = buildRoomRentImageMessages(url.origin);
            const out = [
              { type: 'text', text: text || '[ราคา + ภาพ]' },
              ...imageMessages
            ];

            ctx.waitUntil(
              lineReply(env.LINE_ACCESS_TOKEN, replyToken, out)
                .catch(console.error)
            );
            continue;
          }

          // Default branch → other ROOM_* keys
          ctx.waitUntil(
            lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text }])
              .catch(console.error)
          );
          continue;
        }
        if (String(data.act || '').startsWith('REPAIR_')) {
          tagEventLog(`postback:${data.act}`);
          await handleRepairPostback(env, ctx, ev, replyToken, data);
          continue;
        }

        if (isFixAct(data.act)) {
          const text = fixDetailByKey(data.act);
          ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text }]).catch(console.error));
          continue;
        }

        if (isResAct(data.act)) {
          const messages = resDetailByKey(data.act);
          if (messages && messages.length) {
            ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages).catch(console.error));
          }
          continue;
        }

        const stateKey = getStateKey(ev);
        // Pay Rent postbacks → instant push from Worker, then forward to n8n only.
        if (
          data.scope === 'payrent' ||
          ['pick_month', 'quick_month', 'upload', 'status', 'faq', 'howto'].includes(data.act)
        ) {
          const chatId = getChatId(ev);
          const rentUrl = getN8nPayRentUrl(env);

          // 1) show a quick "please wait" (PUSH so we don't consume replyToken)
          try {
            await linePushText(env.LINE_ACCESS_TOKEN, chatId, 'โปรดรอสักครู่…');
          } catch (e) {
            console.error('push wait msg failed', e);
          }

          // 2) optional: start LINE loading right away
          try {
            await lineStartLoading(env.LINE_ACCESS_TOKEN, chatId, 6);
          } catch (e) {
            console.warn('lineStartLoading failed', e);
          }

          // 3) forward the original postback to n8n (await for snappiest UX)
          if (rentUrl) {
            await forwardToSpecificGas(env, rentUrl, { events: [ev] });
          } else {
            console.warn('pay rent postback: missing N8N_PAYRENT_URL, skipping forward');
          }

          continue;
        }



        // Heavy postbacks → quick ack then forward
        console.log('postback_unmatched_fallback', {
          action: String(data.act || data.action || data.type || ''),
          keys: Object.keys(data || {}),
          dataPreview: JSON.stringify(data || {}).slice(0, 300),
          rawPreview: String(postbackDataString || '').slice(0, 300)
        });
        ctx.waitUntil(lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
          { type: 'text', text: 'กำลังตรวจสอบ…' }
        ]).catch(console.error));
        ctx.waitUntil(forwardToGas(env, { events: [ev] }));
        continue;
      }



      /* -----------------------
       * MESSAGE HANDLER
       * --------------------- */
      if (ev.type === 'message') {
        const m = ev.message || {};
        const chatId = getChatId(ev);
        const messageUserId = String(ev?.source?.userId || '').trim();
        const earlyCanonicalActiveFlow = (m.type === 'image' && messageUserId)
          ? await getActiveFlow(env, messageUserId, ev)
          : null;
        const earlyCanonicalKind = String(
          earlyCanonicalActiveFlow?.kind || earlyCanonicalActiveFlow?.flowType || ''
        ).trim().toLowerCase();
        const canonicalImageOwner = !!(
          earlyCanonicalActiveFlow &&
          isReservationFlowScopeMatchEvent(earlyCanonicalActiveFlow, ev) &&
          (
            (earlyCanonicalKind === 'reservation' && isReservationActiveFlowPhase(earlyCanonicalActiveFlow.phase)) ||
            (earlyCanonicalKind === 'key_forgot' && earlyCanonicalActiveFlow.phase === 'await_slip')
          )
        );

        // สลิปคืนประกัน: รูปถัดไปหลังกด 📎 ส่งสลิปคืนเงิน → ปิดงานคืนประกัน (co-refund)
        // และยังส่งเข้า AI รายจ่ายเหมือนเดิม: ที่ผ่านมาเงินคืนประกันลง Expense_Ledger เป็น OTHER/REFUND (เช่น EXP0325 A504)
        // ถ้าตัดออก P&L จะเปลี่ยนเงียบ ๆ — ถ้าจะเลิกนับเป็นรายจ่าย ต้องตัดสินใจเรื่องบัญชีก่อน
        if (m.type === 'image' && isRefundChat(env, chatId) && messageUserId) {
          const refundWaitKey = buildRefundSlipWaitKey(chatId, messageUserId);
          const refundWait = await kvGet(env, refundWaitKey);
          if (
            refundWait &&
            REFUND_FLOW_ID_RE.test(String(refundWait.flowId || '')) &&
            Date.now() - Number(refundWait.ts || 0) < REFUND_SLIP_TTL_SECONDS * 1000
          ) {
            await kvDel(env, refundWaitKey);
            const slipMessageId = String(m.id || '');
            const slipUrls = await signedLineImageUrls(env, slipMessageId);
            const slipOk = await notifyN8nCheckoutRefund(env, {
              intent: 'refund_slip',
              flowId: String(refundWait.flowId),
              chatId,
              imageMessageId: slipMessageId,
              ...slipUrls,
              actorLineUserId: messageUserId,
              actorName: await checkinStaffName(env, ev),
              receivedAt: new Date().toISOString()
            });
            if (env.EXPENSE_GROUP_ID && chatId === env.EXPENSE_GROUP_ID && env.N8N_EXPENSE_WEBHOOK_URL) {
              ctx.waitUntil(
                notifyN8nExpense(env, {
                  source: 'expense_group',
                  intent: 'record_expense',
                  type: 'image',
                  text: '',
                  imageMessageId: slipMessageId,
                  userId: messageUserId,
                  groupId: chatId,
                  timestamp: new Date().toISOString()
                }).catch(console.error)
              );
            }
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              slipOk
                ? `📎 รับสลิปคืนประกันห้อง ${refundWait.roomId} แล้ว กำลังบันทึก`
                : `⚠️ ส่งสลิปห้อง ${refundWait.roomId} เข้าระบบไม่สำเร็จ กด 📎 ส่งสลิปคืนเงิน แล้วส่งรูปใหม่ค่ะ`,
              'refund_slip_ack_failed'
            );
            continue;
          }
        }

        if (
          m.type === 'image' &&
          ev?.source?.type === 'group' &&
          chatId &&
          !canonicalImageOwner
        ) {
          const waitingPhotoKey = getKeyRentWaitingPhotoKey(chatId);
          const waitingPhotoState = await kvGet(env, waitingPhotoKey);
          if (isKeyRentWaitingPhotoStateForUser(waitingPhotoState, ev?.source?.userId)) {
            const startedByUserId = String(waitingPhotoState.startedByUserId || '');
            const billId = String(waitingPhotoState.billId || '');
            const room = String(waitingPhotoState.room || '');
            const startAction = String(waitingPhotoState.startAction || '');
            const paymentFlow = String(waitingPhotoState.paymentFlow || getKeyRentPaymentFlowByStartAction(startAction) || 'CASH');
            const actionDetail = paymentFlow === 'MOBILE_BANKING'
              ? 'KEY_PHOTO_RECEIVED_MB'
              : 'KEY_PHOTO_RECEIVED_CASH';
            const payloadToN8n = {
              source: 'line',
              receivedAt: new Date().toISOString(),
              action: 'KEY_PHOTO_RECEIVED',
              actionDetail,
              paymentFlow,
              billId,
              room,
              parsed: {
                act: 'KEY_PHOTO_RECEIVED',
                actionDetail,
                paymentFlow,
                startAction,
                billId,
                room
              },
              event: ev,
              photoContext: {
                fromKv: true,
                groupId: chatId,
                startedByUserId,
                startAction,
                paymentFlow
              }
            };

            const forwarded = await notifyRentKeyReceiver(env, payloadToN8n);
            if (forwarded) {
              await kvDel(env, waitingPhotoKey);
            }

            if (replyToken) {
              const ackText = forwarded
                ? '✅ รับรูปแล้ว กำลังส่งเข้าระบบ'
                : '⚠️ รับรูปแล้ว แต่ส่งเข้าระบบไม่สำเร็จ กรุณาส่งรูปอีกครั้ง';
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
                { type: 'text', text: ackText }
              ]).catch(console.error);
            }
            continue;
          }
        }

        if (m.type === 'image' && !canonicalImageOwner && env.IMAGE_GROUP_ID && chatId === env.IMAGE_GROUP_ID) {
          const imagePayload = {
            source: 'line_group_image',
            intent: 'group_image',
            groupId: chatId,
            userId: ev?.source?.userId || null,
            imageMessageId: m.id || null,
            timestamp: new Date().toISOString(),
            event: ev
          };

          if (env.n8n_slip_receipt_ledger) {
            ctx.waitUntil(
              notifyN8nGroupImage(env, imagePayload).catch((err) => console.error('group_image webhook failed', err))
            );
          } else {
            console.warn('IMAGE_GROUP_ID set but n8n_slip_receipt_ledger is missing');
          }

          if (replyToken) {
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: '📸 ส่งรูปเข้า workflow แล้ว' }
            ]).catch(console.error);
          }

          continue;
        }

        // Dedicated expense group catch-all
        if (env.EXPENSE_GROUP_ID && chatId === env.EXPENSE_GROUP_ID && !(m.type === 'image' && canonicalImageOwner)) {
          const expensePayload = {
            source: 'expense_group',
            intent: 'record_expense',
            type: m.type,
            text: m.type === 'text' ? (m.text || '') : '',
            imageMessageId: m.type === 'image' ? m.id : null,
            userId: ev?.source?.userId || null,
            groupId: chatId,
            timestamp: new Date().toISOString()
          };

          if (env.N8N_EXPENSE_WEBHOOK_URL) {
            ctx.waitUntil(
              notifyN8nExpense(env, expensePayload).catch(console.error)
            );
          } else {
            console.warn('EXPENSE_GROUP_ID set but N8N_EXPENSE_WEBHOOK_URL is missing');
          }

          if (replyToken) {
            const icon = m.type === 'image' ? '📸' : '📝';
            await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
              { type: 'text', text: `${icon} บันทึกแล้ว` }
            ]).catch(console.error);
          }

          continue;
        }

        // === TEXT ===
        if (m.type === 'text') {
          const rawTextIn = String(m.text || '');
          const textIn = rawTextIn.trim();
          const chatId = getChatId(ev);
          const stateKey = getStateKey(ev);
          const userId = ev?.source?.userId || '';
          tagEventLog(classifyTextCommand(textIn, { isOwnerGroup: isOwnerGroupChat(env, chatId) })?.kind || 'text');
          if (ROOM_TRANSFER_PREFIX.test(textIn) && isCheckinStaffChat(chatId)) {
            tagEventLog('room_transfer');
            await handleRoomTransferCommand(env, ev, replyToken, chatId, textIn);
            continue;
          }
          // before the urgent-repair check: "น้ำท่วมซอย" is a report here, not a repair
          const floodCommand = isFloodGroupChat(env, chatId) ? parseFloodCommand(textIn) : null;
          if (floodCommand) {
            tagEventLog('flood_alert');
            await handleFloodEvent(env, ev, replyToken, floodCommand);
            continue;
          }
          // "ขอเอกสารเยียวยาน้ำท่วม" contains น้ำท่วม and used to get the emergency card.
          if (ev.source?.type === 'user' && isFloodReliefDocsAsk(textIn)) {
            tagEventLog('flood_relief_docs');
            const contact = await inboxContactInfo(env, userId);
            const contract = contact?.room_id ? await fetchFloodContractLink(env, contact.room_id) : null;
            await replyOrPushMessages(env, replyToken, chatId, floodReliefDocsMessages(contract), 'flood_relief_reply_failed');
            ctx.waitUntil(alertFloodReliefContract(env, userId, textIn, contact, contract).catch((err) => console.error('flood_relief_alert_failed', err)));
            continue;
          }
          const staffTaskCommand = canUseStaffTasks(env, ev, chatId, userId)
            ? { add: parseStaffTaskAdd(textIn), set: parseStaffTaskSet(textIn) }
            : null;
          if (staffTaskCommand?.add || staffTaskCommand?.set) {
            tagEventLog('staff_task');
            await handleStaffTaskCommand(env, ev, replyToken, chatId, staffTaskCommand);
            continue;
          }
          if (isUrgentRepairText(textIn)) {
            ctx.waitUntil(alertUrgentRepair(env, ev, textIn).catch((err) => console.error('repair_urgent_alert_failed', err)));
          }

          const priorityBookingCode = parseBookingCodeCommand(textIn);
          if (priorityBookingCode) {
            const resvUrl = getReservationGas(env);
            const bookingCode = priorityBookingCode;
            // The booking site is public and anonymous; the code typed here is the
            // first point where the booker's LINE identity is known.
            if (isBookingBlockedUser(env, userId)) {
              tagEventLog('booking_blocked');
              console.log('booking_code_blocked_user', { bookingCode, userId });
              await replyOrPushText(env, replyToken, chatId, 'รับรหัสจองแล้วครับ เดี๋ยวเจ้าหน้าที่ตรวจสอบแล้วติดต่อกลับนะครับ', 'booking_blocked_reply_failed');
              const blockedAlert = `🚫 ลูกค้าในรายชื่อบล็อกส่งรหัสจอง ${bookingCode}\nLINE: ${userId}\nระบบยังไม่เริ่มการจองให้ (ไม่ได้ขอสลิป) ห้องจะปล่อยคืนตามรอบหมดอายุ`;
              ctx.waitUntil(Promise.allSettled(
                getOwnerGroupIds(env).map((to) => safeLinePushText(env.LINE_ACCESS_TOKEN, to, blockedAlert, 'booking_blocked_alert_failed'))
              ));
              continue;
            }
            if (!resvUrl) {
              await errorReplyOrPush(env, replyToken, chatId, 'Reservation system is not configured. Please contact admin.');
              continue;
            }

            const canonicalEvent = withCanonicalTextEvent(ev, bookingCode);
            let reservationFlow = null;
            try {
              reservationFlow = userId
                ? await replaceWithReservationFlow(env, canonicalEvent, {
                  phase: 'await_confirm',
                  code: bookingCode,
                  ttlSeconds: BOOKING_PAYMENT_FLOW_TTL_SECONDS
                }, { deferLegacyCleanup: true })
                : null;
            } catch (err) {
              console.error('booking_code_owner_failed', {
                bookingCode,
                userId,
                chatId,
                webhookEventId: ev?.webhookEventId || '',
                error: String(err?.message || err)
              });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                `รับรหัสจอง ${bookingCode} แล้ว แต่ระบบเริ่มขั้นตอนไม่สำเร็จ กรุณาส่งรหัสอีกครั้งค่ะ`,
                'booking_code_owner_failure_reply_failed'
              );
              continue;
            }
            if (userId && !reservationFlow) {
              console.log('booking_code_stale_redelivery_ignored', {
                bookingCode,
                userId,
                webhookEventId: ev?.webhookEventId || ''
              });
              if (ev?.deliveryContext?.isRedelivery !== true) {
                await replyOrPushText(
                  env,
                  replyToken,
                  chatId,
                  `รับรหัสจอง ${bookingCode} แล้ว แต่มีขั้นตอนใหม่กว่ากำลังทำงานอยู่ กรุณาส่งรหัสอีกครั้งค่ะ`,
                  'booking_code_stale_reply_failed'
                );
              }
              continue;
            }

            const ackMsg = bookingCode
              ? `รับรหัสจอง ${bookingCode} แล้วค่ะ กำลังตรวจสอบให้ทันที`
              : 'รับรหัสจองแล้วค่ะ กำลังตรวจสอบให้ทันที';
            await replyOrPushText(env, replyToken, chatId, ackMsg, 'booking_code_ack_failed');
            console.log('booking_code_immediate_ack', {
              bookingCode,
              chatId,
              userId,
              webhookEventId: ev?.webhookEventId || ''
            });

            const reservationForwardPromise = (async () => {
              try {
                console.log('reservation_text_forward_to_gas', {
                  bookingCode,
                  chatId,
                  userId,
                  resvUrl
                });
                const gasResult = await forwardToSpecificGasResult(
                  env,
                  resvUrl,
                  buildReservationForwardPayload(canonicalEvent, reservationFlow)
                );
                if (gasResult.ok) {
                  const gasAck = getReservationFlowAck(gasResult.data);
                  const validAck = !!(
                    gasAck && !gasAck.terminal &&
                    gasAck.flowId && gasAck.version &&
                    gasAck.flowId === String(reservationFlow?.flowId || '') &&
                    (!gasAck.code || gasAck.code === bookingCode)
                  );
                  if (!validAck) {
                    if (reservationFlow) {
                      await clearActiveFlowIfCurrent(env, userId, reservationFlow);
                    }
                    if (chatId) {
                      await safeLinePushText(
                        env.LINE_ACCESS_TOKEN,
                        chatId,
                        `ระบบยังไม่ยืนยันรหัสจอง ${bookingCode} กรุณาตรวจสอบรหัสหรือติดต่อแอดมินค่ะ`,
                        'booking_code_invalid_ack_push_failed'
                      );
                    }
                    return;
                  }
                  const synced = await syncReservationFlowFromGasAck(
                    env,
                    userId,
                    reservationFlow,
                    gasResult.data
                  );
                  if (!synced) {
                    console.log('booking_code_ack_stale_ignored', { bookingCode, userId });
                  }
                } else {
                  console.error('booking_code_forward_rejected', {
                    bookingCode,
                    userId,
                    chatId
                  });
                  if (reservationFlow) {
                    await clearActiveFlowIfCurrent(env, userId, reservationFlow);
                  }
                  if (chatId) {
                    await linePushText(
                      env.LINE_ACCESS_TOKEN,
                      chatId,
                      `รับรหัสจอง ${bookingCode} แล้ว แต่ระบบตรวจสอบการจองขัดข้อง กรุณาลองส่งรหัสอีกครั้งหรือติดต่อแอดมินค่ะ`
                    ).catch((pushErr) => console.error('booking_code_forward_failure_push_failed', pushErr));
                  }
                }
              } catch (err) {
                console.error('booking_code_forward_failed', {
                  bookingCode,
                  userId,
                  chatId,
                  error: String(err?.message || err)
                });
              }
            })();

            // State ownership is durable before acknowledgement. GAS remains
            // asynchronous so LINE receives its edge acknowledgement quickly.
            ctx.waitUntil(Promise.allSettled([
              reservationFlow?.cleanupPromise || Promise.resolve(),
              reservationForwardPromise
            ]));
            continue;
          }

          const priorityKeyForgot = parseKeyKeyword(textIn);
          if (priorityKeyForgot) {
            let resolveKeyForgotStateReady = () => {};
            const keyForgotStateReady = new Promise((resolve) => {
              resolveKeyForgotStateReady = resolve;
            });
            const keyForgotTask = handleKeyForgotTextCommand(
              env,
              ev,
              replyToken,
              textIn,
              priorityKeyForgot,
              resolveKeyForgotStateReady
            ).catch(async (err) => {
              resolveKeyForgotStateReady(false);
              console.error('key forgot text command failed', {
                userId,
                chatId,
                text: textIn,
                error: String(err?.message || err)
              });
              if (chatId) {
                await safeLinePushText(
                  env.LINE_ACCESS_TOKEN,
                  chatId,
                  'รับคำสั่งลืมกุญแจแล้ว แต่ระบบขัดข้อง กรุณาพิมพ์คำสั่งเดิมอีกครั้งค่ะ',
                  'key_forgot_command_failure_push_failed'
                );
              }
            });
            ctx.waitUntil(keyForgotTask);
            await keyForgotStateReady;
            continue;
          }

          // Staff ask for their personal inbox link in a 1:1 chat with the OA.
          if (ev.source?.type === 'user' && /^(inbox|อินบ็อกซ์|อินบอกซ์)$/i.test(textIn.trim()) && inboxStaff(env)[userId]) {
            tagEventLog('inbox_link');
            const inboxToken = await issueInboxToken(env, userId);
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              `Mama Inbox ของ ${inboxStaff(env)[userId]} (ลิงก์ส่วนตัว ใช้ได้ 30 วัน ห้ามส่งต่อ)\n${currentWorkerOrigin() || 'https://fragrant-term-4318.mamamansion99.workers.dev'}/inbox?t=${inboxToken}`,
              'inbox_link_reply_failed'
            );
            continue;
          }

          // A lead handed to staff (or a chat staff are answering) gets no canned
          // replies: BEER failed screening, then got "ตอนนี้มีห้องว่างครับ".
          const heldLead = ev.source?.type === 'user' && await leadOnHold(env, userId);
          const precomputedFastReply = heldLead ? null : await quickKeywordReply(textIn, env, userId);
          const commandRoute = classifyTextCommand(textIn, {
            fastReply: precomputedFastReply,
            leadOnHold: heldLead,
            isOwnerGroup: isOwnerGroupChat(env, chatId)
          });
          // No command matched: whatever consumes the text from here on is a
          // waiting workflow state, unless it reaches the GAS catch-all below.
          tagEventLog(commandRoute?.kind || 'text_state');
          let clearedForCommand = [];
          let commandOwner = null;
          if (commandRoute?.statePolicy === TEXT_COMMAND_REPLACE_FLOW) {
            try {
              commandOwner = userId ? await setActiveFlow(env, userId, {
                flowType: commandRoute.kind,
                kind: commandRoute.kind,
                phase: 'starting',
                event: ev,
                scopeType: String(ev?.source?.type || '').trim() || 'user',
                scopeId: String(ev?.source?.groupId || ev?.source?.roomId || '').trim(),
                ttlSeconds: PENALTY_FLOW_TTL_SECONDS
              }) : null;
            } catch (err) {
              console.error('text_command_owner_failed', {
                kind: commandRoute.kind,
                userId,
                chatId,
                webhookEventId: ev?.webhookEventId || '',
                error: String(err?.message || err)
              });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'รับคำสั่งแล้ว แต่ระบบเริ่มขั้นตอนไม่สำเร็จ กรุณาพิมพ์คำสั่งเดิมอีกครั้งค่ะ',
                'text_command_owner_failure_reply_failed'
              );
              continue;
            }
            if (userId && !commandOwner) {
              console.log('stale_text_command_ignored', {
                kind: commandRoute.kind,
                userId,
                webhookEventId: ev?.webhookEventId || ''
              });
              if (ev?.deliveryContext?.isRedelivery !== true) {
                await replyOrPushText(
                  env,
                  replyToken,
                  chatId,
                  'รับคำสั่งแล้ว แต่มีขั้นตอนใหม่กว่ากำลังทำงานอยู่ กรุณาพิมพ์คำสั่งเดิมอีกครั้งค่ะ',
                  'stale_text_command_reply_failed'
                );
              }
              continue;
            }
            clearedForCommand = await clearUserWorkflowStatesForEvent(
              env,
              ev,
              `text_command:${commandRoute.kind}`,
              { preserveActiveFlow: true }
            );
          }
          if (commandRoute) {
            console.log('text_command_classified', {
              kind: commandRoute.kind,
              statePolicy: commandRoute.statePolicy,
              userId,
              chatId,
              clearedStateCount: clearedForCommand.length,
              webhookEventId: ev?.webhookEventId || ''
            });
          }
          let deferredStatePrompt = '';

          if (commandRoute?.kind === 'repair') {
            await startRepairFlow(env, ev, replyToken, parseRepairCommand(textIn)?.seed || '', 'menu');
            continue;
          }
          // An open repair flow takes free text as the description. Canned
          // quick-keyword answers must not steal it; real commands still win.
          const openRepairFlow = (ev?.source?.type === 'user' && userId) ? await getRepairFlow(env, userId) : null;
          if (openRepairFlow && (!commandRoute || commandRoute.kind === 'quick_keyword')) {
            tagEventLog('repair_flow');
            if (await handleRepairFlowText(env, ctx, ev, replyToken, textIn, openRepairFlow)) continue;
          }

          // Checkout transfer commands are high-priority state transitions.
          // Handle them before any older registration/payment state can consume
          // the text, and fall back to a group push if LINE rejects replyToken.
          const priorityCheckoutPayment = parseCheckoutPaymentText(textIn);
          if (priorityCheckoutPayment) {
            const armed = await armCheckoutTransferSlipFlow(env, ev, priorityCheckoutPayment);
            const reasonLabel = paymentReasonLabel(priorityCheckoutPayment.reason);
            const roomLabel = priorityCheckoutPayment.roomId ? ` ห้อง ${priorityCheckoutPayment.roomId}` : '';
            const askSlip = `บันทึกรายการ${reasonLabel}${roomLabel}แล้ว โปรดส่งสลิปได้เลยค่ะ`;
            console.log('checkout_transfer_text_armed', {
              reason: priorityCheckoutPayment.reason,
              roomId: priorityCheckoutPayment.roomId || '',
              chatId,
              userId,
              penaltyKey: armed?.penaltyKey || '',
              groupKey: armed?.groupKey || ''
            });
            await replyOrPushText(env, replyToken, chatId, askSlip, 'checkout_transfer_text_ack_failed');
            continue;
          }

          const checkoutCashFlowKey = getCheckoutCashFlowKey(ev);
          const checkoutCashFlow = await kvGet(env, checkoutCashFlowKey);
          if (isCheckoutCashFlowActive(checkoutCashFlow, CHECKOUT_CASH_WAIT_AMOUNT)) {
            if (shouldTextStateConsumeInput(TEXT_STATE_CHECKOUT_AMOUNT, textIn, commandRoute)) {
              const amount = parseCheckoutCashAmount(textIn);
              const nextFlow = buildCheckoutCashAmountState(checkoutCashFlow, amount);
              await kvPut(env, checkoutCashFlowKey, nextFlow, CHECKOUT_CASH_FLOW_TTL_SECONDS);

              const askImage = buildCheckoutCashImagePrompt(nextFlow);
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                askImage,
                'checkout_cash_amount_ack_failed'
              );
              continue;
            }
            deferredStatePrompt = 'ยอดเงินสดไม่ถูกต้อง กรุณาพิมพ์เฉพาะตัวเลข เช่น 1500 หรือ 1,500';
          }

          if (isCheckoutCashFlowActive(checkoutCashFlow, CHECKOUT_CASH_WAIT_IMAGE)) {
            deferredStatePrompt = 'โปรดส่งรูปหลักฐานเงินสดเป็นรูปภาพในแชทนี้ค่ะ';
          }

          const checkinRestartRoomCode = parseCheckinRestartCommand(textIn);
          if (checkinRestartRoomCode) {
            await kvDel(env, buildCheckinStartGuardKey(checkinRestartRoomCode));
            console.log('checkin_start_restart', { roomId: checkinRestartRoomCode, userId, chatId });
            await startCheckinFlow(env, ctx, ev, replyToken, textIn, checkinRestartRoomCode, commandOwner);
            continue;
          }

          // เงินสดเช็คอิน: กด 💵 ที่การ์ดแล้วพิมพ์ยอด หรือพิมพ์ "เงินสดเช็คอิน A505 9550" เองในกลุ่มเจ้าหน้าที่
          // อ่าน KV เฉพาะข้อความที่หน้าตาเป็นตัวเลขล้วน ไม่ให้ทุกข้อความเสียโควตา
          const checkinCashCmd = parseCheckinCashCommand(textIn);
          const checkinCashWaitKey = buildCheckinCashWaitKey(userId, chatId);
          const checkinCashWait =
            !checkinCashCmd && isCheckinStaffChat(chatId) && /^[\d,\s]+(บาท)?$/.test(textIn.trim())
              ? await kvGet(env, checkinCashWaitKey)
              : null;
          const checkinCashWaitLive =
            checkinCashWait &&
            checkinCashWait.roomId &&
            Date.now() - Number(checkinCashWait.ts || 0) < CHECKIN_CASH_TTL_SECONDS * 1000;
          const checkinCashAmountOnly = checkinCashWaitLive ? parseStaffCashAmount(textIn, checkinCashWait.flow) : null;
          if (checkinCashCmd || (checkinCashWaitLive && /^[\d,\s]+(บาท)?$/.test(textIn.trim()))) {
            if (!isCheckinStaffChat(chatId)) {
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'คำสั่งนี้ใช้ได้ในกลุ่มเจ้าหน้าที่เท่านั้นค่ะ',
                'checkin_cash_wrong_chat_failed'
              );
              continue;
            }

            const cashRoomId = checkinCashCmd ? checkinCashCmd.roomId : String(checkinCashWait.roomId);
            const cashAmount = checkinCashCmd ? checkinCashCmd.amount : checkinCashAmountOnly;
            const cashFlow = (checkinCashCmd ? checkinCashCmd.flow : checkinCashWait.flow) === 'checkout' ? 'checkout' : 'checkin';

            if (!cashAmount) {
              await kvPut(
                env,
                checkinCashWaitKey,
                { roomId: cashRoomId, flow: cashFlow, ts: Date.now() },
                CHECKIN_CASH_TTL_SECONDS
              );
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                `รับเงินสด${staffCashFlowLabel(cashFlow)}ห้อง ${cashRoomId} กี่บาทคะ\nพิมพ์ตัวเลขยอดที่รับจริง เช่น ${cashFlow === 'checkout' ? '735' : '9550'} (${staffCashAmountHint(cashFlow)})`,
                'checkin_cash_ask_amount_failed'
              );
              continue;
            }

            await kvDel(env, checkinCashWaitKey);
            await kvPut(
              env,
              buildCheckinPhotoWaitKey(chatId, userId),
              { kind: 'cash', roomId: cashRoomId, amount: cashAmount, flow: cashFlow, ts: Date.now() },
              CHECKIN_CASH_TTL_SECONDS
            );
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              `📷 ถ่ายรูปเงินสด ${cashAmount.toLocaleString('en-US')} บาทที่รับมา\nส่งในแชทนี้ได้เลยค่ะ`,
              'checkin_cash_ask_photo_failed'
            );
            continue;
          }

          const checkinRoomCode = parseCheckinCommand(textIn);
          if (checkinRoomCode) {
            const checkinGuardKey = buildCheckinStartGuardKey(checkinRoomCode);
            const checkinGuard = await kvGet(env, checkinGuardKey);
            if (isCheckinStartGuardActive(checkinGuard)) {
              const startedAtText = formatTimeBangkok(new Date(checkinGuard.ts));
              console.log('checkin_start_duplicate_blocked', {
                roomId: checkinRoomCode,
                userId,
                chatId,
                startedAt: new Date(checkinGuard.ts).toISOString()
              });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                `ห้อง ${checkinRoomCode} เริ่มเช็คอินไปแล้วเมื่อ ${startedAtText} น. ค่ะ\n` +
                  'ถ้ายังไม่ได้ส่งสลิป ส่งรูปเข้ามาในแชทนี้ได้เลย\n' +
                  `ถ้าต้องการเริ่มรอบใหม่จริง ๆ พิมพ์ว่า  เช็คอินห้อง ${checkinRoomCode} ใหม่`,
                'checkin_start_duplicate_ack_failed'
              );
              continue;
            }
            await startCheckinFlow(env, ctx, ev, replyToken, textIn, checkinRoomCode, commandOwner);
            continue;
          }

          const parkingPhoneStateKey = parkingOutsiderPhoneFlowKey(userId);
          const parkingPhoneState = parkingPhoneStateKey ? await kvGet(env, parkingPhoneStateKey) : null;
          if (parkingPhoneState?.state === PARKING_OUTSIDER_PHONE_STATE) {
            if (shouldTextStateConsumeInput(TEXT_STATE_PARKING_PHONE, textIn, commandRoute)) {
              if (await handleParkingOutsiderPhoneText(env, ctx, ev, replyToken, textIn)) {
                continue;
              }
            } else if (/\d{5,}/.test(textIn.replace(/[\s-]/g, ''))) {
              // Only a mistyped number gets this. "ไม่ใช่ลูกหอ กดผิด" is a person
              // talking and goes through normal routing.
              deferredStatePrompt = 'กรุณาส่งเบอร์โทรศัพท์ให้ถูกต้อง เช่น 0812345678 ภายใน 2 นาทีครับ';
            }
          }

          const cleaningCommand = parseCleaningCommand(textIn);
          if (cleaningCommand) {
            if (cleaningCommand.act === 'management' && !isCleaningManagementAllowedLineUserId(userId)) {
              console.log('cleaning_management_unauthorized', { userId, text: textIn.slice(0, 80) });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'คำสั่งจัดการงานทำความสะอาดใช้ได้เฉพาะเจ้าหน้าที่ที่ได้รับอนุญาตค่ะ',
                'cleaning_management_unauthorized_reply_failed'
              );
              continue;
            }

            if (cleaningCommand.act === 'tenant') {
              const confirmFlex = buildCleaningTenantConfirmFlex();
              await replyOrPushMessages(env, replyToken, chatId, [confirmFlex], 'cleaning_tenant_reply_failed');
              continue;
            }

            const cleaningPayload = {
              source: 'line_message',
              intent: 'cleaning_request',
              act: cleaningCommand.act,
              roomId: cleaningCommand.roomId,
              text: textIn,
              lineUserId: userId || '',
              chatId: chatId || '',
              sourceType: ev?.source?.type || '',
              replyToken: replyToken || '',
              messageId: m?.id || '',
              webhookEventId: ev?.webhookEventId || '',
              receivedAt: new Date().toISOString()
            };

            ctx.waitUntil(
              notifyN8nCleaning(env, cleaningPayload).catch((err) => console.error('cleaning webhook failed', err))
            );

            const ackText = buildCleaningManagementAckText(cleaningCommand.roomId);
            await replyOrPushText(env, replyToken, chatId, ackText, 'cleaning_management_ack_failed');
            continue;
          }

          if (isOwnerGroupChat(env, chatId) && /โหมดคัดกรอง/i.test(textIn)) {
            const msg = {
              type: 'template',
              altText: 'สวิตช์โหมดคัดกรอง',
              template: {
                type: 'buttons',
                text: 'สวิตช์โหมดคัดกรอง (ถามก่อนส่งลิงก์จอง)',
                actions: [
                  { type: 'postback', label: '✅ เปิด', data: 'act=CFG_SCREEN_ON' },
                  { type: 'postback', label: '❌ ปิด', data: 'act=CFG_SCREEN_OFF' },
                  { type: 'postback', label: '📌 เช็คสถานะ', data: 'act=CFG_SCREEN_STATUS' }
                ]
              }
            };
            await replyOrPushMessages(env, replyToken, chatId, [msg], 'screening_config_reply_failed');
            continue;
          }

          if (isMaidBoardCommand(textIn)) {
            const boardMsg = await buildMaidBoardMessage(env);
            await replyOrPushMessages(env, replyToken, chatId, [boardMsg], 'maid_board_reply_failed');
            continue;
          }

          const maidRelay = isMaidRelayGroup(ev, chatId) ? parseMaidRoomRelay(textIn) : null;
          if (maidRelay) {
            await relayRoomMessageToTenant(env, replyToken, chatId, maidRelay);
            continue;
          }

          if (MOVE_OUT_BARE_RE.test(textIn.replace(/เเ/g, 'แ'))) {
            if (ev?.source?.type === 'user') {
              tagEventLog('moveout_bare');
              continue;
            }
            await replyOrPushText(env, replyToken, chatId, MOVE_OUT_BARE_REPLY, 'moveout_bare_reply_failed');
            continue;
          }
          const moveOutCalendar = parseMoveOutCalendarCommand(textIn);
          if (moveOutCalendar) {
            const messages = chatLogStaffIds(env).has(userId)
              ? [buildMoveOutDatePicker(moveOutCalendar.roomId)]
              : [{ type: 'text', text: MOVEOUT_CALENDAR_DENIED }];
            await replyOrPushMessages(env, replyToken, chatId, messages, 'moveout_calendar_reply_failed');
            continue;
          }
          const moveOutNotice = parseMoveOutNoticeCommand(textIn);
          if (moveOutNotice) {
            await handleMoveOutNotice(env, { ...moveOutNotice, userId, chatId, replyToken });
            continue;
          }
          const leaveReasonText = parseLeaveReasonText(textIn);
          if (leaveReasonText) {
            if (!leaveReasonText.detail) {
              await replyOrPushText(env, replyToken, chatId, LEAVE_REASON_OTHER_PROMPT, 'leave_reason_reply_failed');
              continue;
            }
            const ok = await notifyN8nLeaveReason(env, {
              roomId: leaveReasonText.roomId,
              reason: 'OTHER',
              detail: leaveReasonText.detail,
              userId,
              source: 'text'
            });
            await replyOrPushText(env, replyToken, chatId, ok ? LEAVE_REASON_THANKS : LEAVE_REASON_FAIL_REPLY, 'leave_reason_reply_failed');
            continue;
          }
          const lateReasonText = parseLateReasonText(textIn);
          if (lateReasonText) {
            if (!lateReasonText.detail) {
              await replyOrPushText(env, replyToken, chatId, LATE_REASON_OTHER_PROMPT, 'late_reason_reply_failed');
              continue;
            }
            const ok = await notifyN8nLateReason(env, {
              roomId: lateReasonText.roomId,
              reason: 'OTHER',
              detail: lateReasonText.detail,
              userId,
              source: 'text'
            });
            await replyOrPushText(env, replyToken, chatId, ok ? LATE_REASON_THANKS : LATE_REASON_FAIL_REPLY, 'late_reason_reply_failed');
            continue;
          }

          const coAdminShortcut = parseCoAdminShortcut(textIn);
          if (coAdminShortcut) {
            if (isCheckoutStartShortcut(coAdminShortcut)) {
              // Ask which kind first; the button press starts the checkout (CO_MODE_ACT).
              const roomId = coAdminShortcut.roomId;
              await kvPut(env, `${CO_MODE_KEY_PREFIX}${roomId}`, { reason: coAdminShortcut.reason || '' }, CO_MODE_TTL_SECONDS);
              await replyOrPushMessages(
                env,
                replyToken,
                chatId,
                [buildCoModeCard(roomId, coAdminShortcut.reason || '')],
                'co_mode_card_failed'
              );
              continue;
            }

            if (requiresCoAdminShortcutPermission(coAdminShortcut) && !isShortcutAllowedForUser(coAdminShortcut, userId)) {
              console.log('co_admin_unauthorized', { userId, text: textIn.slice(0, 80) });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'คำสั่งนี้ใช้ได้เฉพาะเจ้าหน้าที่ที่ได้รับอนุญาตค่ะ',
                'co_admin_unauthorized_reply_failed'
              );
              continue;
            }

            await dispatchCoAdminShortcut(env, {
              shortcut: coAdminShortcut,
              reason: coAdminShortcut.reason,
              text: textIn,
              ev,
              replyToken,
              chatId,
              userId
            });
            continue;
          }

          // ยืนยันตั้งบิลรายเดือนใน Horganice ให้ห้องที่เพิ่งเช็คอิน
          // ต้องอยู่ก่อน parseCarCommand เพราะทั้งคู่ขึ้นต้นด้วยคำว่า horganice
          const checkinHorganice = parseCheckinHorganiceCommand(textIn);
          if (checkinHorganice) {
            // ใช้ประตูเดียวกับคำสั่งรถ — เป็นชุดเจ้าหน้าที่ชุดเดียวกัน และ n8n
            // ต้องได้ชื่อคนกดกลับไปเขียนคอลัมน์ HorganiceSetupBy ให้คนอ่านรู้เรื่อง
            if (!isCarAdminAllowedLineUserId(env, userId)) {
              console.log('checkin_horganice_unauthorized', { userId, text: textIn.slice(0, 80) });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'คำสั่งนี้ใช้ได้เฉพาะเจ้าหน้าที่ค่ะ',
                'checkin_horganice_unauthorized_reply_failed'
              );
              continue;
            }

            const horganicePayload = {
              source: 'line_message',
              intent: 'checkin_horganice',
              roomId: checkinHorganice.roomId,
              note: checkinHorganice.note || '',
              text: textIn,
              lineUserId: userId || null,
              actorLineUserId: userId || null,
              actorName: carStaffName(userId),
              chatId: chatId || null,
              sourceType: ev?.source?.type || null,
              replyToken: replyToken || null,
              eventId: ev?.webhookEventId || null,
              receivedAt: new Date().toISOString()
            };

            // n8n เป็นคนตอบกลับเอง worker พูดเฉพาะตอน webhook ล่ม
            const horganiceOk = await notifyN8nCheckinHorganice(env, horganicePayload);
            if (!horganiceOk) {
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'ระบบ Horganice ไม่ตอบสนอง ลองใหม่อีกครั้งค่ะ',
                'checkin_horganice_webhook_failed'
              );
            }
            continue;
          }

          const carCommand = parseCarCommand(textIn);
          if (carCommand) {
            const isCarAdmin = isCarAdminAllowedLineUserId(env, userId);

            // Every car command is staff-only except this one. An outsider has no
            // room number and no tenant record, so their LINE user id only ever
            // reaches the sheet if they ask for the slot themselves — and without
            // it MM_CarSticker cannot send them a transfer bill. Staff may still
            // type it to book for a walk-in who does not use LINE; n8n tells the
            // two apart from isCarAdmin.
            const isOutsiderRequest = carCommand.kind === 'car_outsider_request';

            if (!isCarAdmin && !isOutsiderRequest) {
              console.log('car_command_unauthorized', { userId, text: textIn.slice(0, 80) });
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'คำสั่งเรื่องรถใช้ได้เฉพาะเจ้าหน้าที่ค่ะ',
                'car_unauthorized_reply_failed'
              );
              continue;
            }

            const carPayload = {
              source: 'line_message',
              intent: carCommand.kind,
              isCarAdmin,
              action: carCommand.action || null,
              query: carCommand.query || null,
              roomId: carCommand.roomId || null,
              vehicleId: carCommand.vehicleId || null,
              paymentMethod: carCommand.paymentMethod || null,
              confirm: carCommand.confirm === true,
              text: textIn,
              lineUserId: userId || null,
              actorLineUserId: userId || null,
              actorName: carStaffName(userId),
              chatId: chatId || null,
              sourceType: ev?.source?.type || null,
              replyToken: replyToken || null,
              eventId: ev?.webhookEventId || null,
              receivedAt: new Date().toISOString()
            };

            // n8n owns the reply and consumes replyToken, so the worker stays
            // silent on success and only speaks up when the webhook is down.
            let carOk = false;
            if (carCommand.kind === 'car_lookup') {
              carOk = await notifyN8nCarLookup(env, carPayload);
            } else if (carCommand.kind === 'car_sticker') {
              carOk = await notifyN8nCarSticker(env, carPayload);
            } else if (carCommand.kind === 'car_horganice') {
              carOk = await notifyN8nCarHorganice(env, carPayload);
            } else if (carCommand.kind === 'car_outsider_request') {
              carOk = await notifyN8nCarOutsiderRequest(env, carPayload);
            } else if (carCommand.kind === 'car_release') {
              carOk = await notifyN8nCarRelease(env, carPayload);
            } else {
              carOk = await notifyN8nCarRequest(env, carPayload);
            }

            if (!carOk) {
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'ระบบรถไม่ตอบสนอง ลองใหม่อีกครั้งค่ะ',
                'car_webhook_failed'
              );
            }
            continue;
          }

          // --- Registration Flow State ---
          const regKey = userId ? 'reg_id:' + userId : '';
          const regState = userId ? await kvGet(env, regKey) : null;
          if (
            regState &&
            regState.action === 'ask_roomid' &&
            shouldTextStateConsumeInput(TEXT_STATE_REGISTRATION_ROOM, textIn, commandRoute)
          ) {
            // Allow cancel
            if (textIn === 'ยกเลิก' || textIn.toLowerCase() === 'cancel') {
              await kvDel(env, regKey);
              await replyOrPushText(env, replyToken, chatId, 'ยกเลิกการลงทะเบียนแล้วค่ะ', 'registration_cancel_ack_failed');
              continue;
            }

            const normalized = textIn.toUpperCase().replace(/\s+/g, '');
            const isMatch = /^([AB])(\d{3,4})$/.test(normalized);

            if (isMatch) {
              const webhookUrl = 'https://n8n.srv1112305.hstgr.cloud/webhook/GetLineUserId';
              ctx.waitUntil(
                fetch(webhookUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ lineUserId: userId, replyToken, text: textIn, roomId: normalized, action: 'save_mapping' })
                }).catch(err => console.error('GetLineUserId mapping failed', err))
              );
              await kvDel(env, regKey);
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                `ลงทะเบียนห้อง ${normalized} เรียบร้อยแล้วค่ะ`,
                'registration_room_ack_failed'
              );
              continue;
            }
          }
          if (regState && regState.action === 'ask_roomid') {
            deferredStatePrompt = 'รูปแบบไม่ถูกต้อง กรุณาพิมพ์เลขห้องของคุณ เช่น A102 หรือ B514 (หรือพิมพ์ "ยกเลิก")';
          }

          const changeLineKey = userId ? TENANT_CHANGE_KEY_PREFIX + userId : '';
          const changeLineState = userId ? await kvGet(env, changeLineKey) : null;
          const fridgeIntent = heldLead ? { matches: false } : detectFridgeIntent(textIn);
          const parkingServiceKeyword = !heldLead && isParkingIntent(textIn);
          const isPaymentMenuBypass = /^\s*จ่าย\s*เงิน\s*มามา\s*แมนชั่น\s*$/i.test(textIn);
          const isPaymentMenu = isPaymentMenuBypass;
          const checkoutPaymentShortcut = parseCheckoutPaymentText(textIn);
          const presetOtherPaymentReason = detectPresetOtherPaymentReason(textIn, checkoutPaymentShortcut);
          const penaltyMatch = /^\s*(ชำระค่าปรับ|ชำระค่าอื่นๆ)\s*$/i.exec(textIn);
          const isPenaltyPayment = !!penaltyMatch;
          const penaltyType = penaltyMatch
            ? (penaltyMatch[1].includes('อื่น') ? 'Others_payment' : 'penalty')
            : null;
          const penaltyKey = stateKey + ':penalty_flow';
          const penaltyFlow = await kvGet(env, penaltyKey);
          const penaltyActive = !!(
            penaltyFlow &&
            penaltyFlow.ts &&
            (Date.now() - penaltyFlow.ts < PENALTY_FLOW_TTL_MS)
          );
          const penaltyReasonNeeded = penaltyActive && !penaltyFlow?.reason;
          const payRentKey = stateKey + ':payrent_flow';
          const payRentFlow = await kvGet(env, payRentKey);
          const payRentActive = !!(payRentFlow?.ts && Date.now() - payRentFlow.ts < PAY_RENT_WINDOW_MS);

          const notifyTenantChange = (intent) => {
            const payload = {
              source: 'line_message',
              intent,
              text: textIn,
              userId: userId || null,
              chatId: chatId || null,
              state: changeLineState?.state || null,
              receivedAt: new Date().toISOString()
            };
            ctx.waitUntil(
              notifyN8nTenantIdChange(env, payload).catch((err) => console.error('tenant change notify failed', err))
            );
          };
          const armOtherPaymentSlipFlow = async (reasonText, options = {}) => {
            const normalizedReason = normalizePenaltyReason(reasonText || '');
            const roomId = String(options?.roomId || '').trim().toUpperCase();
            const penaltyContext = {
              ts: Date.now(),
              chatId,
              userId,
              type: 'Others_payment',
              reason: normalizedReason || reasonText || 'ค่าอื่นๆ',
              ...((normalizedReason === 'CHECKOUT' || normalizedReason === 'CHECKOUT2')
                ? { categories: normalizedReason }
                : {}),
              ...(roomId ? { roomId, room: roomId } : {}),
              ...(options?.building ? { building: String(options.building).trim().toUpperCase() } : {}),
              ...(options?.amount != null ? { amount: Number(options.amount) } : {})
            };
            const activeFlow = (normalizedReason === 'KEY_FORGOT' && userId)
              ? (commandOwner
                ? await updateActiveFlowIfCurrent(env, userId, commandOwner, {
                  flowType: 'key_forgot',
                  kind: 'key_forgot',
                  phase: 'await_slip',
                  context: { penaltyFlow: penaltyContext },
                  preserveVersion: true,
                  ttlSeconds: PENALTY_FLOW_TTL_SECONDS
                })
                : await setActiveFlow(env, userId, {
                  flowType: 'key_forgot',
                  kind: 'key_forgot',
                  phase: 'await_slip',
                  event: ev,
                  scopeType: String(ev?.source?.type || '').trim() || 'user',
                  scopeId: String(ev?.source?.groupId || ev?.source?.roomId || '').trim(),
                  ttlSeconds: PENALTY_FLOW_TTL_SECONDS,
                  context: { penaltyFlow: penaltyContext }
                }))
              : null;
            const flow = {
              ...penaltyContext,
              ...(activeFlow ? {
                flowId: activeFlow.flowId,
                version: activeFlow.version,
                flowVersion: activeFlow.version
              } : {})
            };
            const checkout2GroupKey = (normalizedReason === 'CHECKOUT' || normalizedReason === 'CHECKOUT2')
              ? getCheckout2GroupWaitingSlipKey(ev)
              : '';
            const mirrorKeys = [penaltyKey, checkout2GroupKey].filter(Boolean);
            if (normalizedReason === 'KEY_FORGOT' && activeFlow) {
              const mirrorResults = await Promise.allSettled(
                mirrorKeys.map((key) => kvPutStrict(env, key, flow, PENALTY_FLOW_TTL_SECONDS))
              );
              const failedMirrors = mirrorResults.flatMap((result, index) => (
                result.status === 'rejected'
                  ? [{ key: mirrorKeys[index], error: String(result.reason?.message || result.reason) }]
                  : []
              ));
              if (failedMirrors.length) {
                console.warn('key_forgot_kv_mirror_partial_failure', {
                  userId,
                  chatId,
                  flowId: activeFlow.flowId,
                  failedMirrors
                });
              }
            } else {
              await Promise.all(
                mirrorKeys.map((key) => kvPut(env, key, flow, PENALTY_FLOW_TTL_SECONDS))
              );
            }
            return { flow, activeFlow, penaltyKey, checkout2GroupKey };
          };
          const startKeyRentPayment = async (keyRent, rawTextOverride) => {
            const keyRentFlowKey = stateKey + ':keyrent_flow';
            const flow = {
              keyRent: {
                ...keyRent,
                rawText: rawTextOverride || keyRent?.rawText || textIn
              },
              userId: userId || null,
              chatId: chatId || null,
              sourceType: ev?.source?.type || null,
              messageId: m?.id || null,
              receivedAt: new Date().toISOString(),
              ts: Date.now()
            };
            await clearPaymentStatesForEvent(env, ev);
            await kvPut(env, keyRentFlowKey, flow, KEY_RENT_FLOW_TTL_SECONDS);

            const paymentMsg = buildKeyRentPaymentMessage(flow.keyRent);
            await replyOrPushMessages(env, replyToken, chatId, [paymentMsg], 'key_rent_payment_prompt_failed');
          };
          // Payment menu entry point should bypass any stale payment state.
          if (isPaymentMenu) {
            const flex = buildPaymentOptionsFlex();
            const fallbackText = [
              'เลือกประเภทการชำระเงิน',
              '',
              'ชำระบิลทั่วไป',
              '- ชำระค่าเช่าห้อง',
              '- ลืม/ทำกุญแจหาย',
              '',
              'บริการเพิ่มเติม / เช่าเพิ่ม',
              '- ชำระค่าทำความสะอาด',
              '- ชำระค่าเช่าที่จอดรถ',
              '- เช่ากุญแจเพิ่ม'
            ].join('\n');

            try {
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [flex]);
              } else if (chatId) {
                await linePush(env.LINE_ACCESS_TOKEN, chatId, [flex]);
              }
            } catch (err) {
              console.error('payment_menu_send_failed', err);
              if (chatId) {
                ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, fallbackText).catch((pushErr) => console.error('payment_menu_fallback_failed', pushErr)));
              }
            }
            continue;
          }

          // While waiting for penalty reason, treat the next text as reason first.
          if (
            penaltyReasonNeeded &&
            shouldTextStateConsumeInput(TEXT_STATE_PENALTY_REASON, textIn, commandRoute)
          ) {
            const reason = (textIn || '').trim();
            const updated = {
              ...penaltyFlow,
              reason: normalizePenaltyFlowReason(reason),
              categories: reason,
              ts: Date.now(),
              chatId,
              userId
            };
            ctx.waitUntil(kvPut(env, penaltyKey, updated, PENALTY_FLOW_TTL_SECONDS));

            const typeLabel = (penaltyFlow?.type || '') === 'Others_payment' ? 'ค่าอื่นๆ' : 'ค่าปรับ';
            const askSlip = `บันทึก${typeLabel}แล้ว โปรดส่งสลิปได้เลยค่ะ`;
            await replyOrPushText(env, replyToken, chatId, askSlip, 'penalty_reason_ack_failed');
            continue;
          }
          if (penaltyReasonNeeded && !commandRoute) {
            deferredStatePrompt = (penaltyFlow?.type || '') === 'Others_payment'
              ? 'โปรดระบุว่าเป็นค่าอะไร เช่น ค่าคีย์การ์ด, ค่าน้ำดื่ม ฯลฯ'
              : 'โปรดระบุว่าค่าปรับเรื่องอะไร เช่น เสียงดัง, จอดรถ, สูบบุหรี่ ฯลฯ';
          }

          if (presetOtherPaymentReason) {
            if (presetOtherPaymentReason !== 'KEY_FORGOT') {
              await clearPaymentStatesForEvent(env, ev);
            }
            await armOtherPaymentSlipFlow(presetOtherPaymentReason, {
              roomId: checkoutPaymentShortcut?.roomId || ''
            });
            const presetReasonLabel = paymentReasonLabel(presetOtherPaymentReason);
            const presetRoomLabel = checkoutPaymentShortcut?.roomId ? ` ห้อง ${checkoutPaymentShortcut.roomId}` : '';
            const askSlip = `บันทึกรายการ${presetReasonLabel}${presetRoomLabel}แล้ว โปรดส่งสลิปได้เลยค่ะ`;
            await replyOrPushText(env, replyToken, chatId, askSlip, 'preset_payment_ack_failed');
            continue;
          }

          if (/^\s*(?:ขอ)?เช่าชุดกุญแจ\s*$/i.test(textIn)) {
            const messages = [
              { type: 'text', text: buildKeyRentStartInstructionText(env) },
              buildKeyRentStartOptionsMessage()
            ];
            await replyOrPushMessages(env, replyToken, chatId, messages, 'key_rent_start_reply_failed');
            continue;
          }

          const keyRent = parseKeyRent(textIn);

          if (keyRent) {
            if (keyRent.error === 'MISSING_ROOM') {
              const askRoomText = 'พิมพ์เช่น “เช่าชุดกุญแจ A101” หรือ “เช่าคีย์การ์ด A101 โอน”';
              await replyOrPushText(env, replyToken, chatId, askRoomText, 'key_rent_room_prompt_failed');
              continue;
            }

            const paymentMethodFromText = normalizeKeyRentPaymentMethod(keyRent.paymentMethod || '');
            if (paymentMethodFromText) {
              const keyRentResolved = {
                ...keyRent,
                rawText: textIn || keyRent.rawText || ''
              };
              const eventId = String(ev?.webhookEventId || ev?.replyToken || m?.id || '');
              const idempotencyKey = eventId
                ? `line:${eventId}`
                : `line:keyrent:text:${stateKey}:${paymentMethodFromText}:${Date.now()}`;
              const payload = {
                type: 'KEY_RENT',
                intent: 'key_rent_payment',
                room: keyRentResolved.room,
                mode: keyRentResolved.mode || null,
                items: keyRentResolved.items,
                amount: keyRentResolved.amount,
                userId: userId || null,
                chatId: chatId || null,
                sourceType: ev?.source?.type || null,
                messageId: m?.id || null,
                receivedAt: new Date().toISOString(),
                paymentMethod: paymentMethodFromText,
                eventId,
                idempotencyKey
              };

              const messages = [{ type: 'text', text: buildKeyRentAckText(keyRentResolved) }];
              if (paymentMethodFromText === 'MOBILE_BANKING') {
                messages.push({ type: 'text', text: KEY_RENT_MOBILE_BANKING_TEXT });
                messages.push({ type: 'text', text: buildKeyRentSlipPrompt(keyRentResolved) });
              }
              await replyOrPushMessages(env, replyToken, chatId, messages, 'key_rent_ack_failed');

              ctx.waitUntil(
                notifyN8nKeyWebhook(env, payload).catch((err) => console.error('key webhook failed', err))
              );

              await clearPaymentStatesForEvent(env, ev);
              if (paymentMethodFromText === 'MOBILE_BANKING') {
                ctx.waitUntil(
                  kvPut(
                    env,
                    penaltyKey,
                    {
                      ts: Date.now(),
                      chatId: chatId || null,
                      userId: userId || null,
                      type: 'Others_payment',
                      reason: normalizePenaltyReason(keyRentResolved.rawText || 'ค่าเช่ากุญแจ')
                    },
                    PENALTY_FLOW_TTL_SECONDS
                  )
                );
              } else {
                ctx.waitUntil(kvDel(env, penaltyKey));
              }
              continue;
            }

            await startKeyRentPayment(keyRent, textIn);
            continue;
          }

          if (/^\s*เปลี่ยนไอดีผู้เช่า\s*$/i.test(textIn)) {
            if (userId) {
              await kvPut(env, changeLineKey, { state: WAIT_ROOM_STATE, ts: Date.now(), chatId, userId });
            }
            notifyTenantChange('tenant_id_change_request');
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'ได้รับคำขอเปลี่ยนไอดีผู้เช่าแล้ว กำลังส่งเรื่องให้เจ้าหน้าที่ค่ะ',
              'tenant_change_start_ack_failed'
            );
            continue;
          }

          if (textIn === 'ลงทะเบียนไอดี') {
            // Set state to wait for Room ID
            if (userId) {
              await kvPut(env, 'reg_id:' + userId, { action: 'ask_roomid', ts: Date.now() }, 600); // 10 min TTL
            }

            await replyOrPushText(
              env,
              replyToken,
              chatId,
              '✅ รับทราบครับ\nกรุณาพิมพ์เลขห้องของคุณ เช่น A102 หรือ B514',
              'registration_start_ack_failed'
            );
            continue;
          }


          // (B) While inside move-out flow (รวม confirm)
          const handled = await moveoutTextGate(env, stateKey, textIn, replyToken);
          if (handled) continue;

          // (C) Rent payment trigger
          if (isPayRentCommand(textIn)) {
            if (chatId) {
              ctx.waitUntil(lineStartLoading(env.LINE_ACCESS_TOKEN, chatId, 7));
            }

            await clearPaymentStatesForEvent(env, ev, [payRentKey]);
            await kvPut(env, payRentKey, { ts: Number(ev.timestamp) || Date.now(), chatId, userId }, PAY_RENT_WINDOW_SECONDS);

            await replyOrPushMessages(env, replyToken, chatId, [payRentSlipPromptMessage()], 'pay_rent_start_ack_failed');
            continue;
          }

          // (C.2) Penalty payment trigger
          if (isPenaltyPayment) {
            if (chatId) {
              ctx.waitUntil(lineStartLoading(env.LINE_ACCESS_TOKEN, chatId, 7));
            }

            const genericPenalty = (penaltyType || 'penalty') === 'penalty';
            const replyText = genericPenalty
              ? 'โปรดส่งสลิปได้เลยค่ะ'
              : 'เป็นค่าอะไรคะ เช่น ค่าคีย์การ์ด, ค่าน้ำดื่ม, ค่าผ้า ฯลฯ';
            await replyOrPushText(env, replyToken, chatId, replyText, 'penalty_start_ack_failed');

            await clearPaymentStatesForEvent(env, ev);
            ctx.waitUntil(
              kvPut(
                env,
                penaltyKey,
                {
                  ts: Date.now(),
                  chatId,
                  userId,
                  type: penaltyType || 'penalty',
                  reason: genericPenalty ? 'OTHERS' : null,
                  categories: genericPenalty ? 'OTHERS' : '',
                  webhookTarget: genericPenalty ? 'warn_payment' : ''
                },
                PENALTY_FLOW_TTL_SECONDS
              )
            );
            continue;
          }

          if (payRentActive && !isPaymentMenuBypass) {
            // This state is waiting for an image. Text must continue through
            // the command router instead of extending or trapping the state.
            deferredStatePrompt = 'โปรดส่งสลิปเป็นรูปภาพได้เลยค่ะ';
          }

          if (penaltyActive && !penaltyMatch && !isPaymentMenuBypass && !penaltyReasonNeeded) {
            deferredStatePrompt = 'โปรดส่งสลิปเป็นรูปภาพได้เลยค่ะ';
          }

          // (C.1) Fridge service button → link to n8n automation
          if (fridgeIntent.matches) {
            if (fridgeIntent.isCancel && !fridgeIntent.isAdd) {
              const cancelAck = 'ได้รับคำขอยกเลิกตู้เย็นแล้ว เจ้าหน้าที่จะแจ้งกลับโดยเร็วที่สุดนะคะ';
              await replyOrPushText(env, replyToken, chatId, cancelAck, 'fridge_cancel_ack_failed');

              ctx.waitUntil(
                pushFridgeCancelNotification(env, ev, textIn)
                  .catch((err) => console.error('fridge cancel notify failed', err))
              );
              continue;
            }
            const replies = [
              fridgeInfoReply(env, {
                includeN8nButton: true,
                lineUserId: ev?.source?.userId || null,
                chatId: getChatId(ev) || null
              })
            ];
            await replyOrPushMessages(env, replyToken, chatId, replies, 'fridge_info_reply_failed');
            continue;
          }

          if (parkingServiceKeyword) {
            const commonOptions = {
              lineUserId: ev?.source?.userId || null,
              chatId: getChatId(ev) || null
            };
            const replies = parkingInfoMessages(textIn, commonOptions, await inboxContactType(env, userId));
            await replyOrPushMessages(env, replyToken, chatId, replies, 'parking_info_reply_failed');
            continue;
          }

          const checkoutRoomId = parseCheckoutTrigger(textIn);
          if (checkoutRoomId) {
            const handled = await handleCheckoutStart(env, {
              roomId: checkoutRoomId,
              text: textIn,
              event: ev,
              replyToken
            });
            if (handled) continue;
          }

          const returnKeyRoomId = parseReturnKeyTrigger(textIn);
          if (returnKeyRoomId) {
            const handled = await handleReturnKeyStart(env, {
              roomId: returnKeyRoomId,
              text: textIn,
              event: ev,
              replyToken
            });
            if (handled) continue;
          }

          if (
            changeLineState?.state === WAIT_ROOM_STATE &&
            shouldTextStateConsumeInput(TEXT_STATE_TENANT_CHANGE_ROOM, textIn, commandRoute)
          ) {
            notifyTenantChange('tenant_id_change_room');
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'รับรหัสห้องแล้วค่ะ เจ้าหน้าที่แจ้งกลับให้เร็วที่สุด',
              'tenant_change_room_ack_failed'
            );
            continue;
          }
          if (changeLineState?.state === WAIT_ROOM_STATE) {
            deferredStatePrompt = 'กรุณาพิมพ์เลขห้อง เช่น A102 หรือ B514 ค่ะ';
          }

          if (OWNER_APPROVAL_KEYWORD_RE.test(textIn)) {
            const intent = textIn.trim().startsWith('ไม่') ? 'tenant_id_change_reject' : 'tenant_id_change_approve';
            notifyTenantChange(intent);
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'ส่งสถานะไปยังเจ้าหน้าที่เรียบร้อยแล้วค่ะ',
              'tenant_change_approval_ack_failed'
            );
            continue;
          }

          if (/เปลี่ยนไอดีผู้เช่า/i.test(textIn)) {
            const payload = {
              source: 'line_message',
              intent: 'tenant_id_change',
              text: textIn,
              userId: ev?.source?.userId || null,
              chatId: getChatId(ev) || null,
              receivedAt: new Date().toISOString()
            };
            ctx.waitUntil(
              notifyN8nTenantIdChange(env, payload).catch((err) => console.error('tenant id change notify failed', err))
            );
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'ได้รับคำขอเปลี่ยนไอดีผู้เช่าแล้วค่ะ เจ้าหน้าที่จะติดต่อกลับโดยเร็วที่สุด',
              'tenant_change_notify_ack_failed'
            );
            continue;
          }

          // (D) Quick keyword replies
          const fast = precomputedFastReply;
          if (fast) {
            ctx.waitUntil(
              replyOrPushMessages(env, replyToken, chatId, fast, 'quick_keyword_reply_failed')
            );
            continue;
          }

          if (isCheckinChangeIntent(textIn)) {
            const notifyMsg = 'กำลังส่งปุ่มเลือกวัน–เวลาเช็คอินให้ค่ะ รอสักครู่…';
            await replyOrPushText(env, replyToken, chatId, notifyMsg, 'checkin_change_ack_failed');
            // Forward the original event so GAS can run the regular check-in picker flow
            const reservationUrl = getReservationGas(env);
            if (reservationUrl) {
              ctx.waitUntil(forwardToSpecificGas(env, reservationUrl, { events: [ev] }));
            } else {
              ctx.waitUntil(forwardToGas(env, { events: [ev] }));
            }
            continue;
          }

          // (Booking) Forward booking-code texts directly to reservation GAS (let GAS own state/flow)
          if (/^#?\s*PB\d{3,}$/i.test(textIn)) {
            const prebookCode = extractPrebookCode(textIn);
            const prebookBinding = {
              code: prebookCode,
              userId: userId || '',
              chatId: chatId || '',
              sourceType: ev?.source?.type || '',
              boundAt: Date.now(),
              lastSeenAt: Date.now()
            };

            if (userId) {
              ctx.waitUntil(kvPut(env, buildPrebookUserKey(userId), prebookBinding, PREBOOK_BIND_TTL_SECONDS));
            }
            if (prebookCode) {
              ctx.waitUntil(kvPut(env, buildPrebookCodeKey(prebookCode), prebookBinding, PREBOOK_BIND_TTL_SECONDS));
            }
            ctx.waitUntil(notifyN8nPrebookWebhook(env, {
              ...prebookBinding,
              text: textIn,
              webhookEventId: ev?.webhookEventId || '',
              replyToken: ev?.replyToken || '',
              timestamp: ev?.timestamp || null
            }).catch((err) => console.error('prebook webhook failed', err)));

            const ackText = [
              `รับรหัสฝากห้อง ${prebookCode} แล้วค่ะ`,
              'หากมีห้องว่างหรือมีห้องตรงเงื่อนไข ทีมงานจะติดต่อกลับทาง LINE นี้'
            ].join('\n');

            await replyOrPushText(env, replyToken, chatId, ackText, 'prebook_code_ack_failed');
            continue;
          }

          if (parseBookingCodeCommand(textIn)) {
            const resvUrl = getReservationGas(env);
            const bookingCode = extractBookingCode(textIn);
            if (!resvUrl) {
              await errorReplyOrPush(env, replyToken, chatId, 'Reservation system is not configured. Please contact admin.');
              continue;
            }
            if (userId) {
              await replaceWithReservationFlow(env, ev, {
                phase: 'await_confirm',
                code: bookingCode || '',
                ttlSeconds: BOOKING_SLIP_TTL_SECONDS
              });
            }
            const ackMsg = bookingCode
              ? `รับรหัสจอง ${bookingCode} แล้วค่ะ กำลังตรวจสอบให้ทันที`
              : 'รับรหัสจองแล้วค่ะ กำลังตรวจสอบให้ทันที';
            await replyOrPushText(env, replyToken, chatId, ackMsg, 'booking_code_ack_failed');
            console.log('reservation_text_forward_to_gas', {
              bookingCode,
              chatId,
              userId,
              resvUrl
            });
            ctx.waitUntil(forwardToSpecificGas(env, resvUrl, { events: [ev] }));
            continue;
          }

          // (E) Label → act mapping
          const mappedAct =
            ROOM_LABEL_MAP[textIn] ? ROOM_LABEL_MAP[textIn] :
              FIX_LABEL_MAP[textIn] ? FIX_LABEL_MAP[textIn] :
                null;


          // Reservation slip/ID confirmations are owned by reservation GAS.
          // Keep the legacy worker block below disabled so stale KV cannot
          // revive worker-side reservation state.
          const bookingFlowKey = '';
          const bookingFlow: any = null;

          // (E1) Booking flow confirmations (yes/no)
          const yesNoQuickReply = {
            quickReply: {
              items: [
                { type: 'action', action: { type: 'message', label: 'ใช่', text: 'ใช่' } },
                { type: 'action', action: { type: 'message', label: 'ไม่ใช่', text: 'ไม่ใช่' } }
              ]
            }
          };

          if (bookingFlow && bookingFlow.phase === 'confirm_slip') {
            const normalized = textIn.trim().toLowerCase();
            const isYes = /^y(es)?$/.test(normalized) || /^ใช่/.test(normalized);
            const isNo = /^no?$/.test(normalized) || /^ไม่/.test(normalized) || /^ไม่ใช่/.test(normalized);
            const codeHint = bookingFlow.code || '#MMxxx';

            if (!isYes && !isNo) {
              const prompt = `ยืนยันสลิปสำหรับ ${codeHint} ใช่ไหมคะ? ตอบ "ใช่" หรือ "ไม่ใช่"`;
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: prompt, ...yesNoQuickReply }]).catch(console.error);
              } else if (chatId) {
                ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, [{ type: 'text', text: prompt, ...yesNoQuickReply }]).catch(console.error));
              }
              continue;
            }

            if (isYes) {
              let ok = false;
              let uploadError = '';
              try {
                const resp = await reservationAdminCallWithAuthGuard(env, 'reservation_slip_yes', {
                  reservation_id: String(codeHint).replace(/^#/, '')
                });
                ok = !!resp?.ok;
                if (!ok) uploadError = JSON.stringify(resp?.data || resp || {});
              } catch (err) {
                uploadError = String(err);
              }

              if (!ok) {
                console.log('reservation slip confirm failed', { code: codeHint, error: uploadError || '(empty)' });
                const msg = 'ยืนยันสลิปไม่สำเร็จ โปรดลองอีกครั้งหรือแจ้งเจ้าหน้าที่ค่ะ';
                await errorReplyOrPush(env, replyToken, chatId, msg);
                continue;
              }

              const expiresAt = Date.now() + BOOKING_ID_TTL_MS;
              const nextFlow = { phase: 'await_id', code: codeHint, ts: Date.now(), expiresAt };
              ctx.waitUntil(kvPut(env, bookingFlowKey, nextFlow, BOOKING_ID_TTL_SECONDS));

              const expireText = formatTimeBangkok(new Date(expiresAt));
              const msg = [
                `ยืนยันสลิป ${codeHint} แล้ว`,
                `โปรดส่งรูปบัตรภายใน 6 ชม. (หมดอายุ ${expireText})`
              ].join('\n');
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: msg }]).catch(console.error);
              } else if (chatId) {
                ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, msg).catch(console.error));
              }
              continue;
            }

            // isNo
            try {
              await reservationAdminCallWithAuthGuard(env, 'reservation_slip_no', {
                reservation_id: String(codeHint).replace(/^#/, '')
              });
            } catch (err) {
              console.log('reservation slip deny failed', { code: codeHint, error: String(err) });
            }

            const expiresAt = Date.now() + BOOKING_SLIP_TTL_MS;
            const nextFlow = { phase: 'await_slip', code: codeHint, ts: Date.now(), expiresAt };
            ctx.waitUntil(kvPut(env, bookingFlowKey, nextFlow, BOOKING_SLIP_TTL_SECONDS));

            const expireText = formatTimeBangkok(new Date(expiresAt));
            const msg = [
              `ยกเลิกสลิปเดิมสำหรับ ${codeHint} แล้ว`,
              `โปรดส่งสลิปใหม่ภายใน 60 นาที (หมดอายุ ${expireText})`
            ].join('\n');
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: msg }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, msg).catch(console.error));
            }
            continue;
          }

          if (bookingFlow && bookingFlow.phase === 'confirm_id') {
            const normalized = textIn.trim().toLowerCase();
            const isYes = /^y(es)?$/.test(normalized) || /^ใช่/.test(normalized);
            const isNo = /^no?$/.test(normalized) || /^ไม่/.test(normalized) || /^ไม่ใช่/.test(normalized);
            const codeHint = bookingFlow.code || '#MMxxx';

            if (!isYes && !isNo) {
              const prompt = `ยืนยันไฟล์บัตรสำหรับ ${codeHint} ใช่ไหมคะ? ตอบ "ใช่" หรือ "ไม่ใช่"`;
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: prompt, ...yesNoQuickReply }]).catch(console.error);
              } else if (chatId) {
                ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, [{ type: 'text', text: prompt, ...yesNoQuickReply }]).catch(console.error));
              }
              continue;
            }

            if (isYes) {
              let ok = false;
              let uploadError = '';
              try {
                const resp = await reservationAdminCallWithAuthGuard(env, 'reservation_id_yes', {
                  reservation_id: String(codeHint).replace(/^#/, '')
                });
                ok = !!resp?.ok;
                if (!ok) uploadError = JSON.stringify(resp?.data || resp || {});
              } catch (err) {
                uploadError = String(err);
              }

              if (!ok) {
                console.log('reservation id confirm failed', { code: codeHint, error: uploadError || '(empty)' });
                const msg = 'ยืนยันไฟล์บัตรไม่สำเร็จ โปรดลองอีกครั้งหรือแจ้งเจ้าหน้าที่ค่ะ';
                await errorReplyOrPush(env, replyToken, chatId, msg);
                continue;
              }

              ctx.waitUntil(kvDel(env, bookingFlowKey));
              const msg = `ยืนยันไฟล์บัตรสำหรับ ${codeHint} แล้ว กำลังตรวจสอบค่ะ`;
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: msg }]).catch(console.error);
              } else if (chatId) {
                ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, msg).catch(console.error));
              }
              continue;
            }

            // isNo
            try {
              await reservationAdminCallWithAuthGuard(env, 'reservation_id_no', {
                reservation_id: String(codeHint).replace(/^#/, '')
              });
            } catch (err) {
              console.log('reservation id deny failed', { code: codeHint, error: String(err) });
            }

            const expiresAt = Date.now() + BOOKING_ID_TTL_MS;
            const nextFlow = { phase: 'await_id', code: codeHint, ts: Date.now(), expiresAt };
            ctx.waitUntil(kvPut(env, bookingFlowKey, nextFlow, BOOKING_ID_TTL_SECONDS));

            const expireText = formatTimeBangkok(new Date(expiresAt));
            const msg = [
              `ยกเลิกไฟล์บัตรเดิมสำหรับ ${codeHint} แล้ว`,
              `โปรดส่งรูปบัตรใหม่ภายใน 6 ชม. (หมดอายุ ${expireText})`
            ].join('\n');
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: msg }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, msg).catch(console.error));
            }
            continue;
          }

          // (F) Booking code → ack + forward
          if (parseBookingCodeCommand(textIn)) {
            const bookingCode = extractBookingCode(textIn);
            const expiresAt = Date.now() + BOOKING_SLIP_TTL_MS;
            const flow = {
              phase: 'await_slip',
              code: bookingCode,
              ts: Date.now(),
              expiresAt
            };
            ctx.waitUntil(kvPut(env, bookingFlowKey, flow, BOOKING_SLIP_TTL_SECONDS));

            const expireText = formatTimeBangkok(new Date(expiresAt));
            const instantAck = [
              `รับรหัสจอง ${bookingCode} แล้ว`,
              `โปรดส่งสลิปภายใน 60 นาที (หมดอายุ ${expireText})`
            ].join('\n');
            // Always respond immediately so the user never sees silence
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: instantAck }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, instantAck).catch(console.error));
            }

            let ackSent = false;
            let ackError = '';
            let ackResp: any = null;
            try {
              const resp = await reservationAdminCallWithAuthGuard(env, 'reservation_ack', {
                reservation_id: bookingCode.replace(/^#/, ''),
                line_user_id: userId || undefined
              });
              ackResp = resp;
              if (resp?.ok && resp?.data) {
                const payText = resp.data.payText || [
                  `รับรหัสจอง ${bookingCode} แล้ว`,
                  `โปรดส่งสลิปภายใน 60 นาที (หมดอายุ ${expireText})`
                ].join('\n');
                const msgs: any[] = [{ type: 'text', text: payText }];
                if (resp.data.qrImageUrl) {
                  msgs.push({
                    type: 'image',
                    originalContentUrl: resp.data.qrImageUrl,
                    previewImageUrl: resp.data.qrImageUrl
                  });
                }
                // Send follow-up with QR/pay text (we already sent instant ack)
                if (chatId) {
                  ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, msgs).catch(console.error));
                } else if (replyToken) {
                  await lineReply(env.LINE_ACCESS_TOKEN, replyToken, msgs).catch(console.error);
                }
                ackSent = true;
              } else {
                ackError = JSON.stringify(resp?.data || resp || {});
              }
            } catch (err) {
              ackError = String(err);
            }

            if (!ackSent) {
              if (ackError) {
                console.warn('reservation_ack failed', {
                  code: bookingCode,
                  error: ackError,
                  userId,
                  chatId,
                  resvUrl: getReservationGas(env),
                  hasAdminKey: !!getReservationAdminKey(env)
                });
              }
              const status = (ackResp && ackResp.data && ackResp.data.status) || '';
              const err = (ackResp && ackResp.data && ackResp.data.error) || '';
              const statusLabel = status || err || 'ไม่พร้อมใช้งาน';
              const msg = `รหัสนี้ไม่สามารถใช้งานได้ (สถานะ: ${statusLabel})`;
              if (chatId) {
                ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, msg).catch(console.error));
              } else if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: msg }]).catch(console.error);
              }
            }

            // Bind Line ID to reservation (new backend) and set to pending payment window
            const adminKey = getReservationAdminKey(env);
            const resvUrl = getReservationGas(env);
            if (adminKey && resvUrl && userId) {
              ctx.waitUntil(
                reservationAdminCallWithAuthGuard(env, 'reservation_bind_line', {
                  reservation_id: bookingCode.replace(/^#/, ''),
                  line_user_id: userId
                }).catch((err) => console.error('reservation_bind_line failed', err))
              );
            }
            continue;
          }

          // (G) Looks like room → only if flow exists
          const looksLikeRoom = /^[A-Z]?\d{3,4}$/i.test(textIn);
          if (looksLikeRoom) {
            const key = stateKey + ':moveout_flow';
            const flow = await kvGet(env, key);
            if (flow && flow.step) {
              const h = await moveoutTextGate(env, stateKey, textIn, replyToken);
              if (h) continue;
            }
          }

          if (deferredStatePrompt && !commandRoute) {
            tagEventLog('state_prompt');
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              deferredStatePrompt,
              'deferred_state_prompt_failed'
            );
            continue;
          }

          // (H) Forward everything else to GAS
          tagEventLog(commandRoute ? `gas:${commandRoute.kind}` : 'unhandled');
          if (!commandRoute && await maybeOfferRepair(env, ev, replyToken, textIn)) {
            tagEventLog('repair_offer');
          }
          ctx.waitUntil(forwardToGas(env, { events: [ev] }));
          continue;
        }

        // Photos and clips for an open repair flow (1:1 chat only).
        if ((m.type === 'image' || m.type === 'video') && ev?.source?.type === 'user' && ev?.source?.userId) {
          const repairFlow = await getRepairFlow(env, ev.source.userId);
          if (repairFlow && repairFlow.step !== 'room') {
            tagEventLog('repair_media');
            await handleRepairFlowMedia(env, ev, replyToken, repairFlow);
            continue;
          }
        }

        // === IMAGE ===
        if (m.type === 'image') {
          const chatId = getChatId(ev);
          const imageUserId = String(ev?.source?.userId || '').trim();
          const canonicalActiveFlow = earlyCanonicalActiveFlow || (imageUserId ? await getActiveFlow(env, imageUserId, ev) : null);

          // A recognized latest command is authoritative. Claimed images go to
          // exactly one backend and never reach AUTO_IMG or a stale legacy flow.
          if (
            canonicalActiveFlow &&
            isReservationFlowScopeMatchEvent(canonicalActiveFlow, ev)
          ) {
            const activeKind = String(
              canonicalActiveFlow.kind || canonicalActiveFlow.flowType || ''
            ).trim().toLowerCase();

            if (activeKind === 'reservation' && isReservationActiveFlowPhase(canonicalActiveFlow.phase)) {
              const resvUrl = getReservationGas(env);
              if (!resvUrl) {
                await errorReplyOrPush(env, replyToken, chatId, 'Reservation image receiver is not configured. Please contact admin.');
                continue;
              }

              await replyOrPushText(
                env,
                replyToken,
                chatId,
                'รับไฟล์แล้ว กำลังตรวจสอบ…',
                'reservation_image_ack_failed'
              );
              ctx.waitUntil((async () => {
                const gasResult = await forwardToSpecificGasResult(
                  env,
                  resvUrl,
                  buildReservationForwardPayload(ev, canonicalActiveFlow)
                );
                if (gasResult.ok) {
                  const gasAck = getReservationFlowAck(gasResult.data);
                  const sameAckIdentity = !!(
                    gasAck?.flowId && gasAck?.version &&
                    gasAck.flowId === String(canonicalActiveFlow.flowId || '') &&
                    (!gasAck.code || !canonicalActiveFlow.code || gasAck.code === String(canonicalActiveFlow.code).trim().toUpperCase())
                  );
                  if (gasAck?.clearActiveFlow && sameAckIdentity) {
                    await clearActiveFlowIfCurrent(env, imageUserId, canonicalActiveFlow);
                    return;
                  }
                  const validAck = !!(
                    gasAck && !gasAck.terminal && sameAckIdentity
                  );
                  const synced = (validAck ? await syncReservationFlowFromGasAck(
                    env,
                    imageUserId,
                    canonicalActiveFlow,
                    gasResult.data
                  ) : null) || await adoptReservationFlowFromGasAck(
                    env,
                    imageUserId,
                    ev,
                    gasAck,
                    canonicalActiveFlow.code
                  );
                  if (!synced && chatId) {
                    await safeLinePushText(
                      env.LINE_ACCESS_TOKEN,
                      chatId,
                      'รับไฟล์แล้ว แต่ระบบยังไม่ยืนยันขั้นตอน กรุณาส่งไฟล์อีกครั้งค่ะ',
                      'reservation_image_invalid_ack_push_failed'
                    );
                  }
                } else if (chatId) {
                  await safeLinePushText(
                    env.LINE_ACCESS_TOKEN,
                    chatId,
                    'รับไฟล์แล้ว แต่ระบบการจองยังไม่ตอบ กรุณาส่งไฟล์อีกครั้งค่ะ',
                    'reservation_image_forward_failure_push_failed'
                  );
                }
              })());
              continue;
            }

            if (activeKind === 'key_forgot' && canonicalActiveFlow.phase === 'await_slip') {
              const penaltyKey = `${getStateKey(ev)}:penalty_flow`;
              const contextPenaltyFlow = canonicalActiveFlow?.context?.penaltyFlow || {};
              const penaltyFlow = {
                ts: Date.now(),
                chatId,
                userId: imageUserId,
                type: 'Others_payment',
                reason: 'KEY_FORGOT',
                ...contextPenaltyFlow,
                flowId: canonicalActiveFlow.flowId,
                version: canonicalActiveFlow.version,
                flowVersion: canonicalActiveFlow.version
              };
              await handlePenaltyPaymentImage(env, ctx, {
                event: ev,
                replyToken,
                chatId,
                penaltyFlow,
                penaltyStateKeys: [penaltyKey],
                activeFlow: canonicalActiveFlow
              });
              continue;
            }
          }

          const checkoutCashFlowKey = getCheckoutCashFlowKey(ev);
          const checkoutCashFlow = await kvGet(env, checkoutCashFlowKey);
          if (isCheckoutCashFlowActive(checkoutCashFlow, CHECKOUT_CASH_WAIT_IMAGE)) {
            const cashPayload = buildCheckoutCashImagePayload(ev, checkoutCashFlow);
            const ok = await notifyN8nCheckoutCash(env, cashPayload);

            if (ok) {
              ctx.waitUntil(kvDel(env, checkoutCashFlowKey));
            }

            const amountText = checkoutCashFlow.amountText || formatCheckoutCashAmount(checkoutCashFlow.amount);
            const roomText = checkoutCashFlow.roomId ? `ห้อง ${checkoutCashFlow.roomId} ` : '';
            const ackText = ok
              ? `รับรูปหลักฐานเงินสด${roomText}${amountText ? `${amountText} บาท` : ''}แล้ว กำลังส่งต่อให้เจ้าหน้าที่ตรวจสอบค่ะ`
              : 'รับรูปแล้ว แต่ส่งเข้าระบบไม่สำเร็จ กรุณาลองส่งรูปอีกครั้งค่ะ';

            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
            }

            if (!ok) {
              ctx.waitUntil(kvPut(env, checkoutCashFlowKey, { ...checkoutCashFlow, ts: Date.now() }, CHECKOUT_CASH_FLOW_TTL_SECONDS));
            }
            continue;
          }

          const renewalDepositState = (imageUserId && ev?.source?.type === 'user')
            ? await getActiveRenewalDepositState(env, imageUserId)
            : null;
          if (renewalDepositState) {
            const ok = await notifyN8nRenewalDeposit(env, buildRenewalDepositSlipPayload(ev, renewalDepositState));
            if (ok) ctx.waitUntil(kvDel(env, getRenewalDepositStateKey(imageUserId)));
            const ackText = ok
              ? `ได้รับสลิปค่าประกันส่วนต่าง ห้อง ${renewalDepositState.roomId} แล้วครับ กำลังตรวจสอบ`
              : 'ได้รับรูปแล้ว แต่ส่งเข้าระบบไม่สำเร็จ กรุณาส่งรูปสลิปอีกครั้งครับ';
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
            }
            continue;
          }

          const billManualState = imageUserId ? await getActiveBillManualPaymentState(env, imageUserId) : null;
          if (billManualState) {
            const slipPayload = buildBillManualSlipPayload(ev, billManualState);
            ctx.waitUntil(
              (async () => {
                const ok = await notifyN8nBillManual(env, slipPayload);
                if (ok) {
                  await kvDel(env, getBillManualPaymentStateKey(imageUserId));
                }
              })().catch((err) => console.error('bill_manual_slip_forward_failed', err))
            );

            const ackText = billManualState.billId
              ? `รับสลิปสำหรับเลขอ้างอิง ${billManualState.billId} แล้วค่ะ กำลังส่งต่อให้ระบบตรวจสอบ`
              : 'รับสลิปแล้วค่ะ กำลังส่งต่อให้ระบบตรวจสอบ';
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ackText }]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, ackText).catch(console.error));
            }
            continue;
          }

          if (env.CHECKIN_WEB && (chatId === PRACTICE_TENANT || hasRealCheckinWebRooms(env))) {
            const imageMessageId = String(ev?.message?.id || '');
            const result = await checkinCall(env, 'slip', {
              event: ev,
              chatId,
              imageMessageId,
              ...(await signedLineImageUrls(env, imageMessageId)),
              receivedAt: new Date().toISOString(),
            }).catch((err) => { console.error('checkin_web_slip_call_failed', err); return null; });
            const outcome = result ? await result.json().catch(() => ({})) : {};
            if (outcome.captured) {
              await replyOrPushText(env, replyToken, chatId, outcome.expired
                ? 'หมดเวลาส่งสลิป กรุณาแจ้งเจ้าหน้าที่ตรวจรายการเดิมค่ะ'
                : 'ได้รับรูปแล้วค่ะ เจ้าหน้าที่ดูสถานะเช็กอินบนเว็บได้', 'checkin_web_slip_reply_failed');
              continue;
            }
            if (result?.status === 502) {
              await replyOrPushText(env, replyToken, chatId, 'ยังตรวจสลิปไม่ได้ กรุณาแจ้งเจ้าหน้าที่ค่ะ', 'checkin_web_slip_error');
              continue;
            }
          }

          const checkinFlowKey = buildCheckinFlowKey(ev?.source?.userId, chatId);
          const checkinFlowState = await kvGet(env, checkinFlowKey);
          const checkinActive = isCheckinFlowStateActive(checkinFlowState);
          console.log('checkinFlowState', {
            key: checkinFlowKey,
            active: checkinActive,
            state: checkinFlowState
          });

          // An explicit "check in room" command owns the sender's next image.
          // Handle it before reservation and keycard fallbacks can consume it.
          if (checkinActive) {
            const slipPayload = {
              source: 'line_message',
              intent: 'checkin_slip',
              channel: 'checkin',
              event: ev,
              roomId: checkinFlowState.roomId,
              lineUserId: ev?.source?.userId || null,
              chatId,
              imageMessageId: ev?.message?.id || null,
              // ให้ n8n ใส่รูปสลิปในการ์ดสรุป MM API ได้ (n8n เซ็น URL เองไม่ได้)
              ...(await signedLineImageUrls(env, String(ev?.message?.id || ''))),
              receivedAt: new Date().toISOString()
            };

            ctx.waitUntil(
              (async () => {
                const ok = await notifyN8nCheckinFlow(env, slipPayload);
                if (ok) {
                  await kvDel(env, checkinFlowKey);
                  return;
                }
                console.error('checkin slip webhook failed; retaining waiting state', {
                  key: checkinFlowKey,
                  roomId: checkinFlowState.roomId
                });
              })().catch((err) => console.error('checkin slip notify failed', err))
            );

            const slipAck = `ได้รับสลิปเช็คอินห้อง ${checkinFlowState.roomId} แล้ว กำลังส่งทีมงานตรวจสอบสรุปผลให้เร็วที่สุด`;
            if (replyToken) {
              await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
                { type: 'text', text: slipAck }
              ]).catch(console.error);
            } else if (chatId) {
              ctx.waitUntil(linePushText(env.LINE_ACCESS_TOKEN, chatId, slipAck).catch(console.error));
            }

            continue;
          }

          const stateKey = getStateKey(ev);
          const penaltyKey = stateKey + ':penalty_flow';
          const checkout2GroupKey = getCheckout2GroupWaitingSlipKey(ev);
          const directPenaltyFlow = await kvGet(env, penaltyKey);
          const checkout2GroupFlow = checkout2GroupKey ? await kvGet(env, checkout2GroupKey) : null;
          const penaltySelection = selectPenaltyFlowForImage(
            directPenaltyFlow,
            checkout2GroupFlow,
            chatId
          );
          const penaltyFlow = penaltySelection.flow;
          const penaltyActive = penaltySelection.active;
          const penaltyFlowOwnerKey = isCheckoutTransferSlipFlow(penaltyFlow) && penaltyFlow?.chatId && penaltyFlow?.userId
            ? `${penaltyFlow.chatId}:${penaltyFlow.userId}:penalty_flow`
            : '';
          const penaltyStateKeys = Array.from(new Set([
            penaltyKey,
            isCheckoutTransferSlipFlow(penaltyFlow) ? checkout2GroupKey : '',
            penaltyFlowOwnerKey
          ].filter(Boolean)));

          // An explicitly armed payment flow owns the next image. Handle it
          // before slower keycard-state retries or generic reservation routes.
          if (penaltyActive) {
            await handlePenaltyPaymentImage(env, ctx, {
              event: ev,
              replyToken,
              chatId,
              penaltyFlow,
              penaltyStateKeys
            });
            continue;
          }

          // รูปที่เจ้าหน้าที่ส่งหลังกด 📷 ส่งใบคำนวณ / หลังพิมพ์ยอดเงินสด
          const checkinPhotoWaitKey =
            isCheckinStaffChat(chatId) && ev?.source?.userId
              ? buildCheckinPhotoWaitKey(chatId, String(ev.source.userId))
              : '';
          const checkinPhotoWait = checkinPhotoWaitKey ? await kvGet(env, checkinPhotoWaitKey) : null;
          const checkinPhotoWaitActive = !!(
            checkinPhotoWait &&
            checkinPhotoWait.roomId &&
            Date.now() - Number(checkinPhotoWait.ts || 0) < CHECKIN_CASH_TTL_SECONDS * 1000
          );
          // กดสองปุ่มค้างไว้: รูปไปตามปุ่มที่กดล่าสุด ปุ่มเก่ายังรอรูปถัดไป
          // อ่าน KV ครั้งเดียว ไม่ใช้ตัวที่ retry 2.9 วิ เพราะรูปใบคำนวณปกติไม่มี state คีย์การ์ด
          let checkinKeycardPressedLater = false;
          if (checkinPhotoWaitActive && ev?.source?.groupId) {
            const photoGroupId = String(ev.source.groupId);
            const photoSenderId = String(ev.source.userId);
            const senderKeycardState =
              (await kvGet(env, getCheckinKeycardWaitingPhotoKey(photoGroupId, photoSenderId))) ||
              getRememberedCheckinKeycardWaitingPhotoState(photoGroupId, photoSenderId);
            checkinKeycardPressedLater = isCheckinKeycardPressedAfterPhotoWait(
              senderKeycardState,
              checkinPhotoWait,
              photoSenderId
            );
            if (checkinKeycardPressedLater) {
              // ขยับเวลาปุ่มเก่า กัน state คีย์การ์ดที่ KV ยังค้างแย่งรูปถัดไปหลังส่งคีย์การ์ดแล้ว
              await kvPut(
                env,
                checkinPhotoWaitKey,
                { ...checkinPhotoWait, ts: Date.now() },
                CHECKIN_CASH_TTL_SECONDS
              );
            }
          }
          if (checkinPhotoWaitActive && !checkinKeycardPressedLater) {
            await kvDel(env, checkinPhotoWaitKey);
            const photoUserId = String(ev.source.userId);
            const photoMessageId = String(ev?.message?.id || '');
            const photoUrls = await signedLineImageUrls(env, photoMessageId);
            const photoRoomId = String(checkinPhotoWait.roomId);

            if (checkinPhotoWait.kind === 'cash') {
              const cashNonce = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
              await kvPut(
                env,
                buildCheckinCashConfirmKey(cashNonce),
                {
                  roomId: photoRoomId,
                  amount: Number(checkinPhotoWait.amount),
                  flow: checkinPhotoWait.flow === 'checkout' ? 'checkout' : 'checkin',
                  userId: photoUserId,
                  chatId,
                  imageMessageId: photoMessageId,
                  ...photoUrls,
                  ts: Date.now()
                },
                CHECKIN_CASH_TTL_SECONDS
              );
              await replyOrPushMessages(
                env,
                replyToken,
                chatId,
                [buildCheckinCashConfirmMessage(photoRoomId, Number(checkinPhotoWait.amount), cashNonce, checkinPhotoWait.flow)],
                'checkin_cash_confirm_prompt_failed'
              );
              continue;
            }

            const calcCheckout = checkinPhotoWait.flow === 'checkout';
            const calcOk = await (calcCheckout ? notifyN8nCheckoutSettle : notifyN8nCheckinFlow)(env, {
              source: 'line_message',
              intent: calcCheckout ? 'checkout_calc_photo' : 'checkin_calc_photo',
              roomId: photoRoomId,
              imageMessageId: photoMessageId,
              ...photoUrls,
              actorLineUserId: photoUserId,
              outcome: checkinPhotoWait.outcome || '',
              actorName: await checkinStaffName(env, ev),
              chatId,
              receivedAt: new Date().toISOString()
            });
            if (calcOk && calcCheckout && checkinPhotoWait.outcome === 'charge') {
              await replyOrPushMessages(
                env,
                replyToken,
                chatId,
                [buildCheckoutPayMethodMessage(photoRoomId)],
                'checkout_pay_method_prompt_failed'
              );
              continue;
            }
            if (calcOk && calcCheckout && checkinPhotoWait.outcome === 'refund') {
              await replyOrPushText(
                env,
                replyToken,
                chatId,
                `✅ ได้ใบคำนวณห้อง ${photoRoomId} แล้ว\nยอดคืนเงินผู้เช่า ทำตามขั้นตอนคืนประกันเดิมค่ะ`,
                'checkout_refund_calc_ack_failed'
              );
              continue;
            }
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              calcOk
                ? `✅ แนบใบคำนวณ${calcCheckout ? 'เช็คเอาท์' : ''}ห้อง ${photoRoomId} แล้วค่ะ`
                : `ระบบไม่ตอบสนอง ยังไม่ได้แนบใบคำนวณห้อง ${photoRoomId} กด 📷 ส่งใบคำนวณ ใหม่อีกครั้งค่ะ`,
              'checkin_calc_photo_ack_failed'
            );
            continue;
          }

          const sourceType = String(ev?.source?.type || '');
          const groupId = String(ev?.source?.groupId || '');
          const managerUserId = String(ev?.source?.userId || '');
          const checkinKeycardStateUserKey = (sourceType === 'group' && groupId && managerUserId)
            ? getCheckinKeycardWaitingPhotoKey(groupId, managerUserId)
            : '';
          const checkinKeycardStateGroupKey = (sourceType === 'group' && groupId)
            ? getCheckinKeycardWaitingPhotoGroupKey(groupId)
            : '';
          const checkinKeycardStateUserOnlyKey = managerUserId
            ? getCheckinKeycardWaitingPhotoUserKey(managerUserId)
            : '';
          const checkinKeycardStateResult = sourceType === 'group'
            ? await getCheckinKeycardWaitingPhotoState(
              env,
              checkinKeycardStateUserKey,
              checkinKeycardStateGroupKey,
              checkinKeycardStateUserOnlyKey,
              groupId,
              managerUserId
            )
            : {
              stateFromUser: null,
              stateFromGroup: null,
              stateFromUserOnly: null,
              stateFromMemory: null,
              state: null
            };
          const checkinKeycardStateFromUser = checkinKeycardStateResult.stateFromUser;
          const checkinKeycardStateFromGroup = checkinKeycardStateResult.stateFromGroup;
          const checkinKeycardState = checkinKeycardStateResult.state || null;
          const checkinKeycardActive = !!(
            checkinKeycardState &&
            checkinKeycardState.mode === 'WAITING_CHECKIN_KEYCARD_PHOTO' &&
            checkinKeycardState.ts &&
            (Date.now() - checkinKeycardState.ts < CHECKIN_KEYCARD_PHOTO_TTL_MS)
          );
          console.log('checkin_keycard_image_state', {
            sourceType,
            groupId,
            managerUserId,
            userKey: checkinKeycardStateUserKey,
            groupKey: checkinKeycardStateGroupKey,
            userOnlyKey: checkinKeycardStateUserOnlyKey,
            hasUserState: !!checkinKeycardStateFromUser,
            hasGroupState: !!checkinKeycardStateFromGroup,
            hasUserOnlyState: !!checkinKeycardStateResult.stateFromUserOnly,
            hasMemoryState: !!checkinKeycardStateResult.stateFromMemory,
            active: checkinKeycardActive,
            retryDelayMs: checkinKeycardStateResult.retryDelayMs || 0,
            stateRoomId: checkinKeycardState?.roomId || '',
            stateFlowId: checkinKeycardState?.flowId || ''
          });
          if (checkinKeycardActive) {
            const flowId = String(checkinKeycardState.flowId || '').trim();
            const roomIdFromState = String(checkinKeycardState.roomId || '').trim();
            const roomIdFromFlow = extractRoomId(flowId);
            const finalRoomId = roomIdFromState || roomIdFromFlow || '';
            const keycardPayload = {
              source: 'line_message',
              intent: 'checkin_keycard_photo',
              channel: 'checkin',
              event: ev,
              flowId,
              roomId: finalRoomId,
              room: finalRoomId,
              roomCode: finalRoomId,
              managerUserId,
              groupId,
              chatId,
              imageMessageId: ev?.message?.id || null,
              receivedAt: new Date().toISOString()
            };

            ctx.waitUntil(
              (async () => {
                await replyOrPushText(
                  env,
                  replyToken,
                  chatId,
                  'รับไฟล์แล้ว กำลังตรวจสอบ…',
                  'checkin_keycard_received_ack_failed'
                );

                await handleCheckinKeycardPhotoForward(env, {
                  state: checkinKeycardState,
                  payload: keycardPayload,
                  chatId,
                  groupId,
                  managerUserId,
                  userKey: checkinKeycardStateUserKey,
                  groupKey: checkinKeycardStateGroupKey,
                  userOnlyKey: checkinKeycardStateUserOnlyKey
                });
              })().catch((err) => {
                console.error('checkin keycard photo forward failed', err);
                return notifyCheckinKeycardPhotoStatus(env, chatId, {
                  ok: false,
                  roomId: finalRoomId,
                  reason: 'worker_exception',
                  detail: String(err?.message || err)
                });
              })
            );

            continue;
          }

          if (checkinKeycardState && !checkinKeycardActive) {
            const ageMs = checkinKeycardState.ts ? Date.now() - checkinKeycardState.ts : 0;
            const reason = checkinKeycardState.mode !== 'WAITING_CHECKIN_KEYCARD_PHOTO'
              ? `wrong_state_mode:${checkinKeycardState.mode || 'missing'}`
              : (ageMs >= CHECKIN_KEYCARD_PHOTO_TTL_MS ? 'waiting_state_expired' : 'waiting_state_invalid');
            ctx.waitUntil(
              notifyCheckinKeycardPhotoStatus(env, chatId, {
                ok: false,
                roomId: checkinKeycardState.roomId || extractRoomId(checkinKeycardState.flowId || ''),
                reason,
                detail: `ageMs=${ageMs}; userKey=${checkinKeycardStateUserKey || '-'}; groupKey=${checkinKeycardStateGroupKey || '-'}; userOnlyKey=${checkinKeycardStateUserOnlyKey || '-'}`
              }).catch(console.error)
            );
            continue;
          }

          const payRentKey = stateKey + ':payrent_flow';
          let payRentFlow = await kvGet(env, payRentKey);
          if (!payRentFlow && ev?.source?.type === 'user') {
            const recovered = await payRentCommandInWindow(env, imageUserId, PAY_RENT_WINDOW_MS).catch(() => null);
            if (recovered) {
              payRentFlow = { ts: recovered.ts, chatId, userId: imageUserId };
              console.log('payrent_flow_recovered_from_log', { userId: imageUserId, cmdTs: recovered.ts });
            }
          }

          if (payRentFlow?.ts && Date.now() - payRentFlow.ts < PAY_RENT_WINDOW_MS) {
            const rentUrl = getN8nPayRentUrl(env);
            if (!rentUrl) {
              console.warn('payrent image: missing N8N_PAYRENT_URL');
              continue;
            }
            const ownerKey = buildActiveFlowOwnerKey(imageUserId, ev);
            const claim = await callActiveFlowOwner(env, ownerKey, 'claimPayRentSlip', { commandTs: payRentFlow.ts });
            if (claim?.claimed || claim === null) {
              await kvDel(env, payRentKey);
              tagEventLog('image:pay_rent');
              ctx.waitUntil(forwardToSpecificGas(env, rentUrl, {
                events: [ev],
                roomId: payRentFlow.roomId || payRentFlow.room || payRentFlow.roomHint || 'UNKNOWN',
                userId: imageUserId,
                chatId
              }));
              continue;
            }
          }

          // No legacy handler claimed the image. A canonical command in a
          // different phase must block generic OCR; it must never leak a slip
          // or ID card to AUTO_IMG or Reservation GAS.
          if (canonicalActiveFlow) {
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'รูปนี้ไม่ตรงกับขั้นตอนล่าสุด กรุณาทำตามข้อความล่าสุดในแชตค่ะ',
              'active_flow_unexpected_image_reply_failed'
            );
            continue;
          }

          // A late slip or ID card used to land here and disappear into generic
          // OCR while the booking row sat unfinished forever. If this customer
          // still owes a document, hand back the matching button instead.
          if (String(ev?.source?.type || '').trim() === 'user' && imageUserId) {
            const pendingDoc = await getPendingDocReservation(env, imageUserId);
            if (pendingDoc?.code) {
              const messages = [
                {
                  type: 'text',
                  text: pendingDoc.kind === 'slip'
                    ? 'หน้าต่างส่งสลิปปิดไปแล้วค่ะ กดปุ่มด้านล่างก่อน แล้วส่งรูปอีกครั้งนะคะ'
                    : 'หน้าต่างส่งบัตรประชาชนปิดไปแล้วค่ะ กดปุ่มด้านล่างก่อน แล้วส่งรูปอีกครั้งนะคะ'
                },
                buildSendDocPromptFlex(pendingDoc.code, pendingDoc.kind)
              ];
              if (replyToken) {
                await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages).catch(console.error);
              } else if (chatId) {
                ctx.waitUntil(linePush(env.LINE_ACCESS_TOKEN, chatId, messages).catch(console.error));
              }
              continue;
            }
          }

          const autoImgUrl = getAutoImgGas(env);
          if (autoImgUrl) {
            tagEventLog('image:auto_img_gas');
            await replyOrPushText(
              env,
              replyToken,
              chatId,
              'รับไฟล์แล้ว กำลังตรวจสอบ…',
              'generic_image_ack_failed'
            );
            ctx.waitUntil(forwardToSpecificGas(env, autoImgUrl, { events: [ev] }));
            continue;
          }

          tagEventLog('image:unclaimed');
          await replyOrPushText(
            env,
            replyToken,
            chatId,
            'ตอนนี้ยังไม่ได้อยู่ในขั้นตอนรับรูป หากเป็นการจองกรุณาพิมพ์รหัส เช่น #MM123 ก่อนค่ะ',
            'unclaimed_image_prompt_failed'
          );
          continue;

        }

      }
      }
      } finally {
        flushEventLog(env, ctx, eventLog);
      }
      });
    }

    return new Response('OK', { status: 200 });
  }
};

export default worker;

/* =======================================================
 * 5) Maps & Predicates
 * ===================================================== */
const ROOM_LABEL_MAP = {
  'ขนาด/เลย์เอาต์': 'ROOM_SIZE', 'เฟอร์นิเจอร์': 'ROOM_FURNITURE', 'เครื่องใช้ไฟฟ้า': 'ROOM_APPLIANCE',
  'ค่าเช่า': 'ROOM_RENT', 'ค่าน้ำ-ไฟ/เน็ต': 'ROOM_UTIL', 'เงินประกัน/สัญญา': 'ROOM_DEPOSIT',
  'ที่จอดรถ': 'ROOM_PARKING', 'เข้าอยู่เร็วสุด': 'ROOM_EARLIEST'
};
const FIX_LABEL_MAP = {
  'น้ำ/ท่อรั่ว': 'FIX_WATER', 'ไฟ/ปลั๊ก/เบรกเกอร์': 'FIX_ELECTRIC', 'แอร์ไม่เย็น/น้ำหยด': 'FIX_AC',
  'ห้องน้ำ/สุขภัณฑ์': 'FIX_BATH', 'ประตู/กุญแจ': 'FIX_DOOR', 'เฟอร์นิเจอร์/อุปกรณ์': 'FIX_FURN',
  'กลิ่น/เสียงรบกวน': 'FIX_SMELL', 'อื่น ๆ': 'FIX_OTHER'
};
function isRoomAct(a) { return typeof a === 'string' && a.startsWith('ROOM_'); }
function isFixAct(a) { return typeof a === 'string' && a.startsWith('FIX_'); }
function isResAct(a) { return typeof a === 'string' && a.startsWith('RES_'); }
function normalizePenaltyReason(reason) {
  const text = (reason || '').trim();
  if (!text) return text;

  const compact = text
    .toLowerCase()
    .replace(/[^a-z0-9ก-๙]/g, '')
    .replace(/เเ/g, 'แ');

  const hasKeyWord =
    compact.includes('กุญแจ') ||
    compact.includes('คีย์การ์ด') ||
    compact.includes('keycard') ||
    compact.includes('key');
  const hasForgotOrLostWord =
    compact.includes('ลืม') ||
    compact.includes('หาย') ||
    compact.includes('ทำหาย');

  // Keep normal reason text for forgot/lost-key intents (e.g. "ลืมกุญแจ").
  if (hasKeyWord && hasForgotOrLostWord) return text;

  const rentKeyPatterns = [
    'เช่ากุญแจ',
    'เช่าชุดกุญแจ',
    'เช่าคีย์การ์ด',
    'ค่าเช่ากุญแจ',
    'ค่าเช่าชุดกุญแจ',
    'ค่าเช่าคีย์การ์ด',
    'rentkey',
    'rentkeycard',
    'rentkeyset',
    'keyrent'
  ];
  const isRentKeyReason = rentKeyPatterns.some((pattern) => compact.includes(pattern));
  const cleaningPaymentPatterns = [
    'ค่าทำความสะอาด',
    'จ่ายค่าทำความสะอาด',
    'ชำระค่าทำความสะอาด',
    'cleaningpayment',
    'cleaningfee'
  ];
  const isCleaningPaymentReason = cleaningPaymentPatterns.some((pattern) => compact.includes(pattern));

  if (isRentKeyReason) return 'KEY_RENT';
  if (isCleaningPaymentReason) return 'CLEANING_PAYMENT';
  return text;
}

function normalizePenaltyFlowReason(reason) {
  return normalizePenaltyReason(reason);
}

function paymentReasonLabel(reason) {
  const normalized = normalizePenaltyReason(reason || '');
  const labels = {
    KEY_RENT: 'ค่าเช่ากุญแจ/คีย์การ์ดเพิ่ม',
    KEY_FORGOT: 'ค่าลืม/ทำกุญแจหาย',
    CLEANING_PAYMENT: 'ค่าทำความสะอาด',
    CAR: 'ค่าเช่าที่จอดรถ',
    CHECKOUT: 'ค่าเช็คเอาท์',
    CHECKOUT2: 'ค่าเช็คเอาท์สอง',
    OTHERS: 'ค่าปรับ/ค่าอื่นๆ'
  };
  return labels[normalized] || String(reason || '').trim() || 'รายการนี้';
}

function penaltyFlowPaymentLabel(flow) {
  const type = String(flow?.type || '').trim();
  if (type === 'penalty') return 'ค่าปรับ';
  return paymentReasonLabel(flow?.reason || flow?.categories || 'ค่าอื่นๆ');
}

function normalizePenaltySlipType(type) {
  const normalized = String(type || '').trim();
  return normalized === 'penalty' ? 'OTHERS' : (normalized || 'penalty');
}

function normalizePenaltySlipReason(type, reason) {
  if (String(type || '').trim() === 'penalty') return 'OTHERS';
  return normalizePenaltyFlowReason(reason);
}
/* =========================================
 * 6) Message builders
 * ========================================= */
function roomDetailByKey(key) {
  const map = {
    ROOM_SIZE: `[ขนาด/เลย์เอาต์]
• Standard: ~22 ตร.ม. ระเบียง
• Corner Plus: ~23 ตร.ม. หน้าต่างมุม + ระเบียง
• Starter: ~22 ตร.ม. ระเบียง`,
    ROOM_FURNITURE: `[เฟอร์นิเจอร์]
🛏️เตียง 5 ฟุต + ที่นอน
🚪ตู้เสื้อผ้า
🪑โต๊ะทำงาน + เก้าอี้
🪟ผ้าม่าน

ห้องไม่มีเฟอร์ (Starter) เป็นห้องเปล่า
มีแค่แอร์กับเครื่องทำน้ำอุ่น ไม่มีเตียง ไม่มีตู้`,
    ROOM_APPLIANCE: `[เครื่องใช้ไฟฟ้า]
❄️แอร์, เครื่องทำน้ำอุ่น
ตู้เย็น 250 บาท/เดือน`,
    ROOM_RENT: `[ค่าเช่า]
• Standard (เฟอร์ครบ): 4,000 บ./ด.
• Corner Plus (เฟอร์ครบ): 4,500 บ./ด.
• Starter (ไม่มีเฟอร์): 3,800 บ./ด.`,
    ROOM_UTIL: `[ค่าน้ำ-ไฟ/เน็ต]
น้ำ 18 | ไฟ 8 
💧น้ำขั้นต่ำ 50 บาท
🛜เน็ต: ฟรี`,
    ROOM_RENT_IMG: `[เรทราคา + ภาพ]`,   // 👈 new entry
    ROOM_DEPOSIT: `[เงินประกัน/สัญญา]
สัญญาเช่า 1 ปี`,
    ROOM_PARKING: `[ที่จอดรถ]
🚗ลูกหอ 800 บาท/เดือน (เช่าต่อเนื่องเกิน 3 เดือน)
หากเช่าไม่ต่อเนื่อง คิดค่าบริการ 200 บาท/ครั้ง
🚗บุคคลภายนอก 1,000 บาท/เดือน
🏍️มอเตอร์ไซค์: ลูกหอฟรี บุคคลภายนอก 300 บาท/เดือน`,
    ROOM_EARLIEST: `[เข้าอยู่เร็วสุด]
    ชำระครบเต็มจำนวนแล้วสามารถเข้าอยู่ได้
    และต้องเข้าอยู่ภายใน 7 วันจากวันที่ระบุว่าว่างในเว็บไซต์จองห้อง

(เช็กห้องว่างได้ที่ “วิธีจอง”)`
  };
  return map[key] || 'เลือกรายละเอียดหัวข้อจาก Quick Reply ได้ค่ะ';
}

// Phrasings below come from LINE_CHAT_LOGS (Apr–Oct 2026).
const ROOM_DETAIL_WORD_RE = /(รายละเอียด|ข้อมูล(?:ห้อง|หอ|ที่พัก)|room\s*details?|more\s*info|information)/i;
const ROOM_DETAIL_ASK_RE = /(ขอ|ทราบ|ถาม|อยาก|ดู|ห้อง|หอ|ที่พัก|room|dorm|would\s*like|know)/i;
// "สอบถามห้องพักค่ะ", "ขออนุญาตสอบถามห้องค่ะ", "สนใจห้องมาตรฐานค่ะ",
// "สนใจหอพักรายเดือนครับ". A bare "สนใจค่ะ" answers whatever was offered last.
const ROOM_DETAIL_OPENER_RE = /(สอบถาม(?:เรื่อง)?(?:ห้อง|หอ|ที่พัก)|สนใจ(?:ห้อง|หอ|ที่พัก|เช่า|พัก))/;
const ROOM_DETAIL_OPENER_MAX_LENGTH = 60;
// Tenants and finished conversations: "ช่วยแจ้งรายละเอียดการแจ้งออก",
// "กรอกข้อมูลเรียบร้อยแล้ว", "ขอบคุณสำหรับรายละเอียด", "ขอรายละเอียดที่อยู่".
const ROOM_DETAIL_EXCLUDE_RE = /(แจ้งออก|ย้ายออก|การตรวจ|ตรวจสอบ|ที่อยู่|บิล|ขอบคุณ(?:มาก)?สำหรับ|กรอก|ฝาก|ลงชื่อ|แจ้งรายละเอียด|ประวัติ|รหัส|ซ่อม|(?<!ค่า)จอง|ที่จอด|จอดรถ|ตู้เย็น|การ์ด|กุญแจ)/;

function isRoomDetailAsk(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact || ROOM_DETAIL_EXCLUDE_RE.test(compact)) return false;
  if (ROOM_DETAIL_WORD_RE.test(text) || ROOM_DETAIL_WORD_RE.test(compact)) {
    return ROOM_DETAIL_ASK_RE.test(text) || compact.length <= 15;
  }
  return compact.length <= ROOM_DETAIL_OPENER_MAX_LENGTH && ROOM_DETAIL_OPENER_RE.test(compact);
}

const ROOM_DETAIL_ALL_KEYS = [
  'ROOM_RENT', 'ROOM_UTIL', 'ROOM_SIZE', 'ROOM_FURNITURE',
  'ROOM_APPLIANCE', 'ROOM_DEPOSIT', 'ROOM_PARKING', 'ROOM_EARLIEST'
];

function buildRoomDetailAllText() {
  return ROOM_DETAIL_ALL_KEYS
    .map((key) => roomDetailByKey(key).split('\n').map((line) => line.trim()).join('\n'))
    .join('\n\n');
}

function fixDetailByKey(key) {
  const map = {
    FIX_WATER: '[น้ำ/ท่อรั่ว]\nปิดวาล์วน้ำชั่วคราว (ถ้าเข้าถึงได้) และถ่ายรูปจุดรั่ว แจ้งเลขห้อง+เวลาสะดวก ทีมช่างจะนัดเข้าซ่อมครับ/ค่ะ',
    FIX_ELECTRIC: '[ไฟฟ้า/ระบบไฟ]\nปลั๊กหรือไฟดับ? แจ้งเลขห้องพร้อมอธิบายอาการครับ/ค่ะ',
    FIX_OTHER: '[อื่น ๆ]\nเพิ่มเติมรายละเอียดให้เรา เพื่อจัดการได้เร็วขึ้น'
  };
  return map[key] || 'เลือกหัวข้อจาก Quick Reply ได้เลยครับ/ค่ะ';
}

function resDetailByKey(key) {
  if (key === 'RES_COMMUTE_AIRPORT') {
    const airportText = [
      '✈️ วิธีเดินทางไปสนามบินสุวรรณภูมิ (ไม่มีรถส่วนตัว)',
      '',
      'ขั้นตอนที่ 1: หอพัก ➜ แยกสุขสมาน',
      '• เดินออกไปที่ป้ายรถเมล์ ถนนฉลองกรุง',
      '• ขึ้นรถสองแถวสีแดง (ตลาดหัวตะเข้/ลาดกระบัง) หรือรถเมล์เล็กสาย 1013',
      '• บอกลงที่ “แยกสุขสมาน”',
      '• เวลาให้บริการ ~06:00–21:40 น. ความถี่ 10–25 นาที',
      '',
      'ขั้นตอนที่ 2: แยกสุขสมาน ➜ สนามบิน',
      'ตัวเลือก A (แนะนำ): รถตู้/มินิบัส 549 — เข้าถึงอาคารผู้โดยสารโดยตรง (~12–15 บาท)',
      'ตัวเลือก B: รถเมล์ S4 (549) — ลงศูนย์ขนส่งสาธารณะ ต่อ Shuttle Bus ฟรี',
      'ตัวเลือก C: รถเวียนสาย C (ฟรี) — ลงศูนย์ขนส่งสาธารณะ ต่อ Shuttle Bus ฟรี',
      '',
      '✨ สรุป: สองแถวแดง ➜ รถตู้/มินิบัส 549 คือวิธีที่รวดเร็วและสะดวกที่สุด'
    ].join('\n');
    return [{ type: 'text', text: airportText }];
  }

  if (key === 'RES_COMMUTE_KMITL') {
    const kmitlText = [
      '🏫 วิธีเดินทางไป KMITL (≈5.6 กม.)',
      '',
      '• มอเตอร์ไซค์รับจ้าง ~15 นาที (ประมาณ 60 บาท, ขึ้นคิวหน้าหอหรือปากซอย)',
      '• รถสองแถวสีแดงเส้นลาดกระบัง — ลงหน้ามหาวิทยาลัย',
      '• รถเมล์สาย 552 (ปรับอากาศ) ขึ้นริมถนนฉลองกรุง',
      '',
      'Tip: ช่วงเร่งด่วนควรเผื่อเวลาเล็กน้อยก่อนเข้าเรียน',
      '',
      `🔗 คู่มือการเดินทางเพิ่มเติม: ${KMITL_TRAVEL_GUIDE_URL}`
    ].join('\n');
    return [{ type: 'text', text: kmitlText }];
  }

  if (key === 'RES_CONTACT_BIKE') {
    const motoText = [
      '🛵 เบอร์พี่วินมอเตอร์ไซค์ (หน้าปากซอย) สะดวก รวดเร็ว โทรเรียกเข้ามารับที่ตึกได้เลยครับ',
      '💸 ไป KMITL โดยทั่วไปประมาณ 60 บาท',
      '',
      '📞 รายชื่อพี่วินประจำจุด',
      'เบอร์ 18 : 086-113-2734',
      'เบอร์ 1 : 061-608-2523',
      'เบอร์ 24 : 094-419-8652',
      'เบอร์ 38 : 098-636-7991',
      'เบอร์ 3 : 063-520-6658',
      'เบอร์ 10 : 083-908-1127',
      'เบอร์ 34 : 080-063-9128',
      '',
      '💡 ข้อแนะนำ:',
      'แจ้งว่า "มารับที่ Mama Mansion"',
      'สอบถามราคาก่อนใช้บริการนะครับ',
      'กลางคืนดึก ๆ อาจจะมีรถน้อยกว่าปกตินะครับ',
      '🏠 ด้วยความห่วงใยจาก Mama Mansion'
    ].join('\n');
    return [{ type: 'text', text: motoText }];
  }

  return null;
}

/* =========================================
 * 7) LINE helpers (missing utilities)
 * ========================================= */
async function lineReply(channelToken, replyToken, messages) {
  if (!channelToken || !replyToken) {
    throw new Error('lineReply: missing token or replyToken');
  }

  const res = await fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${channelToken}`,
    },
    body: JSON.stringify({ replyToken, messages })
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`LINE reply failed ${res.status} ${res.statusText}: ${body}`);
  }
  logOutboundMessages('reply', null, messages, await sentMessagesOf(res));
}

function createReplyToLine(env) {
  return async function replyToLine(replyToken, messages) {
    if (!replyToken) return;
    if (!env.LINE_ACCESS_TOKEN) {
      throw new Error('replyToLine: missing LINE_ACCESS_TOKEN');
    }
    return lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages);
  };
}

function errorReplyOrPush(env, replyToken, chatId, text) {
  if (chatId) {
    return linePushText(env.LINE_ACCESS_TOKEN, chatId, text).catch(console.error);
  }
  if (replyToken) {
    return lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text }]).catch(console.error);
  }
  return Promise.resolve();
}

async function notifyN8nRenewalPostback(env, payload) {
  const action = String(payload?.action || '').trim().toUpperCase();
  const url = getRenewalPostbackWebhookUrl(env, action);
  if (!url) {
    console.warn('notifyN8nRenewalPostback: missing webhook URL', { action });
    return false;
  }

  try {
    const headers = { 'Content-Type': 'application/json' };
    const secret = String(env.WORKER_SECRET || env.MM_WORKER_SECRET || '').trim();
    if (secret) {
      headers['x-worker-secret'] = secret;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nRenewalPostback non-200', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nRenewalPostback error', err);
    return false;
  }
}

function getReturnKeyDecisionWebhookUrl(env) {
  return env.N8N_RETURN_KEY_DECISION_WEBHOOK_URL || DEFAULT_N8N_RETURN_KEY_DECISION_WEBHOOK_URL;
}

function isReturnKeyDecisionAction(action) {
  const a = String(action || '').trim().toLowerCase();
  if (!a) return false;
  if (!(a.includes('decision') || a.includes('desicion') || a.includes('approve') || a.includes('reject'))) {
    return false;
  }
  if (a.includes('return_key') || a.includes('returnkey') || a.includes('key_return')) {
    return true;
  }
  return false;
}

function normalizeReturnKeyDecision(data) {
  const rawDecision = String(
    data?.decision || data?.status || data?.result || data?.choice || data?.answer || data?.ans || ''
  ).trim();
  const rawItem = String(
    data?.item || data?.option || data?.selection || data?.selectedItem || data?.assetType || ''
  ).trim();
  const merged = `${rawDecision}|${rawItem}`.toLowerCase().replace(/\s+/g, '');

  if (/all|both|ทั้งหมด|คืนทั้งหมด/.test(merged)) return 'all';
  if (/keycard_only|keycardonly|คีย์การ์ด/.test(merged)) return 'keycard_only';
  if (/key_only|keyonly|กุญแจ/.test(merged)) return 'key_only';

  return rawDecision || rawItem || '';
}

function hasReturnKeyDecisionHints(data, rawPostback = '') {
  const pick = (...keys) => {
    for (const key of keys) {
      const val = String(data?.[key] || '').trim();
      if (val) return val;
    }
    return '';
  };

  const action = String(
    pick('act', 'action', 'type', 'eventType', 'postbackType', 'intent', 'scope')
  ).toLowerCase();
  const decision = String(
    pick('decision', 'status', 'result', 'choice', 'answer', 'ans')
  ).toLowerCase();
  const marker = String(
    pick('flow', 'module', 'topic', 'channel', 'context', 'feature', 'kind')
  ).toLowerCase();
  const raw = String(rawPostback || '').toLowerCase();
  const flat = `${action}|${decision}|${marker}|${raw}`;

  const hasDecisionWord =
    /(approve|approved|reject|rejected|decision|desicion|yes|no|y|n|ok|deny|decline|accept|pass|fail|key_only|keycard_only|all|both|อนุมัติ|ปฏิเสธ|คืนทั้งหมด)/i.test(flat);
  const hasReturnKeyWord =
    /(return[_\s-]*key|key[_\s-]*return|คืนกุญแจ|คืนคีย์การ์ด|กุญแจ|rented[_\s-]*key|rent[_\s-]*key)/i.test(flat);

  return hasDecisionWord && hasReturnKeyWord;
}

async function notifyN8nReturnKeyDecision(env, payload) {
  const url = getReturnKeyDecisionWebhookUrl(env);
  if (!url) {
    console.warn('notifyN8nReturnKeyDecision: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = String(env.WORKER_SECRET || env.MM_WORKER_SECRET || '').trim();
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nReturnKeyDecision non-200', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nReturnKeyDecision error', err);
    return false;
  }
}

async function verifySig(bodyText, signature, channelSecret) {
  if (!channelSecret || !signature) return false;

  const encoder = new TextEncoder();
  const keyData = encoder.encode(channelSecret);
  const bodyData = encoder.encode(bodyText || '');

  const key = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );

  let sigBytes;
  try {
    const binary = atob(signature);
    sigBytes = Uint8Array.from(binary, c => c.charCodeAt(0));
  } catch (_) {
    return false;
  }

  const signatureBuffer = await crypto.subtle.sign('HMAC', key, bodyData);
  const expected = new Uint8Array(signatureBuffer);

  if (expected.length !== sigBytes.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected[i] ^ sigBytes[i];
  }

  return diff === 0;
}

function parseKv(data) {
  const out = {};
  if (!data) return out;

  const parts = String(data).split('&');
  for (const part of parts) {
    if (!part) continue;
    const [rawKey, rawVal = ''] = part.split('=');
    const key = decodeURIComponent(rawKey || '').trim();
    const val = decodeURIComponent(rawVal || '').trim();
    if (!key) continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      const prev = out[key];
      out[key] = Array.isArray(prev) ? prev.concat(val) : [prev, val];
    } else {
      out[key] = val;
    }
  }
  return out;
}

function parseQueryString(qs = '') {
  const raw = String(qs || '').trim();
  if (!raw) return {};
  const parsed = parseKv(raw.startsWith('?') ? raw.slice(1) : raw);
  const out = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!key) continue;
    out[key] = Array.isArray(value) ? String(value[value.length - 1] || '') : String(value ?? '');
  }
  return out;
}

function parsePostbackData(raw) {
  const input = (raw || '').trim();
  if (!input) return {};

  if (input.startsWith('{')) {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (!key) continue;
          out[key] = String(value ?? '');
        }
        if (Object.keys(out).length > 0) {
          return out;
        }
      }
    } catch (err) {
      console.warn('parsePostbackData JSON parse failed', err);
    }
  }

  const pipeIndex = input.indexOf('|');
  if (pipeIndex > 0 && pipeIndex < input.length - 1) {
    const eventType = input.slice(0, pipeIndex).trim();
    const rhsRaw = input.slice(pipeIndex + 1).trim();
    const rhs = rhsRaw.startsWith('?') ? rhsRaw.slice(1) : rhsRaw;

    if (eventType && rhs) {
      try {
        const parsed = parseKv(rhs);
        const out = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (!key) continue;
          if (Array.isArray(value)) {
            out[key] = String(value[value.length - 1] || '');
          } else {
            out[key] = String(value ?? '');
          }
        }
        out.eventType = eventType;
        out.postbackType = eventType;
        if ((eventType === 'renewal_reply' || eventType === 'renewal_followup' || eventType === 'renewal_admin') && !out.action && out.ans) {
          out.action = String(out.ans);
        }
        if ((eventType === 'renewal_reply' || eventType === 'renewal_followup' || eventType === 'renewal_admin') && !out.td && out.trig) {
          out.td = String(out.trig);
        }
        if (Object.keys(out).length > 0) {
          return out;
        }
      } catch (err) {
        console.warn('parsePostbackData pipe format parse failed', err);
      }
    }
  }

  const qs = input.startsWith('?') ? input.slice(1) : input;
  try {
    const parsed = parseKv(qs);
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (!key) continue;
      if (Array.isArray(value)) {
        out[key] = String(value[value.length - 1] || '');
      } else {
        out[key] = String(value ?? '');
      }
    }
    if (Object.keys(out).length > 0) {
      return out;
    }
  } catch (err) {
    console.warn('parsePostbackData parseKv failed', err);
  }

  try {
    const params = new URLSearchParams(qs);
    const out = {};
    for (const [key, value] of params.entries()) {
      if (!key) continue;
      out[key] = String(value ?? '');
    }
    if (Object.keys(out).length > 0) {
      return out;
    }
  } catch (err) {
    console.warn('parsePostbackData URLSearchParams failed', err);
  }

  return {};
}

function getBillManualPaymentStateKey(lineUserId) {
  const userId = String(lineUserId || '').trim();
  return userId ? `${BILL_MANUAL_PAYMENT_KEY_PREFIX}${userId}` : '';
}

function isBillManualPayClick(parsed) {
  return String(parsed?.action || '').trim() === BILL_MANUAL_PAY_CLICK_ACTION;
}

function buildBillManualPaymentState(event, parsed, postbackData, nowMs = Date.now()) {
  const source = event?.source || {};
  const lineUserId = String(source?.userId || '').trim();
  const clickedAt = new Date(nowMs).toISOString();
  return {
    source: 'LINE_WORKER',
    stateType: 'bill_manual_payment',
    action: BILL_MANUAL_PAY_CLICK_ACTION,
    lineUserId,
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    replyToken: String(event?.replyToken || ''),
    postbackData: String(postbackData || ''),
    billId: String(parsed?.billId || ''),
    room: String(parsed?.room || parsed?.roomId || ''),
    timestamp: event?.timestamp || nowMs,
    clickedAt,
    expiresAt: new Date(nowMs + BILL_MANUAL_PAYMENT_TTL_SECONDS * 1000).toISOString(),
    webhookEventId: String(event?.webhookEventId || '')
  };
}

function buildBillManualSlipPayload(event, state, receivedAt = new Date().toISOString()) {
  const source = event?.source || {};
  const message = event?.message || {};
  return {
    source: 'LINE_WORKER',
    eventType: 'image',
    action: 'BILL_SLIP_RECEIVED',
    lineUserId: String(source?.userId || ''),
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    replyToken: String(event?.replyToken || ''),
    imageMessageId: String(message?.id || ''),
    timestamp: event?.timestamp || Date.now(),
    receivedAt,
    billId: String(state?.billId || ''),
    room: String(state?.room || ''),
    clickedAt: String(state?.clickedAt || ''),
    expiresAt: String(state?.expiresAt || ''),
    postbackData: String(state?.postbackData || ''),
    event,
    state
  };
}

async function getActiveBillManualPaymentState(env, lineUserId) {
  const key = getBillManualPaymentStateKey(lineUserId);
  if (!key) return null;

  const state = await kvGet(env, key);
  if (!state) return null;

  const expiresAtMs = Date.parse(String(state?.expiresAt || ''));
  if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
    await kvDel(env, key);
    return null;
  }

  return state;
}

function getRenewalDepositStateKey(lineUserId) {
  const userId = String(lineUserId || '').trim();
  return userId ? `${RENEWAL_DEPOSIT_KEY_PREFIX}${userId}` : '';
}

/** RTP-<room>-RI-<room>-<date>; anything else is not a deposit task id. */
function parseRenewalDepositTaskId(value) {
  const taskId = String(value || '').trim();
  const match = taskId.match(/^RTP-([A-Z0-9]+)-(RI-[A-Z0-9]+-\d{4}-\d{2}-\d{2})$/i);
  if (!match) return null;
  return { taskId, roomId: match[1].toUpperCase(), inquiryId: match[2] };
}

function getRenewalDepositAction(parsed) {
  const action = String(parsed?.action || '').trim();
  if (action !== RENEWAL_DEPOSIT_PAY_ACTION && action !== RENEWAL_DEPOSIT_APPROVE_ACTION) return null;
  const task = parseRenewalDepositTaskId(parsed?.task);
  return task ? { action, ...task } : null;
}

function buildRenewalDepositState(event, task, nowMs = Date.now()) {
  return {
    stateType: 'renewal_deposit_payment',
    taskId: task.taskId,
    roomId: task.roomId,
    inquiryId: task.inquiryId,
    lineUserId: String(event?.source?.userId || '').trim(),
    chatId: getChatId(event),
    clickedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + RENEWAL_DEPOSIT_PAYMENT_TTL_SECONDS * 1000).toISOString()
  };
}

function buildRenewalDepositSlipPayload(event, state, receivedAt = new Date().toISOString()) {
  return {
    action: 'SLIP',
    source: 'LINE',
    taskId: String(state?.taskId || ''),
    inquiryId: String(state?.inquiryId || ''),
    roomId: String(state?.roomId || ''),
    lineUserId: String(event?.source?.userId || ''),
    chatId: getChatId(event),
    imageMessageId: String(event?.message?.id || ''),
    receivedAt
  };
}

async function getActiveRenewalDepositState(env, lineUserId) {
  const key = getRenewalDepositStateKey(lineUserId);
  if (!key) return null;
  const state = await kvGet(env, key);
  if (!state) return null;
  const expiresAtMs = Date.parse(String(state?.expiresAt || ''));
  if (Number.isFinite(expiresAtMs) && expiresAtMs <= Date.now()) {
    await kvDel(env, key);
    return null;
  }
  return state;
}

const MAID_DEPOSIT_METHODS = { TRANSFER: 'SLIP', CASH: 'CASH', UNPAID: 'UNPAID' };
/** A shrunk phone photo is ~300 kB; anything far past that is not a slip from the board. */
const MAID_DEPOSIT_MAX_IMAGE_CHARS = 6 * 1024 * 1024;

/**
 * Check what the maid board sent and turn it into a Renewal_Deposit request. The board is
 * open to anyone with the link, the same as its Apps Script API, so this only accepts a
 * well-formed deposit task id and leaves "is it already paid" to n8n.
 */
function buildMaidDepositPayload(body) {
  const task = parseRenewalDepositTaskId(body?.taskId);
  if (!task) return { ok: false, message: 'ไม่ใช่งานค่าประกัน' };
  const method = String(body?.method || '').trim().toUpperCase();
  const action = MAID_DEPOSIT_METHODS[method];
  if (!action) return { ok: false, message: 'เลือกวิธีจ่ายก่อน' };
  const by = String(body?.by || '').trim().slice(0, 60);
  if (!by) return { ok: false, message: 'ใส่ชื่อคนบันทึกก่อน' };
  const note = String(body?.note || '').trim().slice(0, 500);
  if (method === 'UNPAID' && !note) return { ok: false, message: 'ใส่เหตุผลที่ยังไม่จ่าย' };
  const payload = {
    action,
    source: 'MAID_WEB',
    taskId: task.taskId,
    inquiryId: task.inquiryId,
    roomId: task.roomId,
    by,
    note
  };
  if (method === 'TRANSFER') {
    const imageBase64 = String(body?.imageBase64 || '').replace(/^data:[^;]+;base64,/, '');
    if (!imageBase64) return { ok: false, message: 'ถ่ายรูปสลิปก่อน' };
    if (imageBase64.length > MAID_DEPOSIT_MAX_IMAGE_CHARS) return { ok: false, message: 'รูปใหญ่เกินไป ลองถ่ายใหม่' };
    payload.imageBase64 = imageBase64;
    payload.mimeType = 'image/jpeg';
  }
  return { ok: true, payload, method };
}

const ISSUE_PHOTO_PATH = '/maid/issue-photo/';
const ISSUE_PHOTO_KEY = 'issue-photo:';
const ISSUE_PHOTO_MAX_BYTES = 3 * 1024 * 1024;
const ISSUE_PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * POST /maid/issue-photo  body (text/plain, so no preflight): {"type":"image/jpeg","data":"<base64>"}
 * The board shrinks the photo before sending. Answers {ok,id,url}; the board then saves the id on the job.
 */
async function handleIssuePhotoUpload(request, env) {
  const respond = (status, data) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
  let body = {};
  try { body = JSON.parse(await request.text()); } catch (_) { return respond(400, { ok: false, message: 'ข้อมูลผิดรูปแบบ' }); }
  const type = String(body?.type || '').toLowerCase();
  if (!ISSUE_PHOTO_TYPES.includes(type)) return respond(400, { ok: false, message: 'รองรับเฉพาะรูป JPG PNG WEBP' });
  let bytes;
  try {
    const bin = atob(String(body?.data || ''));
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  } catch (_) {
    return respond(400, { ok: false, message: 'อ่านรูปไม่ได้' });
  }
  if (!bytes.length) return respond(400, { ok: false, message: 'ไม่มีรูป' });
  if (bytes.length > ISSUE_PHOTO_MAX_BYTES) return respond(413, { ok: false, message: 'รูปใหญ่เกินไป' });
  const id = crypto.randomUUID().replace(/-/g, '');
  try {
    await env.KV.put(ISSUE_PHOTO_KEY + id, bytes, { metadata: { type, at: new Date().toISOString() } });
  } catch (err) {
    console.error('issue_photo_put_failed', String(err));
    return respond(502, { ok: false, message: 'เก็บรูปไม่สำเร็จ ลองใหม่อีกครั้ง' });
  }
  const origin = new URL(request.url).origin;
  return respond(200, { ok: true, id, url: `${origin}${ISSUE_PHOTO_PATH}${id}` });
}

async function serveIssuePhoto(request, env, url) {
  const id = url.pathname.slice(ISSUE_PHOTO_PATH.length);
  if (!/^[a-f0-9]{32}$/.test(id)) return new Response('Not found', { status: 404 });
  const found = await env.KV.getWithMetadata(ISSUE_PHOTO_KEY + id, 'arrayBuffer');
  if (!found || !found.value) return new Response('Not found', { status: 404 });
  return new Response(request.method === 'HEAD' ? null : found.value, {
    headers: {
      'content-type': found.metadata?.type || 'image/jpeg',
      'cache-control': 'public, max-age=31536000, immutable',
      'access-control-allow-origin': '*',
      'x-robots-tag': 'noindex, nofollow'
    }
  });
}

async function handleMaidDepositPayment(request, env) {
  // Sent as text/plain from the browser so it needs no preflight; answer any origin.
  const respond = (status, data) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
  let body = {};
  try { body = JSON.parse(await request.text()); } catch (_) { return respond(400, { ok: false, message: 'ข้อมูลผิดรูปแบบ' }); }
  const built = buildMaidDepositPayload(body);
  if (!built.ok) return respond(400, built);
  const ok = await notifyN8nRenewalDeposit(env, built.payload);
  if (!ok) return respond(502, { ok: false, message: 'ส่งเข้าระบบไม่สำเร็จ ลองใหม่อีกครั้ง' });
  const messages = {
    TRANSFER: 'ส่งสลิปแล้ว ระบบกำลังตรวจ ผลจะแจ้งในกลุ่มสัญญา',
    CASH: 'บันทึกรับเงินสดแล้ว',
    UNPAID: 'แจ้งผู้จัดการแล้วว่ายังไม่จ่าย'
  };
  return respond(200, { ok: true, message: messages[built.method] });
}

// Maid board move-out form: info / pending / submit. The board is a static page, so the
// n8n webhook secret stays here; the body is passed through and n8n validates it.
const DEFAULT_N8N_MOVEOUT_STAFF_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/moveout-staff';
const MAID_MOVEOUT_ACTIONS = new Set(['info', 'pending', 'submit', 'ready']);

async function handleMaidMoveOut(request, env) {
  // Sent as text/plain from the browser so it needs no preflight; answer any origin.
  const respond = (status, data) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' }
  });
  let body = {};
  try { body = JSON.parse(await request.text()); } catch (_) { return respond(400, { ok: false, message: 'ข้อมูลผิดรูปแบบ' }); }
  if (!MAID_MOVEOUT_ACTIONS.has(String(body?.action || ''))) return respond(400, { ok: false, message: 'ไม่รู้จักคำสั่งนี้' });
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(env.N8N_MOVEOUT_STAFF_URL || DEFAULT_N8N_MOVEOUT_STAFF_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(25000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || typeof data !== 'object') {
      console.error('maid_moveout_failed', res.status);
      return respond(502, { ok: false, message: 'ระบบไม่ตอบ ลองใหม่อีกครั้ง' });
    }
    return respond(200, data);
  } catch (err) {
    console.error('maid_moveout_error', String(err));
    return respond(502, { ok: false, message: 'ระบบไม่ตอบ ลองใหม่อีกครั้ง' });
  }
}

async function notifyN8nRenewalDeposit(env, payload) {
  const url = env.N8N_RENEWAL_DEPOSIT_URL || DEFAULT_N8N_RENEWAL_DEPOSIT_URL;
  const secret = String(env.RENEWAL_DEPOSIT_SECRET || '').trim();
  if (!secret) {
    console.error('notifyN8nRenewalDeposit: RENEWAL_DEPOSIT_SECRET is not set');
    return false;
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-rd-secret': secret },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error('notifyN8nRenewalDeposit: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nRenewalDeposit error', err);
    return false;
  }
}

function buildCleaningBillingPostbackPayload(event, parsed, postbackData, receivedAt = new Date().toISOString()) {
  const source = event?.source || {};
  return {
    source: 'line_postback',
    intent: 'cleaning_billing',
    act: 'Billing',
    billingAction: String(parsed?.act || ''),
    requestId: String(parsed?.requestId || ''),
    roomId: String(parsed?.roomId || ''),
    price: String(parsed?.price || ''),
    tenantLineUserId: String(parsed?.tenantLineUserId || ''),
    cleaningSource: String(parsed?.source || ''),
    lineUserId: String(source?.userId || ''),
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    replyToken: String(event?.replyToken || ''),
    postbackData: String(postbackData || ''),
    webhookEventId: String(event?.webhookEventId || ''),
    receivedAt
  };
}

function buildCleaningBillingAckText(parsed) {
  const roomId = String(parsed?.roomId || '').trim();
  const price = String(parsed?.price || '').trim();
  const details = [
    roomId ? `room ${roomId}` : '',
    price ? `${price} THB` : ''
  ].filter(Boolean).join(', ');
  return details
    ? `Cleaning price selected (${details}). Sending the tenant bill now.`
    : 'Cleaning price selected. Sending the tenant bill now.';
}

function buildCleaningPaymentMethodPostbackPayload(event, parsed, postbackData, receivedAt = new Date().toISOString()) {
  const source = event?.source || {};
  return {
    source: 'line_postback',
    intent: 'cleaning_payment_method',
    act: 'CleaningPaymentMethod',
    paymentAction: String(parsed?.act || ''),
    cleaningId: String(parsed?.cleaningId || ''),
    requestId: String(parsed?.requestId || ''),
    billId: String(parsed?.billId || ''),
    roomId: String(parsed?.roomId || ''),
    price: String(parsed?.price || ''),
    paymentMethod: String(parsed?.paymentMethod || ''),
    lineUserId: String(source?.userId || ''),
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    replyToken: String(event?.replyToken || ''),
    postbackData: String(postbackData || ''),
    webhookEventId: String(event?.webhookEventId || ''),
    receivedAt
  };
}

function buildCleaningPaymentMethodAckText(parsed) {
  const method = String(parsed?.paymentMethod || '').trim();
  const roomId = String(parsed?.roomId || '').trim();
  const price = String(parsed?.price || '').trim();
  const details = [
    method ? `method ${method}` : '',
    roomId ? `room ${roomId}` : '',
    price ? `${price} THB` : ''
  ].filter(Boolean).join(', ');
  return details
    ? `Payment selection completed (${details}). Thank you.`
    : 'Payment selection completed. Thank you.';
}

function buildCleaningCashConfirmPostbackPayload(event, parsed, postbackData, receivedAt = new Date().toISOString()) {
  const source = event?.source || {};
  return {
    source: 'line_postback',
    intent: 'cleaning_cash_confirm',
    act: 'CleaningCashConfirm',
    cashAction: String(parsed?.act || ''),
    cleaningId: String(parsed?.cleaningId || ''),
    requestId: String(parsed?.requestId || ''),
    billId: String(parsed?.billId || ''),
    roomId: String(parsed?.roomId || ''),
    price: String(parsed?.price || ''),
    tenantLineUserId: String(parsed?.tenantLineUserId || ''),
    lineUserId: String(source?.userId || ''),
    chatId: getChatId(event),
    sourceType: String(source?.type || ''),
    replyToken: String(event?.replyToken || ''),
    postbackData: String(postbackData || ''),
    webhookEventId: String(event?.webhookEventId || ''),
    receivedAt
  };
}

function buildCleaningCashConfirmAckText(parsed) {
  const roomId = String(parsed?.roomId || '').trim();
  const price = String(parsed?.price || '').trim();
  const details = [
    roomId ? `room ${roomId}` : '',
    price ? `${price} THB` : ''
  ].filter(Boolean).join(', ');
  return details
    ? `Cash payment confirmed (${details}). Sending confirmation now.`
    : 'Cash payment confirmed. Sending confirmation now.';
}

function normalizeManagerDecision(value) {
  const normalized = String(value || '').trim().toUpperCase();
  if (!normalized) return '';
  if (['APPROVE', 'APPROVED', 'YES', 'Y', 'ALLOW', 'OK'].includes(normalized)) return 'APPROVE';
  if (['REJECT', 'REJECTED', 'NO', 'N', 'DENY', 'DECLINE'].includes(normalized)) return 'REJECT';
  if (['HOLD', 'WAIT', 'PENDING', 'UNDECIDED'].includes(normalized)) return 'HOLD';
  return normalized;
}

function buildMarkPaidForwardPayload(data, ev, receivedAt = new Date().toISOString()) {
  const originalData = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  const reservationId = String(
    originalData.resId ||
    originalData.reservationId ||
    originalData.ReservationID ||
    originalData.reservation_id ||
    originalData.code ||
    ''
  ).trim();
  const row = String(originalData.row || originalData.Row || originalData.rowNumber || '').trim();
  const compatibleData = { ...originalData };

  if (reservationId) {
    compatibleData.resId = compatibleData.resId || reservationId;
    compatibleData.reservationId = compatibleData.reservationId || reservationId;
    compatibleData.ReservationID = compatibleData.ReservationID || reservationId;
    compatibleData.code = compatibleData.code || reservationId;
  }
  if (row) {
    compatibleData.row = compatibleData.row || row;
  }

  const payload = {
    source: 'line_postback',
    channel: 'mark_paid',
    event: ev,
    data: compatibleData,
    receivedAt
  };

  if (reservationId) {
    payload.reservationId = reservationId;
    payload.ReservationID = reservationId;
    payload.code = reservationId;
  }
  if (row) {
    payload.row = row;
  }

  return payload;
}

const DEFAULT_N8N_PAY_REVIEW_ACCEPT_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/approve-review-queue';

function getPayReviewAcceptWebhookUrl(env) {
  return env.N8N_PAY_REVIEW_ACCEPT_URL || DEFAULT_N8N_PAY_REVIEW_ACCEPT_URL;
}

async function notifyN8nPayReviewAccept(env, payload) {
  const url = getPayReviewAcceptWebhookUrl(env);
  if (!url) {
    console.warn('notifyN8nPayReviewAccept: missing webhook URL');
    return { ok: false, status: 0, error: 'missing_webhook_url' };
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || env.MM_WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nPayReviewAccept: non-200 response', {
        url,
        status: res.status,
        body: text.slice(0, 500),
        reviewId: payload?.reviewId || '',
        billId: payload?.billId || '',
        room: payload?.room || ''
      });
    } else {
      console.log('notifyN8nPayReviewAccept: accepted', {
        url,
        status: res.status,
        reviewId: payload?.reviewId || '',
        billId: payload?.billId || '',
        room: payload?.room || ''
      });
    }
    return { ok: res.ok, status: res.status, body: text };
  } catch (err) {
    const error = String(err?.message || err);
    console.error('notifyN8nPayReviewAccept error', {
      url,
      error,
      reviewId: payload?.reviewId || '',
      billId: payload?.billId || '',
      room: payload?.room || ''
    });
    return { ok: false, status: 0, error };
  }
}

function buildPayReviewAcceptForwardPayload(data, ev, postbackData = '', receivedAt = new Date().toISOString()) {
  const originalData = (data && typeof data === 'object' && !Array.isArray(data)) ? data : {};
  const source = ev?.source || {};
  const action = 'PAY_REVIEW_ACCEPT';
  const reviewId = String(originalData.reviewId || originalData.reviewID || originalData.review_id || '').trim();
  const billId = String(originalData.billId || originalData.billID || originalData.bill_id || '').trim();
  const room = String(originalData.room || originalData.roomId || originalData.roomID || '').trim();
  const lineUserId = String(originalData.lineUserId || originalData.userId || originalData.uid || '').trim();
  const clickedByUserId = String(source?.userId || '').trim();
  const compatibleData = { ...originalData };

  compatibleData.act = compatibleData.act || action;
  compatibleData.action = compatibleData.action || action;
  if (reviewId) compatibleData.reviewId = compatibleData.reviewId || reviewId;
  if (billId) compatibleData.billId = compatibleData.billId || billId;
  if (room) compatibleData.room = compatibleData.room || room;
  if (lineUserId) compatibleData.lineUserId = compatibleData.lineUserId || lineUserId;

  return {
    source: 'line_postback',
    channel: 'payment_review',
    intent: 'pay_review_accept',
    action,
    act: action,
    reviewId,
    billId,
    room,
    lineUserId,
    clickedByUserId,
    chatId: getChatId(ev),
    sourceType: String(source?.type || ''),
    groupId: String(source?.groupId || ''),
    roomId: String(source?.roomId || ''),
    postbackData: String(postbackData || ''),
    data: compatibleData,
    parsed: compatibleData,
    event: ev,
    events: [ev],
    receivedAt
  };
}

function buildRenewalPostbackMeta(data, ev, act = '') {
  const pickFirst = (value) => Array.isArray(value) ? value[0] : value;
  const normalize = (value) => {
    if (value === undefined || value === null) return '';
    return String(pickFirst(value) || '').trim();
  };

  const room = normalize(data.room || data.roomId || data.RoomID || data.roomID || data.r);
  const end = normalize(
    data.contractEnd ||
    data.ContractEndDateISO ||
    data.contractEndIso ||
    data.ContractEndDate ||
    data.end ||
    data.endDate ||
    data.checkout
  );
  const inq = normalize(
    data.inq ||
    data.inquiry ||
    data.inquiryId ||
    data.InquiryId ||
    data.InquiryID ||
    data.renewalId ||
    data.renewalRecordId
  );
  const leaseId = normalize(
    data.leaseId ||
    data.LeaseID ||
    data.leaseID ||
    data.lease ||
    data.contractLeaseId
  );
  const actionField = normalize(data.action || data.Action || data.ACTION);
  const actionFieldLower = actionField.toLowerCase();
  const actField = normalize(data.act || data.Act || data.ACT);
  const actFieldLower = actField.toLowerCase();
  const renewalActionFieldIsEventType =
    actionFieldLower === 'renewal_reply' ||
    actionFieldLower === 'renewal_followup' ||
    actionFieldLower === 'renewal_admin' ||
    actFieldLower === 'renewal_reply' ||
    actFieldLower === 'renewal_followup' ||
    actFieldLower === 'renewal_admin';
  const renewalEventType = normalize(
    data.eventType ||
    data.postbackType ||
    (renewalActionFieldIsEventType ? (actionField || actField) : '')
  ).toLowerCase();
  const isRenewalPipeEvent =
    renewalEventType === 'renewal_reply' ||
    renewalEventType === 'renewal_followup';
  const isRenewalAdminEvent = renewalEventType === 'renewal_admin';
  const isManagerDecisionEvent =
    actionFieldLower === 'manager_renewal_decision' ||
    actFieldLower === 'manager_renewal_decision' ||
    renewalEventType === 'manager_renewal_decision';
  const renewalAnswer = normalize(data.ans || data.answer);
  const decisionRaw = normalize(data.decision || data.dec);
  const managerDecision = normalizeManagerDecision(decisionRaw);
  const isRenewalAliasPayload =
    !!inq ||
    act === 'renew_decision' ||
    renewalActionFieldIsEventType ||
    isRenewalPipeEvent ||
    isRenewalAdminEvent ||
    isManagerDecisionEvent;
  const actionRaw = normalize(
    isManagerDecisionEvent
      ? managerDecision
      : (
        (renewalActionFieldIsEventType ? '' : actionField) ||
        (isRenewalAliasPayload ? (renewalAnswer || actField) : actField)
      )
  );
  const action = normalizeRenewalAction(actionRaw);
  const actionType = isManagerDecisionEvent
    ? 'MANAGER_DECISION'
    : (
      renewalEventType === 'renewal_reply' ||
      renewalEventType === 'renewal_followup' ||
      actionFieldLower === 'renewal_reply' ||
      action === 'CONTINUE' ||
      action === 'LEAVE' ||
      action === 'UNDECIDED' ||
      action === 'RENEWAL_ACCEPT_TERMS' ||
      action === 'RENEWAL_ASK_MORE' ||
      action === 'RENEWAL_SIGN_SLOT_CONFIRM' ||
      action === 'RENEWAL_SIGN_SLOT_CHANGE' ||
      action === 'RENEWAL_ADMIN_PICK_SIGNING' ||
      isRenewalAttendanceAction(action) ||
      action === 'LEAVE_PICK_CHECKOUT' ||
      action === 'SIGN_SLOT' ||
      action === 'SIGN_ASK_ADMIN'
        ? 'TENANT_RENEWAL_REPLY'
        : ''
    );
  const td = normalize(data.td || data.triggerDay || data.trig || ((act === 'renew_decision' || isRenewalPipeEvent) ? data.trig : ''));
  const eventId = normalize(data.eventId || data.eid);
  const slotKey = normalize(data.slotKey);
  const slotStart = normalize(data.slotStart);
  const slotEnd = normalize(data.slotEnd);
  const actorUserId = ev?.source?.userId || '';
  const payloadUserId = normalize(data.userId || data.lineUserId || data.uid);
  const renewalUserId = payloadUserId || actorUserId;
  const sourceType = String(ev?.source?.type || '');
  const groupId = String(ev?.source?.groupId || '');
  const lineRoomId = String(ev?.source?.roomId || '');
  const chatId = getChatId(ev);
  const normalizedEventType = renewalEventType || (isRenewalAdminEvent ? 'renewal_admin' : (isManagerDecisionEvent ? 'manager_renewal_decision' : ''));
  const managerDecisionBy = normalize(actorUserId || renewalUserId);
  const managerChatId = normalize(chatId || groupId || lineRoomId || renewalUserId);

  return {
    room,
    end,
    inq,
    leaseId,
    actionField,
    actionFieldLower,
    renewalEventType,
    normalizedEventType,
    renewalAnswer,
    decisionRaw,
    managerDecision,
    actionType,
    actionRaw,
    action,
    td,
    eventId,
    slotKey,
    slotStart,
    slotEnd,
    actorUserId,
    payloadUserId,
    renewalUserId,
    sourceType,
    groupId,
    lineRoomId,
    chatId,
    managerDecisionBy,
    managerChatId,
    isRenewalPipeEvent,
    isRenewalAdminEvent,
    isManagerDecisionEvent
  };
}

async function moveoutTextGate(env, stateKey, textIn, replyToken) {
  // Fallback implementation: forward all handling to GAS by returning false.
  // Existing MOVEOUT flows handled in GAS will continue to work.
  return false;
}

function leadQuestion(step) {
  const mk = (label, q, v) => ({
    type: 'action',
    action: {
      type: 'postback',
      label,
      data: `act=LEAD_A&q=${encodeURIComponent(q)}&v=${encodeURIComponent(v)}`,
      displayText: label
    }
  });

  if (step === 1) {
    return {
      type: 'text',
      text: SCREENING_FORM,
      quickReply: {
        items: [
          mk('นักศึกษา', 'status', 'STUDENT'),
          mk('พนักงานโรงงาน', 'status', 'FACTORY'),
          mk('พนักงานออฟฟิศ', 'status', 'OFFICE'),
          mk('อื่น ๆ', 'status', 'OTHER')
        ]
      }
    };
  }
  if (step === 2) {
    return {
      type: 'text',
      text: 'ต้องการเข้าอยู่เมื่อไหร่ครับ?',
      quickReply: {
        items: [
          mk('ภายใน 7 วัน', 'movein', 'IN7'),
          mk('ภายในเดือนนี้', 'movein', 'IN30'),
          {
            type: 'action',
            action: {
              type: 'datetimepicker',
              label: 'เลือกวันที่',
              data: 'act=LEAD_A&q=movein&v=DATE',
              mode: 'date'
            }
          },
          mk('ยังไม่แน่ใจ', 'movein', 'UNSURE')
        ]
      }
    };
  }
  return null;
}

function normalizeLeadAnswer(q, value, postbackParams = {}) {
  const answerKey = String(q || '').trim();
  const rawValue = String(value || '').trim();
  if (answerKey === 'movein' && rawValue === 'DATE') {
    const selectedDate = String(postbackParams?.date || '').trim();
    return selectedDate ? `DATE:${selectedDate}` : '';
  }
  return rawValue;
}

function getPrebookUrl(env) {
  const explicit = String(env?.PREBOOK_URL || '').trim();
  if (explicit) return explicit;

  const bookingUrl = String(env?.BOOKING_URL || '').trim();
  if (bookingUrl) {
    try {
      const url = new URL(bookingUrl);
      url.hash = '';
      url.search = '';
      url.pathname = '/prebook.html';
      return url.toString();
    } catch (_) {
      // ignore and use fallback
    }
  }

  return 'https://mm-v2.pages.dev/prebook.html';
}

// Opening screening form, word for word as staff wrote it (2026-11-07). The AI
// (n8n MM_AI_Shadow) sends the same form and then asks only what is missing.
const SCREENING_FORM = [
  '🏡 MAMA MANSION | สอบถามห้องพัก',
  '',
  'สวัสดีค่ะ 😊 เพื่อให้เจ้าหน้าที่ตรวจสอบห้องว่างที่ตรงกับความต้องการ รบกวนขอข้อมูลเบื้องต้นดังนี้ค่ะ',
  '',
  '1. สถานที่ทำงาน / สถานศึกษา:',
  '2. ตำแหน่งงาน:',
  '3. จำนวนผู้เข้าพัก:',
  '4. วันที่ต้องการเข้าพัก:',
  '5. มีสัตว์เลี้ยงหรือไม่:',
  '',
  '✨ เมื่อได้รับข้อมูลครบแล้ว เจ้าหน้าที่จะตรวจสอบห้องว่าง พร้อมแจ้งรายละเอียดและนัดหมายเข้าชมห้องให้ค่ะ',
  '',
  'ขอบคุณที่สนใจ Mama Mansion นะคะ 💙'
].join('\n');

// ตอบคำถาม "มีห้องว่างไหม" — ส่งฟอร์มคัดกรอง (ถามไปแล้วตอบสั้น ๆ)
function buildPrebookPromptMessages(env, reason = 'prebook', alreadyAsked = false) {
  // Screening already asked: never claim a room is free before staff have
  // checked who is asking and what is actually open.
  if (alreadyAsked) return [{ type: 'text', text: 'เดี๋ยวเจ้าหน้าที่ตรวจสอบห้องว่างให้แล้วแจ้งกลับนะครับ' }];
  return [{ type: 'text', text: SCREENING_FORM }];
}

function buildRoomRentQuickReply() {
  return {
    items: [
      {
        type: 'action',
        action: {
          type: 'postback',
          label: 'ค่าเช่า',
          data: 'act=ROOM_RENT',
          displayText: 'ค่าเช่า'
        }
      },
      {
        type: 'action',
        action: {
          type: 'postback',
          label: 'ภาพ + เรทราคา',
          data: 'act=ROOM_RENT_IMG',
          displayText: 'ภาพ + เรทราคา'
        }
      }
    ]
  };
}

// "ราคาเท่าไหร่คะ", "เดือนละเท่าไหร่คะ", "ขอทราบราคาด้วยครับ", "ราครห้องเท่าไหร่ครับ".
// Anything naming another charge (ค่าปรับ, ค่าไฟ, ที่จอด ...) is a tenant
// question about that charge and stays with the admin.
const ROOM_PRICE_OTHER_CHARGE_RE = /(ค่าปรับ|ค่าไฟ|ค่าน้ำ|ยอด|บิล|กุญแจ|คีย์การ์ด|จอด|ทำความสะอาด|ล้างแอร์|มัดจำ|ประกัน|วันที่|ชั้นที่|คืนละ|ต่อคืน|รายวัน|ค่าส่วนกลาง|เครื่องซักผ้า|ตู้เย็น|ซัก)/;

// A figure in the text ("ราคา 4,500 ใช่ไหม") or a tenant's own rent
// ("ชำระค่าเช่า", "ค่าเช่าเดือนไหน") means a conversation already under way.
const ROOM_PRICE_CONTEXT_RE = /(\d{3}|ชำระ|จ่าย|โอน|เดือนไหน|น้ำไฟ|ย้ายออก|สัญญา|จอง|ขึ้น|เดิม|ขนาด|เตียง|ชั้น|เปิดห้อง)/;

function isRoomPriceOnlyAsk(text) {
  const t = String(text || '').trim();
  if (!t || t.length > 60) return false;
  if (ROOM_PRICE_OTHER_CHARGE_RE.test(t) || ROOM_PRICE_CONTEXT_RE.test(t)) return false;
  // It has to be asking: a price word alone ("สู้ราคาไม่ไหว") is not a question.
  if (!/(เท่าไ|กี่บาท|ยังไง|ไหนบ้าง|ทราบ|ถาม|^ราค[าร]\s*(ห้อง(พัก)?)?$)/.test(t)) return false;
  return /(ราค[าร]|เดือนละ|ค่าเช่า|ห้อง[^\n]{0,15}(เท่าไ|กี่บาท))/.test(t);
}

// "หนูลืมกุญแจห้องไว้ในห้องต้องทำไงคะ", "ลืมกุญแจไว้ในห้องค่ะ": how to get in,
// with the payment and the building staff one tap away. A bare "ลืมกุญแจ"
// is left alone so a flow asking for a reason can still take it.
function buildForgotKeyHelpReply(text) {
  const t = String(text || '');
  if (!/ลืม\s*(กุญแจ|คีย์การ์ด|คีย์)/.test(t)) return null;
  if (!/(ไว้|ในห้อง|ทำ(ไง|ยังไง|อย่างไร)|เข้าห้องไม่ได้|เปิด(ห้อง)?ให้|ช่วย|ต้อง)/.test(t)) return null;
  return [
    {
      type: 'template',
      altText: 'ลืมกุญแจ / คีย์การ์ด',
      template: {
        type: 'buttons',
        text: 'ลืมกุญแจหรือคีย์การ์ดใช่ไหมคะ ชำระค่าลืมกุญแจได้จากปุ่มด้านล่าง หรือโทรหาแม่บ้านตึกของคุณได้เลยค่ะ',
        actions: [
          { type: 'message', label: '💳 ชำระค่าลืมกุญแจ', text: 'ชำระค่าลืมกุญแจ' },
          { type: 'uri', label: '📞 แม่บ้าน ตึก A (ก้อย)', uri: 'tel:0806490441' },
          { type: 'uri', label: '📞 แม่บ้าน ตึก B (พี่ยุ)', uri: 'tel:0837420760' }
        ]
      }
    }
  ];
}

const ROOM_COMPOUND_TRAVEL_RE = /(ห่าง|ไกล|กี่\s*(?:กม|โล|กิโล)|สนามบิน|สุวรรณภูมิ|ดอนเมือง|แอร์พอร์ต|สจล|kmitl|มหาวิทยาลัย|มหาลัย|เดินทาง|รถเมล์|รถไฟฟ้า)/i;

// ผู้เช่าไล่คำนวณค่าเช่าสัญญาใหม่เอง (ค่าห้อง + ส่วนกลาง + น้ำไฟ) → สรุปยอดให้ครบ
// ค่าห้อง: ตัวเลขที่ผู้เช่าพิมพ์หลัง "ค่าห้อง/ค่าเช่า/เป็น" (ตกลงกับเจ้าหน้าที่มาแล้ว) ไม่มีก็ใช้ Rooms.baseRentTHB
// ไม่มีทั้งสองอย่าง = null ให้เจ้าหน้าที่ตอบ · อัตราตรงกับ _Config_Renewal / ROOM_UTIL
async function renewalFeeBreakdown(text, roomId) {
  const COMMON = 200, ELEC = 8, WATER = 18, WATER_MIN = 50;
  let rent = 0;
  const m = String(text).match(/เป็น\s*([0-9]{1,2},?[0-9]{3})/) || String(text).match(/(?:ค่าห้อง|ค่าเช่า)\s*([0-9]{1,2},?[0-9]{3})/);
  if (m) rent = Number(m[1].replace(',', ''));
  if (!(rent >= 3500 && rent <= 6000) && roomId) {
    try {
      const res = await fetch('https://mm-v2.pages.dev/api/rooms');
      const data = await res.json();
      rent = Number((data?.rooms || []).find((r) => r.roomId === roomId)?.baseRentTHB) || 0;
    } catch (err) {
      console.error('renewal_fee_rooms_failed', String(err?.message || err));
    }
  }
  if (!(rent >= 3500 && rent <= 6000)) return null;
  const f = (n) => n.toLocaleString('en-US');
  return [
    `ค่าใช้จ่ายรายเดือนสัญญาใหม่${roomId ? ' ห้อง ' + roomId : ''} คิดดังนี้ค่ะ`,
    `• ค่าห้อง ${f(rent)} บาท`,
    `• ค่าส่วนกลาง ${COMMON} บาท`,
    `→ รวมค่าห้อง+ส่วนกลาง ${f(rent + COMMON)} บาท/เดือน`,
    `• ค่าไฟ ${ELEC} บาท/หน่วย`,
    `• ค่าน้ำ ${WATER} บาท/หน่วย (ขั้นต่ำ ${WATER_MIN} บาท)`,
    'ค่าน้ำ-ไฟคิดตามหน่วยที่ใช้จริง ทุกรายการอยู่ในบิลรายเดือนใบเดียวกันค่ะ'
  ].join('\n');
}

async function quickKeywordReply(text, env, userId) {
  const normalized = (text || '').trim();
  if (!normalized) return null;

  // A tenant describing something broken must reach the repair offer, not a
  // canned answer that happens to share a word ("ช่วยดูหน่อย" is not a visit).
  if (detectRepairIntent(normalized) || isUrgentRepairText(normalized)) return null;

  // "ขอดูห้องเพิ่มเติมได้ไหมคะ รายเดือนราคาเท่าไหร่ ห่างจากสนามบินกี่โลคะ" asks
  // about distance as well; the canned visit hours + photos would answer none of
  // it and the AI would never get the message. Leave compound asks to the AI.
  if (ROOM_COMPOUND_TRAVEL_RE.test(normalized) &&
      (isRoomPhotoIntent(normalized) || isRoomVisitIntent(normalized) || isRoomDetailAsk(normalized))) {
    return null;
  }

  // One reply answers everything: the cards, the rate sheet and every topic.
  // The rich menu sends "รายละเอียดห้อง"; leads also type their own version.
  // It goes first so "ขอดูรายละเอียดห้องพัก" is not taken as a visit, but a
  // question about free rooms keeps its own flow.
  if (isRoomDetailAsk(normalized) && !isAvailabilityQuestion(normalized) &&
      (/รายละเอียด/.test(normalized) || !isRoomVisitIntent(normalized))) {
    return [...buildRoomPhotoReply(), { type: 'text', text: buildRoomDetailAllText() }];
  }
  if (isRoomPhotoIntent(normalized)) {
    return buildRoomPhotoReply();
  }
  if (isRoomVisitIntent(normalized)) {
    if (isAmbiguousRoomViewRequest(normalized)) {
      return [{ type: 'text', text: ROOM_VISIT_REPLY_TEXT }, ...buildRoomPhotoReply()];
    }
    return [{ type: 'text', text: ROOM_VISIT_REPLY_TEXT }];
  }
  // "สถานศึกษา เจ้าคุณทหารลาดกระบัง … ราคา+มัดจำเท่าไหร่" is a lead answering the
  // screening form and asking the room price, not a travel question (Weyanit
  // 2026-11-15 got the KMITL route card). Room talk goes to the AI.
  if (isKmitlTravelGuideIntent(normalized) && !LEAD_ROOM_TALK_RE.test(normalized)) {
    return resDetailByKey('RES_COMMUTE_KMITL');
  }

  const lower = normalized.toLowerCase();
  const includesAny = (haystack, keywords) => keywords.some((kw) => haystack.includes(kw));

  const wantsParkingInfo = normalized.includes('ที่จอดรถ');
  const isUrgent =
    URGENT_CONTACT_RE.test(normalized) ||
    (normalized.includes('ติดต่อ') && !normalized.includes('สอบถาม'));

  const wifiPassHint = /(password|pass|รหัส|รหัสผ่าน|พาสเวิร์ด|พาส)/i.test(normalized);
  // "รหัสเน็ต" asks for the WiFi password; "เน็ตหลุด" is a repair and was
  // already routed away above.
  const mentionsWifi = /(wifi|wi[-\s]?fi|ไว[-\s]?ไฟ|ไวฟาย|วายฟาย|วายไฟ)/i.test(normalized) ||
    (wifiPassHint && /(เน็ต|อินเทอร์เน็ต|อินเตอร์เน็ต|internet)/i.test(normalized));
  const shortWifiAsk = mentionsWifi && normalized.length <= 20;

  if (mentionsWifi && (wifiPassHint || shortWifiAsk)) {
    const wifiText = [
      '🛜 WiFi หอพัก',
      '',
      '🏢 แยกตามชั้น (เลขท้ายคือชั้นของห้อง)',
      '',
      '🅰️ ตึก A',
      '📶 ชื่อเครือข่าย: MAMA_2.4G_FL1–MAMA_2.4G_FL5 (5G รูปแบบเดียวกัน)',
      '🔑 รหัส: 5021150660',
      '',
      '🅱️ ตึก B',
      '📶 ชื่อเครือข่าย: mama mansion_B_2.4G1–mama mansion_B_2.4G5 (5G รูปแบบเดียวกัน)',
      '🔑 รหัส: 22222222'
    ].join('\n');

    return [{ type: 'text', text: wifiText }];
  }
  if (wantsParkingInfo && !isUrgent) {
    return parkingInfoMessages(normalized, { lineUserId: userId || null }, await inboxContactType(env, userId));
  }

  if (isUrgent) {
    return [
      {
        type: 'template',
        altText: 'เบอร์ที่ต้องการติดต่อ',
        template: {
          type: 'buttons',
          text: 'เลือกเจ้าหน้าที่ที่ต้องการติดต่อ',
          actions: [
            { type: 'uri', label: '📞 ผู้จัดการ (มา)', uri: 'tel:0827981676' },
            { type: 'uri', label: '📞 แม่บ้าน ตึก A (ก้อย)', uri: 'tel:0806490441' },
            { type: 'uri', label: '📞 แม่บ้าน ตึก B (พี่ยุ)', uri: 'tel:0837420760' },
            { type: 'postback', label: '📞 วินมอเตอร์ไซค์', data: 'act=RES_CONTACT_BIKE', displayText: 'เบอร์วินมอเตอร์ไซค์' }
          ]
        }
      }
    ];
  }

  const forgotKeyReply = buildForgotKeyHelpReply(normalized);
  if (forgotKeyReply) return forgotKeyReply;

  // A lead asking about free rooms is answered by the AI (n8n MM_AI_Shadow): it
  // knows the real earliest move-in date and sends the booking link once the
  // lead passes screening. The canned form / "staff will check" answered
  // Weyanit's "เดือนธันวามีห้องว่างไหมค่ะ" after she had passed (2026-11-15).
  if (isAvailabilityQuestion(normalized) && await inboxContactType(env, userId) !== 'TENANT') return null;

  const isAvailabilityExcluded =
    AVAILABILITY_EXCLUDE_KEYWORDS.some((kw) => normalized.includes(kw)) ||
    AVAILABILITY_EXCLUDE_REGEXES.some((re) => re.test(normalized) || re.test(lower));
  const isAvailabilityAsk = isAvailabilityQuestion(normalized);
  const isRoomRentAsk = isRoomRentInquiry(normalized);
  if (isAvailabilityAsk && isRoomRentAsk) {
    return [
      {
        type: 'text',
        text: roomDetailByKey('ROOM_RENT'),
        quickReply: buildRoomRentQuickReply()
      },
      ...buildPrebookPromptMessages(env, 'availability', await screeningAskedRecently(env, userId, 3 * 24 * 3600 * 1000))
    ];
  }

  if (!isAvailabilityAsk && isRoomPriceOnlyAsk(normalized)) {
    return [
      {
        type: 'text',
        text: roomDetailByKey('ROOM_RENT'),
        quickReply: buildRoomRentQuickReply()
      }
    ];
  }

  if (isAvailabilityAsk && !isAvailabilityExcluded) {
    return buildPrebookPromptMessages(env, 'availability', await screeningAskedRecently(env, userId, 3 * 24 * 3600 * 1000));
    const enabled = await getScreeningEnabled(env);
    if (enabled) {
      const lead = userId ? await getLead(env, userId) : null;
      if (lead && lead.status === 'SUBMITTED') {
        return [
          { type: 'text', text: 'รับข้อมูลเรียบร้อยแล้วครับ ✅ เดี๋ยวแอดมินติดต่อกลับใน LINE ครับ' }
        ];
      }
      if (lead && lead.status === 'IN_PROGRESS' && lead.step) {
        const nextQuestion = leadQuestion(lead.step);
        if (nextQuestion) {
          return [nextQuestion];
        }
      }
      return [
        {
          type: 'text',
          text: 'ก่อนส่งลิงก์จอง ขออนุญาตถามสั้นๆ 5 ข้อเพื่อจัดห้องให้เหมาะที่สุดครับ 😊',
          quickReply: {
            items: [
              { type: 'action', action: { type: 'postback', label: 'เริ่มตอบคำถาม ✅', data: 'act=LEAD_START', displayText: 'เริ่มตอบคำถาม' } },
              { type: 'action', action: { type: 'postback', label: 'ยกเลิก', data: 'act=LEAD_CANCEL', displayText: 'ยกเลิก' } }
            ]
          }
        }
      ];
    }

    return [
      {
        type: 'text',
        text: 'Please answer right now: the room is almost full. Please contact admin directly to ask for room available.'
      }
    ];
  }

  const utilityReplyQuickActions = buildRoomRentQuickReply();

  const contactQuickReply = {
    items: [
      {
        type: 'action',
        action: {
          type: 'postback',
          label: 'เบอร์พี่วินหน้าปากซอย',
          data: 'act=RES_CONTACT_BIKE',
          displayText: 'เบอร์พี่วิน'
        }
      }
    ]
  };

  const contactMenu = [
    {
      type: 'text',
      text: [
        '📞 ช่องทางติดต่อหลัก',
        '• แม่บ้าน (พี่ก้อย) 080-649-0441 ตึก A',
        '• แม่บ้าน (พี่ยุ) 083-742-0760 ตึก B',
        '• ผู้จัดการ (มา) 082-798-1676'
      ].join('\n'),
      quickReply: contactQuickReply
    }
  ];

  const maidContact = [
    {
      type: 'text',
      text: 'แม่บ้าน (พี่ก้อย) 080-649-0441 ตึก A\nแม่บ้าน (พี่ยุ) 083-742-0760 ตึก B\nผู้จัดการ (มา) 082-798-1676\nโทรได้ทุกวัน 08:00-20:00 น.',
    }
  ];

  const asksCommonFee =
    normalized.includes('ค่าส่วนกลาง') ||
    normalized.includes('ส่วนกลาง') ||
    normalized.includes('มีค่าส่วนกลาง') ||
    normalized.includes('ค่าส่วนกลางไหม') ||
    normalized.includes('ค่าส่วนกลางมั้ย');
  if (asksCommonFee) {
    // ผู้เช่าที่ยกตัวเลขมาคำนวณค่าเช่าสัญญาใหม่ (มีตัวเลข/หลายบรรทัด/ข้อความยาว) ไม่ได้ถามแค่ "มีค่าส่วนกลางไหม"
    // ตอบ 200 ตายตัวซ้ำไม่ตรงคำถาม (เคส B602 17 พ.ย.) → ปล่อยให้เจ้าหน้าที่ตอบใน inbox
    const isCalcTalk = /\d/.test(normalized) || /\n/.test(String(text || '')) || normalized.length > 30;
    if (isCalcTalk && await inboxContactType(env, userId) === 'TENANT') {
      const info = await inboxContactInfo(env, userId);
      const text = await renewalFeeBreakdown(normalized, String(info?.room_id || ''));
      return text ? [{ type: 'text', text }] : null;
    }
    return [{ type: 'text', text: 'ค่าส่วนกลาง 200 บาท/เดือนค่ะ' }];
  }

  if (isUtilityInquiry(normalized)) {
    // "ปกติค่าน้ำขั้นต่ำ50บาทใช่มั้ยคะ" is a tenant asking about their own bill;
    // the rate card answers none of it, so leave it for staff in the inbox.
    if (!isUtilityRateAsk(normalized) && await inboxContactType(env, userId) === 'TENANT') return null;
    const utilityText = roomDetailByKey('ROOM_UTIL');
    const textMessage = {
      type: 'text',
      text: utilityText || '[ค่าน้ำ-ไฟ/เน็ต]\nน้ำ 18 | ไฟ 8\n💧น้ำขั้นต่ำ 50 บาท\n🛜เน็ต: ฟรี',
      quickReply: utilityReplyQuickActions
    };
    return [textMessage];
  }

  if (normalized.includes('โปรโมชั่น') || includesAny(lower, ['promotion', 'promo', 'promotions', 'discount', 'special offer'])) {
    return [
      {
        type: 'text',
        text: 'ขอบคุณสำหรับความสนใจนะครับ'
      }
    ];
  }

  const contactTriggers = ['เบอร์ติดต่อ', 'เบอร์โทร', 'ช่องทางติดต่อ', 'ติดต่อ', 'contact', 'phone'];
  if (includesAny(lower, contactTriggers) || (normalized.includes('เบอร์') && normalized.includes('ติดต่อ'))) {
    return contactMenu;
  }

  const addressRegex = /(ขอ)?ที่อยู่|ส่ง(ของ|พัสดุ)|จัดส่ง|ส่งมาที่|ส่งหา|shipping|address|deliver|delivery|ส่งไปรษณีย์/i;
  if (addressRegex.test(normalized) || addressRegex.test(lower)) {
    const templateAddress = [
      'มามา แมนชั่น ตึก A/B ห้อง A000',
      '45 ซอยฉลองกรุง 37 แขวงลำปลาทิว เขตลาดกระบัง กรุงเทพฯ 10520'
    ].join('\n');

    return [
      { type: 'text', text: templateAddress },
      { type: 'text', text: 'โปรดระบุเลขตึกและเลขห้องจริงของคุณทุกครั้ง เพื่อให้พัสดุส่งถึงอย่างถูกต้องนะคะ' }
    ];
  }

  const locationThaiTriggers = ['ที่ตั้ง', 'แผนที่', 'โลเคชั่น', 'โลเคชัน', 'โลเคชั้น', 'อยู่แถว', 'อยู่ตรงไหน', 'อยู่ไหน', 'แถวไหน', 'ซอยไหน', 'พิกัด', 'ไปยังไง', 'ไปยังไหน', 'เดินทางยังไง', 'เดินทางไป', 'ทางไป'];
  const locationEnglishTriggers = ['location', 'map', 'where is', 'how to get', 'how do i get', 'how to go'];
  const locationRegex = /(ไป|เดินทาง).*(ยังไง|อย่างไร|ทางไหน)/i;
  if (includesAny(normalized, locationThaiTriggers) || includesAny(lower, locationEnglishTriggers) || locationRegex.test(normalized)) {
    const mapUrl = String((env?.MAPS_URL || '').trim() || 'https://maps.app.goo.gl/Qktm2mDGPappQ8EZA');
    const mapMessage = [
      '📍 ตำแหน่ง Mama Mansion',
      mapUrl
    ].join('\n');

    return [
      { type: 'text', text: mapMessage },
      {
        type: 'text',
        text: 'เลือกดูวิธีเดินทางได้เลยค่ะ',
        quickReply: {
          items: [
            {
              type: 'action',
              action: {
                type: 'postback',
                label: 'ไป KMITL',
                data: 'act=RES_COMMUTE_KMITL',
                displayText: 'วิธีเดินทางไป KMITL'
              }
            },
            {
              type: 'action',
              action: {
                type: 'postback',
                label: 'ไปสนามบินสุวรรณภูมิ',
                data: 'act=RES_COMMUTE_AIRPORT',
                displayText: 'วิธีเดินทางไปสนามบินสุวรรณภูมิ'
              }
            }
          ]
        }
      }
    ];
  }

  const bookingRegex = /จอง.*(ยังไง|อย่างไร|ทำไง|ทำอย่างไร)/i;
  const bookingInterest = normalized.includes('สนใจจอง') || (normalized.includes('สนใจ') && normalized.includes('จอง'));
  if (normalized.includes('วิธีจอง') || normalized.includes('อยากจอง') || bookingInterest || includesAny(lower, ['book', 'booking']) || bookingRegex.test(normalized)) {
    // Sent a link already (AI / group-card button / staff) -> give that link again.
    // Asked the screening but no link -> staff are still checking, never re-send the form.
    const sent = await bookingLinkSent(env, userId);
    if (sent) {
      const link = sent === 'prebook' ? (env?.PREBOOK_URL || 'https://liff.line.me/2011657200-OBxvsBpn') : 'https://mm-v2.pages.dev';
      return [{ type: 'text', text: `ลิงก์สำหรับจองครับ ${link}` }];
    }
    const asked = await screeningAskedRecently(env, userId, 30 * 24 * 3600 * 1000);
    return [
      {
        type: 'text',
        text: asked ? 'เดี๋ยวเจ้าหน้าที่ตรวจสอบห้องว่างให้แล้วแจ้งกลับนะครับ' : SCREENING_FORM
      }
    ];
  }

  if (normalized.includes('แม่บ้าน') || lower.includes('maid')) {
    return maidContact;
  }

  return null;
}

function fridgeInfoReply(env, options = {}) {
  const fridgeWebhook = getN8nFridgeWebhook(env);
  if (options.includeN8nButton && fridgeWebhook) {
    return fridgeButtonMessage(buildFridgePostbackPayload(options));
  }

  console.warn('fridgeInfoReply: missing fridge webhook or button disabled');
  return { type: 'text', text: 'มีข้อผิดพลาด กรุณาติดต่อเจ้าหน้าที่' };
}

function buildFridgePostbackPayload(options = {}) {
  return {
    act: 'fridge_rent_request',
    lineUserId: options.lineUserId || null,
    roomHint: options.roomHint || null,
    chatId: options.chatId || null
  };
}

function fridgeButtonMessage(postbackData) {
  let dataString = '{}';
  try {
    dataString = JSON.stringify(postbackData);
  } catch (err) {
    console.error('fridgeButtonMessage stringify error', err);
  }

  return {
    type: 'template',
    altText: 'เช่าตู้เย็น',
    template: {
      type: 'buttons',
      text: 'มีให้เช่าเดือนละ 250 บาท / month',
      actions: [
        {
          type: 'postback',
          label: 'เช่าตู้เย็น',
          data: dataString,
          displayText: 'ขอเช่าตู้เย็น'
        }
      ]
    }
  };
}

function buildPaymentOptionsFlex() {
  const itemCard = ({ title, description, text, stripeColor, badgeText, badgeBackground, badgeColor, ctaColor }) => ({
    type: 'box',
    layout: 'horizontal',
    spacing: 'none',
    cornerRadius: '10px',
    backgroundColor: '#F1F5F9',
    borderWidth: '1px',
    borderColor: '#E2E8F0',
    margin: 'sm',
    action: { type: 'message', label: title, text },
    contents: [
      {
        type: 'box',
        layout: 'vertical',
        width: '5px',
        backgroundColor: stripeColor,
        cornerRadius: '10px',
        contents: []
      },
      {
        type: 'box',
        layout: 'vertical',
        spacing: 'xs',
        paddingAll: '10px',
        contents: [
          {
            type: 'box',
            layout: 'horizontal',
            contents: [
              { type: 'text', text: title, weight: 'bold', size: 'lg', color: '#0F172A', flex: 5, wrap: true },
              {
                type: 'box',
                layout: 'vertical',
                backgroundColor: badgeBackground,
                cornerRadius: '16px',
                paddingStart: '10px',
                paddingEnd: '10px',
                paddingTop: '4px',
                paddingBottom: '4px',
                flex: 2,
                contents: [
                  { type: 'text', text: badgeText, align: 'center', size: 'sm', weight: 'bold', color: badgeColor }
                ]
              }
            ]
          },
          {
            type: 'text',
            text: description,
            wrap: true,
            size: 'md',
            color: '#64748B'
          },
          {
            type: 'text',
            text: 'แตะเพื่อเริ่ม',
            size: 'sm',
            weight: 'bold',
            color: ctaColor
          }
        ]
      }
    ]
  });
  const sectionBlock = (title, cards) => ({
    type: 'box',
    layout: 'vertical',
    spacing: 'xs',
    margin: 'md',
    contents: [
      { type: 'text', text: title, size: 'xl', weight: 'bold', color: '#1E293B' },
      ...cards.map((card) => itemCard(card))
    ]
  });

  return {
    type: 'flex',
    altText: 'เลือกประเภทการชำระเงิน',
    contents: {
      type: 'bubble',
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'vertical',
            spacing: 'xs',
            contents: [
              {
                type: 'text',
                text: 'เลือกประเภทการชำระเงิน',
                weight: 'bold',
                size: 'xl',
                color: '#111827'
              },
              {
                type: 'text',
                text: 'แตะเลือกรายการให้ตรงกับบิล เพื่อลดการส่งผิดประเภท',
                wrap: true,
                size: 'sm',
                color: '#64748B'
              }
            ]
          },
          sectionBlock(
            'ชำระบิลทั่วไป',
            [
              {
                title: 'ชำระค่าเช่าห้อง',
                description: 'ค่าเช่าห้องรายเดือน',
                text: 'ชำระค่าเช่า',
                stripeColor: '#0B63E5',
                badgeText: 'รายเดือน',
                badgeBackground: '#DBEAFE',
                badgeColor: '#0B63E5',
                ctaColor: '#0B63E5'
              },
              {
                title: 'ลืม/ทำกุญแจหาย',
                description: 'ค่าปรับกรณีลืมกุญแจ ลืมคีย์การ์ด หรือทำหาย',
                text: 'ชำระค่าลืมกุญแจ',
                stripeColor: '#DC2626',
                badgeText: 'ค่าปรับ',
                badgeBackground: '#FEE2E2',
                badgeColor: '#B91C1C',
                ctaColor: '#DC2626'
              }
            ]
          ),
          sectionBlock(
            'บริการเพิ่มเติม / เช่าเพิ่ม',
            [
              {
                title: 'จ่ายค่าทำความสะอาด',
                description: 'ค่าบริการทำความสะอาดห้อง 300-500 บาท',
                text: 'ชำระค่าทำความสะอาด',
                stripeColor: '#0CA54A',
                badgeText: 'บริการ',
                badgeBackground: '#D7F4E1',
                badgeColor: '#0CA54A',
                ctaColor: '#0CA54A'
              },
              {
                title: 'ชำระค่าเช่าที่จอดรถ',
                description: 'ค่าเช่าที่จอดรถรายเดือน',
                text: 'ชำระค่าเช่าที่จอดรถ',
                stripeColor: '#0CA54A',
                badgeText: 'ที่จอดรถ',
                badgeBackground: '#D7F4E1',
                badgeColor: '#0CA54A',
                ctaColor: '#0CA54A'
              },
              {
                title: 'เช่ากุญแจเพิ่ม',
                description: 'ต้องการกุญแจ คีย์การ์ด หรือชุดกุญแจเพิ่ม',
                text: 'เช่ากุญแจเพิ่ม',
                stripeColor: '#2563EB',
                badgeText: 'เช่าเพิ่ม',
                badgeBackground: '#DBEAFE',
                badgeColor: '#1D4ED8',
                ctaColor: '#2563EB'
              }
            ]
          )
        ]
      }
    }
  };
}

const PARKING_CUSTOMER_SEGMENTS = {
  outsider: { key: 'outsider', label: 'บุคคลภายนอก', pricePerMonth: 1000 }
};
const PARKING_OUTSIDER_PHONE_TTL_SECONDS = 2 * 60;
const PARKING_OUTSIDER_PHONE_STATE = 'WAITING_PARKING_OUTSIDER_PHONE';

function parkingOutsiderPhoneFlowKey(userId) {
  const id = String(userId || '').trim();
  return id ? `parking:outsider-phone:${id}` : '';
}

function getParkingSegmentByKey(segmentKey) {
  const key = String(segmentKey || '').toLowerCase();
  return PARKING_CUSTOMER_SEGMENTS[key] || null;
}

function buildParkingPostbackPayload(options = {}) {
  // Keep tenant payload backward-compatible for existing n8n flows.
  const basePayload = {
    act: 'parking_rent_request',
    type: 'parking',
    plan: 'parking',
    lineUserId: options.lineUserId || null,
    chatId: options.chatId || null
  };

  const segment = getParkingSegmentByKey(options.customerType);
  if (!segment) {
    return basePayload;
  }

  return {
    ...basePayload,
    customerType: segment.key,
    customerLabel: segment.label,
    pricePerMonth: segment.pricePerMonth
  };
}

function buildParkingOutsiderPhoneState(options = {}) {
  return {
    state: PARKING_OUTSIDER_PHONE_STATE,
    type: 'parking',
    plan: 'parking',
    customerType: 'outsider',
    customerLabel: PARKING_CUSTOMER_SEGMENTS.outsider.label,
    pricePerMonth: PARKING_CUSTOMER_SEGMENTS.outsider.pricePerMonth,
    lineUserId: options.lineUserId || null,
    chatId: options.chatId || null,
    requestData: options.requestData || null,
    ts: Date.now()
  };
}

function normalizeParkingPhone(text) {
  const cleaned = String(text || '').trim().replace(/[^\d+]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('+')) {
    return `+${cleaned.slice(1).replace(/\+/g, '')}`;
  }
  return cleaned.replace(/\+/g, '');
}

function isValidParkingPhone(phone) {
  const normalized = normalizeParkingPhone(phone);
  return /^0\d{8,9}$/.test(normalized) || /^\+66\d{8,9}$/.test(normalized);
}

function buildParkingOutsiderPhonePayload(event, phone, flowState = {}, rawText = '') {
  const lineUserId = event?.source?.userId || flowState.lineUserId || null;
  const chatId = getChatId(event) || flowState.chatId || null;
  return {
    source: 'line_message',
    channel: 'parking',
    event,
    data: {
      act: 'parking_outsider_phone_received',
      type: 'parking',
      plan: 'parking',
      customerType: 'outsider',
      customerLabel: PARKING_CUSTOMER_SEGMENTS.outsider.label,
      pricePerMonth: PARKING_CUSTOMER_SEGMENTS.outsider.pricePerMonth,
      lineUserId,
      chatId,
      phone,
      rawPhoneText: rawText
    },
    receivedAt: new Date().toISOString()
  };
}

async function handleParkingOutsiderPhoneText(env, ctx, event, replyToken, textIn) {
  const userId = event?.source?.userId || '';
  const key = parkingOutsiderPhoneFlowKey(userId);
  if (!key) return false;

  const flowState = await kvGet(env, key);
  if (!flowState || flowState.state !== PARKING_OUTSIDER_PHONE_STATE) return false;

  const phone = normalizeParkingPhone(textIn);
  if (!isValidParkingPhone(phone)) {
    if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
        { type: 'text', text: 'กรุณาส่งเบอร์โทรศัพท์ให้ถูกต้อง เช่น 0812345678 ภายใน 2 นาทีครับ' }
      ]).catch(console.error);
    }
    return true;
  }

  const parkingPayload = buildParkingOutsiderPhonePayload(event, phone, flowState, textIn);
  await kvDel(env, key);

  if (replyToken) {
    await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [
      { type: 'text', text: 'ได้รับเบอร์โทรศัพท์แล้วครับ เจ้าหน้าที่จะติดต่อกลับเพื่อตรวจสอบที่จอดรถให้ครับ' }
    ]).catch(console.error);
  }

  ctx.waitUntil(
    notifyN8nParking(env, parkingPayload).catch((err) => console.error('parking phone notify failed', err))
  );
  ctx.waitUntil(
    forwardToGas(env, { events: [event], parking: parkingPayload }).catch((err) => console.error('parking phone gas forward failed', err))
  );

  return true;
}

// The card already lists every car price, so it goes alone. Motorcycles have
// their own price and no card: the car packages would only mislead.
// contactType comes from the inbox (TENANT includes confirmed bookings). When it
// is missing, or what the person says contradicts it, both prices are given
// rather than promising free parking or charging a tenant.
function parkingInfoMessages(text, options = {}, contactType = '') {
  const raw = String(text || '');
  if (/(มอไซ|มอเตอร์ไซ|จักรยานยนต์|motorcycle|motorbike)/i.test(raw) && !/(รถยนต์|รถเก๋ง|กระบะ)/.test(raw)) {
    const claimsTenant = /ลูกหอ/.test(raw.replace(/ไม่(ใช่|ได้เป็น)\s*ลูกหอ/g, ''));
    const forSomeoneElse = /(เพื่อน|แฟน|ญาติ|คนนอก|บุคคลภายนอก)/.test(raw);
    if (contactType === 'TENANT' && !forSomeoneElse) {
      return [{ type: 'text', text: 'ที่จอดมอเตอร์ไซค์สำหรับลูกหอจอดฟรีครับ' }];
    }
    if (contactType === 'NON_TENANT' && !claimsTenant) {
      return [{ type: 'text', text: 'ที่จอดมอเตอร์ไซค์สำหรับบุคคลภายนอกเดือนละ 300 บาทครับ\nสนใจเช่าพิมพ์แจ้งได้เลยครับ' }];
    }
    return [{ type: 'text', text: 'ที่จอดมอเตอร์ไซค์ ลูกหอจอดฟรีครับ\nบุคคลภายนอกเดือนละ 300 บาทครับ' }];
  }
  return [parkingButtonsMessage(options)];
}

function parkingButtonsMessage(options = {}) {
  let tenantData = '{}';
  let outsiderData = '{}';

  try {
    tenantData = JSON.stringify(
      buildParkingPostbackPayload({
        ...options,
        customerType: 'tenant'
      })
    );
    outsiderData = JSON.stringify(
      buildParkingPostbackPayload({
        ...options,
        customerType: 'outsider'
      })
    );
  } catch (err) {
    console.error('parkingButtonsMessage stringify error', err);
  }

  return {
    type: 'flex',
    altText: 'เลือกแพ็กเกจที่จอดรถ',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: '#1F4E79',
        paddingAll: '14px',
        contents: [
          {
            type: 'text',
            text: 'ที่จอดรถ',
            color: '#FFFFFF',
            weight: 'bold',
            size: 'lg'
          },
          {
            type: 'text',
            text: 'หากสนใจเช่าที่จอดรถ กดเลือกตัวเลือกด้านล่าง',
            color: '#DCE9F5',
            size: 'sm',
            margin: 'sm',
            wrap: true
          }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'md',
        contents: [
          {
            type: 'box',
            layout: 'baseline',
            contents: [
              { type: 'text', text: 'ลูกหอ', weight: 'bold', flex: 3, size: 'sm' },
              { type: 'text', text: '800 บาท/เดือน', flex: 4, size: 'sm', align: 'end' }
            ]
          },
          {
            type: 'text',
            text: 'สำหรับเช่าต่อเนื่องเกิน 3 เดือน หากเช่าไม่ต่อเนื่อง คิดค่าบริการ 200 บาท/ครั้ง',
            size: 'xs',
            color: '#5B6470',
            wrap: true
          },
          {
            type: 'box',
            layout: 'baseline',
            contents: [
              { type: 'text', text: 'บุคคลภายนอก', weight: 'bold', flex: 3, size: 'sm' },
              { type: 'text', text: '1,000 บาท/เดือน', flex: 4, size: 'sm', align: 'end' }
            ]
          }
        ]
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#1F4E79',
            action: {
              type: 'postback',
              label: 'สำหรับลูกหอ',
              data: tenantData,
              displayText: 'สนใจเช่าที่จอดรถ (ลูกหอ)'
            }
          },
          {
            type: 'button',
            style: 'secondary',
            action: {
              type: 'postback',
              label: 'บุคคลภายนอก',
              data: outsiderData,
              displayText: 'สนใจเช่าที่จอดรถ (บุคคลภายนอก)'
            }
          }
        ]
      }
    }
  };
}

function getN8nFridgeWebhook(env) {
  return env.N8N_FRIDGE_WEBHOOK_URL || '';
}

function getN8nFridgeReceivedWebhook(env) {
  return env.N8N_FRIDGE_RECEIVED_WEBHOOK || '';
}

function getN8nParkingWebhook(env) {
  return env.N8N_PARKING_WEBHOOK_URL || '';
}

async function notifyN8nFridge(env, payload) {
  const url = getN8nFridgeWebhook(env);
  if (!url) {
    console.warn('notifyN8nFridge: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nFridge: missing WORKER_SECRET');
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      console.error('notifyN8nFridge: non-200 response', res.status);
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nFridge error', err);
    return false;
  }
}

async function notifyN8nFridgeReceived(env, payload) {
  const url = getN8nFridgeReceivedWebhook(env);
  if (!url) {
    console.warn('notifyN8nFridgeReceived: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nFridgeReceived: missing WORKER_SECRET');
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      console.error('notifyN8nFridgeReceived: non-200 response', res.status);
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nFridgeReceived error', err);
    return false;
  }
}

async function notifyN8nParking(env, payload) {
  const url = getN8nParkingWebhook(env);
  if (!url) {
    console.warn('notifyN8nParking: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nParking: missing WORKER_SECRET');
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      console.error('notifyN8nParking: non-200 response', res.status);
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nParking error', err);
    return false;
  }
}

function getN8nTenantIdChangeWebhook(env) {
  return env.N8N_TENANT_ID_CHANGE_URL || env.N8N_POSTBACK_URL || '';
}

async function notifyN8nTenantIdChange(env, payload) {
  const url = getN8nTenantIdChangeWebhook(env);
  if (!url) {
    console.warn('notifyN8nTenantIdChange: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nTenantIdChange: missing WORKER_SECRET');
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      console.error('notifyN8nTenantIdChange: non-200 response', res.status);
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nTenantIdChange error', err);
    return false;
  }
}

function getN8nCheckinFlowWebhook(env) {
  return env.N8N_CHECKIN_FLOW_URL || env.N8N_CHECKINFLOW_URL || '';
}

function getN8nCheckinKeycardPhotoWebhook(env) {
  return env.N8N_CHECKIN_KEYCARD_PHOTO_URL || DEFAULT_N8N_CHECKIN_KEYCARD_PHOTO_WEBHOOK_URL;
}

async function enrichCheckinKeycardPhotoPayload(env, payload) {
  const messageId = String(payload?.imageMessageId || payload?.event?.message?.id || '').trim();
  if (!messageId) {
    return payload;
  }

  try {
    const imageDataUrl = await fetchLineImageAsDataUrl(env.LINE_ACCESS_TOKEN, messageId);
    const match = /^data:([^;,]+);base64,/.exec(imageDataUrl);
    const imageContentType = match?.[1] || '';
    return {
      ...payload,
      imageMessageId: messageId,
      imageDataUrl,
      imageContentType,
      image: {
        messageId,
        contentType: imageContentType,
        dataUrlField: 'imageDataUrl'
      }
    };
  } catch (err) {
    const error = String(err?.message || err);
    console.error('checkin keycard image content fetch failed', { messageId, error });
    return {
      ...payload,
      imageMessageId: messageId,
      imageFetchError: error,
      image: {
        messageId,
        fetchError: error
      }
    };
  }
}

async function notifyCheckinKeycardPhotoStatus(env, chatId, status) {
  if (!chatId) return false;
  const room = status?.roomId ? `ห้อง ${status.roomId}` : 'ห้องที่ระบุ';
  const reason = String(status?.reason || '').trim();
  const detail = String(status?.detail || '').trim();
  const suffix = detail ? `\nรายละเอียด: ${detail.slice(0, 300)}` : '';

  if (status?.ok) {
    return safeLinePushText(
      env.LINE_ACCESS_TOKEN,
      chatId,
      `บันทึกรูปคีย์การ์ดแล้ว ✅ ${room}\nส่งรูปเข้า webhook แล้ว (${status.webhookStatus || 'accepted'})`,
      'checkin_keycard_status_push_failed'
    );
  }

  return safeLinePushText(
    env.LINE_ACCESS_TOKEN,
    chatId,
    `ส่งรูปคีย์การ์ดไม่สำเร็จ ⚠️ ${room}\nสาเหตุ: ${reason || 'unknown'}${suffix}\nกรุณาส่งรูปอีกครั้ง หรือเปิด n8n execution ล่าสุดเพื่อตรวจสอบ`,
    'checkin_keycard_failure_push_failed'
  );
}

async function handleCheckinKeycardPhotoForward(env, opts) {
  const state = opts?.state || {};
  const payload = opts?.payload || {};
  const chatId = opts?.chatId || '';
  const groupId = opts?.groupId || '';
  const managerUserId = opts?.managerUserId || '';
  const userKey = opts?.userKey || '';
  const groupKey = opts?.groupKey || '';
  const userOnlyKey = opts?.userOnlyKey || '';
  const roomId = payload?.roomId || state?.roomId || '';

  const result = await notifyN8nCheckinKeycardPhoto(env, payload);
  console.log('checkin_keycard_photo_forward_result', {
    roomId,
    flowId: payload?.flowId || '',
    ok: !!result?.ok,
    status: result?.status || 0,
    reason: result?.reason || '',
    hasImageData: !!result?.hasImageData,
    imageFetchError: result?.imageFetchError || ''
  });

  if (result?.ok) {
    if (userKey) await kvDel(env, userKey);
    if (groupKey) await kvDel(env, groupKey);
    if (userOnlyKey) await kvDel(env, userOnlyKey);
    forgetCheckinKeycardWaitingPhotoState(groupId, managerUserId);
    await notifyCheckinKeycardPhotoStatus(env, chatId, {
      ok: true,
      roomId,
      webhookStatus: result.status ? `HTTP ${result.status}` : 'accepted'
    });
    return true;
  }

  await kvPut(env, groupKey, { ...state, ts: Date.now(), lastError: result }, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
  if (userKey) {
    await kvPut(env, userKey, { ...state, ts: Date.now(), lastError: result }, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
  }
  if (userOnlyKey) {
    await kvPut(env, userOnlyKey, { ...state, ts: Date.now(), lastError: result }, CHECKIN_KEYCARD_PHOTO_TTL_SECONDS);
  }
  rememberCheckinKeycardWaitingPhotoState(groupId, managerUserId, { ...state, ts: Date.now(), lastError: result });

  const reasonParts = [
    result?.reason || 'webhook_failed',
    result?.imageFetchError ? `imageFetchError=${result.imageFetchError}` : '',
    result?.status ? `HTTP ${result.status}` : ''
  ].filter(Boolean);
  await notifyCheckinKeycardPhotoStatus(env, chatId, {
    ok: false,
    roomId,
    reason: reasonParts.join(', '),
    detail: result?.bodyPreview || result?.error || ''
  });
  return false;
}

// CheckOut_Settle (n8n m2DbIQXVnJ8WO9aK) — ใบคำนวณ / เงินสดเช็คเอาท์ ใช้ x-mm-secret แบบ webhook เช็คเอาท์ตัวอื่น
async function notifyN8nCheckoutSettle(env, payload) {
  const url = env.N8N_CHECKOUT_SETTLE_URL || DEFAULT_N8N_CHECKOUT_SETTLE_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) console.error('checkout_settle_forward_non_200', res.status, payload?.intent || '');
    return res.ok;
  } catch (err) {
    console.error('checkout_settle_forward_error', String(err));
    return false;
  }
}

async function notifyN8nCheckinFlow(env, payload) {
  const url = getN8nCheckinFlowWebhook(env);
  if (!url) {
    console.warn('notifyN8nCheckinFlow: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nCheckinFlow: missing WORKER_SECRET');
  }

  try {
    const body = JSON.stringify(payload);
    console.log('notifyN8nCheckinFlow send', {
      url,
      intent: payload?.intent || '',
      roomId: payload?.roomId || '',
      hasEvent: !!payload?.event,
      hasImage: !!payload?.imageMessageId
    });
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nCheckinFlow: non-200 response', res.status, text.slice(0, 200));
    } else {
      console.log('notifyN8nCheckinFlow ok', { status: res.status, text: text.slice(0, 200) });
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nCheckinFlow error', err);
    return false;
  }
}

async function notifyN8nCheckinKeycardPhoto(env, payload) {
  const url = getN8nCheckinKeycardPhotoWebhook(env);
  if (!url) {
    console.warn('notifyN8nCheckinKeycardPhoto: missing webhook URL');
    return { ok: false, reason: 'missing_webhook_url', status: 0 };
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = getWorkerForwardSecret(env);
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nCheckinKeycardPhoto: missing WORKER_SECRET');
  }

  try {
    const enrichedPayload = await enrichCheckinKeycardPhotoPayload(env, payload);
    const body = JSON.stringify(enrichedPayload);
    console.log('notifyN8nCheckinKeycardPhoto send', {
      url,
      intent: enrichedPayload?.intent || '',
      flowId: enrichedPayload?.flowId || '',
      roomId: enrichedPayload?.roomId || '',
      hasImage: !!enrichedPayload?.imageMessageId,
      hasImageData: !!enrichedPayload?.imageDataUrl,
      imageContentType: enrichedPayload?.imageContentType || '',
      imageFetchError: enrichedPayload?.imageFetchError || ''
    });
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nCheckinKeycardPhoto: non-200 response', res.status, text.slice(0, 200));
    } else {
      console.log('notifyN8nCheckinKeycardPhoto ok', { status: res.status, text: text.slice(0, 200) });
    }
    return {
      ok: res.ok,
      reason: res.ok ? '' : 'webhook_non_200',
      status: res.status,
      bodyPreview: text.slice(0, 300),
      hasImageData: !!enrichedPayload?.imageDataUrl,
      imageFetchError: enrichedPayload?.imageFetchError || ''
    };
  } catch (err) {
    console.error('notifyN8nCheckinKeycardPhoto error', err);
    return {
      ok: false,
      reason: 'webhook_fetch_error',
      status: 0,
      error: String(err?.message || err)
    };
  }
}

function getCheckoutWebhook(env) {
  return env.N8N_CHECKOUT_START_WEBHOOK || env.N8N_CHECKOUT_FLOW_URL || DEFAULT_N8N_CHECKOUT_START_WEBHOOK;
}

function getReturnKeyWebhook(env) {
  return env.N8N_RETURN_KEY_WEBHOOK_URL || DEFAULT_N8N_RETURN_KEY_WEBHOOK_URL;
}

async function notifyN8nReturnKey(env, payload) {
  const url = getReturnKeyWebhook(env);
  if (!url) throw new Error('missing return key webhook URL');

  const headers = { 'Content-Type': 'application/json', 'accept': 'application/json' };
  const secret = env.WORKER_SECRET || env.MM_WORKER_SECRET || '';
  if (secret) headers['x-mm-secret'] = secret;

  console.log('return_key_webhook_req', { url, roomId: payload?.roomId || '', hasSecret: !!secret });

  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15000)
  });
  const text = await res.text().catch(() => '');
  console.log('return_key_webhook_res', {
    status: res.status,
    ok: res.ok,
    bodyPreview: text.slice(0, 300)
  });

  if (!res.ok) {
    throw new Error(`return key webhook error ${res.status} ${text.slice(0, 200)}`);
  }
  return true;
}

async function handleReturnKeyStart(env, opts) {
  const roomId = (opts?.roomId || '').toUpperCase();
  const text = opts?.text || '';
  const ev = opts?.event || {};
  const replyToken = opts?.replyToken || '';
  const userId = ev?.source?.userId || '';
  const ts = ev?.timestamp || Date.now();
  const chatId = getChatId(ev);
  const targetChatId = chatId || getChatId(ev) || '';

  console.log('return_key_trigger', { roomId, text: text.slice(0, 80), userId });

  if (!isReturnKeyAllowedLineUserId(userId)) {
    const denyText = 'คำสั่งคืนกุญแจใช้ได้เฉพาะผู้ได้รับสิทธิ์เท่านั้น';
    if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: denyText }]).catch(console.error);
    } else if (targetChatId) {
      await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, denyText).catch(console.error);
    }
    return true;
  }

  const ack = `รับคำขอคืนกุญแจห้อง ${roomId} แล้ว กำลังส่งให้เจ้าหน้าที่ตรวจสอบค่ะ`;
  if (replyToken) {
    try {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ack }]);
    } catch (e) {
      console.error('return_key_ack_fail', e);
      if (targetChatId) {
        try { await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, ack); } catch (e2) { console.error('return_key_ack_push_fail', e2); }
      }
    }
  } else if (chatId) {
    try { await linePushText(env.LINE_ACCESS_TOKEN, chatId, ack); }
    catch (e3) { console.error('return_key_ack_push_fail', e3); }
  }

  try {
    const payload = {
      source: 'LINE_TEXT',
      intent: 'return_key',
      roomId,
      lineUserId: userId,
      chatId: targetChatId || null,
      text,
      timestamp: ts
    };
    await notifyN8nReturnKey(env, payload);
    const finalText = `✅ ส่งคำขอคืนกุญแจห้อง ${roomId} เรียบร้อยแล้ว`;
    if (targetChatId) {
      await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, finalText).catch((err) => console.error('return_key_final_push_fail', err));
    } else if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: finalText }]).catch((err) => console.error('return_key_final_reply_fail', err));
    }
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err);
    console.error('return_key_start_failed', { roomId, err: errMsg });
    const failText = `ระบบมีปัญหา กรุณาลองใหม่ (return-key: ${errMsg.slice(0, 80)})`;
    if (targetChatId) {
      await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, failText).catch(console.error);
    } else if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: failText }]).catch(console.error);
    }
  }

  return true;
}

/**
 * Secret for the four n8n webhooks this worker calls directly
 * (checkout, co-admin, co-admin-cash-receiver, checkout-cash).
 *
 * They share one Header Auth credential in n8n keyed on x-mm-secret, so all
 * four have to send the same value. N8N_WEBHOOK_SECRET is dedicated to them;
 * WORKER_SECRET is the fallback and is also used by many unrelated endpoints.
 */
function n8nWebhookSecret(env) {
  return env.N8N_WEBHOOK_SECRET || env.WORKER_SECRET || env.MM_WORKER_SECRET || '';
}

/* =========================
 * Flood alert (n8n MM_FloodAlert)
 * n8n owns the alert state. The worker only forwards the card's buttons and the
 * water reports staff type in the MM API group, then replies with what n8n returns.
 * ========================= */
const FLOOD_POSTBACK_ACTIONS = {
  FLOOD_ACK: 'ack',
  FLOOD_SNOOZE: 'snooze',
  FLOOD_DETAIL: 'detail',
  FLOOD_REPORT: 'report'
};
const FLOOD_TEXT_COMMANDS = {
  'สถานะน้ำ': { action: 'status' },
  'น้ำขัง': { action: 'report', water: 'road' },
  'น้ำขังหน้าหอ': { action: 'report', water: 'road' },
  'น้ำท่วมซอย': { action: 'report', water: 'soi' },
  'น้ำเข้าหอ': { action: 'report', water: 'property' },
  'น้ำลดแล้ว': { action: 'report', water: 'none' }
};
const FLOOD_TEXT_RE = /^(สถานะน้ำ|น้ำขังหน้าหอ|น้ำขัง|น้ำท่วมซอย|น้ำเข้าหอ|น้ำลดแล้ว)(?:\s+([\s\S]*))?$/;

function parseFloodCommand(text) {
  const match = String(text || '').trim().match(FLOOD_TEXT_RE);
  if (!match) return null;
  return { ...FLOOD_TEXT_COMMANDS[match[1]], note: String(match[2] || '').trim().slice(0, 200) };
}

function isFloodGroupChat(env, chatId) {
  if (!chatId) return false;
  return getConfiguredGroupIds(env?.FLOOD_ALERT_GROUP_ID, [DEFAULT_FLOOD_ALERT_GROUP_ID]).includes(chatId);
}

// Escalation pushes go 1:1, so the tap may come from outside the group.
async function getLineDisplayName(env, ev) {
  const userId = ev?.source?.userId || '';
  if (!userId) return '';
  if (ev?.source?.groupId) return getLineGroupMemberName(env, ev.source.groupId, userId);
  try {
    const res = await fetch(`https://api.line.me/v2/bot/profile/${userId}`, {
      headers: { Authorization: `Bearer ${env.LINE_ACCESS_TOKEN}` }
    });
    if (!res.ok) return '';
    const profile = await res.json();
    return String(profile?.displayName || '');
  } catch (_) {
    return '';
  }
}

async function callN8nFloodAlert(env, payload) {
  const url = env.N8N_FLOOD_ALERT_URL || DEFAULT_N8N_FLOOD_ALERT_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(20000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      console.error('flood_alert_failed', { status: res.status, action: payload?.action });
      return null;
    }
    return data;
  } catch (err) {
    console.error('flood_alert_error', { action: payload?.action, err: String(err) });
    return null;
  }
}

async function handleFloodEvent(env, ev, replyToken, request) {
  const chatId = getChatId(ev);
  const displayName = await getLineDisplayName(env, ev);
  const result = await callN8nFloodAlert(env, {
    ...request,
    userId: ev?.source?.userId || '',
    groupId: ev?.source?.groupId || '',
    chatId,
    displayName,
    source: ev?.type === 'postback' ? 'line_postback' : 'line_message',
    eventId: ev?.webhookEventId || '',
    receivedAt: new Date().toISOString()
  });
  if (!result) {
    await replyOrPushText(env, replyToken, chatId, 'ระบบเตือนน้ำท่วมไม่ตอบสนอง กรุณากดหรือพิมพ์อีกครั้ง', 'flood_alert_failure_reply_failed');
    return;
  }
  const messages = Array.isArray(result.messages) ? result.messages.slice(0, 5) : [];
  if (messages.length && replyToken) {
    await lineReply(env.LINE_ACCESS_TOKEN, replyToken, messages)
      .catch((err) => console.error('flood_alert_reply_failed', String(err?.message || err)));
  }
}

/* =========================
 * Flood survey (n8n MM_FloodSurvey, Oct 2026)
 * Tenants answer in the chat by tapping postback buttons
 * (act=FSV&t=<room token>&q=<question>&a=<answer>). n8n records the answer and
 * returns the next question, which goes back on the reply token so it costs no
 * push quota. Push is only the fallback when the reply token is gone.
 * ========================= */
function parseFloodSurveyPostback(data) {
  if (String(data?.act || '').trim() !== FLOOD_SURVEY_POSTBACK_ACT) return null;
  return {
    token: String(data.t || '').trim(),
    question: String(data.q || '').trim(),
    answer: String(data.a || '').trim()
  };
}

async function callN8nFloodSurvey(env, payload) {
  const url = env.N8N_FLOOD_SURVEY_URL || DEFAULT_N8N_FLOOD_SURVEY_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      console.error('flood_survey_failed', { status: res.status, question: payload?.question });
      return null;
    }
    return data;
  } catch (err) {
    console.error('flood_survey_error', { question: payload?.question, err: String(err) });
    return null;
  }
}

async function handleFloodSurveyAnswer(env, ev, replyToken, answer) {
  const chatId = getChatId(ev);
  const result = await callN8nFloodSurvey(env, {
    ...answer,
    userId: ev?.source?.userId || '',
    eventId: ev?.webhookEventId || '',
    receivedAt: new Date().toISOString()
  });
  if (!result) {
    await replyOrPushText(env, replyToken, chatId, 'ขออภัยค่ะ ระบบบันทึกคำตอบขัดข้อง รบกวนกดตอบอีกครั้งนะคะ', 'flood_survey_failure_reply_failed');
    return;
  }
  const messages = Array.isArray(result.messages) ? result.messages.slice(0, 5) : [];
  if (messages.length) {
    await replyOrPushMessages(env, replyToken, chatId, messages, 'flood_survey_reply_failed');
  }
}

/** CheckOut_Notice workflow: records `แจ้งออก` notices and looks them up for `co`. */
async function callN8nCoNotice(env, payload) {
  const url = env.N8N_CO_NOTICE_WEBHOOK_URL || DEFAULT_N8N_CO_NOTICE_WEBHOOK_URL;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.ok) {
      console.error('co_notice_failed', { status: res.status, action: payload?.action, data });
      return null;
    }
    return data;
  } catch (err) {
    console.error('co_notice_error', { action: payload?.action, err: String(err) });
    return null;
  }
}

/**
 * Reason typed inline with `co` wins; otherwise use what staff recorded with
 * `แจ้งออก` since this room's last checkout. A failed lookup never blocks `co`.
 */
/** Send a co/ready shortcut to n8n CheckOut_Admin and acknowledge in the chat. */
async function dispatchCoAdminShortcut(env, { shortcut, reason, text, ev, replyToken, chatId, userId }) {
  const reasonInfo = await resolveMoveOutReason(env, shortcut.roomId, reason);
  const payload = {
    source: 'line_message',
    intent: 'co_admin_shortcut',
    shortcutType: shortcut.type,
    roomId: shortcut.roomId,
    outcome: shortcut.outcome,
    reason: reasonInfo.reason,
    command: shortcut.normalizedCommand,
    text,
    lineUserId: userId || null,
    chatId: chatId || null,
    sourceType: ev?.source?.type || null,
    replyToken: replyToken || null,
    eventId: ev?.webhookEventId || null,
    receivedAt: new Date().toISOString()
  };
  const webhookOk = await notifyN8nCoAdminWebhook(env, payload);
  const ackText = webhookOk
    ? [`Command received: ${shortcut.normalizedCommand}`, moveOutReasonLine(shortcut.roomId, reasonInfo)].join('\n')
    : 'Command received, but webhook failed';
  await replyOrPushText(env, replyToken, chatId, ackText, 'co_admin_ack_failed');
}

async function resolveMoveOutReason(env, roomId, inlineReason) {
  const inline = String(inlineReason || '').trim();
  if (inline) return { reason: inline, source: 'inline', notedAt: '' };
  const hit = await callN8nCoNotice(env, { action: 'lookup', roomId });
  const reason = String(hit?.reason || '').trim();
  if (reason) return { reason, source: 'notice', notedAt: String(hit?.notedAt || '') };
  return { reason: '', source: hit ? 'none' : 'lookup_failed', notedAt: '' };
}

function formatNoticeDate(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${Number(m[3])}/${Number(m[2])}` : '';
}

function moveOutReasonLine(roomId, info) {
  if (info?.reason) {
    const when = info.source === 'notice' ? formatNoticeDate(info.notedAt) : '';
    return `เหตุผลที่ย้ายออก: ${info.reason}${when ? ` (แจ้งไว้ ${when})` : ''}`;
  }
  return `ยังไม่มีเหตุผลย้ายออก พิมพ์ "แจ้งออก ${roomId} <เหตุผล>" เพิ่มได้`;
}

async function handleMoveOutNotice(env, { roomId, reason, userId, chatId, replyToken }) {
  const res = await callN8nCoNotice(env, {
    action: 'record',
    roomId,
    reason,
    lineUserId: userId || '',
    lineName: CAR_STAFF_NAMES[userId] || ''
  });

  let text;
  if (!res) {
    text = `❗บันทึกแจ้งออกห้อง ${roomId} ไม่สำเร็จ ลองพิมพ์ใหม่อีกครั้งค่ะ`;
  } else if (res.mode === 'flow') {
    text = `✅ บันทึกเหตุผลย้ายออก ห้อง ${roomId} ลงรายการเช็คเอาต์ที่เปิดอยู่แล้ว\nเหตุผล: ${reason}`;
  } else if (reason) {
    text = `✅ บันทึกแจ้งออก ห้อง ${roomId} แล้ว\nเหตุผล: ${reason}\nตอนพิมพ์ co ${roomId.toLowerCase()} ระบบจะใส่เหตุผลนี้ให้เอง`;
  } else {
    text = `✅ บันทึกแจ้งออก ห้อง ${roomId} แล้ว (ยังไม่มีเหตุผล)\nเพิ่มได้โดยพิมพ์ "แจ้งออก ${roomId} <เหตุผล>"`;
  }
  await replyOrPushText(env, replyToken, chatId, text, 'moveout_notice_reply_failed');
}

async function notifyN8nCheckoutStart(env, payload) {
  const url = getCheckoutWebhook(env);
  if (!url) throw new Error('missing checkout webhook URL');

  const headers = { 'Content-Type': 'application/json', 'accept': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;

  console.log('checkout_webhook_req', { url, roomId: payload?.roomId || '', hasSecret: !!secret });

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(15000)
    });
  } catch (e) {
    console.log('checkout_webhook_error', {
      message: e?.message,
      name: e?.name,
      stack: e?.stack ? String(e.stack).slice(0, 300) : ''
    });
    throw e;
  }

  const text = await res.text().catch(() => '');
  console.log('checkout_webhook_res', {
    status: res.status,
    ok: res.ok,
    location: res.headers.get('location'),
    bodyPreview: text.slice(0, 300)
  });

  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) {
    // If n8n returns plain text (e.g., "Workflow was started"), wrap it
    data = text ? { message: text } : null;
  }

  // Accept 200 even if n8n returns only { message: "Workflow was started" }
  const success = res.ok && (
    (data && data.ok === true) ||
    (data && typeof data.message === 'string' && /workflow was started/i.test(data.message)) ||
    (data && (data.flowId || data.mainUrl))
  );

  if (!success) {
    throw new Error(`checkout webhook error ${res.status} ${text.slice(0, 200)}`);
  }

  return {
    flowId: data?.flowId || data?.id || '',
    mainUrl: data?.mainUrl || data?.url || '',
    dueAt: data?.dueAt || data?.due || '',
    raw: data
  };
}

async function handleCheckoutStart(env, opts) {
  const roomId = (opts?.roomId || '').toUpperCase();
  const text = opts?.text || '';
  const ev = opts?.event || {};
  const replyToken = opts?.replyToken || '';
  const userId = ev?.source?.userId || '';
  const ts = ev?.timestamp || Date.now();
  const chatId = getChatId(ev);
  const targetChatId = chatId || getChatId(ev) || '';

  console.log('checkout_trigger', { roomId, text: text.slice(0, 80), userId });

  // Immediate ack to user to avoid silence while waiting for n8n
  if (replyToken) {
    const ack = `กำลังเริ่มขั้นตอนเช็คเอ้าท์ ห้อง ${roomId} โปรดรอสักครู่…`;
    try {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: ack }]);
    } catch (e) {
      console.error('checkout_ack_fail', e);
      if (targetChatId) {
        try { await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, ack); } catch (e2) { console.error('checkout_ack_push_fail', e2); }
      }
    }
  } else if (chatId) {
    try { await linePushText(env.LINE_ACCESS_TOKEN, chatId, `กำลังเริ่มขั้นตอนเช็คเอ้าท์ ห้อง ${roomId} โปรดรอสักครู่…`); }
    catch (e3) { console.error('checkout_ack_push_fail', e3); }
  }

  try {
    const reasonInfo = await resolveMoveOutReason(env, roomId, opts?.reason);
    const payload = {
      source: 'LINE_TEXT',
      roomId,
      lineUserId: userId,
      text,
      reason: reasonInfo.reason,
      timestamp: ts
    };
    if (opts?.shortcutType) {
      payload.intent = 'co_admin_shortcut';
      payload.shortcutType = opts.shortcutType;
      payload.outcome = opts?.outcome || null;
      payload.command = opts?.command || '';
    }
    const res = await notifyN8nCheckoutStart(env, payload);
    console.log('checkout_n8n_ok', { roomId, flowId: res?.flowId || '', mainUrl: res?.mainUrl ? 'yes' : 'no' });

    const lines = [
      `✅ เริ่มทำรายการเช็คเอ้าท์ ห้อง ${roomId} แล้ว`,
      moveOutReasonLine(roomId, reasonInfo),
      res?.dueAt ? `กำหนดตรวจ/ปิดงานภายใน: ${res.dueAt}` : '',
      res?.mainUrl ? `ลิงก์ติดตาม: ${res.mainUrl}` : ''
    ].filter(Boolean);

    const finalText = lines.join('\n');
    if (targetChatId) {
      await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, finalText).catch(err => console.error('checkout_final_push_fail', err));
    } else if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: finalText }]).catch(err => console.error('checkout_final_reply_fail', err));
    }
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err);
    console.error('checkout_start_failed', { roomId, err: errMsg });
    const failText = `ระบบมีปัญหา กรุณาลองใหม่ (checkout: ${errMsg.slice(0, 80)})`;
    if (targetChatId) {
      await linePushText(env.LINE_ACCESS_TOKEN, targetChatId, failText).catch(console.error);
    } else if (replyToken) {
      await lineReply(env.LINE_ACCESS_TOKEN, replyToken, [{ type: 'text', text: failText }]).catch(console.error);
    }
  }

  return true;
}

async function notifyN8nKeyWebhook(env, payload) {
  const url = env.N8N_RENT_KEY_URL || '';
  if (!url) {
    console.warn('notifyN8nKeyWebhook: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nKeyWebhook: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nKeyWebhook error', err);
    return false;
  }
}

async function notifyN8nKeyForgotWebhook(env, payload) {
  const url = env.N8N_KEY_FORGOT_WEBHOOK_URL || '';
  if (!url) {
    console.warn('notifyN8nKeyForgotWebhook: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = getWorkerForwardSecret(env);
  if (secret) {
    headers['x-worker-secret'] = secret;
  } else {
    console.warn('notifyN8nKeyForgotWebhook: missing worker forward secret');
  }

  try {
    const body = JSON.stringify(payload);
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nKeyForgotWebhook: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nKeyForgotWebhook error', err);
    return false;
  }
}

function getPrebookWebhookUrl(env) {
  return env.N8N_PREBOOK_WEBHOOK_URL || DEFAULT_N8N_PREBOOK_WEBHOOK_URL;
}

async function notifyN8nPrebookWebhook(env, payload) {
  const url = getPrebookWebhookUrl(env);
  if (!url) {
    console.warn('notifyN8nPrebookWebhook: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nPrebookWebhook: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nPrebookWebhook error', err);
    return false;
  }
}

function getPenaltyWebhook(env) {
  return env.PENALTY_WEBHOOK_URL || '';
}

const PENALTY_WEBHOOK_TIMEOUT_MS = 10 * 1000;

const DEFAULT_N8N_CHECKOUT_CASH2_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/co-admin-cash-receiver';

function getCheckoutCashWebhook(env, payload = {}) {
  const action = String(payload?.action || payload?.act || '').trim().toUpperCase();
  if (action === CHECKOUT_CASH2_ACTION) {
    return env.N8N_CHECKOUT_CASH2_WEBHOOK_URL || DEFAULT_N8N_CHECKOUT_CASH2_WEBHOOK_URL;
  }
  return env.N8N_CHECKOUT_CASH_WEBHOOK_URL || env.N8N_CHECKOUT_CASH_PAYMENT_WEBHOOK_URL || env.PENALTY_WEBHOOK_URL || '';
}

const DEFAULT_WARN_PAYMENT_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/warn-payment';

function getWarnPaymentWebhook(env) {
  return env.N8N_WARN_PAYMENT_WEBHOOK_URL || DEFAULT_WARN_PAYMENT_WEBHOOK_URL;
}

async function Penalty_webhook(env, payload, options = {}) {
  const target = String(options?.target || '').trim();
  const url = target === 'warn_payment'
    ? getWarnPaymentWebhook(env)
    : getPenaltyWebhook(env);
  if (!url) {
    console.warn('Penalty_webhook: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = getWorkerForwardSecret(env);
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort('penalty_webhook_timeout'), PENALTY_WEBHOOK_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('Penalty_webhook: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('Penalty_webhook error', err);
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

async function notifyN8nCheckoutCash(env, payload) {
  const url = getCheckoutCashWebhook(env, payload);
  if (!url) {
    console.warn('notifyN8nCheckoutCash: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || env.MM_WORKER_SECRET || '';
  if (secret) headers['x-worker-secret'] = secret;
  // n8n Header Auth on these webhooks matches x-mm-secret, same as checkout.
  const n8nSecret = n8nWebhookSecret(env);
  if (n8nSecret) headers['x-mm-secret'] = n8nSecret;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nCheckoutCash: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nCheckoutCash error', err);
    return false;
  }
}

async function notifyN8nExpense(env, payload) {
  const url = env.N8N_EXPENSE_WEBHOOK_URL || '';
  if (!url) {
    console.warn('notifyN8nExpense: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nExpense: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nExpense error', err);
    return false;
  }
}

async function notifyN8nCoAdminWebhook(env, payload) {
  const url = env.N8N_CO_ADMIN_WEBHOOK_URL || CO_ADMIN_WEBHOOK_URL;
  if (!url) {
    console.warn('notifyN8nCoAdminWebhook: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) headers['x-worker-secret'] = secret;
  // n8n Header Auth on these webhooks matches x-mm-secret, same as checkout.
  const n8nSecret = n8nWebhookSecret(env);
  if (n8nSecret) headers['x-mm-secret'] = n8nSecret;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nCoAdminWebhook: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nCoAdminWebhook error', err);
    return false;
  }
}

async function postToN8nCarWebhook(env, url, payload, label) {
  if (!url) {
    console.warn(label + ': missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      console.error(label + ': non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error(label + ' error', err);
    return false;
  }
}

async function notifyN8nCarLookup(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_LOOKUP_URL || '', payload, 'notifyN8nCarLookup');
}

async function notifyN8nCarSticker(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_STICKER_URL || '', payload, 'notifyN8nCarSticker');
}

async function notifyN8nCarRequest(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_REQUEST_URL || '', payload, 'notifyN8nCarRequest');
}

async function notifyN8nCarOutsiderRequest(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_OUTSIDER_REQUEST_URL || '', payload, 'notifyN8nCarOutsiderRequest');
}

async function notifyN8nCarRelease(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_RELEASE_URL || '', payload, 'notifyN8nCarRelease');
}

async function notifyN8nCheckinHorganice(env, payload) {
  return postToN8nCarWebhook(
    env,
    env.N8N_CHECKIN_HORGANICE_URL || DEFAULT_N8N_CHECKIN_HORGANICE_WEBHOOK_URL,
    payload,
    'notifyN8nCheckinHorganice'
  );
}

async function notifyN8nCarHorganice(env, payload) {
  return postToN8nCarWebhook(env, env.N8N_CAR_HORGANICE_URL || '', payload, 'notifyN8nCarHorganice');
}

async function notifyN8nCleaning(env, payload) {
  const url = env.N8N_CLEANING_WEBHOOK_URL || DEFAULT_N8N_CLEANING_WEBHOOK_URL;
  if (!url) {
    console.warn('notifyN8nCleaning: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = String(env.WORKER_SECRET || '').trim();
  if (!secret) {
    console.warn('notifyN8nCleaning: missing WORKER_SECRET');
    return false;
  }
  headers['x-worker-secret'] = secret;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nCleaning: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nCleaning error', err);
    return false;
  }
}

function getN8nBillManualWebhookUrl(env) {
  return env.N8N_BILL_MANUAL_WEBHOOK_URL || env.N8N_BILL_LINE_RECEIVER_URL || DEFAULT_N8N_BILL_MANUAL_WEBHOOK_URL;
}

async function notifyN8nBillManual(env, payload) {
  const url = getN8nBillManualWebhookUrl(env);
  if (!url) {
    console.warn('notifyN8nBillManual: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = String(env.N8N_RECEIVER_SECRET || env.WORKER_SECRET || env.MM_WORKER_SECRET || '').trim();
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nBillManual: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nBillManual error', err);
    return false;
  }
}

async function notifyN8nGroupImage(env, payload) {
  const url = 'https://n8n.srv1112305.hstgr.cloud/webhook/Receipt_Ledger';
  if (!url) {
    console.warn('notifyN8nGroupImage: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nGroupImage: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nGroupImage error', err);
    return false;
  }
}

async function notifyN8nChatLog(env, payload) {
  const url = env.N8N_CHAT_LOG_URL || 'https://n8n.srv1112305.hstgr.cloud/webhook/MM_LOG';
  if (!url) {
    console.warn('notifyN8nChatLog: missing webhook URL');
    return false;
  }

  const headers = { 'Content-Type': 'application/json' };
  const secret = env.WORKER_SECRET || '';
  if (secret) {
    headers['x-worker-secret'] = secret;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      console.error('notifyN8nChatLog: non-200 response', res.status, text.slice(0, 200));
    }
    return res.ok;
  } catch (err) {
    console.error('notifyN8nChatLog error', err);
    return false;
  }
}

/* -------------------------------------------------------
 * Chat log: one row per inbound event, one row per reply/push
 *
 * Every event is logged from the `finally` of the webhook loop, so images,
 * stickers, postbacks and follows land in LINE_CHAT_LOGS alongside text, and
 * `handler` records which route actually took the event ('unhandled' means it
 * fell through to the GAS catch-all with no automatic answer).
 *
 * Outbound rows are written by lineReply/linePush themselves. They have no
 * env or ctx, so the request's env/ctx and the event being handled travel in
 * AsyncLocalStorage. `inReplyTo` on an OUT row is the LogId of the IN row it
 * answers, which is what makes response time measurable.
 *
 * Messages the admin types in LINE OA Manager never reach the webhook and
 * cannot appear here; neither can pushes n8n or GAS send on their own.
 * ----------------------------------------------------- */
const chatLogContext = new AsyncLocalStorage();
const CHAT_LOG_TEXT_LIMIT = 1000;

function chatLogStaffIds(env) {
  return new Set(
    `${env?.CAR_ADMIN_LINE_USER_IDS || ''},${env?.STAFF_LINE_USER_IDS || ''}`
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

function describeInboundEvent(ev) {
  const m = ev?.message || {};
  switch (ev?.type) {
    case 'message':
      switch (m.type) {
        case 'text': return String(m.text || '').trim();
        case 'sticker': {
          const words = Array.isArray(m.keywords) ? m.keywords.slice(0, 3).join(', ') : '';
          return `(sticker ${m.packageId || ''}/${m.stickerId || ''}${words ? ` ${words}` : ''})`;
        }
        case 'file': return `(file ${m.fileName || ''})`;
        case 'location': return `(location ${m.title || ''} ${m.address || ''})`.replace(/\s+\)/, ')');
        default: return `(${m.type || 'message'})`;
      }
    case 'postback': {
      const params = ev?.postback?.params ? ` ${JSON.stringify(ev.postback.params)}` : '';
      return `${ev?.postback?.data || ''}${params}`;
    }
    default:
      return `(${ev?.type || 'event'})`;
  }
}

function defaultEventHandler(ev) {
  if (ev?.type === 'postback') {
    const data = String(ev?.postback?.data || '');
    let name = '';
    try {
      const parsed = JSON.parse(data);
      name = parsed?.act || parsed?.action || parsed?.type || '';
    } catch (_) {
      const params = new URLSearchParams(data);
      name = params.get('act') || params.get('action') || (data.includes('=') ? '' : data);
    }
    return `postback:${String(name || 'unknown').slice(0, 60)}`;
  }
  if (ev?.type === 'message') return ev?.message?.type === 'text' ? 'text' : `message:${ev?.message?.type || ''}`;
  return ev?.type || 'event';
}

function startEventLog(env, ev) {
  const userId = ev?.source?.userId || '';
  return {
    timestamp: new Date(ev?.timestamp || Date.now()).toISOString(),
    direction: 'IN',
    eventType: ev?.type || '',
    messageType: ev?.message?.type || '',
    text: describeInboundEvent(ev).slice(0, CHAT_LOG_TEXT_LIMIT),
    replyToken: ev?.replyToken || '',
    userId,
    groupId: ev?.source?.groupId || '',
    lineRoomId: ev?.source?.roomId || '',
    chatId: getChatId(ev),
    sourceType: ev?.source?.type || '',
    messageId: ev?.message?.id || '',
    quotedMessageId: ev?.message?.quotedMessageId || '',
    quoteToken: ev?.message?.quoteToken || '',
    webhookEventId: ev?.webhookEventId || '',
    logId: ev?.webhookEventId || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    isRedelivery: ev?.deliveryContext?.isRedelivery === true,
    contactHint: userId && chatLogStaffIds(env).has(userId) ? 'STAFF' : '',
    handler: '',
    outCount: 0
  };
}

function tagEventLog(handler) {
  const log = chatLogContext.getStore()?.eventLog;
  if (log) log.handler = handler;
}

function flushEventLog(env, ctx, log) {
  if (!log) return;
  // Quote fields are for the inbox only; MM_LOG keeps its column set.
  const { outCount, quotedMessageId, quoteToken, ...payload } = log;
  payload.handler = log.handler || defaultEventHandler({
    type: log.eventType,
    message: { type: log.messageType },
    postback: { data: log.eventType === 'postback' ? log.text : '' }
  });
  ctx.waitUntil(
    notifyN8nChatLog(env, payload).catch((err) => console.error('chat_log_inbound_failed', err))
  );
  ctx.waitUntil(
    recordInboxEvent(env, { ...payload, quotedMessageId, quoteToken }).catch((err) => console.error('inbox_inbound_failed', err))
  );
  if (log.sourceType === 'user' && log.messageType === 'image' && log.messageId) {
    ctx.waitUntil(keepLineImage(env, log.messageId).catch((err) => console.error('line_image_keep_failed', err)));
  }
}

/* -------------------------------------------------------
 * LINE Messaging API pass-through: /line/v2/bot/message/push etc.
 *
 * n8n and Apps Script push to customers straight to api.line.me, so the
 * staff inbox never saw those cards. They call this path instead, with the
 * same body and the same `Authorization: Bearer <channel token>`. The request
 * goes to LINE unchanged and LINE's answer comes back unchanged (status, body,
 * request-id / retry headers) so retries and error branches in n8n behave as
 * before. After a 2xx push to a user (U…) made with this OA's token, the
 * messages are logged like the worker's own pushes, without counting as a
 * staff answer (a rent reminder must not clear รอตอบ).
 * Optional header x-mm-handler names the sender in the chat log.
 * ----------------------------------------------------- */
const LINE_PROXY_PREFIX = '/line/v2/bot/';
const N8N_LINE_PROXY_PREFIX = '/line-proxy/v2/bot/';
const LINE_REPLY_TOKEN_TTL_MS = 10 * 60 * 1000;

async function rememberLineReplyTokens(env, events) {
  const db = env.INBOX_DB;
  if (!db) return;
  const now = Date.now();
  const tokens = events
    .filter(({ replyToken, source }) => replyToken && source?.type === 'user' && source.userId?.startsWith('U'))
    .map(({ replyToken, source }) => db.prepare(
      'INSERT OR REPLACE INTO reply_tokens (token, user_id, ts) VALUES (?1, ?2, ?3)'
    ).bind(replyToken, source.userId, now));
  if (tokens.length) {
    await db.batch([
      db.prepare('DELETE FROM reply_tokens WHERE ts < ?1').bind(now - LINE_REPLY_TOKEN_TTL_MS),
      ...tokens
    ]);
  }
}
const LINE_PROXY_FORWARD_HEADERS = ['authorization', 'content-type', 'x-line-retry-key'];
const LINE_PROXY_RETURN_HEADERS = ['content-type', 'x-line-request-id', 'x-line-accepted-request-id', 'retry-after'];

async function handleLineProxy(request, env, ctx, url) {
  const isN8n = url.pathname.startsWith(N8N_LINE_PROXY_PREFIX);
  if (request.method !== 'POST' && (isN8n || request.method !== 'GET')) {
    return new Response(JSON.stringify({ message: 'method not allowed' }), { status: 405, headers: { 'content-type': 'application/json' } });
  }
  const linePath = url.pathname.slice(isN8n ? '/line-proxy'.length : '/line'.length);
  if (isN8n) {
    if (!['/v2/bot/message/push', '/v2/bot/message/reply'].includes(linePath)) {
      return Response.json({ message: 'not found' }, { status: 404 });
    }
    const token = request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
    if (!env.LINE_ACCESS_TOKEN || token !== env.LINE_ACCESS_TOKEN) {
      return Response.json({ message: 'unauthorized' }, { status: 401 });
    }
  }
  // ?src=<workflow> names the sender in the chat log; LINE never sees it.
  const src = url.searchParams.get('src') || '';
  const lineSearch = new URLSearchParams(url.search);
  lineSearch.delete('src');
  const qs = lineSearch.toString();
  const target = `https://api.line.me${linePath}${qs ? `?${qs}` : ''}`;
  const headers = {};
  for (const h of LINE_PROXY_FORWARD_HEADERS) {
    const v = request.headers.get(h);
    if (v) headers[h] = v;
  }
  const body = isN8n ? await request.arrayBuffer() : request.method === 'POST' ? await request.text() : undefined;

  let res;
  try {
    res = await fetch(target, { method: request.method, headers, body, redirect: isN8n ? 'manual' : 'follow' });
  } catch (err) {
    console.error('line_proxy_fetch_failed', err);
    return new Response(JSON.stringify({ message: 'line proxy could not reach LINE' }), { status: 502, headers: { 'content-type': 'application/json' } });
  }
  const out = new Headers();
  for (const h of LINE_PROXY_RETURN_HEADERS) {
    const v = res.headers.get(h);
    if (v) out.set(h, v);
  }

  if (isN8n) {
    if (res.ok && request.headers.get('x-inbox-skip') !== '1') {
      ctx.waitUntil(logN8nLineMessage(env, linePath, body, res.clone())
        .catch((err) => console.error('n8n_proxy_log_failed', err)));
    }
    return new Response(res.body, { status: res.status, headers: out });
  }

  const resText = await res.text();
  if (res.ok && linePath === '/v2/bot/message/push' && body) {
    ctx.waitUntil(logProxiedPush(env, request, body, resText, src)
      .catch((err) => console.error('line_proxy_log_failed', err)));
  }
  return new Response(resText, { status: res.status, headers: out });
}

async function logN8nLineMessage(env, linePath, bytes, response) {
  const db = env.INBOX_DB;
  if (!db) return;
  const body = JSON.parse(new TextDecoder().decode(bytes));
  let userId = body.to;
  if (linePath === '/v2/bot/message/reply') {
    if (typeof body.replyToken !== 'string') return;
    userId = await db.prepare('SELECT user_id FROM reply_tokens WHERE token = ?1 AND ts >= ?2')
      .bind(body.replyToken, Date.now() - LINE_REPLY_TOKEN_TTL_MS).first('user_id');
  }
  if (typeof userId !== 'string' || !userId.startsWith('U') || !Array.isArray(body.messages) || !body.messages.length) return;
  const sent = await sentMessagesOf(response);
  if (!sent[0]?.id) return;

  await recordInboxOutbound(env, {
    timestamp: new Date().toISOString(),
    userId,
    sourceType: 'user',
    messageType: body.messages.map((message) => message?.type || '').join(','),
    text: summarizeOutboundMessages(body.messages),
    logId: `n8n:${sent[0].id}`,
    handler: 'n8n_proxy'
  }, 'bot', body.messages, sent, '', { countsAsReply: false });
}

async function logProxiedPush(env, request, bodyText, resText, src = '') {
  const auth = String(request.headers.get('authorization') || '');
  // Only this OA's pushes belong in its inbox.
  if (!env.LINE_ACCESS_TOKEN || auth.replace(/^Bearer\s+/i, '').trim() !== String(env.LINE_ACCESS_TOKEN).trim()) return;
  let body;
  try { body = JSON.parse(bodyText); } catch (_) { return; }
  const to = String(body?.to || '');
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  if (!to.startsWith('U') || !messages.length) return;
  let sent = [];
  try { sent = JSON.parse(resText)?.sentMessages || []; } catch (_) {}
  const handler = String(request.headers.get('x-mm-handler') || (src ? `n8n:${src}` : 'line_proxy')).slice(0, 60);
  const payload = {
    timestamp: new Date().toISOString(),
    direction: 'OUT',
    eventType: 'push',
    messageType: messages.map((m) => m?.type || '').join(','),
    text: summarizeOutboundMessages(messages),
    replyToken: '',
    userId: to,
    groupId: '',
    lineRoomId: '',
    chatId: to,
    sourceType: 'user',
    messageId: '',
    logId: `proxy:${(Array.isArray(sent) && sent[0]?.id) || `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`}`,
    inReplyTo: '',
    contactHint: chatLogStaffIds(env).has(to) ? 'STAFF' : '',
    handler
  };
  await Promise.all([
    notifyN8nChatLog(env, payload).catch((err) => console.error('line_proxy_chat_log_failed', err)),
    recordInboxOutbound(env, payload, 'bot', messages, sent, '', { countsAsReply: false })
  ]);
}

function summarizeOutboundMessages(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((msg) => {
      if (msg?.type === 'text') return String(msg.text || '');
      // Same shape as an inbound sticker, so the inbox shows the picture.
      if (msg?.type === 'sticker') return `(sticker ${msg.packageId}/${msg.stickerId})`;
      if (msg?.altText) return `[${msg.type}] ${msg.altText}`;
      return `[${msg?.type || 'message'}]`;
    })
    .join('\n---\n')
    .slice(0, CHAT_LOG_TEXT_LIMIT);
}

// LINE answers a push/reply with the id and quote token of each message sent;
// the inbox keeps them so customers' replies to bot messages can be shown.
async function sentMessagesOf(res) {
  try {
    const body = await res.json();
    return Array.isArray(body?.sentMessages) ? body.sentMessages : [];
  } catch (_) {
    return [];
  }
}

function logOutboundMessages(kind, to, messages, sent = []) {
  const store = chatLogContext.getStore();
  if (!store?.env || !store?.ctx) return;
  const inbound = store.eventLog || null;
  const target = kind === 'reply' ? (inbound?.chatId || '') : String(to || '');
  const userId = kind === 'reply'
    ? (inbound?.userId || '')
    : (target.startsWith('U') ? target : '');
  const seq = inbound ? ++inbound.outCount : 0;
  const payload = {
    timestamp: new Date().toISOString(),
    direction: 'OUT',
    eventType: kind,
    messageType: (Array.isArray(messages) ? messages : []).map((m) => m?.type || '').join(','),
    text: summarizeOutboundMessages(messages),
    replyToken: '',
    userId,
    groupId: target.startsWith('C') ? target : '',
    lineRoomId: target.startsWith('R') ? target : '',
    chatId: target,
    sourceType: target.startsWith('C') ? 'group' : target.startsWith('R') ? 'room' : 'user',
    messageId: '',
    logId: inbound ? `${inbound.logId}:out${seq}` : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    inReplyTo: inbound?.logId || '',
    contactHint: userId && chatLogStaffIds(store.env).has(userId) ? 'STAFF' : '',
    handler: store.handler || inbound?.handler || defaultEventHandler({ type: inbound?.eventType, message: { type: inbound?.messageType } }) || 'worker'
  };
  store.ctx.waitUntil(
    notifyN8nChatLog(store.env, payload).catch((err) => console.error('chat_log_outbound_failed', err))
  );
  // store.author is set by the inbox when a staff member sends.
  store.ctx.waitUntil(
    recordInboxOutbound(store.env, payload, store.author || 'bot', messages, sent, store.quotedId).catch((err) => console.error('inbox_outbound_failed', err))
  );
}

/* -------------------------------------------------------
 * Repair tickets (แจ้งซ่อม)
 *
 * Tenant, 1:1 chat:  แจ้งซ่อม → pick category → describe → photos/videos
 *   (optional) → pick how the technician may enter → ticket number.
 * Staff group:       ticket card with รับงาน / ซ่อมเสร็จ, plus the photos.
 * Tenant again:      ซ่อมเสร็จ asks ใช้ได้แล้ว / ยังมีปัญหา; ยังมีปัญหา reopens.
 *
 * The worker owns every LINE message; n8n (webhook `repair`) only reads
 * Overview for the room and reads/writes Management!Repairs, answering with
 * the ticket row. Photos are never copied: the staff group gets LINE image
 * messages whose URLs point at /media/line/<id> here, a signed proxy to the
 * tenant's original LINE content.
 * ----------------------------------------------------- */
const REPAIR_FLOW_TTL_SECONDS = 30 * 60;
const REPAIR_URGENT_DEDUPE_SECONDS = 10 * 60;
const REPAIR_MAX_MEDIA = 8;
const DEFAULT_REPAIR_WEBHOOK_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/repair';
const DEFAULT_REPAIR_STAFF_GROUP_ID = 'C355d5b5c8a01d88bf61296b4e10f1575';

const REPAIR_CATEGORIES = [
  { key: 'FIX_AC', label: 'แอร์' },
  { key: 'FIX_WATER', label: 'น้ำ/ท่อรั่ว' },
  { key: 'FIX_BATH', label: 'ห้องน้ำ/สุขภัณฑ์' },
  { key: 'FIX_ELECTRIC', label: 'ไฟ/ปลั๊ก' },
  { key: 'FIX_HEATER', label: 'น้ำอุ่น' },
  { key: 'FIX_DOOR', label: 'ประตู/กุญแจ/หน้าต่าง' },
  { key: 'FIX_NET', label: 'เน็ต/WiFi' },
  { key: 'FIX_FURN', label: 'เฟอร์นิเจอร์/อุปกรณ์' },
  { key: 'FIX_PEST', label: 'มด/แมลง' },
  { key: 'FIX_SMELL', label: 'กลิ่น/เสียง' },
  { key: 'FIX_OTHER', label: 'อื่น ๆ' }
];
const REPAIR_ENTRY_LABELS = {
  ANYTIME: 'เข้าห้องได้เลยถ้าไม่อยู่',
  APPOINT: 'นัดก่อนเข้าห้อง'
};

function repairCategoryLabel(key) {
  return REPAIR_CATEGORIES.find((c) => c.key === key)?.label || 'อื่น ๆ';
}

function repairFlowKey(userId) {
  const id = String(userId || '').trim();
  return id ? `repair:flow:${id}` : '';
}

function repairSeedKey(userId) {
  const id = String(userId || '').trim();
  return id ? `repair:seed:${id}` : '';
}

function getRepairWebhookUrl(env) {
  return env?.REPAIR_WEBHOOK_URL || DEFAULT_REPAIR_WEBHOOK_URL;
}

function getRepairStaffGroupId(env) {
  return String(env?.REPAIR_STAFF_GROUP_ID || env?.CAR_STAFF_GROUP_ID || DEFAULT_REPAIR_STAFF_GROUP_ID).trim();
}

// `แจ้งซ่อม` alone (rich menu) or `แจ้งซ่อม <อาการ>`.
function parseRepairCommand(text) {
  const m = /^\s*แจ้ง\s*ซ่อม\s*[:：-]?\s*([\s\S]*)$/.exec(String(text || ''));
  if (!m) return null;
  return { seed: m[1].trim() };
}

const REPAIR_DIRECT_RE = /(แจ้งซ่อม|ช่างมาดู|เรียกช่าง|ให้ช่าง|ซ่อมให้|มาซ่อม|น้ำไม่ไหล|น้ำรั่ว|น้ำหยด|น้ำซึม|น้ำท่วม|น้ำขัง|น้ำไหลอ่อน|ไฟดับ|ไฟไม่ติด|ไฟกระพริบ|ไฟตก|ไฟช็อต|ไฟดูด|มีมด|มดขึ้น|มดเยอะ|แมลงสาบ|ปลวก|ตัวเรือด|กลิ่นท่อ)/i;
const REPAIR_OBJECT_PROBLEM_RE = new RegExp(
  '(แอร์|ท่อ|ก๊อก|ฝักบัว|ชักโครก|โถส้วม|ส้วม|สายชำระ|อ่างล้าง|ซิงค์|หลอดไฟ|ไฟในห้อง|ไฟห้อง|ปลั๊ก|เบรกเกอร์|เบรคเกอร์|สวิตช์|สวิทช์|เครื่องทำน้ำอุ่น|น้ำอุ่น|ประตู|ลูกบิด|กลอน|หน้าต่าง|มุ้งลวด|ผ้าม่าน|ราวม่าน|ตู้เสื้อผ้า|เตียง|ที่นอน|ตู้เย็น|ทีวี|พัดลม|เน็ต|wifi|wi-fi|ไวไฟ|วายฟาย|เพดาน|ผนัง|กำแพง|กระเบื้อง|ลิฟต์|ลิฟท์|เครื่องซักผ้า|คีย์การ์ด|ที่กดน้ำ|ตู้น้ำ)' +
  '.{0,20}' +
  '(ไม่เย็น|ไม่ติด|ไม่ทำงาน|ไม่ไหล|ไหลอ่อน|ไม่อุ่น|ไม่ร้อน|ใช้ไม่ได้|ใช่ไม่ได้|ใช้งานไม่ได้|เชื่อมไม่ได้|เชื่อมต่อไม่ได้|เข้าไม่ได้|เปิดไม่ได้|ปิดไม่ได้|ปิดไม่สนิท|ล็อคไม่ได้|ล็อกไม่ได้|หลุด|เสีย(?!ง|ค่า|เงิน|เวลา)|พัง|ชำรุด|หัก|แตก|ร้าว|รั่ว|หยด|ซึม|ตัน|อุดตัน|ดับ|กระพริบ|ช็อต|ชอต|มีเสียง|เสียงดัง|เหม็น|มีกลิ่น|ขึ้นรา|เป็นรา|สนิม|บวม|ไหลตลอด|ไหลไม่หยุด|ไม่หยุด|ช้ามาก|ไม่มีสัญญาณ|เปิดไม่ติด)',
  'i'
);

// Tuned on LINE_CHAT_LOGS (Apr–Sep 2026): the tenant only ever gets a
// "เปิดเรื่องแจ้งซ่อมไหม?" question from this, so recall matters more than a
// stray noise complaint being asked once.
function detectRepairIntent(text) {
  const t = String(text || '').trim();
  if (t.length < 4) return false;
  return REPAIR_DIRECT_RE.test(t) || REPAIR_OBJECT_PROBLEM_RE.test(t);
}

const REPAIR_URGENT_RE = /(ไฟดูด|ไฟช็อต|ไฟชอต|ไฟรั่ว|ประกายไฟ|มีควัน|ควันขึ้น|ควันออก|ไฟไหม้|กลิ่นไหม้|ไหม้แล้ว|กลิ่นแก๊ส|แก๊สรั่ว|น้ำท่วม|ติดในลิฟ|ติดลิฟ|ลิฟต์ค้าง|ลิฟท์ค้าง)/i;

function isUrgentRepairText(text) {
  return REPAIR_URGENT_RE.test(String(text || ''));
}

function guessRepairCategory(text) {
  const t = String(text || '').toLowerCase();
  if (/แอร์/.test(t)) return 'FIX_AC';
  if (/น้ำอุ่น/.test(t)) return 'FIX_HEATER';
  if (/เน็ต|wifi|wi-fi|ไวไฟ|วายฟาย/.test(t)) return 'FIX_NET';
  if (/มด|แมลง|ปลวก|ตัวเรือด/.test(t)) return 'FIX_PEST';
  if (/ชักโครก|ส้วม|สายชำระ|อ่างล้าง|ซิงค์|ฝักบัว/.test(t)) return 'FIX_BATH';
  if (/น้ำ|ท่อ|ก๊อก/.test(t)) return 'FIX_WATER';
  if (/ไฟ|ปลั๊ก|เบรกเกอร์|เบรคเกอร์|สวิตช์|สวิทช์/.test(t)) return 'FIX_ELECTRIC';
  if (/ประตู|ลูกบิด|กลอน|กุญแจ|คีย์การ์ด|หน้าต่าง|มุ้งลวด/.test(t)) return 'FIX_DOOR';
  if (/กลิ่น|เหม็น|เสียง/.test(t)) return 'FIX_SMELL';
  if (/ตู้|เตียง|ที่นอน|ตู้เย็น|ทีวี|พัดลม|ม่าน/.test(t)) return 'FIX_FURN';
  return '';
}

function repairQuickReplyItem(label, data, displayText) {
  return {
    type: 'action',
    action: { type: 'postback', label: label.slice(0, 20), data, displayText: displayText || label }
  };
}

function buildRepairCategoryMessage(flow, intro = '') {
  const suggested = flow?.suggestedCategory || '';
  const ordered = suggested
    ? [REPAIR_CATEGORIES.find((c) => c.key === suggested), ...REPAIR_CATEGORIES.filter((c) => c.key !== suggested)]
    : REPAIR_CATEGORIES;
  const lines = [intro || '🔧 แจ้งซ่อม', 'เลือกหมวดของปัญหาจากปุ่มด้านล่างได้เลยค่ะ'];
  if (flow?.description) lines.push('', `อาการ: ${flow.description}`);
  return {
    type: 'text',
    text: lines.join('\n'),
    quickReply: {
      items: [
        ...ordered.filter(Boolean).map((c) => repairQuickReplyItem(c.label, `act=REPAIR_CAT&c=${c.key}`, `หมวด: ${c.label}`)),
        repairQuickReplyItem('ยกเลิก', 'act=REPAIR_CANCEL', 'ยกเลิกแจ้งซ่อม')
      ].slice(0, 13)
    }
  };
}

function buildRepairDescriptionPrompt(flow) {
  return {
    type: 'text',
    text: `หมวด: ${repairCategoryLabel(flow.category)}\nพิมพ์อาการสั้น ๆ ได้เลยค่ะ เช่น "แอร์มีน้ำหยดตรงช่องลม ตั้งแต่เมื่อวาน"`,
    quickReply: { items: [repairQuickReplyItem('ยกเลิก', 'act=REPAIR_CANCEL', 'ยกเลิกแจ้งซ่อม')] }
  };
}

function buildRepairMediaPrompt(flow, intro = '') {
  const count = Array.isArray(flow?.media) ? flow.media.length : 0;
  const head = intro || (count
    ? `ได้รับรูป/คลิปแล้ว ${count} ไฟล์ ส่งเพิ่มได้อีก หรือเลือกด้านล่างเพื่อส่งเรื่อง`
    : 'ส่งรูปหรือคลิปจุดที่มีปัญหาได้เลยค่ะ (ถ้ามี)\nแล้วเลือกว่าให้ช่างเข้าห้องแบบไหน เพื่อส่งเรื่อง');
  return {
    type: 'text',
    text: head,
    quickReply: {
      items: [
        repairQuickReplyItem(`✅ ${REPAIR_ENTRY_LABELS.ANYTIME}`, 'act=REPAIR_SUBMIT&e=ANYTIME', REPAIR_ENTRY_LABELS.ANYTIME),
        repairQuickReplyItem(`📅 ${REPAIR_ENTRY_LABELS.APPOINT}`, 'act=REPAIR_SUBMIT&e=APPOINT', REPAIR_ENTRY_LABELS.APPOINT),
        repairQuickReplyItem('ยกเลิก', 'act=REPAIR_CANCEL', 'ยกเลิกแจ้งซ่อม')
      ]
    }
  };
}

function nextRepairPrompt(flow) {
  if (!flow.category) return buildRepairCategoryMessage(flow);
  if (!flow.description) return buildRepairDescriptionPrompt(flow);
  return buildRepairMediaPrompt(flow);
}

async function saveRepairFlow(env, userId, flow) {
  await kvPut(env, repairFlowKey(userId), { ...flow, ts: Date.now() }, REPAIR_FLOW_TTL_SECONDS);
}

async function getRepairFlow(env, userId) {
  const key = repairFlowKey(userId);
  if (!key) return null;
  const flow = await kvGet(env, key);
  return flow && flow.state === 'repair' ? flow : null;
}

async function startRepairFlow(env, ev, replyToken, seedText = '', source = 'menu') {
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);
  if (ev?.source?.type !== 'user' || !userId) {
    await replyOrPushText(env, replyToken, chatId, 'แจ้งซ่อมได้ในแชตส่วนตัวกับ Mama Mansion นะคะ', 'repair_group_refused');
    return;
  }
  const seed = String(seedText || '').trim().slice(0, 500);
  const flow = {
    state: 'repair',
    source,
    category: '',
    suggestedCategory: guessRepairCategory(seed),
    description: seed,
    urgent: isUrgentRepairText(seed),
    media: [],
    roomId: ''
  };
  await saveRepairFlow(env, userId, flow);
  await replyOrPushMessages(env, replyToken, chatId, [buildRepairCategoryMessage(flow)], 'repair_start_reply_failed');
}

// Consumes text while a repair flow is waiting for it. Returns true when handled.
async function handleRepairFlowText(env, ctx, ev, replyToken, textIn, flow) {
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);
  const text = String(textIn || '').trim();
  if (!text) return false;
  if (/^(ยกเลิก|cancel)$/i.test(text)) {
    await kvDel(env, repairFlowKey(userId));
    await replyOrPushText(env, replyToken, chatId, 'ยกเลิกแจ้งซ่อมแล้วค่ะ', 'repair_cancel_reply_failed');
    return true;
  }

  if (flow.step === 'room') {
    const room = parseRoomToken(text.replace(/ห้อง|\s+/g, ''));
    if (!room) {
      await replyOrPushText(env, replyToken, chatId, 'พิมพ์เลขห้องให้ถูกต้อง เช่น A305 หรือ B512 ค่ะ', 'repair_room_retry_failed');
      return true;
    }
    await submitRepairFlow(env, ctx, ev, replyToken, { ...flow, roomId: room }, flow.entry || 'APPOINT');
    return true;
  }

  const next = { ...flow };
  if (isUrgentRepairText(text)) next.urgent = true;
  if (!next.description) {
    next.description = text.slice(0, 500);
  } else {
    next.description = `${next.description}\n${text}`.slice(0, 1000);
  }
  if (!next.category && !next.suggestedCategory) next.suggestedCategory = guessRepairCategory(next.description);
  await saveRepairFlow(env, userId, next);
  const prompt = next.category ? buildRepairMediaPrompt(next, 'รับรายละเอียดแล้วค่ะ ส่งรูปหรือคลิปเพิ่มได้ หรือเลือกด้านล่างเพื่อส่งเรื่อง') : nextRepairPrompt(next);
  await replyOrPushMessages(env, replyToken, chatId, [prompt], 'repair_text_reply_failed');
  return true;
}

// Photos and videos sent while a repair flow is open. Returns true when handled.
async function handleRepairFlowMedia(env, ev, replyToken, flow) {
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);
  const m = ev?.message || {};
  const media = Array.isArray(flow.media) ? [...flow.media] : [];
  if (media.length < REPAIR_MAX_MEDIA && m.id) media.push({ id: m.id, type: m.type });
  const next = { ...flow, media };
  await saveRepairFlow(env, userId, next);
  // LINE delivers an album as one event per photo: answer the first and
  // then only every few, so the tenant is not buried in acknowledgements.
  if (media.length === 1 || media.length % 4 === 0 || media.length >= REPAIR_MAX_MEDIA) {
    await replyOrPushMessages(env, replyToken, chatId, [nextRepairPrompt(next)], 'repair_media_reply_failed');
  }
  return true;
}

async function callRepairWebhook(env, body) {
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(getRepairWebhookUrl(env), { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await res.text().catch(() => '');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (Array.isArray(data)) data = data[0] || null;
    if (!res.ok || !data) {
      console.error('repair_webhook_failed', { status: res.status, body: text.slice(0, 300) });
      return { ok: false, data: null };
    }
    return { ok: true, data };
  } catch (err) {
    console.error('repair_webhook_error', String(err?.message || err));
    return { ok: false, data: null };
  }
}

function currentWorkerOrigin() {
  return chatLogContext.getStore()?.origin || '';
}

async function signRepairMedia(env, messageId, kind) {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(String(env?.LINE_CHANNEL_SECRET || '')),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`line-media:${messageId}:${kind}`));
  return Array.from(new Uint8Array(sig)).slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function repairMediaUrl(env, origin, messageId, kind) {
  const sig = await signRepairMedia(env, messageId, kind);
  return `${origin}/media/line/${encodeURIComponent(messageId)}?k=${kind}&s=${sig}`;
}

// LINE deletes message content after a while, so slips and photos in Mama Inbox
// went blank (Kaopan 2026-11-30, B209 deposit slip from October). Keep a copy in
// KV the first time we fetch it; images are also fetched when they arrive.
const LINE_MEDIA_KV_MAX = 20 * 1024 * 1024;

async function lineMediaBytes(env, messageId, kind) {
  const key = `line-media:${messageId}:${kind}`;
  if (env.KV) {
    const hit = await env.KV.getWithMetadata(key, 'arrayBuffer').catch(() => null);
    if (hit?.value) return { ok: true, bytes: hit.value, type: hit.metadata?.type || 'image/jpeg' };
  }
  const upstream = await fetch(
    `https://api-data.line.me/v2/bot/message/${messageId}/content${kind === 'preview' ? '/preview' : ''}`,
    { headers: { Authorization: `Bearer ${env.LINE_ACCESS_TOKEN}` } }
  );
  if (!upstream.ok) return { ok: false, status: upstream.status };
  const bytes = await upstream.arrayBuffer();
  const type = upstream.headers.get('content-type') || 'application/octet-stream';
  if (env.KV && bytes.byteLength > 0 && bytes.byteLength <= LINE_MEDIA_KV_MAX) {
    await env.KV.put(key, bytes, { metadata: { type } }).catch((err) => console.error('line_media_cache_failed', { messageId, kind, error: String(err?.message || err) }));
  }
  return { ok: true, bytes, type };
}

// Called for every image a user sends, so the copy exists before LINE drops it.
async function keepLineImage(env, messageId) {
  if (!/^\d{5,25}$/.test(String(messageId || ''))) return;
  await lineMediaBytes(env, messageId, 'preview');
  await lineMediaBytes(env, messageId, 'content');
}

// GET /media/line/<messageId>?k=content|preview&s=<sig>
async function serveSignedLineMedia(request, env, url) {
  const messageId = decodeURIComponent(url.pathname.slice('/media/line/'.length));
  const kind = url.searchParams.get('k') === 'preview' ? 'preview' : 'content';
  if (!/^\d{5,25}$/.test(messageId)) return new Response('Not found', { status: 404 });
  const expected = await signRepairMedia(env, messageId, kind);
  if (url.searchParams.get('s') !== expected) return new Response('Forbidden', { status: 403 });
  const got = await lineMediaBytes(env, messageId, kind);
  if (!got.ok) return new Response('Gone', { status: got.status === 404 ? 410 : 502 });
  return new Response(request.method === 'HEAD' ? null : got.bytes, {
    status: 200,
    headers: {
      'content-type': got.type,
      'cache-control': 'private, max-age=86400'
    }
  });
}

async function buildRepairMediaMessages(env, origin, media) {
  if (!origin) return [];
  const out = [];
  for (const item of (Array.isArray(media) ? media : []).slice(0, 4)) {
    if (item.type === 'video') {
      out.push({
        type: 'video',
        originalContentUrl: await repairMediaUrl(env, origin, item.id, 'content'),
        previewImageUrl: await repairMediaUrl(env, origin, item.id, 'preview')
      });
    } else {
      out.push({
        type: 'image',
        originalContentUrl: await repairMediaUrl(env, origin, item.id, 'content'),
        previewImageUrl: await repairMediaUrl(env, origin, item.id, 'preview')
      });
    }
  }
  return out;
}

function repairStatusLabel(status) {
  return ({
    OPEN: 'รอรับงาน',
    ACCEPTED: 'รับงานแล้ว',
    DONE: 'ซ่อมเสร็จ รอผู้เช่ายืนยัน',
    CLOSED: 'ปิดงาน',
    REOPENED: 'ผู้เช่าแจ้งว่ายังมีปัญหา'
  })[status] || status || '-';
}

function buildRepairStaffFlex(ticket, headline = '') {
  const urgent = String(ticket.urgent || '').toUpperCase() === 'TRUE' || ticket.urgent === true;
  const row = (label, value) => ({
    type: 'box',
    layout: 'baseline',
    spacing: 'sm',
    contents: [
      { type: 'text', text: label, size: 'sm', color: '#888888', flex: 2 },
      { type: 'text', text: String(value || '-'), size: 'sm', wrap: true, flex: 5 }
    ]
  });
  const room = ticket.roomId || '(ไม่ทราบห้อง)';
  const title = `${urgent ? '🚨 ' : '🔧 '}${room} · ${ticket.categoryLabel || repairCategoryLabel(ticket.category)}`;
  return {
    type: 'flex',
    altText: `${headline || 'แจ้งซ่อม'} ${room} ${ticket.ticketId}`.trim(),
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        backgroundColor: urgent ? '#C62828' : '#1E4E79',
        contents: [
          { type: 'text', text: headline || 'แจ้งซ่อมใหม่', size: 'xs', color: '#FFFFFFCC' },
          { type: 'text', text: title, weight: 'bold', size: 'md', color: '#FFFFFF', wrap: true }
        ]
      },
      body: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          row('เลขงาน', ticket.ticketId),
          row('ผู้เช่า', ticket.tenantName),
          row('อาการ', ticket.description),
          row('เข้าห้อง', REPAIR_ENTRY_LABELS[ticket.entry] || ticket.entry),
          row('รูป/คลิป', `${Number(ticket.mediaCount || 0)} ไฟล์`),
          row('สถานะ', repairStatusLabel(ticket.status))
        ]
      },
      footer: {
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          {
            type: 'button',
            style: 'secondary',
            height: 'sm',
            action: { type: 'postback', label: 'รับงาน', data: `act=REPAIR_STAFF&t=${ticket.ticketId}&s=ACCEPT`, displayText: `รับงาน ${ticket.ticketId}` }
          },
          {
            type: 'button',
            style: 'primary',
            height: 'sm',
            color: '#2E7D32',
            action: { type: 'postback', label: 'ซ่อมเสร็จ', data: `act=REPAIR_STAFF&t=${ticket.ticketId}&s=DONE`, displayText: `ซ่อมเสร็จ ${ticket.ticketId}` }
          }
        ]
      }
    }
  };
}

function buildRepairTenantDoneMessage(ticket) {
  return {
    type: 'text',
    text: `✅ งานซ่อม ${ticket.ticketId} (${ticket.categoryLabel || repairCategoryLabel(ticket.category)}) เสร็จแล้วค่ะ\nตอนนี้ใช้งานได้ปกติไหมคะ`,
    quickReply: {
      items: [
        repairQuickReplyItem('ใช้ได้แล้ว 👍', `act=REPAIR_TENANT&t=${ticket.ticketId}&s=OK`, 'ใช้ได้ปกติแล้ว'),
        repairQuickReplyItem('ยังมีปัญหา', `act=REPAIR_TENANT&t=${ticket.ticketId}&s=REOPEN`, 'ยังมีปัญหาอยู่')
      ]
    }
  };
}

async function submitRepairFlow(env, ctx, ev, replyToken, flow, entry) {
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);
  const origin = currentWorkerOrigin();
  const media = Array.isArray(flow.media) ? flow.media : [];
  const mediaUrls = [];
  for (const item of media) mediaUrls.push(origin ? await repairMediaUrl(env, origin, item.id, 'content') : item.id);

  const result = await callRepairWebhook(env, {
    action: 'create',
    lineUserId: userId,
    roomId: flow.roomId || '',
    category: flow.category || 'FIX_OTHER',
    categoryLabel: repairCategoryLabel(flow.category),
    description: flow.description || '',
    entry,
    urgent: !!flow.urgent,
    source: flow.source || 'menu',
    mediaCount: media.length,
    mediaUrls
  });

  if (!result.ok) {
    await saveRepairFlow(env, userId, { ...flow, entry });
    await replyOrPushMessages(env, replyToken, chatId, [
      buildRepairMediaPrompt(flow, 'ระบบบันทึกงานซ่อมไม่สำเร็จ กรุณากดส่งเรื่องอีกครั้งค่ะ ถ้ายังไม่ได้ โทรหาผู้จัดการ 082-798-1676')
    ], 'repair_submit_failed_reply');
    return;
  }

  const data = result.data || {};
  if (data.ok === false && data.reason === 'no_room') {
    await saveRepairFlow(env, userId, { ...flow, entry, step: 'room' });
    await replyOrPushText(env, replyToken, chatId, 'ระบบยังไม่พบห้องของบัญชี LINE นี้ พิมพ์เลขห้องได้เลยค่ะ เช่น A305', 'repair_ask_room_failed');
    return;
  }
  if (data.ok === false) {
    await replyOrPushText(env, replyToken, chatId, 'ระบบบันทึกงานซ่อมไม่สำเร็จ กรุณาลองใหม่อีกครั้ง หรือโทร 082-798-1676 ค่ะ', 'repair_submit_rejected_reply');
    return;
  }

  await kvDel(env, repairFlowKey(userId));
  const ticket = { ...data, mediaCount: media.length };
  const confirm = [
    `✅ รับเรื่องแจ้งซ่อมแล้วค่ะ`,
    `เลขงาน: ${ticket.ticketId}`,
    ticket.roomId ? `ห้อง: ${ticket.roomId}` : '',
    `หมวด: ${ticket.categoryLabel || repairCategoryLabel(ticket.category)}`,
    `การเข้าห้อง: ${REPAIR_ENTRY_LABELS[entry] || entry}`,
    '',
    'เจ้าหน้าที่จะแจ้งกลับในแชตนี้เมื่อรับงานค่ะ'
  ].filter((line, i, arr) => line || arr[i - 1]).join('\n');
  await replyOrPushText(env, replyToken, chatId, confirm, 'repair_submit_confirm_failed');

  const staffGroupId = getRepairStaffGroupId(env);
  if (staffGroupId) {
    const staffMessages = [buildRepairStaffFlex(ticket, ticket.urgent ? 'แจ้งซ่อมด่วน' : 'แจ้งซ่อมใหม่')];
    staffMessages.push(...(await buildRepairMediaMessages(env, origin, media)));
    await linePush(env.LINE_ACCESS_TOKEN, staffGroupId, staffMessages.slice(0, 5))
      .catch((err) => console.error('repair_staff_push_failed', String(err?.message || err)));
  }
}

async function getLineGroupMemberName(env, groupId, userId) {
  if (!groupId || !userId) return '';
  try {
    const res = await fetch(`https://api.line.me/v2/bot/group/${groupId}/member/${userId}`, {
      headers: { Authorization: `Bearer ${env.LINE_ACCESS_TOKEN}` }
    });
    if (!res.ok) return '';
    const profile = await res.json();
    return String(profile?.displayName || '');
  } catch (_) {
    return '';
  }
}

const REPAIR_UPDATE_REFUSALS = {
  not_found: 'ไม่พบเลขงานนี้ในชีท Repairs',
  already_closed: 'งานนี้ปิดไปแล้ว',
  already_accepted: 'งานนี้มีคนรับไปแล้ว',
  already_done: 'งานนี้กดซ่อมเสร็จไปแล้ว',
  not_done: 'งานนี้ยังไม่ได้กดซ่อมเสร็จ',
  not_owner: 'เลขงานนี้ไม่ใช่ของบัญชีนี้'
};

async function handleRepairPostback(env, ctx, ev, replyToken, data) {
  const act = String(data.act || '');
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);

  if (act === 'REPAIR_START') {
    const seed = userId ? await kvGet(env, repairSeedKey(userId)) : null;
    if (userId) await kvDel(env, repairSeedKey(userId));
    await clearUserWorkflowStatesForEvent(env, ev, 'repair_start');
    // Same ownership a typed `แจ้งซ่อม` gets, so an older reservation or
    // payment flow cannot claim the photos that follow.
    if (userId) {
      await setActiveFlow(env, userId, {
        flowType: 'repair',
        kind: 'repair',
        phase: 'starting',
        event: ev,
        scopeType: 'user',
        scopeId: '',
        ttlSeconds: REPAIR_FLOW_TTL_SECONDS
      }).catch((err) => console.error('repair_active_flow_failed', String(err?.message || err)));
    }
    await startRepairFlow(env, ev, replyToken, seed?.text || '', 'suggested');
    return;
  }

  if (act === 'REPAIR_DISMISS') {
    if (userId) await kvDel(env, repairSeedKey(userId));
    await replyOrPushText(env, replyToken, chatId, 'รับทราบค่ะ แอดมินจะตอบกลับในแชตนี้นะคะ', 'repair_dismiss_reply_failed');
    return;
  }

  if (act === 'REPAIR_CANCEL') {
    if (userId) await kvDel(env, repairFlowKey(userId));
    await replyOrPushText(env, replyToken, chatId, 'ยกเลิกแจ้งซ่อมแล้วค่ะ', 'repair_cancel_reply_failed');
    return;
  }

  if (act === 'REPAIR_CAT' || act === 'REPAIR_SUBMIT') {
    const flow = await getRepairFlow(env, userId);
    if (!flow) {
      await replyOrPushText(env, replyToken, chatId, 'หมดเวลาแจ้งซ่อมรอบนี้แล้ว พิมพ์ "แจ้งซ่อม" เพื่อเริ่มใหม่ได้เลยค่ะ', 'repair_expired_reply_failed');
      return;
    }
    if (act === 'REPAIR_CAT') {
      const category = REPAIR_CATEGORIES.some((c) => c.key === data.c) ? data.c : 'FIX_OTHER';
      const next = { ...flow, category };
      await saveRepairFlow(env, userId, next);
      await replyOrPushMessages(env, replyToken, chatId, [nextRepairPrompt(next)], 'repair_category_reply_failed');
      return;
    }
    if (!flow.category) {
      await replyOrPushMessages(env, replyToken, chatId, [buildRepairCategoryMessage(flow)], 'repair_submit_needs_category');
      return;
    }
    // A double tap on the submit button must not open two tickets.
    if (flow.submittingAt && Date.now() - flow.submittingAt < 60 * 1000) return;
    await saveRepairFlow(env, userId, { ...flow, submittingAt: Date.now() });
    const entry = data.e === 'ANYTIME' ? 'ANYTIME' : 'APPOINT';
    await submitRepairFlow(env, ctx, ev, replyToken, flow, entry);
    return;
  }

  if (act === 'REPAIR_STAFF' || act === 'REPAIR_TENANT') {
    const ticketId = String(data.t || '').trim();
    const isStaff = act === 'REPAIR_STAFF';
    const event = isStaff
      ? (data.s === 'DONE' ? 'DONE' : 'ACCEPT')
      : (data.s === 'OK' ? 'TENANT_OK' : 'TENANT_REOPEN');
    if (isStaff && ev?.source?.type !== 'group') return;
    const actorName = isStaff ? await getLineGroupMemberName(env, ev?.source?.groupId, userId) : '';
    const result = await callRepairWebhook(env, {
      action: 'update',
      ticketId,
      event,
      lineUserId: userId,
      actorName
    });
    if (!result.ok) {
      await replyOrPushText(env, replyToken, chatId, `อัปเดตงาน ${ticketId} ไม่สำเร็จ ลองกดอีกครั้งค่ะ`, 'repair_update_failed_reply');
      return;
    }
    const ticket = result.data || {};
    if (ticket.ok === false) {
      const why = REPAIR_UPDATE_REFUSALS[ticket.reason] || ticket.reason || 'ไม่ทราบสาเหตุ';
      await replyOrPushText(env, replyToken, chatId, `${ticketId}: ${why}`, 'repair_update_refused_reply');
      return;
    }
    const who = actorName || 'เจ้าหน้าที่';
    const staffGroupId = getRepairStaffGroupId(env);
    if (event === 'ACCEPT') {
      await replyOrPushText(env, replyToken, chatId, `👷 ${who} รับงาน ${ticketId} (${ticket.roomId || '-'}) แล้ว`, 'repair_accept_group_reply');
      if (ticket.lineUserId) {
        const follow = ticket.entry === 'APPOINT' ? '\nเจ้าหน้าที่จะติดต่อนัดเวลาเข้าห้องอีกครั้งค่ะ' : '';
        await safeLinePushText(env.LINE_ACCESS_TOKEN, ticket.lineUserId, `👷 เจ้าหน้าที่รับเรื่องแจ้งซ่อม ${ticketId} แล้วค่ะ${follow}`, 'repair_accept_tenant_push');
      }
    } else if (event === 'DONE') {
      await replyOrPushText(env, replyToken, chatId, `✅ ${who} ปิดงานซ่อม ${ticketId} (${ticket.roomId || '-'}) — ส่งให้ผู้เช่ายืนยันแล้ว`, 'repair_done_group_reply');
      if (ticket.lineUserId) {
        await linePush(env.LINE_ACCESS_TOKEN, ticket.lineUserId, [buildRepairTenantDoneMessage(ticket)])
          .catch((err) => console.error('repair_done_tenant_push', String(err?.message || err)));
      }
    } else if (event === 'TENANT_OK') {
      await replyOrPushText(env, replyToken, chatId, `ขอบคุณค่ะ ปิดงาน ${ticketId} เรียบร้อย 🙏`, 'repair_tenant_ok_reply');
      if (staffGroupId) await safeLinePushText(env.LINE_ACCESS_TOKEN, staffGroupId, `👍 ${ticket.roomId || ''} ยืนยันแล้วว่างาน ${ticketId} ใช้ได้ปกติ`, 'repair_tenant_ok_group_push');
    } else {
      await replyOrPushText(env, replyToken, chatId, `รับทราบค่ะ เปิดงาน ${ticketId} ใหม่แล้ว เจ้าหน้าที่จะกลับไปดูอีกครั้ง\nถ้ามีรูปเพิ่มเติม ส่งในแชตนี้ได้เลยค่ะ`, 'repair_tenant_reopen_reply');
      if (staffGroupId) {
        await linePush(env.LINE_ACCESS_TOKEN, staffGroupId, [buildRepairStaffFlex(ticket, 'ผู้เช่าแจ้งว่ายังมีปัญหา')])
          .catch((err) => console.error('repair_reopen_group_push', String(err?.message || err)));
      }
    }
  }
}

// Free text that is not a command: offer to open a ticket, and page staff at
// once when it sounds dangerous. Returns true when it answered the tenant.
async function maybeOfferRepair(env, ev, replyToken, textIn) {
  const userId = ev?.source?.userId || '';
  const chatId = getChatId(ev);
  if (ev?.source?.type !== 'user' || !userId) return false;
  const urgent = isUrgentRepairText(textIn);
  if (!urgent && !detectRepairIntent(textIn)) return false;

  await kvPut(env, repairSeedKey(userId), { text: String(textIn || '').slice(0, 500) }, REPAIR_FLOW_TTL_SECONDS);
  const messages = [];
  if (urgent) {
    messages.push({
      type: 'template',
      altText: 'แจ้งเหตุด่วน',
      template: {
        type: 'buttons',
        text: '🚨 แจ้งเจ้าหน้าที่แล้วค่ะ ถ้าอันตราย ออกห่างจุดนั้นก่อน และโทรหาเราได้ทันที',
        actions: [
          { type: 'uri', label: '📞 ผู้จัดการ (มา)', uri: 'tel:0827981676' },
          { type: 'uri', label: '📞 ตึก A (ก้อย)', uri: 'tel:0806490441' },
          { type: 'uri', label: '📞 ตึก B (พี่ยุ)', uri: 'tel:0837420760' },
          { type: 'postback', label: '🔧 เปิดเรื่องแจ้งซ่อม', data: 'act=REPAIR_START', displayText: 'แจ้งซ่อม' }
        ]
      }
    });
  } else {
    messages.push({
      type: 'text',
      text: 'ต้องการเปิดเรื่องแจ้งซ่อมไหมคะ จะได้มีเลขงานและติดตามสถานะได้',
      quickReply: {
        items: [
          repairQuickReplyItem('🔧 แจ้งซ่อม', 'act=REPAIR_START', 'แจ้งซ่อม'),
          repairQuickReplyItem('ไม่ใช่ ถามแอดมิน', 'act=REPAIR_DISMISS', 'ไม่ใช่เรื่องซ่อม')
        ]
      }
    });
  }
  await replyOrPushMessages(env, replyToken, chatId, messages, 'repair_offer_reply_failed');
  return true;
}

// LINE users who cannot start a booking. Kept in code: the Workers Free plan
// allows 64 variables and this worker is already at that limit.
const BOOKING_BLOCKED_USERS = [];

function isBookingBlockedUser(env, userId) {
  if (!userId) return false;
  const extra = String(env?.BOOKING_BLOCKED_USERS || '').split(',').map((s) => s.trim());
  return BOOKING_BLOCKED_USERS.includes(userId) || extra.includes(userId);
}

const FLOOD_RELIEF_ALERT_DEDUPE_SECONDS = 24 * 3600;

function isFloodReliefDocsAsk(text) {
  const raw = String(text || '');
  if (/เงินเยียวยา/.test(raw)) return true;
  if (/เยียวยา/.test(raw) && /(เอกสาร|สัญญา|ยื่น|ลงทะเบียน|ใบเสร็จ|บัตร|ทะเบียน|รหัสประจำบ้าน)/.test(raw)) return true;
  return /น้ำท่วม/.test(raw) && /(ยื่นเอกสาร|เอกสาร.*(ยื่น|ขอ)|ขอเอกสาร|เงินช่วยเหลือ)/.test(raw);
}

// Wording and steps are the ones staff send in LINE OA (latest version 2026-11-08).
function floodReliefDocsMessages(contract = null) {
  return [
    { type: 'text', text: 'ยื่นเอกสารน้ำท่วม เตรียมตามนี้ครับ\n1. สัญญาเช่า\n2. สำเนาบัตรประชาชนของลูกหอ\n3. รูปถ่ายน้ำท่วมประมาณ 2-3 รูป\n4. ปริ้นสลิปการจ่ายค่าเช่าย้อนหลังสัก 3 เดือน\n\nเตรียมไปเท่านี้เพียงพอครับ ไม่ต้องใช้บัตรประชาชนของเจ้าของหอ' },
    { type: 'text', text: 'ขั้นตอนการยื่น\n1. ลงทะเบียนในแอปทางลัดก่อนไปสำนักงานเขต\n2. ถึงสำนักงานเขตให้ไปเอาบัตรคิวก่อน\n3. เอาเอกสารมากรอกข้อมูล แล้วนั่งรอเรียกคิว\n\nวันอาทิตย์คนค่อนข้างเยอะ เคยรอตั้งแต่ 8 โมงครึ่งถึง 4 โมงเย็น ถ้าไปวันธรรมดาคนอาจจะน้อยกว่าครับ' },
    contract?.url
      ? { type: 'text', text: `ไฟล์สัญญาเช่า ห้อง ${contract.room} (PDF)\n${contract.url}\n\nกดลิงก์แล้วดาวน์โหลดไปปริ้นได้เลยครับ` }
      : { type: 'text', text: 'ไฟล์สัญญาเช่า เดี๋ยวเจ้าหน้าที่ส่งเป็น PDF ให้ในแชทนี้นะครับ' }
  ];
}

// Staff saved each room's lease PDF (a211.pdf …) in one Drive folder. n8n MM_FloodContract
// finds the asking tenant's own file and shares just that file; the folder link would
// expose every tenant's contract.
const DEFAULT_N8N_FLOOD_CONTRACT_URL = 'https://n8n.srv1112305.hstgr.cloud/webhook/flood-contract';

async function fetchFloodContractLink(env, roomId) {
  const room = String(roomId || '').trim().toUpperCase();
  if (!/^[A-Z]\d{3}$/.test(room)) return null;
  const headers = { 'Content-Type': 'application/json' };
  const secret = n8nWebhookSecret(env);
  if (secret) headers['x-mm-secret'] = secret;
  try {
    const res = await fetch(env.N8N_FLOOD_CONTRACT_URL || DEFAULT_N8N_FLOOD_CONTRACT_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.ok !== true) {
      console.error('flood_contract_lookup_failed', res.status);
      return null;
    }
    if (!data.found || !/^https:\/\/drive\.google\.com\//.test(String(data.url || ''))) return null;
    return { room, url: String(data.url), name: String(data.name || '') };
  } catch (err) {
    console.error('flood_contract_lookup_error', String(err));
    return null;
  }
}

// Found the room's file → staff only get a "sent" note. Not found → a person still has
// to download the PDF from Horganice.
async function alertFloodReliefContract(env, userId, textIn, contact = null, contract = null) {
  if (!userId) return;
  const dedupeKey = `flood_relief:alert:${userId}`;
  if (await kvGet(env, dedupeKey)) return;
  await kvPut(env, dedupeKey, { ts: Date.now() }, FLOOD_RELIEF_ALERT_DEDUPE_SECONDS);
  const c = contact || await inboxContactInfo(env, userId);
  const who = [c?.room_id ? `ห้อง ${c.room_id}` : 'ไม่ทราบห้อง', c?.tenant_name || c?.display_name || ''].filter(Boolean).join(' · ');
  const text = contract?.url
    ? `✅ ส่งไฟล์สัญญาเช่าให้ลูกหอแล้ว (ยื่นเยียวยาน้ำท่วม)\n${who}\nไฟล์: ${contract.name || contract.room}`
    : `📄 ต้องโหลดสัญญาเช่าจาก Horganice ส่งให้ลูกหอ\n${who}\nขอเอกสารเยียวยาน้ำท่วม: "${String(textIn || '').slice(0, 120)}"\nไม่พบไฟล์ของห้องนี้ในโฟลเดอร์สัญญาใน Drive\nตอบแชท: https://fragrant-term-4318.mamamansion99.workers.dev/inbox#${userId}`;
  await Promise.allSettled(getOwnerGroupIds(env).map((to) => safeLinePushText(env.LINE_ACCESS_TOKEN, to, text, 'flood_relief_alert_failed')));
}

async function alertUrgentRepair(env, ev, textIn) {
  // ปิดการแจ้งเตือนด่วนเข้า LINE ตามที่เจ้าของสั่ง (อ่านเองใน LINE OA)
  // เปิดกลับได้ด้วย env URGENT_REPAIR_ALERT=on
  if (String(env?.URGENT_REPAIR_ALERT || '').toLowerCase() !== 'on') return;
  const userId = ev?.source?.userId || '';
  if (ev?.source?.type !== 'user' || !userId) return;
  const dedupeKey = `repair:urgent:${userId}`;
  if (await kvGet(env, dedupeKey)) return;
  await kvPut(env, dedupeKey, { ts: Date.now() }, REPAIR_URGENT_DEDUPE_SECONDS);
  const staffGroupId = getRepairStaffGroupId(env);
  const text = `🚨 ข้อความด่วนจากผู้เช่า (${userId.slice(-6)})\n"${String(textIn || '').slice(0, 300)}"\nเปิดแชตใน LINE OA เพื่อติดต่อกลับทันที`;
  const targets = [staffGroupId, ...getOwnerGroupIds(env)].filter(Boolean);
  await Promise.allSettled(
    [...new Set(targets)].map((to) => safeLinePushText(env.LINE_ACCESS_TOKEN, to, text, 'repair_urgent_push_failed'))
  );
}

export const __testables = {
  isAvailabilityQuestion,
  buildCheckoutCalcPhotoPrompt,
  isFloodReliefDocsAsk,
  floodReliefDocsMessages,
  parkingInfoMessages,
  isParkingIntent,
  isUtilityRateAsk,
  buildRoomRentImageMessages,
  detectRepairIntent,
  isUrgentRepairText,
  parseRepairCommand,
  guessRepairCategory,
  buildRepairStaffFlex,
  repairFlowKey,
  parseQueryString,
  parsePostbackData,
  buildCleaningBillingPostbackPayload,
  buildCleaningBillingAckText,
  buildCleaningPaymentMethodPostbackPayload,
  buildCleaningPaymentMethodAckText,
  buildCleaningCashConfirmPostbackPayload,
  buildCleaningCashConfirmAckText,
  BILL_MANUAL_PAYMENT_TTL_SECONDS,
  getBillManualPaymentStateKey,
  isBillManualPayClick,
  buildBillManualPaymentState,
  buildBillManualSlipPayload,
  getN8nBillManualWebhookUrl,
  getRenewalDepositStateKey,
  parseRenewalDepositTaskId,
  getRenewalDepositAction,
  buildRenewalDepositState,
  buildRenewalDepositSlipPayload,
  RENEWAL_DEPOSIT_PAYMENT_TTL_SECONDS,
  buildMaidDepositPayload,
  parseKeyRent,
  parseKeyKeyword,
  normalizeCommandText,
  parseBookingCodeCommand,
  withCanonicalTextEvent,
  forwardToSpecificGas,
  forwardToGas,
  classifyTextCommand,
  parseFloodCommand,
  isFloodGroupChat,
  FLOOD_POSTBACK_ACTIONS,
  parseFloodSurveyPostback,
  shouldTextStateConsumeInput,
  TEXT_COMMAND_REPLACE_FLOW,
  TEXT_COMMAND_BYPASS_FLOW,
  TEXT_STATE_CHECKOUT_AMOUNT,
  TEXT_STATE_CHECKOUT_IMAGE,
  TEXT_STATE_PARKING_PHONE,
  TEXT_STATE_REGISTRATION_ROOM,
  TEXT_STATE_TENANT_CHANGE_ROOM,
  TEXT_STATE_PENALTY_REASON,
  TEXT_STATE_PAYMENT_IMAGE,
  parseCheckinCommand,
  parseCheckinRestartCommand,
  buildCheckinStartGuardKey,
  isCheckinStartGuardActive,
  isCheckinFlowStateActive,
  ACTIVE_FLOW_CONTRACT_VERSION,
  BOOKING_PAYMENT_FLOW_TTL_SECONDS,
  getReservationFlowTtlSecondsByPhase,
  setActiveFlow,
  getActiveFlow,
  updateActiveFlowIfCurrent,
  clearActiveFlowIfCurrent,
  isSameActiveFlow,
  buildReservationForwardPayload,
  getReservationFlowAck,
  syncReservationFlowFromGasAck,
  replaceWithReservationFlow,
  clearUserWorkflowStatesForEvent,
  clearUserWorkflowStatesForCheckin,
  isCheckout2PaymentPostback,
  buildCheckout2PaymentFlowState,
  getCheckout2GroupWaitingSlipKey,
  isCheckout2SlipFlow,
  isCheckoutTransferSlipFlow,
  selectPenaltyFlowForImage,
  parseCheckoutPaymentText,
  armCheckoutTransferSlipFlow,
  detectPresetOtherPaymentReason,
  isCheckoutCashPaymentPostback,
  parseCheckinCashCommand,
  parseStaffCashAmount,
  buildCheckoutPayMethodMessage,
  buildStaffFormUrl,
  parseCheckinCashAmount,
  buildCheckinStaffStartCard,
  readCheckinRentNotice,
  buildCheckinCashConfirmMessage,
  buildCheckoutCashFlowState,
  parseCheckoutCashAmount,
  buildCheckoutCashAmountState,
  buildCheckoutCashImagePayload,
  getCheckoutCashWebhook,
  parseCleaningCommand,
  isCleaningManagementAllowedLineUserId,
  buildCleaningManagementAckText,
  buildCleaningTenantConfirmFlex,
  parseCoAdminShortcut,
  buildCoModeCard,
  parseMoveOutNoticeCommand,
  parseMoveOutCalendarCommand,
  parseMoveOutCalendarPostback,
  buildMoveOutDatePicker,
  buildMoveOutCalendarReply,
  parseLeaveReasonPostback,
  parseLeaveReasonText,
  parseLateReasonPostback,
  parseLateReasonText,
  payRentSlipPromptMessage,
  lateReasonAskMessage,
  resolveMoveOutReason,
  moveOutReasonLine,
  isCheckoutStartShortcut,
  requiresCoAdminShortcutPermission,
  isCoAdminAllowedLineUserId,
  getCheckoutWebhook,
  normalizeManagerDecision,
  buildRenewalPostbackMeta,
  isContinueTermReplyAction,
  getRenewalPostbackWebhookUrl,
  buildMarkPaidForwardPayload,
  getWorkerForwardSecret,
  enrichCheckinKeycardPhotoPayload,
  getPayReviewAcceptWebhookUrl,
  buildPayReviewAcceptForwardPayload,
  getN8nPayRentUrl,
  PAY_RENT_SLIP_PROMPT,
  getPrebookWebhookUrl,
  getPenaltyWebhook,
  isRoomRentInquiry,
  quickKeywordReply,
  leadQuestion,
  normalizeLeadAnswer,
  isKeyRentWaitingPhotoStateForUser,
  isCheckinKeycardWaitingPhotoStateForEvent,
  isCheckinKeycardPressedAfterPhotoWait,
  getCheckinKeycardWaitingPhotoState,
  handlePenaltyPaymentImage,
  normalizePenaltyReason,
  paymentReasonLabel,
  penaltyFlowPaymentLabel,
  getPaymentStateKeys,
  buildPaymentOptionsFlex,
  buildParkingPostbackPayload,
  PARKING_OUTSIDER_PHONE_TTL_SECONDS,
  PARKING_OUTSIDER_PHONE_STATE,
  parkingOutsiderPhoneFlowKey,
  buildParkingOutsiderPhoneState,
  normalizeParkingPhone,
  isValidParkingPhone,
  buildParkingOutsiderPhonePayload,
  parseRoomToken,
  parseMaidRoomRelay,
  isMaidRelayGroup,
  parseStaffTaskAdd,
  parseStaffTaskSet,
  canUseStaffTasks,
  parseVehicleToken,
  parseCarCommand,
  parseCheckinHorganiceCommand,
  normalizePenaltyFlowReason,
  normalizePenaltySlipType,
  normalizePenaltySlipReason
};
