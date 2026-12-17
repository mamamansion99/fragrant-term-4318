import { createExecutionContext, env, fetchMock, SELF, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { issueInboxToken, payRentCommandInWindow, recordInboxEvent, recordInboxOutbound } from '../src/inbox';
import worker from "../src";

const STAFF = 'Ue90558b73d62863e2287ac32e69541a3';
const CUSTOMER = 'Uinboxtest000000000000000000000001';
const e = env as any;

const inbound = (text: string, logId: string, ts: string, extra: Record<string, unknown> = {}) => ({
	timestamp: ts, direction: 'IN', eventType: 'message', messageType: 'text', text,
	userId: CUSTOMER, sourceType: 'user', logId, handler: 'unhandled', ...extra
});

async function get(path: string, token?: string) {
	const res = await SELF.fetch(`https://example.com${path}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
	return { status: res.status, body: await res.json() as any };
}

describe('inbox', () => {
	it('records 1:1 chats with who wrote each message and serves them to staff', async () => {
		await recordInboxEvent(e, inbound('ห้องว่างไหมคะ', 'log-1', '2026-10-24T10:00:00.000Z'));
		await recordInboxEvent(e, inbound('ห้องว่างไหมคะ', 'log-1', '2026-10-24T10:00:00.000Z')); // redelivery
		await recordInboxOutbound(e, { timestamp: '2026-10-24T10:00:01.000Z', userId: CUSTOMER, sourceType: 'user', text: 'เดี๋ยวเช็คให้นะครับ', logId: 'log-1:out1', handler: 'quick_keyword' }, 'bot');
		await recordInboxOutbound(e, { timestamp: '2026-10-24T10:05:00.000Z', userId: CUSTOMER, sourceType: 'user', text: 'ว่างธันวาครับ', logId: 'log-x', handler: 'inbox' }, 'staff:Ma');
		// Groups are not part of the inbox.
		await recordInboxEvent(e, inbound('group talk', 'log-g', '2026-10-24T10:06:00.000Z', { sourceType: 'group', userId: CUSTOMER }));

		expect((await get('/inbox/api/chats?f=all')).status).toBe(401);
		const token = await issueInboxToken(e, STAFF);
		expect((await get('/inbox/api/me', token)).body.name).toBe('Ma');

		const chats = (await get('/inbox/api/chats?f=all', token)).body.chats;
		const chat = chats.find((c: any) => c.u === CUSTOMER);
		expect(chat.text).toBe('ว่างธันวาครับ');
		expect(chat.author).toBe('staff:Ma');
		expect(chat.waiting).toBe(false);

		const thread = (await get(`/inbox/api/messages?u=${CUSTOMER}`, token)).body;
		expect(thread.messages.map((m: any) => [m.dir, m.author, m.text])).toEqual([
			['IN', 'customer', 'ห้องว่างไหมคะ'],
			['OUT', 'bot', 'เดี๋ยวเช็คให้นะครับ'],
			['OUT', 'staff:Ma', 'ว่างธันวาครับ']
		]);

		// Searching a room finds the tenant from any tab.
		await e.INBOX_DB.prepare("UPDATE contacts SET contact_type = 'TENANT', room_id = 'A102' WHERE user_id = ?1").bind(CUSTOMER).run();
		const found = (await get('/inbox/api/chats?f=lead&q=a102', token)).body.chats;
		expect(found.map((c: any) => c.u)).toContain(CUSTOMER);
		expect((await get('/inbox/api/chats?f=lead', token)).body.chats.some((c: any) => c.u === CUSTOMER)).toBe(false);

		await recordInboxEvent(e, inbound('แล้วค่ามัดจำเท่าไหร่คะ', 'log-2', new Date().toISOString()));
		const waiting = (await get('/inbox/api/chats?f=waiting', token)).body.chats;
		expect(waiting.some((c: any) => c.u === CUSTOMER)).toBe(true);
	});

	it('keeps the flex card the bot sent so the inbox can draw it, and plain text stays text', async () => {
		const U = 'Ufx000000000000000000000000000001';
		const card = { type: 'flex', altText: 'รูปห้อง', contents: { type: 'carousel', contents: [{ type: 'bubble', body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: 'ห้องมุม' }] } }] } };
		await recordInboxOutbound(e, { timestamp: new Date().toISOString(), userId: U, sourceType: 'user', text: '[flex] รูปห้อง', logId: 'fx-1', handler: 'quick_keyword' }, 'bot', [card]);
		await recordInboxOutbound(e, { timestamp: new Date(Date.now() + 1000).toISOString(), userId: U, sourceType: 'user', text: 'ได้ครับ', logId: 'fx-2', handler: 'inbox' }, 'staff:Ma', [{ type: 'text', text: 'ได้ครับ' }]);
		const token = await issueInboxToken(e, STAFF);
		const msgs = (await get(`/inbox/api/messages?u=${U}`, token)).body.messages;
		expect(msgs[0].rich).toEqual([card]);
		expect(msgs[0].text).toBe('[flex] รูปห้อง');
		expect(msgs[1].rich).toBeNull();
	});

	it('shows which earlier message a customer replied to, and lets staff quote it back', async () => {
		const U = 'Uqt0000000000000000000000000000001';
		const now = Date.now();
		await recordInboxOutbound(e, { timestamp: new Date(now - 60000).toISOString(), userId: U, sourceType: 'user', text: 'ขั้นตอนการชำระค่าเช่า', logId: 'qt-out', handler: 'quick_keyword' }, 'bot',
			[{ type: 'text', text: 'ขั้นตอนการชำระค่าเช่า' }], [{ id: '6001', quoteToken: 'qtok-bot' }]);
		await recordInboxEvent(e, { ...inbound('หนูขอดูหน่วยไฟแบบนี้ได้ไหมคะ', 'qt-in', new Date(now).toISOString()), userId: U, messageId: '7001', quotedMessageId: '6001', quoteToken: 'qtok-cust' });
		await recordInboxEvent(e, { ...inbound('อีกเรื่องค่ะ', 'qt-in2', new Date(now + 1000).toISOString()), userId: U, messageId: '7002', quotedMessageId: '9999', quoteToken: 'qtok-2' });
		const token = await issueInboxToken(e, STAFF);
		const msgs = (await get(`/inbox/api/messages?u=${U}`, token)).body.messages;
		expect(msgs[0].quote).toBeNull();
		expect(msgs[1].quote).toMatchObject({ found: true, dir: 'OUT', text: 'ขั้นตอนการชำระค่าเช่า' });
		expect(msgs[1].canQuote).toBe(true);
		// Quoting something older than the inbox remembers still says it is a reply.
		expect(msgs[2].quote).toEqual({ found: false });
	});

	it('refuses tokens for people who are not staff and tampered tokens', async () => {
		const outsider = await issueInboxToken(e, 'Unotstaff00000000000000000000000');
		expect((await get('/inbox/api/me', outsider)).status).toBe(401);
		const good = await issueInboxToken(e, STAFF);
		expect((await get('/inbox/api/me', good.slice(0, -2) + '00')).status).toBe(401);
	});

	it('serves the page without a token and rejects an empty reply', async () => {
		const page = await SELF.fetch('https://example.com/inbox');
		expect(page.status).toBe(200);
		expect(await page.text()).toContain('Mama Inbox');
		const token = await issueInboxToken(e, STAFF);
		const res = await SELF.fetch('https://example.com/inbox/api/send', {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify({ u: CUSTOMER, text: '  ' })
		});
		expect(res.status).toBe(400);
		const bad = await SELF.fetch('https://example.com/inbox/api/send', {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' },
			body: JSON.stringify({ u: CUSTOMER, kind: 'sticker', packageId: '446', stickerId: 'x' })
		});
		expect(bad.status).toBe(400);
		expect(await (await SELF.fetch('https://example.com/inbox')).text()).toContain('id="stkbtn"');
	});
});

describe('inbox drafts and facts', () => {
	const U = 'Uinboxdraft00000000000000000000002';
	it('keeps a name-only A999 chat waiting when the shadow workflow saves a draft without sending', async () => {
		const { handleInboxRequest } = await import('../src/inbox');
		const logId = 'A999-name-only';
		await recordInboxEvent(e, { ...inbound('สมชาย ใจดี', logId, new Date(Date.now() - 1000).toISOString()), userId: U });
		const url = new URL('https://example.com/inbox/api/ingest');
		const res = await handleInboxRequest(new Request(url, {
			method: 'POST',
			headers: { 'x-inbox-secret': 'test-ingest', 'content-type': 'application/json' },
			body: JSON.stringify({ userId: U, inLogId: logId, draft: 'สวัสดีครับ ติดต่อสอบถามเรื่องอะไรครับ', verdict: 'DRAFT_ONLY', aiSent: false })
		}), { ...e, INBOX_INGEST_SECRET: 'test-ingest' }, url, {});
		expect(res.status).toBe(200);
		const token = await issueInboxToken(e, STAFF);
		const waiting = (await get('/inbox/api/chats?f=waiting', token)).body.chats;
		expect(waiting.some((c: any) => c.u === U)).toBe(true);
		const thread = (await get(`/inbox/api/messages?u=${U}`, token)).body;
		expect(thread.draft.text).toContain('สอบถามเรื่องอะไร');
		expect(thread.messages.map((m: any) => m.dir)).toEqual(['IN']);
	});

	it('keeps a chat waiting after an AI holding reply on a HUMAN hand-off, but not after a plain AI answer', async () => {
		const { handleInboxRequest } = await import('../src/inbox');
		const token = await issueInboxToken(e, STAFF);
		const post = (body: any) => {
			const url = new URL('https://example.com/inbox/api/ingest');
			return handleInboxRequest(new Request(url, {
				method: 'POST',
				headers: { 'x-inbox-secret': 'test-ingest', 'content-type': 'application/json' },
				body: JSON.stringify(body)
			}), { ...e, INBOX_INGEST_SECRET: 'test-ingest' }, url, {});
		};
		const waitingIds = async () => (await get('/inbox/api/chats?f=waiting', token)).body.chats.map((c: any) => c.u);
		const H = 'Uinboxhandoff0000000000000000000003';
		await recordInboxEvent(e, { ...inbound('สนใจทำสัญญาวันนี้เลยครับ', 'handoff-in', new Date(Date.now() - 2000).toISOString()), userId: H });
		await post({ userId: H, direction: 'OUT', author: 'ai', text: 'รับเรื่องไว้แล้วครับ', timestamp: new Date(Date.now() - 1000).toISOString(),
			logId: 'ai:handoff-in', inReplyTo: 'handoff-in', handler: 'ai_reply', verdict: 'HUMAN' });
		expect(await waitingIds()).toContain(H);
		const A = 'Uinboxanswered000000000000000000004';
		await recordInboxEvent(e, { ...inbound('เดินทางยังไงครับ', 'answer-in', new Date(Date.now() - 2000).toISOString()), userId: A });
		await post({ userId: A, direction: 'OUT', author: 'ai', text: 'จากบีทีเอส…', timestamp: new Date(Date.now() - 1000).toISOString(),
			logId: 'ai:answer-in', inReplyTo: 'answer-in', handler: 'ai_reply', verdict: 'ANSWER' });
		expect(await waitingIds()).not.toContain(A);
	});

	it('offers the newest unused AI draft until someone replies, and shows screening facts', async () => {
		const token = await issueInboxToken(e, STAFF);
		const now = Date.now();
		await recordInboxEvent(e, { timestamp: new Date(now - 60000).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text',
			text: 'นักศึกษาค่ะ เข้า ธ.ค.', userId: U, sourceType: 'user', logId: 'd-in-1', handler: 'unhandled' });
		await e.INBOX_DB.prepare("UPDATE contacts SET facts = ?2 WHERE user_id = ?1").bind(U, JSON.stringify({ job: 'นักศึกษา', move_in: 'ธ.ค.' })).run();
		await e.INBOX_DB.prepare('INSERT INTO drafts (user_id, in_log_id, created_at, draft, verdict, ai_sent) VALUES (?1, ?2, ?3, ?4, ?5, 0)')
			.bind(U, 'd-in-1', now - 30000, 'พักกี่คนและมีสัตว์เลี้ยงไหมครับ', 'NEED_INFO').run();

		let t = (await get(`/inbox/api/messages?u=${U}`, token)).body;
		expect(t.draft.text).toBe('พักกี่คนและมีสัตว์เลี้ยงไหมครับ');
		expect(t.contact.facts).toEqual({ job: 'นักศึกษา', move_in: 'ธ.ค.' });
		expect(t.contact.waiting).toBe(true);

		// A draft the live AI already sent is not offered again.
		await e.INBOX_DB.prepare('UPDATE drafts SET ai_sent = 1 WHERE user_id = ?1').bind(U).run();
		expect((await get(`/inbox/api/messages?u=${U}`, token)).body.draft).toBeNull();
		await e.INBOX_DB.prepare('UPDATE drafts SET ai_sent = 0 WHERE user_id = ?1').bind(U).run();

		// Once anyone replies after the draft, it is stale.
		await recordInboxOutbound(e, { timestamp: new Date(now).toISOString(), userId: U, sourceType: 'user', text: 'ได้ครับ', logId: 'd-out-1', handler: 'inbox' }, 'staff:Ma');
		t = (await get(`/inbox/api/messages?u=${U}`, token)).body;
		expect(t.draft).toBeNull();

		const me = (await get('/inbox/api/me', token)).body;
		expect(me.today.staffChats).toBeGreaterThanOrEqual(1);
		expect(me.today.myChats).toBeGreaterThanOrEqual(1);
	});

	it('does not offer a draft for a message the keyword bot already answered', async () => {
		const token = await issueInboxToken(e, STAFF);
		const U2 = 'Uinboxdraft00000000000000000000003';
		const now = Date.now();
		await recordInboxEvent(e, { timestamp: new Date(now - 60000).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text',
			text: 'รายละเอียดห้อง', userId: U2, sourceType: 'user', logId: 'k-in-1', handler: 'quick_keyword' });
		await recordInboxOutbound(e, { timestamp: new Date(now - 59000).toISOString(), userId: U2, sourceType: 'user', text: '[flex]', logId: 'k-in-1:out1', inReplyTo: 'k-in-1', handler: 'quick_keyword' }, 'bot');
		await e.INBOX_DB.prepare('INSERT INTO drafts (user_id, in_log_id, created_at, draft, verdict, ai_sent) VALUES (?1, ?2, ?3, ?4, ?5, 0)')
			.bind(U2, 'k-in-1', now - 30000, 'ห้องมาตรฐาน 4,000 บาทครับ', 'NEED_INFO').run();
		expect((await get(`/inbox/api/messages?u=${U2}`, token)).body.draft).toBeNull();
	});
});

describe('what counts as waiting for a reply', () => {
	it('tells questions from stickers, thanks and button taps', async () => {
		const { needsReply } = await import('../src/inbox');
		for (const t of ['ขอบคุณค่ะ', 'ok ค่ะ', 'โอเคครับ', 'รับทราบครับ', 'ได้ครับผม', 'ขอบคุณมากๆ ครับ 🙏', 'ครับ']) expect(needsReply('text', t), t).toBe(false);
		for (const t of ['ห้องว่างไหมคะ', 'ok แล้วค่าน้ำเท่าไหร่ครับ', 'ขอบคุณค่ะ แต่ช่วยเช็คบิลให้หน่อย', 'เช็นสัญญาเรียบร้อยแล้วค่ะ พรุ่งนี้ส่งกุญแจที่ไหน', 'แอร์ไม่เย็นค่ะ']) expect(needsReply('text', t), t).toBe(true);
		expect(needsReply('sticker', '(sticker 1/2)')).toBe(false);
		expect(needsReply('follow', '(follow)')).toBe(false);
		expect(needsReply('postback', 'act=X')).toBe(false);
		expect(needsReply('image', '(image)')).toBe(true);
		// A rent slip goes to PAY_RENT, which answers by push outside the inbox.
		expect(needsReply('image', '(image)', 'image:pay_rent')).toBe(false);
		expect(needsReply('image', '(image)', 'message:image')).toBe(false);
		expect(needsReply('image', '(image)', 'image:unclaimed')).toBe(true);
		// AUTO_IMG only says "กำลังตรวจสอบ…" and never answers (A307 slip, 11 Dec).
		expect(needsReply('image', '(image)', 'image:auto_img_gas')).toBe(true);
	});

	it('keeps a question waiting when a sticker follows it, and drops chats older than three days', async () => {
		const token = await issueInboxToken(e, STAFF);
		const U = 'Uinboxwait000000000000000000000005';
		const old = 'Uinboxwait000000000000000000000006';
		const now = Date.now();
		const ev = (u: string, text: string, ts: number, kind = 'text', logId = `${u}-${ts}`) => recordInboxEvent(e, {
			timestamp: new Date(ts).toISOString(), direction: 'IN', eventType: 'message', messageType: kind, text, userId: u, sourceType: 'user', logId, handler: 'unhandled' });
		await ev(U, 'ค่าส่วนกลางจ่ายทุกเดือนไหมคะ', now - 60000);
		await ev(U, '(sticker 1/2)', now - 30000, 'sticker');
		await ev(old, 'ห้องว่างไหม', now - 4 * 24 * 3600 * 1000);
		const d = (await get('/inbox/api/chats?f=waiting', token)).body;
		expect(d.chats.map((c: any) => c.u)).toContain(U);
		expect(d.chats.map((c: any) => c.u)).not.toContain(old);
		expect(d.waitingCount).toBe(d.chats.length);

		const thanks = 'Uinboxwait000000000000000000000007';
		await recordInboxOutbound(e, { timestamp: new Date(now - 90000).toISOString(), userId: thanks, sourceType: 'user', text: 'ได้ครับ', logId: 'th-out', handler: 'inbox' }, 'staff:Ma');
		await ev(thanks, 'ขอบคุณค่ะ', now - 10000);
		expect((await get('/inbox/api/chats?f=waiting', token)).body.chats.map((c: any) => c.u)).not.toContain(thanks);
	});
});

describe('ending chats and shortcuts', () => {
	const U = 'Uinboxstatus0000000000000000000004';
	const post = async (path: string, token: string, body: unknown) => {
		const res = await SELF.fetch(`https://example.com${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
		return { status: res.status, body: await res.json() as any };
	};
	const ids = (chats: any[]) => chats.map((c) => c.u);

	it('takes an ended chat out of รอตอบ, brings a closed one back on a new message, keeps a muted one hidden', async () => {
		const token = await issueInboxToken(e, STAFF);
		const t0 = Date.now() - 120000;
		await recordInboxEvent(e, { timestamp: new Date(t0).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text', text: 'ห้องว่างไหม', userId: U, sourceType: 'user', logId: 's-1', handler: 'unhandled' });
		expect(ids((await get('/inbox/api/chats?f=waiting', token)).body.chats)).toContain(U);

		await post('/inbox/api/status', token, { u: U, status: 'closed', reason: 'unfit' });
		expect(ids((await get('/inbox/api/chats?f=waiting', token)).body.chats)).not.toContain(U);
		const closed = (await get('/inbox/api/chats?f=closed', token)).body.chats.find((c: any) => c.u === U);
		expect(closed.statusReason).toBe('ไม่ผ่านเกณฑ์');

		await recordInboxEvent(e, { timestamp: new Date(t0 + 1000).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text', text: 'ยังว่างอยู่ไหม', userId: U, sourceType: 'user', logId: 's-2', handler: 'unhandled' });
		expect(ids((await get('/inbox/api/chats?f=waiting', token)).body.chats)).toContain(U);

		await post('/inbox/api/status', token, { u: U, status: 'muted' });
		await recordInboxEvent(e, { timestamp: new Date(t0 + 2000).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text', text: 'ตอบหน่อย', userId: U, sourceType: 'user', logId: 's-3', handler: 'unhandled' });
		expect(ids((await get('/inbox/api/chats?f=waiting', token)).body.chats)).not.toContain(U);
		expect(ids((await get('/inbox/api/chats?f=lead', token)).body.chats)).not.toContain(U);
		const thread = (await get(`/inbox/api/messages?u=${U}`, token)).body;
		expect(thread.contact.status).toBe('muted');
		expect(thread.contact.human).toBe('Ma');

		await post('/inbox/api/status', token, { u: U, status: 'open' });
		expect((await get(`/inbox/api/messages?u=${U}`, token)).body.contact.human).toBe('');
	});

	it('lets staff edit the shortcut buttons and rejects image links LINE cannot show', async () => {
		const token = await issueInboxToken(e, STAFF);
		const seeded = (await get('/inbox/api/shortcuts', token)).body.shortcuts;
		expect(seeded.map((x: any) => x.kind)).toEqual(expect.arrayContaining(['roomcard', 'image', 'text']));
		expect(seeded.find((x: any) => x.label.includes('ข้อมูลหอ')).body).toContain('10,200-10,700');

		const bad = await post('/inbox/api/shortcuts', token, { label: 'รูป', kind: 'image', body: 'http://example.com/a.webp' });
		expect(bad.body.error).toBe('image_url');
		const added = await post('/inbox/api/shortcuts', token, { label: 'โปร', kind: 'text', body: 'ลด 500 บาทเดือนแรก' });
		const id = added.body.shortcuts.find((x: any) => x.label === 'โปร').id;
		const after = await post('/inbox/api/shortcuts/delete', token, { id });
		expect(after.body.shortcuts.some((x: any) => x.id === id)).toBe(false);
	});
});

describe('staff answers the AI learns from', () => {
	it('ranks similar questions first, prefers answers staff rewrote over an AI draft, and skips the same customer', async () => {
		const { staffExamples, similarity } = await import('../src/inbox');
		expect(similarity('ค่าส่วนกลางต้องจ่ายทุกเดือนไหมคะ', 'ค่าส่วนกลางจ่ายรายเดือนไหมครับ')).toBeGreaterThan(similarity('ค่าส่วนกลางต้องจ่ายทุกเดือนไหมคะ', 'มีที่จอดรถไหมครับ'));

		const now = Date.now();
		let n = 0;
		const pair = async (u: string, q: string, a: string) => {
			n++;
			await recordInboxEvent(e, { timestamp: new Date(now - 100000 + n * 10).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text', text: q, userId: u, sourceType: 'user', logId: `ex-in-${n}`, handler: 'unhandled' });
			await recordInboxOutbound(e, { timestamp: new Date(now - 100000 + n * 10 + 5).toISOString(), userId: u, sourceType: 'user', text: a, logId: `ex-out-${n}`, handler: 'inbox' }, 'staff:KP');
		};
		await pair('Uexample00000000000000000000000001', 'ค่าส่วนกลางจ่ายรายเดือนไหมครับ', 'ค่าส่วนกลาง 200 บาท/เดือนครับ');
		await pair('Uexample00000000000000000000000002', 'มีที่จอดรถยนต์ไหมครับ', 'มีครับ เดือนละ 800');
		await pair('Uexample00000000000000000000000003', 'ค่าส่วนกลางต้องจ่ายทุกเดือนไหมคะ', 'จ่ายทุกเดือนค่ะ 200 บาท');

		const ex = await staffExamples(e, 'ค่าส่วนกลางต้องจ่ายทุกเดือนไหมคะ', 'Uexample00000000000000000000000003');
		expect(ex[0].answer).toBe('ค่าส่วนกลาง 200 บาท/เดือนครับ');
		expect(ex.some((x: any) => x.answer === 'จ่ายทุกเดือนค่ะ 200 บาท')).toBe(false); // same customer
		expect(ex.some((x: any) => x.answer === 'มีครับ เดือนละ 800')).toBe(false); // unrelated

		// A staff rewrite of an AI draft outranks a plain answer of equal similarity.
		await e.INBOX_DB.prepare('INSERT INTO drafts (user_id, in_log_id, created_at, draft, verdict, final_text, final_author, sent_at, edited) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)')
			.bind('Uexample00000000000000000000000001', 'ex-in-1', now, 'ค่าส่วนกลางรวมในค่าเช่าแล้วครับ', 'NEED_INFO', 'ค่าส่วนกลางแยกจากค่าเช่า 200 บาทครับ', 'KP', now).run();
		const ex2 = await staffExamples(e, 'ค่าส่วนกลางจ่ายรายเดือนไหมครับ', 'Uother');
		expect(ex2[0]).toMatchObject({ answer: 'ค่าส่วนกลางแยกจากค่าเช่า 200 บาทครับ', edited: true, aiDraft: 'ค่าส่วนกลางรวมในค่าเช่าแล้วครับ' });
	});

	it('does not hand the AI context to callers without the n8n key', async () => {
		const res = await SELF.fetch('https://example.com/inbox/api/ai-context?u=Uexample00000000000000000000000001&q=test');
		expect(res.status).toBe(401);
	});
});

describe('home-screen app and LINE login', () => {
	it('serves the manifest and icon for adding to the home screen', async () => {
		const m = await (await SELF.fetch('https://example.com/inbox/manifest.webmanifest')).json() as any;
		expect(m).toMatchObject({ name: 'Mama Inbox', start_url: '/inbox', display: 'standalone' });
		const icon = await SELF.fetch('https://example.com/inbox/icon-180.png');
		expect(icon.headers.get('content-type')).toBe('image/png');
		expect((await icon.arrayBuffer()).byteLength).toBeGreaterThan(1000);
	});

	it('hands a finished login to the polling app exactly once, and rejects bad or stale states', async () => {
		const s = 'a'.repeat(32);
		const poll = async (st: string) => (await (await SELF.fetch(`https://example.com/inbox/auth/poll?s=${st}`)).json()) as any;
		expect((await SELF.fetch('https://example.com/inbox/auth/poll?s=nope')).status).toBe(400);
		await e.INBOX_DB.prepare('INSERT INTO auth_states (state, created_at) VALUES (?1, ?2)').bind(s, Date.now()).run();
		expect(await poll(s)).toMatchObject({ ok: false, pending: true });
		const token = await issueInboxToken(e, STAFF);
		await e.INBOX_DB.prepare('UPDATE auth_states SET token = ?2, staff = ?3 WHERE state = ?1').bind(s, token, 'Ma').run();
		expect(await poll(s)).toMatchObject({ ok: true, token, name: 'Ma' });
		expect(await poll(s)).toMatchObject({ ok: false, expired: true });

		const old = 'b'.repeat(32);
		await e.INBOX_DB.prepare('INSERT INTO auth_states (state, created_at, token) VALUES (?1, ?2, ?3)').bind(old, Date.now() - 11 * 60 * 1000, token).run();
		expect(await poll(old)).toMatchObject({ ok: false, expired: true });
	});

	it('tells the maid web app who a staff token belongs to, and nothing for a bad token', async () => {
		const token = await issueInboxToken(e, STAFF);
		const me = await SELF.fetch(`https://example.com/maid/me?t=${encodeURIComponent(token)}`);
		expect(me.headers.get('access-control-allow-origin')).toBe('*');
		expect(await me.json()).toMatchObject({ ok: true, name: 'Ma', who: 'ma' });
		const bad = await SELF.fetch('https://example.com/maid/me?t=nope');
		expect(bad.status).toBe(401);
	});

	it('maid app picks up a login LINE finished in another browser, once, with who it is', async () => {
		const s = 'd'.repeat(32);
		const poll = async () => (await SELF.fetch(`https://example.com/maid/auth/poll?s=${s}`));
		await e.INBOX_DB.prepare('INSERT INTO auth_states (state, created_at) VALUES (?1, ?2)').bind(s, Date.now()).run();
		const first = await poll();
		expect(first.headers.get('access-control-allow-origin')).toBe('*');
		expect(await first.json()).toMatchObject({ ok: false, pending: true });
		const token = await issueInboxToken(e, STAFF);
		await e.INBOX_DB.prepare('UPDATE auth_states SET token = ?2, staff = ?3 WHERE state = ?1').bind(s, token, 'Ma').run();
		expect(await (await poll()).json()).toMatchObject({ ok: true, token, who: 'ma' });
		expect(await (await poll()).json()).toMatchObject({ ok: false, expired: true });
	});

	it('maid sign-in uses the inbox login and refuses a bad state the same way', async () => {
		const res = await SELF.fetch('https://example.com/maid/auth/start?s=nope', { redirect: 'manual' });
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('ลิงก์เข้าสู่ระบบไม่ถูกต้อง');
	});

	it('says LINE Login is not set up instead of sending staff to a broken LINE page', async () => {
		const res = await SELF.fetch(`https://example.com/inbox/auth/start?s=${'c'.repeat(32)}`, { redirect: 'manual' });
		expect(res.status).toBe(200);
		expect(await res.text()).toContain('ยังไม่ได้ตั้งค่า LINE Login');
	});
});

describe('pay-rent flow recovery', () => {
	const U = 'Upayrenttest0000000000000000000001';
	const at = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();
	it('sees a recent ชำระค่าเช่า until a slip has been forwarded', async () => {
		expect(await payRentCommandInWindow(e, U, 15 * 60 * 1000)).toBeNull();
		await recordInboxEvent(e, { timestamp: at(14000), direction: 'IN', eventType: 'message', messageType: 'text', text: 'ชำระค่าเช่า', userId: U, sourceType: 'user', logId: 'pr-cmd', handler: 'pay_rent' });
		expect(await payRentCommandInWindow(e, U, 15 * 60 * 1000)).not.toBeNull();
		expect(await payRentCommandInWindow(e, U, 5000)).toBeNull(); // older than the window
		await recordInboxEvent(e, { timestamp: at(1000), direction: 'IN', eventType: 'message', messageType: 'image', text: '(image)', userId: U, sourceType: 'user', logId: 'pr-img', handler: 'image:pay_rent' });
		expect(await payRentCommandInWindow(e, U, 15 * 60 * 1000)).toBeNull(); // slip already used the flow
	});
});

describe('photos staff attach from the phone', () => {
	const JPEG = btoa(String.fromCharCode(0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9));
	const post = (token: string, body: unknown) => SELF.fetch('https://example.com/inbox/api/send', {
		method: 'POST', headers: { Authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body)
	});

	it('rejects what is not a JPEG and serves nothing for unknown ids', async () => {
		const token = await issueInboxToken(e, STAFF);
		expect((await post(token, { u: CUSTOMER, kind: 'photo', orig: btoa('hello'), preview: JPEG })).status).toBe(400);
		expect((await post(token, { u: CUSTOMER, kind: 'photo', orig: JPEG })).status).toBe(400);
		expect((await SELF.fetch('https://example.com/inbox/photo/' + 'a'.repeat(32) + '/orig.jpg')).status).toBe(404);
		expect((await SELF.fetch('https://example.com/inbox/photo/abc/orig.jpg')).status).toBe(404);
	});

	it('stores the photo, pushes it to LINE as an image link, and serves that link', async () => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
		let pushed: any = null;
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' })
			.reply(200, (opts: any) => { pushed = JSON.parse(String(opts.body)); return { sentMessages: [{ id: '8101' }] }; });
		try {
			const token = await issueInboxToken(e, STAFF);
			const res = await post(token, { u: CUSTOMER, kind: 'photo', orig: JPEG, preview: JPEG });
			expect(res.status).toBe(200);
			const img = pushed.messages[0];
			expect(img.type).toBe('image');
			expect(img.originalContentUrl).toMatch(/^https:\/\/example\.com\/inbox\/photo\/[a-f0-9]{32}\/orig\.jpg$/);
			expect(img.previewImageUrl).toMatch(/\/preview\.jpg$/);
			const served = await SELF.fetch(img.originalContentUrl);
			expect(served.status).toBe(200);
			expect(served.headers.get('content-type')).toBe('image/jpeg');
			expect(new Uint8Array(await served.arrayBuffer())[0]).toBe(0xff);
		} finally {
			fetchMock.deactivate();
		}
	});
});

describe('videos staff attach from the phone', () => {
	const U = 'U' + 'a'.repeat(32);
	const MP4 = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112, 105, 115, 111, 109, 0, 0, 0, 1]);
	const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xd9]);
	function post(token: string, video = MP4, preview = JPEG) {
		const form = new FormData();
		form.set('u', U);
		form.set('kind', 'video');
		form.set('orig', new Blob([video], { type: 'video/mp4' }), 'A999.mp4');
		form.set('preview', new Blob([preview], { type: 'image/jpeg' }), 'preview.jpg');
		return SELF.fetch('https://example.com/inbox/api/send', { method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form });
	}

	it('requires staff and rejects invalid or oversized uploads', async () => {
		const token = await issueInboxToken(e, STAFF);
		expect((await post('')).status).toBe(401);
		expect((await post(token, JPEG)).status).toBe(400);
		expect((await post(token, MP4, MP4)).status).toBe(400);
		expect((await post(token, new Uint8Array(24_000_001))).status).toBe(413);
	});

	it('sends a LINE video, keeps it in the thread, and serves the picture and seek ranges', async () => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
		let pushed: any;
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' })
			.reply(200, (opts: any) => { pushed = JSON.parse(String(opts.body)); return { sentMessages: [{ id: '8199' }] }; });
		try {
			const token = await issueInboxToken(e, STAFF);
			expect((await post(token)).status).toBe(200);
			expect(pushed.to).toBe(U);
			const [video] = pushed.messages;
			expect(video.type).toBe('video');
			expect(video.originalContentUrl).toMatch(/^https:\/\/example\.com\/inbox\/video\/[a-f0-9]{32}\/orig\.mp4$/);
			expect(video.previewImageUrl).toBe(video.originalContentUrl.replace('orig.mp4', 'preview.jpg'));
			const thread = (await get(`/inbox/api/messages?u=${U}`, token)).body;
			expect(thread.messages[0].rich).toEqual([video]);

			const head = await SELF.fetch(video.originalContentUrl, { method: 'HEAD' });
			expect(head.headers.get('content-type')).toBe('video/mp4');
			expect(head.headers.get('content-length')).toBe(String(MP4.length));
			const range = await SELF.fetch(video.originalContentUrl, { headers: { Range: 'bytes=4-7' } });
			expect(range.status).toBe(206);
			expect(range.headers.get('content-range')).toBe(`bytes 4-7/${MP4.length}`);
			expect(await range.text()).toBe('ftyp');
			const invalid = await SELF.fetch(video.originalContentUrl, { headers: { Range: 'bytes=8199-' } });
			expect(invalid.status).toBe(416);
			const photo = await SELF.fetch(video.previewImageUrl);
			expect(photo.headers.get('content-type')).toBe('image/jpeg');
			expect(new Uint8Array(await photo.arrayBuffer())).toEqual(JPEG);
		} finally {
			fetchMock.deactivate();
		}
	});
});

describe('booking cards pushed by Apps Script', () => {
	it('keeps the card itself so the inbox can draw it', async () => {
		const { handleInboxRequest } = await import('../src/inbox');
		const U = 'Uinboxgascard0000000000000000000001';
		const env2 = { ...e, INBOX_INGEST_SECRET: 's3cret' };
		const card = { type: 'template', altText: 'ยืนยันบัตร', template: { type: 'confirm', text: 'ใช้รูปบัตรนี้ถูกต้องไหมคะ?',
			actions: [{ type: 'postback', label: 'ถูกต้อง', data: 'act=id_yes&code=MM1' }, { type: 'postback', label: 'ขอส่งใหม่', data: 'act=id_no&code=MM1' }] } };
		const url = new URL('https://example.com/inbox/api/ingest');
		const res = await handleInboxRequest(new Request(url, { method: 'POST', headers: { 'x-inbox-secret': 's3cret', 'content-type': 'application/json' },
			body: JSON.stringify({ userId: U, direction: 'OUT', author: 'bot', text: '[การ์ด] ใช้รูปบัตรนี้ถูกต้องไหมคะ?', logId: 'gas:t1', handler: 'reservation_gas', messages: JSON.stringify([card]) }) }), env2, url, {});
		expect(res.status).toBe(200);
		const token = await issueInboxToken(e, STAFF);
		const m = (await get(`/inbox/api/messages?u=${U}`, token)).body.messages.at(-1);
		expect(m.rich).toEqual([card]);
	});
});

describe('LINE pass-through for n8n / Apps Script pushes', () => {
	const push = (body: any, token = 'test-line-token', extra: Record<string, string> = {}, qs = '') => SELF.fetch(`https://example.com/line/v2/bot/message/push${qs}`, {
		method: 'POST',
		headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...extra },
		body: JSON.stringify(body)
	});
	const rows = async (u: string) => (await e.INBOX_DB.prepare('SELECT author, handler, text, payload, log_id FROM messages WHERE user_id = ?1').bind(u).all()).results as any[];
	const waitRows = async (u: string, n: number) => {
		for (let i = 0; i < 40; i++) { const r = await rows(u); if (r.length >= n) return r; await new Promise((ok) => setTimeout(ok, 25)); }
		return rows(u);
	};

	it('forwards unchanged, returns LINE\'s answer, and logs user pushes without clearing รอตอบ', async () => {
		const U = 'Uproxytest00000000000000000000001';
		fetchMock.activate();
		fetchMock.disableNetConnect();
		let seen: any = null;
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' })
			.reply(200, (opts: any) => { seen = opts; return { sentMessages: [{ id: '9901', quoteToken: 'qt1' }] }; }, { headers: { 'x-line-request-id': 'req-1' } });
		fetchMock.get('https://n8n.srv1112305.hstgr.cloud').intercept({ path: '/webhook/MM_LOG', method: 'POST' }).reply(200, 'ok').persist();
		try {
			await recordInboxEvent(e, { timestamp: new Date(Date.now() - 60000).toISOString(), direction: 'IN', eventType: 'message', messageType: 'text', text: 'แอร์ไม่เย็นครับ ช่างมาได้ไหม', userId: U, sourceType: 'user', logId: 'px-in-1', handler: 'unhandled' });
			const card = { type: 'template', altText: 'เลือกวัน', template: { type: 'confirm', text: 'ห้อง A310', actions: [{ type: 'datetimepicker', label: 'เลือกวัน–เวลา', data: 'act=checkin_pick', mode: 'datetime' }, { type: 'postback', label: 'ยกเลิก', data: 'x' }] } };
			const res = await push({ to: U, messages: [card] }, 'test-line-token', {}, '?src=Reservation');
			expect(res.status).toBe(200);
			expect(res.headers.get('x-line-request-id')).toBe('req-1');
			expect((await res.json() as any).sentMessages[0].id).toBe('9901');
			expect(JSON.parse(String(seen.body)).to).toBe(U);

			const r = await waitRows(U, 2);
			const out = r.find((x) => x.author === 'bot');
			expect(out.handler).toBe('n8n:Reservation');
			expect(out.log_id).toBe('proxy:9901');
			expect(JSON.parse(out.payload)[0].template.text).toBe('ห้อง A310');
			const c = await e.INBOX_DB.prepare('SELECT last_reply_at, last_ask_at FROM contacts WHERE user_id = ?1').bind(U).first() as any;
			expect(c.last_ask_at).toBeGreaterThan(c.last_reply_at || 0);
		} finally {
			fetchMock.deactivate();
		}
	});

	it('passes LINE errors through and logs nothing for groups, failures or another OA token', async () => {
		const U = 'Uproxytest00000000000000000000002';
		fetchMock.activate();
		fetchMock.disableNetConnect();
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' }).reply(429, { message: 'too many' }, { headers: { 'retry-after': '3' } });
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' }).reply(200, { sentMessages: [{ id: '9902' }] });
		fetchMock.get('https://api.line.me').intercept({ path: '/v2/bot/message/push', method: 'POST' }).reply(200, { sentMessages: [{ id: '9903' }] });
		try {
			const bad = await push({ to: U, messages: [{ type: 'text', text: 'a' }] });
			expect(bad.status).toBe(429);
			expect(bad.headers.get('retry-after')).toBe('3');
			expect((await push({ to: 'Cgroup0000000000000000000000000001', messages: [{ type: 'text', text: 'b' }] })).status).toBe(200);
			expect((await push({ to: U, messages: [{ type: 'text', text: 'c' }] }, 'other-oa-token')).status).toBe(200);
			await new Promise((ok) => setTimeout(ok, 200));
			expect(await rows(U)).toEqual([]);
		} finally {
			fetchMock.deactivate();
		}
	});
});

describe('inbox page script', () => {
	it('parses (a backslash lost inside the HTML template breaks the whole page)', async () => {
		const { INBOX_PAGE_HTML } = await import('../src/inbox-page');
		const scripts = [...INBOX_PAGE_HTML.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
		expect(scripts.length).toBeGreaterThan(0);
		for (const s of scripts) expect(() => new Function(s)).not.toThrow();
	});
});

describe('n8n LINE proxy', () => {
	const card = {
		type: 'flex', altText: 'เตือนค่าเช่า',
		contents: { type: 'bubble', body: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: 'เตือนค่าเช่า' }] } }
	};
	const successfulBody = '{"sentMessages":[{"id":"999","quoteToken":"line-quote"}]}';

	beforeEach(() => {
		fetchMock.activate();
		fetchMock.disableNetConnect();
	});
	afterEach(() => {
		fetchMock.deactivate();
	});

	async function proxy(kind: 'push' | 'reply', body: string, overrides = {}) {
		const ctx = createExecutionContext();
		const request = new Request('https://example.com/line-proxy/v2/bot/message/' + kind, {
			method: 'POST',
			headers: { authorization: 'Bearer test-line-token', 'content-type': 'application/json', ...overrides },
			body
		});
		const response = await worker.fetch(request, e, ctx);
		await waitOnExecutionContext(ctx);
		return response;
	}

	function mockLine(kind: 'push' | 'reply', body: string, headers: Record<string, string> = {}) {
		return fetchMock.get('https://api.line.me').intercept({
			path: '/v2/bot/message/' + kind, method: 'POST', body,
			headers: { authorization: 'Bearer test-line-token', 'content-type': 'application/json', ...headers }
		});
	}

	async function mirrored() {
		return (await e.INBOX_DB.prepare("SELECT * FROM messages WHERE handler = 'n8n_proxy'").all()).results;
	}

	it('keeps the LINE body and retry key, mirrors the card once, and leaves the chat waiting', async () => {
		await recordInboxEvent(e, inbound('จ่ายเมื่อไหร่คะ', 'waiting-in', new Date().toISOString()));
		const retryKey = 'c9832dd6-2aed-424e-854d-ef119ef53f31';
		const body = '  ' + JSON.stringify({ to: CUSTOMER, messages: [card] }) + '\n';
		mockLine('push', body, { 'x-line-retry-key': retryKey })
			.reply(200, successfulBody, { headers: { 'x-line-request-id': 'line-request' } }).times(2);
		for (let i = 0; i < 2; i++) {
			const response = await proxy('push', body, { 'x-line-retry-key': retryKey });
			expect(response.status).toBe(200);
			expect(response.headers.get('x-line-request-id')).toBe('line-request');
			expect(await response.text()).toBe(successfulBody);
		}
		expect(await mirrored()).toMatchObject([{ user_id: CUSTOMER, author: 'bot', log_id: 'n8n:999', kind: 'flex', quote_token: 'line-quote' }]);
		const token = await issueInboxToken(e, STAFF);
		const thread = (await get('/inbox/api/messages?u=' + CUSTOMER, token)).body.messages;
		expect(thread.at(-1).rich).toEqual([card]);
		const waiting = (await get('/inbox/api/chats?f=waiting', token)).body.chats;
		expect(waiting.some((chat: any) => chat.u === CUSTOMER)).toBe(true);
	});

	it.each(['Cgroup', 'Rroom', CUSTOMER])('sends without mirroring for %s when outside 1:1 or skipped', async (to) => {
		const body = JSON.stringify({ to, messages: [card] });
		mockLine('push', body).reply(200, successfulBody);
		const response = await proxy('push', body, to === CUSTOMER ? { 'x-inbox-skip': '1' } : {});
		expect(response.status).toBe(200);
		expect(await mirrored()).toEqual([]);
	});

	it('rejects invalid bearer tokens before forwarding', async () => {
		const response = await proxy('push', '{}', { authorization: 'Bearer wrong' });
		expect(response.status).toBe(401);
		expect(await mirrored()).toEqual([]);
	});

	it('passes a LINE failure through and leaves the inbox alone', async () => {
		const body = JSON.stringify({ to: CUSTOMER, messages: [card] });
		const failure = '{ "message": "LINE rejected the message" }';
		mockLine('push', body).reply(400, failure);
		const response = await proxy('push', body);
		expect(response.status).toBe(400);
		expect(await response.text()).toBe(failure);
		expect(await mirrored()).toEqual([]);
	});

	it('maps signed LINE webhook reply tokens only for 1:1 events and expires old tokens', async () => {
		await e.INBOX_DB.prepare('INSERT INTO reply_tokens VALUES (?1, ?2, ?3)').bind('old', CUSTOMER, Date.now() - 660000).run();
		const events = { events: [
			{ type: 'test', replyToken: 'personal', source: { type: 'user', userId: CUSTOMER } },
			{ type: 'test', replyToken: 'group', source: { type: 'group', userId: CUSTOMER, groupId: 'Cgroup' } }
		] };
		const encoded = new TextEncoder();
		const secret = 'proxy-webhook-test';
		const key = await crypto.subtle.importKey('raw', encoded.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
		const raw = JSON.stringify(events);
		const signature = await crypto.subtle.sign('HMAC', key, encoded.encode(raw));
		const ctx = createExecutionContext();
		const delivered = await worker.fetch(new Request('https://example.com/webhook', {
			method: 'POST', body: raw, headers: { 'x-line-signature': btoa(String.fromCharCode(...new Uint8Array(signature))) }
		}), { ...e, LINE_CHANNEL_SECRET: secret }, ctx);
		expect(delivered.status).toBe(200);
		await waitOnExecutionContext(ctx);
		const mappings = (await e.INBOX_DB.prepare('SELECT token, user_id FROM reply_tokens').all()).results;
		expect(mappings).toEqual([{ token: 'personal', user_id: CUSTOMER }]);

		for (const replyToken of ['old', 'group', 'personal']) {
			const body = JSON.stringify({ replyToken, messages: [card] });
			mockLine('reply', body).reply(200, successfulBody);
			expect((await proxy('reply', body)).status).toBe(200);
			expect((await mirrored()).length).toBe(replyToken === 'personal' ? 1 : 0);
		}
		expect(await mirrored()).toMatchObject([{ user_id: CUSTOMER, log_id: 'n8n:999' }]);
	});
});

describe('weekly learning feed', () => {
	it('pairs what the customer asked with what staff answered, plus the AI draft staff saw', async () => {
		const { handleInboxRequest } = await import('../src/inbox');
		const U = 'Uinboxlearn00000000000000000000001';
		const env2 = { ...e, INBOX_INGEST_SECRET: 's3cret' };
		const t = Date.now() - 2 * 3600 * 1000;
		const iso = (ms: number) => new Date(t + ms).toISOString();
		await recordInboxEvent(e, { ...inbound('สัญญา 3 เดือนได้ไหมครับ', 'learn-1', iso(0)), userId: U });
		await recordInboxEvent(e, { ...inbound('ราคาเท่าไหร่', 'learn-2', iso(1000)), userId: U });
		await e.INBOX_DB.prepare('INSERT INTO drafts (user_id, in_log_id, created_at, draft, verdict) VALUES (?1, ?2, ?3, ?4, ?5)')
			.bind(U, 'learn-2', t + 2000, 'รับเรื่องไว้แล้วครับ', 'HUMAN').run();
		await recordInboxOutbound(e, { timestamp: iso(60000), userId: U, sourceType: 'user', text: 'ได้ครับ 4,800 รวมส่วนกลาง', logId: 'learn-o1', handler: 'inbox' }, 'staff:KP');
		await recordInboxOutbound(e, { timestamp: iso(61000), userId: U, sourceType: 'user', text: 'สนใจเข้าวันไหนครับ', logId: 'learn-o2', handler: 'inbox' }, 'staff:KP');
		await recordInboxEvent(e, { ...inbound('ขอบคุณครับ', 'learn-3', iso(90000)), userId: U });
		await recordInboxOutbound(e, { timestamp: iso(91000), userId: U, sourceType: 'user', text: 'ยินดีครับ', logId: 'learn-o3', handler: 'quick_keyword' }, 'bot');

		const url = new URL('https://example.com/inbox/api/learn?days=7');
		expect((await handleInboxRequest(new Request(url), env2, url, {})).status).toBe(401);
		const res = await handleInboxRequest(new Request(url, { headers: { 'x-inbox-secret': 's3cret' } }), env2, url, {});
		const body = await res.json() as any;
		const mine = body.pairs.filter((p: any) => p.question.includes('สัญญา 3 เดือน'));
		expect(mine).toHaveLength(1);
		expect(mine[0]).toMatchObject({
			staff: 'KP', question: 'สัญญา 3 เดือนได้ไหมครับ\nราคาเท่าไหร่', answer: 'ได้ครับ 4,800 รวมส่วนกลาง\nสนใจเข้าวันไหนครับ',
			aiDraft: 'รับเรื่องไว้แล้วครับ', aiVerdict: 'HUMAN', usedDraft: false
		});
		expect(mine[0].userId).toBeUndefined();
	});
});
