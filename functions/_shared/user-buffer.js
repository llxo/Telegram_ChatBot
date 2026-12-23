// functions/_shared/user-buffer.js
// 新用户缓冲池：验证通过后开始观察计时，观察期满且无违规才允许创建 Forum 话题。
// 注意：每个用户只使用一个 KV key，单次消息最多 1 次 get + 1 次 put，避免 KV 读操作超限。

const BUFFER_KEY_PREFIX = 'buffer:state:';
const BUFFER_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 天，足够覆盖验证超时 + 观察期
const MAX_BUFFER_ITEMS = 50;

export function bufferStateKey(userId) {
  return `${BUFFER_KEY_PREFIX}${userId}`;
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') {
    return { items: [], created_at: null, observe_started_at: null, updated_at: null };
  }
  return {
    items: Array.isArray(raw.items) ? raw.items.filter(Boolean) : [],
    created_at: Number.isFinite(raw.created_at) ? raw.created_at : null,
    observe_started_at: Number.isFinite(raw.observe_started_at) ? raw.observe_started_at : null,
    updated_at: Number.isFinite(raw.updated_at) ? raw.updated_at : null,
  };
}

async function readBuffer(kv, userId) {
  const raw = await kv.get(bufferStateKey(userId)).catch(() => null);
  if (!raw) return normalizeState(null);
  try {
    return normalizeState(JSON.parse(raw));
  } catch {
    return normalizeState(null);
  }
}

async function writeBuffer(kv, userId, state) {
  await kv.put(bufferStateKey(userId), JSON.stringify(state), { expirationTtl: BUFFER_TTL_SECONDS });
}

export async function getBufferState(kv, userId) {
  return readBuffer(kv, userId);
}

export async function clearBufferState(kv, userId) {
  if (!kv || !userId) return;
  await kv.delete(bufferStateKey(userId)).catch(() => {});
}

/**
 * 读取缓冲池并追加一条消息（单次 get + put）。
 * - 若观察期已满（due=true），不追加当前消息、不写回，直接把现有缓冲返回给调用方放行。
 * - startObserve=true 时，如果尚未开始观察计时，则以当前时间开始（用于无需验证/已验证用户）。
 */
export async function bufferMessage(kv, userId, item, { startObserve = false, observeSeconds = 30 } = {}) {
  if (!kv || !userId) return { state: null, due: false, startedNow: false };
  const state = await readBuffer(kv, userId);
  const now = Date.now();

  let startedNow = false;
  if (startObserve && !state.observe_started_at) {
    state.observe_started_at = now;
    startedNow = true;
  }

  const due = Boolean(state.observe_started_at) &&
    (now - state.observe_started_at >= observeSeconds * 1000);
  if (due) {
    return { state, due: true, startedNow };
  }

  if (item && item.messageId != null) {
    const exists = state.items.some(
      it => String(it.messageId) === String(item.messageId) && String(it.chatId) === String(item.chatId),
    );
    if (!exists) state.items.push(item);
    if (state.items.length > MAX_BUFFER_ITEMS) state.items = state.items.slice(-MAX_BUFFER_ITEMS);
  }
  if (!state.created_at) state.created_at = now;
  state.updated_at = now;
  await writeBuffer(kv, userId, state);
  return { state, due: false, startedNow };
}

/**
 * 验证通过时调用：开始（或保持已有的）观察计时。
 * 观察计时必须从验证通过后开始，不能从发送消息/发起验证时开始。
 */
export async function startBufferObservation(kv, userId) {
  if (!kv || !userId) return null;
  const state = await readBuffer(kv, userId);
  const now = Date.now();
  if (!state.created_at) state.created_at = now;
  if (!state.observe_started_at) state.observe_started_at = now;
  state.updated_at = now;
  await writeBuffer(kv, userId, state);
  return state;
}
