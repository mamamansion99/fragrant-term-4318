import { afterEach, describe, expect, it, vi } from 'vitest';
import { CheckinWeb, PRACTICE_TENANT, isCheckinWebRoom } from '../src/checkin-web';

const imageUrl = 'https://fragrant-term-4318.mamamansion99.workers.dev/maid/issue-photo/0123456789abcdef0123456789abcdef';

function rehearsal() {
  const rows = new Map<string, unknown>();
  const state = {
    storage: {
      get: async (key: string) => structuredClone(rows.get(key)),
      delete: async (key: string) => rows.delete(key),
      put: async (key: string | Record<string, unknown>, value: unknown) => {
        const entries = typeof key === 'string' ? [[key, value] as const] : Object.entries(key);
        entries.forEach(([key, value]) => rows.set(key, structuredClone(value)));
      },
    },
  };
  const n8n: any[] = [];
  const line: any[] = [];
  let failForm = false;
  const doObject = new CheckinWeb(state as any, { WORKER_SECRET: 'test', LINE_ACCESS_TOKEN: 'test' } as any);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    if (url.includes('n8n')) n8n.push(data);
    else {
      if (failForm && data.messages?.[0]?.text?.includes('กรุณาตรวจรับห้อง')) return new Response(null, { status: 503 });
      line.push(data);
    }
    return new Response(null, { status: 200 });
  });
  const call = async (action: string, body = {}) => {
    const res = await doObject.fetch(new Request('https://checkin.internal/' + action, { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, ...await res.json<any>() };
  };
  async function start(room = 'A999') {
    await call('start', { room, chatId: room === 'A999' ? PRACTICE_TENANT : 'U' + room, userId: 'U' + room, receivedAt: new Date().toISOString() });
    const { webRound, flowId } = n8n[0];
    const workflow = (event: string, data = {}) => call('workflow', { webRound, flowId, event, ...data });
    const staff = (action: string, data = {}) => call(action, { token: webRound, ...data });
    expect(line).toHaveLength(0);
    expect(await workflow('authorize', { intent: 'checkin_start', webProof: n8n[0].webProof })).toMatchObject({ proceed: true });
    expect(await workflow('authorize', { intent: 'checkin_start', webProof: 'wrong' })).toMatchObject({ proceed: false });
    await workflow('created');
    expect(line[0].messages[0].contents.body.contents.at(-1).action.uri).toContain(webRound);
    expect(await staff('bill', { imageUrl, amount: 9550 })).toMatchObject({ phase: 'saving_bill' });
    expect(await staff('transfer')).toMatchObject({ phase: 'saving_bill' });
    await workflow('bill-saved', { imageUrl });
    expect(await staff('status')).toMatchObject({ phase: 'method', amount: 9550 });
    return { staff, workflow, n8nBody: n8n[0] };
  }
  return { call, start, n8n, line, setFailForm: (value: boolean) => { failForm = value; } };
}

afterEach(() => vi.unstubAllGlobals());

describe('A999 staff check-in', () => {
  it('records cash once and retries a failed form without saving the key photo again', async () => {
    const { start, n8n, line, setFailForm } = rehearsal();
    const { staff, workflow } = await start();
    const results = await Promise.all([staff('cash', { imageUrl, actor: 'staff' }), staff('cash', { imageUrl, actor: 'staff' })]);
    expect(results[0]).toMatchObject({ phase: 'cash_pending' });
    expect(n8n.filter(entry => entry.intent === 'checkin_cash')).toHaveLength(1);
    await workflow('paid');
    expect(await staff('key', { imageUrl })).toMatchObject({ phase: 'saving_key' });
    setFailForm(true);
    await workflow('key-saved');
    expect(await staff('status')).toMatchObject({ phase: 'send_form' });
    setFailForm(false);
    expect(await staff('send-form')).toMatchObject({ phase: 'done' });
    expect(await staff('send-form')).toMatchObject({ phase: 'done' });
    expect(n8n.filter(entry => entry.intent === 'checkin_keycard_photo')).toHaveLength(1);
    expect(line.filter(entry => entry.to === PRACTICE_TENANT)).toHaveLength(1);
  });

  it('holds an early slip until transfer is selected and blocks keys for a mismatched amount', async () => {
    const { call, start, line, n8n } = rehearsal();
    const { staff, workflow } = await start();
    expect(await call('slip', { chatId: PRACTICE_TENANT, imageMessageId: 'early' })).toMatchObject({ captured: true });
    expect(n8n.filter(entry => entry.intent === 'checkin_slip')).toHaveLength(0);
    expect(await staff('transfer')).toMatchObject({ phase: 'checking' });
    expect(line).toHaveLength(1);
    expect(await workflow('slip-result', { messageId: 'early', verified: true, paidAmount: 9500 })).toMatchObject({ proceed: false });
    expect(await staff('key', { imageUrl })).toMatchObject({ phase: 'review', paidAmount: 9500 });
    await call('slip', { chatId: PRACTICE_TENANT, imageMessageId: 'corrected' });
    expect(await workflow('slip-result', { messageId: 'corrected', verified: true, paidAmount: 9550 })).toMatchObject({ proceed: true });
    await workflow('paid');
    expect(await staff('status')).toMatchObject({ phase: 'keys', method: 'transfer' });
    await staff('key', { imageUrl });
    await workflow('key-saved');
    expect(await staff('status')).toMatchObject({ phase: 'done' });
    expect(line.filter(entry => entry.to === PRACTICE_TENANT)).toHaveLength(1);
  });

  it('keeps two real rooms apart and sends the tenant their own chat only', async () => {
    const { call, n8n, line } = rehearsal();
    await call('start', { room: 'B111', chatId: 'UB111', userId: 'UB111', receivedAt: '2026-11-27T01:00:00.000Z', notice: 'วันเข้าอยู่ตัวอย่าง' });
    await call('start', { room: 'B222', chatId: 'UB222', userId: 'UB222', receivedAt: '2026-11-27T01:00:05.000Z' });
    expect(n8n.map(entry => [entry.roomId, entry.lineUserId, entry.chatId])).toEqual([['B111', 'UB111', 'UB111'], ['B222', 'UB222', 'UB222']]);
    expect(n8n[0].flowId).toBe('UB111-B111_' + btoa('2026-11-27T01:00:00.000Z'));
    const [first, second] = n8n;
    await call('workflow', { webRound: first.webRound, flowId: first.flowId, event: 'created' });
    await call('workflow', { webRound: second.webRound, flowId: second.flowId, event: 'created' });
    expect(line.map(entry => entry.messages[0].altText)).toEqual(['เช็กอิน ห้อง B111 · เปิดเช็กอิน', 'เช็กอิน ห้อง B222 · เปิดเช็กอิน']);
    expect(JSON.stringify(line[0])).toContain('วันเข้าอยู่ตัวอย่าง');
    const photo = 'https://fragrant-term-4318.mamamansion99.workers.dev/maid/issue-photo/0123456789abcdef0123456789abcdef';
    await call('bill', { token: first.webRound, imageUrl: photo, amount: 5000, actor: 'staff' });
    expect(await call('status', { token: second.webRound })).toMatchObject({ room: 'B222', practice: false, phase: 'bill' });
    expect(await call('status', { token: first.webRound })).toMatchObject({ room: 'B111', phase: 'saving_bill' });
    await call('workflow', { webRound: first.webRound, flowId: first.flowId, event: 'bill-saved', imageUrl: photo });
    await call('transfer', { token: first.webRound });
    expect(line.at(-1)).toMatchObject({ to: 'UB111' });
    expect(await call('slip', { chatId: 'UB222', imageMessageId: 'x' })).toMatchObject({ captured: true });
    expect(await call('slip', { chatId: 'UNOBODY', imageMessageId: 'y' })).toMatchObject({ captured: false });
    expect(await call('status', { token: first.webRound })).toMatchObject({ phase: 'transfer' });
  });

  it('closes a blocked start and frees the chat for later images', async () => {
    const { call, n8n, line } = rehearsal();
    await call('start', { room: 'B333', chatId: 'UB333', userId: 'UB333', receivedAt: '2026-11-27T02:00:00.000Z' });
    const { webRound, flowId } = n8n[0];
    await call('workflow', { webRound, flowId, event: 'blocked', status: 'Waiting_Form' });
    expect(await call('status', { token: webRound })).toMatchObject({ phase: 'blocked' });
    expect(await call('slip', { chatId: 'UB333', imageMessageId: 'z' })).toMatchObject({ captured: false });
    expect(JSON.stringify(line.at(-1))).toContain('B333');
  });

  it('enables rooms only when listed', () => {
    expect(isCheckinWebRoom({}, 'A999')).toBe(true);
    expect(isCheckinWebRoom({}, 'B111')).toBe(false);
    expect(isCheckinWebRoom({ CHECKIN_WEB_ROOMS: 'a999, B111' }, 'b111')).toBe(true);
    expect(isCheckinWebRoom({ CHECKIN_WEB_ROOMS: 'B111' }, 'bad')).toBe(false);
    expect(isCheckinWebRoom({ CHECKIN_WEB_ROOMS: '*' }, 'B309')).toBe(true);
    expect(isCheckinWebRoom({ CHECKIN_WEB_ROOMS: '*' }, 'P01')).toBe(false);
  });
});
