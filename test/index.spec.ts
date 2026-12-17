import { env, createExecutionContext, waitOnExecutionContext, SELF } from 'cloudflare:test';
import { describe, it, expect, vi } from 'vitest';
import worker from '../src';
import { __testables } from '../src/index';

async function buildSignedLineRequest(events: Array<Record<string, any>>, secret = 'line-secret') {
	const bodyText = JSON.stringify({ events });
	const signatureKey = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	);
	const signatureBuffer = await crypto.subtle.sign(
		'HMAC',
		signatureKey,
		new TextEncoder().encode(bodyText)
	);
	const signature = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));
	return new Request<unknown, IncomingRequestCfProperties>('http://example.com/webhook', {
		method: 'POST',
		headers: {
			'content-type': 'application/json',
			'x-line-signature': signature
		},
		body: bodyText
	});
}

describe('Silent LINE groups', () => {
	const groupId = 'C00000000000000000000000000000999';
	const otherGroupId = 'C00000000000000000000000000000101';
	const userId = 'U00000000000000000000000000000999';
	const logUrl = 'https://example.com/webhook/MM_LOG';
	const gasUrl = 'https://script.google.com/macros/s/test/exec';
	const fridgeUrl = 'https://example.com/webhook/fridge';
	const fridgeData = JSON.stringify({ type: 'fridge', action: 'not_ready' });

	function groupEvent(id: string, event: Record<string, any>, sourceGroupId = groupId) {
		return {
			timestamp: Date.now(),
			webhookEventId: id,
			replyToken: `reply-${id}`,
			source: { type: 'group', groupId: sourceGroupId, userId },
			...event
		};
	}

	async function replay(events: Array<Record<string, any>>) {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true }));
		__testables.SILENT_GROUP_IDS.add(groupId);
		try {
			const ctx = createExecutionContext();
			const response = await worker.fetch(await buildSignedLineRequest(events), {
				...env,
				LINE_CHANNEL_SECRET: 'line-secret',
				LINE_ACCESS_TOKEN: 'line-token',
				N8N_CHAT_LOG_URL: logUrl,
				N8N_POSTBACK_URL: fridgeUrl,
				MM_WEBHOOK_URL: gasUrl,
				WORKER_SECRET: 'worker-test-secret',
				IMAGE_GROUP_ID: groupId,
				n8n_slip_receipt_ledger: 'enabled'
			}, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			return fetchMock.mock.calls.map(([url, init]) => ({
				url: String(url),
				body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
			}));
		} finally {
			__testables.SILENT_GROUP_IDS.delete(groupId);
			fetchMock.mockRestore();
		}
	}

	it('sends only inbound logs for messages, postbacks and group membership events', async () => {
		const text = 'จด b112 ทดสอบ';
		const events = [
			groupEvent('fridge', { type: 'postback', postback: { data: fridgeData } }),
			groupEvent('approve', { type: 'postback', postback: { data: 'act=mgr_approve&room=A999' } }),
			groupEvent('text', { type: 'message', message: { type: 'text', id: 'text-A999', text } }),
			groupEvent('image', { type: 'message', message: { type: 'image', id: 'image-A999' } }),
			...['sticker', 'video', 'audio', 'file', 'location'].map(type =>
				groupEvent(type, { type: 'message', message: { type, id: `${type}-A999` } })
			),
			...['join', 'memberJoined', 'memberLeft'].map(type => groupEvent(type, { type }))
		];
		const calls = await replay(events);
		expect(calls.map(call => call.url)).toEqual(events.map(() => logUrl));
		for (const event of events) {
			expect(calls.find(call => call.body.logId === event.webhookEventId)?.body).toMatchObject({
				direction: 'IN', handler: 'silent_group', sourceType: 'group', groupId, userId,
				eventType: event.type, messageType: event.message?.type || '', messageId: event.message?.id || ''
			});
		}
		expect(calls.find(call => call.body.logId === 'text')?.body.text).toBe(text);
		expect(calls.find(call => call.body.logId === 'image')?.body.text).toBe('(image)');
	});

	it('keeps normal group replies and forwards while excluding silent events from the fridge batch', async () => {
		const fridge = groupEvent('normal-fridge', { type: 'postback', postback: { data: fridgeData } }, otherGroupId);
		const approve = groupEvent('normal-approve', { type: 'postback', postback: { data: 'act=mgr_approve&room=A101' } }, otherGroupId);
		const silent = groupEvent('silent-approve', { type: 'postback', postback: { data: 'act=mgr_approve&room=A999' } });
		const calls = await replay([fridge, silent, approve]);

		expect(calls.filter(call => call.url === fridgeUrl).map(call => call.body.events)).toEqual([[fridge, approve]]);
		expect(calls.filter(call => call.url === gasUrl).map(call => call.body.events)).toEqual([[fridge], [approve]]);
		const lineCalls = calls.filter(call => call.url.startsWith('https://api.line.me/'));
		expect(lineCalls.map(call => [call.url, call.body.replyToken])).toEqual([
			['https://api.line.me/v2/bot/message/reply', fridge.replyToken],
			['https://api.line.me/v2/bot/message/reply', approve.replyToken]
		]);
		const silentInbound = calls.filter(call => call.body?.logId === silent.webhookEventId);
		expect(silentInbound).toMatchObject([{ url: logUrl, body: { handler: 'silent_group', direction: 'IN' } }]);
		expect(calls.filter(call => call.url !== logUrl).every(call => !JSON.stringify(call.body ?? '').includes(groupId))).toBe(true);
	});
});

describe('Room transfer command', () => {
	it('runs the A999 practice command from the staff group and replies once', async () => {
		const groupId = 'C355d5b5c8a01d88bf61296b4e10f1575';
		const roomTransferUrl = 'https://example.com/room-transfer';
		const request = await buildSignedLineRequest([{
			type: 'message',
			timestamp: Date.now(),
			webhookEventId: 'room-transfer-practice',
			replyToken: 'room-transfer-reply',
			source: { type: 'group', groupId, userId: 'Ustaff' },
			message: { type: 'text', id: 'practice-message', text: 'ย้ายห้อง A999 B999 4/12' }
		}]);
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async input =>
			Response.json(input === roomTransferUrl ? { ok: true, practice: true } : { ok: true })
		);
		try {
			const ctx = createExecutionContext();
			const result = await worker.fetch(request, {
				...env,
				LINE_ACCESS_TOKEN: 'line-token',
				LINE_CHANNEL_SECRET: 'line-secret',
				ROOM_TRANSFER_KEY: 'room-transfer-test-key',
				STAFF_LINE_USER_IDS: 'Ustaff',
				ROOM_TRANSFER_URL: roomTransferUrl
			}, ctx);
			await waitOnExecutionContext(ctx);
			expect(result.status).toBe(200);
			const transfers = fetchMock.mock.calls.filter(([url]) => url === roomTransferUrl);
			expect(transfers).toHaveLength(1);
			expect(JSON.parse(String(transfers[0][1]?.body))).toMatchObject({
				action: 'room_transfer', from: 'A999', to: 'B999', date: expect.stringMatching(/^\d{4}-12-04$/)
			});
			const lineCalls = fetchMock.mock.calls.filter(([url]) => /api\.line\.me\/v2\/bot\/message/.test(String(url)));
			expect(lineCalls).toHaveLength(1);
			expect(JSON.parse(String(lineCalls[0][1]?.body)).messages[0].text).toContain('ห้องฝึก A999 → B999');
			expect(fetchMock.mock.calls.some(([url]) => String(url).includes('moveout-calendar'))).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});
});

describe('Worker routes', () => {
	it('returns OK for non-POST requests outside known GET routes', async () => {
		const request = new Request<unknown, IncomingRequestCfProperties>('http://example.com/message');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe('OK');
	});

	it('returns parsed debug payload at /debug/postback', async () => {
		const request = new Request<unknown, IncomingRequestCfProperties>('http://example.com/debug/postback?data=act%3Dconfirm%26room%3DA101');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		const body = await response.json() as Record<string, unknown>;
		expect(body.raw).toBe('act=confirm&room=A101');
		expect(body.parsed).toBeTruthy();
	});

	it('keeps mark-paid n8n payload compatible with reservationId mappings', () => {
		const payload = __testables.buildMarkPaidForwardPayload(
			{ action: 'mark_paid', row: '75', resId: '#MM500' },
			{ type: 'postback' },
			'2026-05-14T04:11:36.320Z'
		) as Record<string, any>;

		expect(payload.source).toBe('line_postback');
		expect(payload.channel).toBe('mark_paid');
		expect(payload.data).toMatchObject({
			action: 'mark_paid',
			row: '75',
			resId: '#MM500',
			reservationId: '#MM500',
			ReservationID: '#MM500',
			code: '#MM500'
		});
		expect(payload.reservationId).toBe('#MM500');
		expect(payload.ReservationID).toBe('#MM500');
		expect(payload.code).toBe('#MM500');
		expect(payload.row).toBe('75');
	});

	it('parses and forwards payment review accept postback data', () => {
		const postbackData = 'act=PAY_REVIEW_ACCEPT&reviewId=REV-1&billId=BILL-2&room=B212&lineUserId=Utenant';
		const parsed = __testables.parsePostbackData(postbackData);
		const event = {
			type: 'postback',
			replyToken: 'reply-token',
			webhookEventId: 'event-id',
			source: {
				type: 'group',
				groupId: 'Cmanager',
				userId: 'Ustaff'
			},
			postback: { data: postbackData }
		};

		const payload = __testables.buildPayReviewAcceptForwardPayload(
			parsed,
			event,
			postbackData,
			'2026-06-25T04:00:00.000Z'
		) as Record<string, any>;

		expect(parsed).toMatchObject({
			act: 'PAY_REVIEW_ACCEPT',
			reviewId: 'REV-1',
			billId: 'BILL-2',
			room: 'B212',
			lineUserId: 'Utenant'
		});
		expect(payload).toMatchObject({
			source: 'line_postback',
			channel: 'payment_review',
			intent: 'pay_review_accept',
			action: 'PAY_REVIEW_ACCEPT',
			reviewId: 'REV-1',
			billId: 'BILL-2',
			room: 'B212',
			lineUserId: 'Utenant',
			clickedByUserId: 'Ustaff',
			chatId: 'Cmanager',
			postbackData
		});
		expect(payload.data.action).toBe('PAY_REVIEW_ACCEPT');
		expect(payload.events[0].postback.data).toBe(postbackData);
	});

	it('uses dedicated payment review accept webhook URL', () => {
		expect(__testables.getPayReviewAcceptWebhookUrl({})).toBe(
			'https://n8n.srv1112305.hstgr.cloud/webhook/approve-review-queue'
		);
		expect(__testables.getPayReviewAcceptWebhookUrl({
			N8N_PAY_REVIEW_ACCEPT_URL: 'https://example.com/approve-review'
		})).toBe('https://example.com/approve-review');
	});

	it('keeps pay-rent trigger worker-owned and n8n-only', () => {
		expect(__testables.PAY_RENT_SLIP_PROMPT).toContain('แนบสลิปในแชท LINE นี้');
		expect(__testables.getN8nPayRentUrl({
			N8N_PAYRENT_URL: 'https://example.com/pay-rent',
			PAYRENT_GAS_URL: 'https://script.google.com/macros/s/legacy/exec'
		})).toBe('https://example.com/pay-rent');
		expect(__testables.getN8nPayRentUrl({
			PAYRENT_GAS_URL: 'https://script.google.com/macros/s/legacy/exec'
		})).toBe('');
	});

	it('uses MM_WORKER_SECRET as the forward secret fallback', () => {
		expect(__testables.getWorkerForwardSecret({
			MM_WORKER_SECRET: 'test123'
		})).toBe('test123');
		expect(__testables.getWorkerForwardSecret({
			WORKER_SECRET: 'primary',
			MM_WORKER_SECRET: 'fallback'
		})).toBe('primary');
	});

	it('forwards legacy MM webhook with MM_WORKER_SECRET fallback', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		try {
			const ok = await __testables.forwardToGas({
				MM_WEBHOOK_URL: 'https://example.com/mm-webhook',
				MM_WORKER_SECRET: 'test123'
			}, {
				events: [{ type: 'message' }]
			});

			expect(ok).toBe(true);
			expect(fetchMock).toHaveBeenCalledOnce();
			const [url, init] = fetchMock.mock.calls[0];
			expect(url).toBe('https://example.com/mm-webhook');
			expect(init?.method).toBe('POST');
			expect((init?.headers as Record<string, string>)['X-Worker-Secret']).toBe('test123');
			expect(JSON.parse(String(init?.body))).toMatchObject({
				workerSecret: 'test123',
				events: [{ type: 'message' }]
			});
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('does not mask explicit reservation GAS JSON failures', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		try {
			const ok = await __testables.forwardToSpecificGas({
				MM_WORKER_SECRET: 'wrong-secret'
			}, 'https://example.com/reservation-gas', {
				events: [{ type: 'message' }]
			});

			expect(ok).toBe(false);
			expect(fetchMock).toHaveBeenCalledOnce();
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('acknowledges fresh and repeated booking codes before state work and forwards canonical text to reservation GAS', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		const bookingEvent = {
			type: 'message',
			replyToken: 'reply-token-booking',
			webhookEventId: 'event-booking-code',
			timestamp: Date.now(),
			source: {
				type: 'user',
				userId: 'Ubooking'
			},
			message: {
				type: 'text',
				id: 'message-booking-code',
				text: '\u200B＃ＭＭ ５２２\u2060'
			}
		};
		const repeatedBookingEvent = {
			...bookingEvent,
			replyToken: 'reply-token-booking-repeat',
			webhookEventId: 'event-booking-code-repeat',
			message: {
				...bookingEvent.message,
				id: 'message-booking-code-repeat',
				text: '#mm522'
			}
		};
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			CONFIRMBOOKING_URL: 'https://example.com/reservation-gas',
			MM_WORKER_SECRET: 'test123',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log'
		};

		try {
			const bodyText = JSON.stringify({ events: [bookingEvent, repeatedBookingEvent] });
			const signatureKey = await crypto.subtle.importKey(
				'raw',
				new TextEncoder().encode('line-secret'),
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign']
			);
			const signatureBuffer = await crypto.subtle.sign(
				'HMAC',
				signatureKey,
				new TextEncoder().encode(bodyText)
			);
			const signature = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));
			const request = new Request<unknown, IncomingRequestCfProperties>('http://example.com/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-line-signature': signature
				},
				body: bodyText
			});
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);

			expect(response.status).toBe(200);
			const replyCallIndex = fetchMock.mock.calls.findIndex(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			);
			const gasCallIndex = fetchMock.mock.calls.findIndex(([url]) =>
				String(url) === 'https://example.com/reservation-gas'
			);
			const replyCalls = fetchMock.mock.calls.filter(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			);
			const gasCalls = fetchMock.mock.calls.filter(([url]) =>
				String(url) === 'https://example.com/reservation-gas'
			);
			expect(replyCallIndex).toBeGreaterThanOrEqual(0);
			expect(gasCallIndex).toBeGreaterThanOrEqual(0);
			expect(replyCallIndex).toBeLessThan(gasCallIndex);
			expect(replyCalls).toHaveLength(2);
			expect(gasCalls).toHaveLength(2);

			const replyBody = JSON.parse(String(fetchMock.mock.calls[replyCallIndex][1]?.body));
			expect(replyBody.replyToken).toBe('reply-token-booking');
			expect(replyBody.messages[0].text).toContain('#MM522');
			for (const gasCall of gasCalls) {
				const gasBody = JSON.parse(String(gasCall[1]?.body));
				expect(gasBody.workerSecret).toBe('test123');
				expect(gasBody.events[0].message.text).toBe('#MM522');
			}
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('answers motorcycle parking in one message and sends cars only the card', () => {
		const { parkingInfoMessages, isParkingIntent } = __testables;
		for (const text of ['มีที่จอดมอไซว่างไหมคะ', 'เป็นคนนอกค่ะ อยากสอบถามเกี่ยวกับการเช่าที่จอดมอไซค์1คันค่ะ']) {
			expect(isParkingIntent(text)).toBe(true);
			const messages = parkingInfoMessages(text, {}, 'NON_TENANT');
			expect(messages).toHaveLength(1);
			expect(messages[0].type).toBe('text');
			expect(messages[0].text).toContain('300');
			expect(messages[0].text).not.toContain('ฟรี');
			expect(messages[0].text).not.toContain('1,000');
		}
		const tenant = parkingInfoMessages('มีที่จอดมอไซไหมคะ', {}, 'TENANT')[0].text;
		expect(tenant).toContain('ฟรี');
		expect(tenant).not.toContain('300');
		const both = (t: string, type: string) => {
			const out = parkingInfoMessages(t, {}, type)[0].text;
			return out.includes('ฟรี') && out.includes('300');
		};
		expect(both('มีที่จอดมอไซไหมคะ', '')).toBe(true);
		expect(both('เป็นลูกหอค่ะ จอดมอไซเสียเงินไหม', 'NON_TENANT')).toBe(true);
		expect(both('ไม่ใช่ลูกหอค่ะ จอดมอไซเท่าไหร่', 'NON_TENANT')).toBe(false);
		expect(both('เพื่อนจะเอามอไซมาจอด ที่จอดเท่าไหร่', 'TENANT')).toBe(true);
		const car = parkingInfoMessages('มีที่จอดรถว่างไหมคะ');
		expect(car).toHaveLength(1);
		expect(car[0].type).toBe('flex');
		expect(parkingInfoMessages('จอดมอไซกับรถยนต์ได้ไหม')[0].type).toBe('flex');
	});

	it('recognises flood relief document requests but not real floods', () => {
		const { isFloodReliefDocsAsk, floodReliefDocsMessages, isUrgentRepairText } = __testables;
		for (const text of [
			'รบกวนขอเอกสารยื่นเงินเยียวยาน้ำท่วมหน่อยค่ะ',
			'ขอสอบถามครับ หอมีสัญญาเช่ามั้ยครับ พอดีว่าผมจะเอาไปใช้ยื่นเยียวยาน้ำท่วมอะครับ',
			'อยากได้สัญญาเช่ากับใบเสร็จค่าห้องเพื่อขอเงินเยียวยา ต้องเอาเอกสารตรงไหนหรอคะ',
			'สวัสดีครับผม ผมอยากได้สำเนาบัตรประชาชนของเจ้าของหอเพื่อไปยื่นขอเงินเยียวยาที่เขตครับ',
			'จะเอาไปลงทะเบียนรับเงินเยียวยา'
		]) expect(isFloodReliefDocsAsk(text)).toBe(true);
		for (const text of ['น้ำท่วมห้องค่ะ', 'น้ำท่วมซอยไหมครับ', 'นโยบายการเยียวยามีแค่นี้เหรอ']) {
			expect(isFloodReliefDocsAsk(text)).toBe(false);
		}
		expect(isUrgentRepairText('น้ำท่วมห้องค่ะ')).toBe(true);
		expect(isUrgentRepairText('อยากสอบถามว่าที่ซอยหอพัก ตอนนี้น้ำท่วมไหมคะ')).toBe(false);
		expect(isUrgentRepairText('ไฟไหม้ห้องข้าง ๆ')).toBe(true);
		expect(__testables.detectRepairIntent('อยากสอบถามว่าที่ซอยหอพัก ตอนนี้น้ำท่วมไหมคะ')).toBe(false);
		const messages = floodReliefDocsMessages();
		expect(messages.length).toBeLessThanOrEqual(5);
		expect(messages[0].text).toContain('สัญญาเช่า');
		expect(messages[2].text).toContain('PDF');
		const withFile = floodReliefDocsMessages({ room: 'A211', url: 'https://drive.google.com/file/d/abc/view', name: 'a211.pdf' });
		expect(withFile[2].text).toContain('https://drive.google.com/file/d/abc/view');
		expect(withFile[2].text).toContain('A211');
		expect(withFile.map((m) => m.text).join('')).not.toContain('drive/folders');
	});

	it('does not start a booking for a blocked LINE user', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			CONFIRMBOOKING_URL: 'https://example.com/reservation-gas',
			MM_WORKER_SECRET: 'test123',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log',
			OWNER_GROUP_ID: 'Cowner',
			BOOKING_BLOCKED_USERS: 'Uother, Ublocked'
		};
		try {
			const request = await buildSignedLineRequest([{
				type: 'message',
				replyToken: 'reply-token-blocked',
				webhookEventId: 'event-blocked-code',
				timestamp: Date.now(),
				source: { type: 'user', userId: 'Ublocked' },
				message: { type: 'text', id: 'message-blocked-code', text: '#MM777' }
			}]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);

			expect(response.status).toBe(200);
			const urls = fetchMock.mock.calls.map(([url]) => String(url));
			expect(urls).not.toContain('https://example.com/reservation-gas');
			const reply = fetchMock.mock.calls.find(([url]) => String(url).includes('/v2/bot/message/reply'));
			expect(JSON.parse(String(reply?.[1]?.body)).messages[0].text).toContain('เจ้าหน้าที่');
			const push = fetchMock.mock.calls.find(([url]) => String(url).includes('/v2/bot/message/push'));
			const pushBody = JSON.parse(String(push?.[1]?.body));
			expect(pushBody.to).toBe('Cowner');
			expect(pushBody.messages[0].text).toContain('#MM777');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('pushes an explicit fallback when reservation GAS rejects a booking code', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			if (url === 'https://example.com/reservation-gas') {
				return new Response(JSON.stringify({ ok: false, error: 'temporary_failure' }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const bookingEvent = {
			type: 'message',
			replyToken: 'reply-token-booking-failure',
			webhookEventId: 'event-booking-code-failure',
			timestamp: Date.now(),
			source: { type: 'user', userId: 'Ubookingfailure' },
			message: { type: 'text', id: 'message-booking-code-failure', text: '#MM523' }
		};
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			CONFIRMBOOKING_URL: 'https://example.com/reservation-gas',
			MM_WORKER_SECRET: 'test123',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log'
		};

		try {
			const bodyText = JSON.stringify({ events: [bookingEvent] });
			const signatureKey = await crypto.subtle.importKey(
				'raw',
				new TextEncoder().encode('line-secret'),
				{ name: 'HMAC', hash: 'SHA-256' },
				false,
				['sign']
			);
			const signatureBuffer = await crypto.subtle.sign(
				'HMAC',
				signatureKey,
				new TextEncoder().encode(bodyText)
			);
			const signature = btoa(String.fromCharCode(...new Uint8Array(signatureBuffer)));
			const request = new Request<unknown, IncomingRequestCfProperties>('http://example.com/webhook', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-line-signature': signature
				},
				body: bodyText
			});
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);

			expect(response.status).toBe(200);
			const pushCall = fetchMock.mock.calls.find(([url]) =>
				String(url).includes('/v2/bot/message/push')
			);
			expect(pushCall).toBeTruthy();
			const pushBody = JSON.parse(String(pushCall?.[1]?.body));
			expect(pushBody.to).toBe('Ubookingfailure');
			expect(pushBody.messages[0].text).toContain('#MM523');
			expect(pushBody.messages[0].text).toContain('ระบบตรวจสอบการจองขัดข้อง');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('logs every inbound event with its handler and links worker replies back to it', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);
		const base = { timestamp: Date.now(), source: { type: 'user', userId: 'Utenant-log' } };
		const events = [
			{ ...base, type: 'message', replyToken: 'rt-wifi', webhookEventId: 'ev-wifi', message: { type: 'text', id: 'm1', text: 'WiFi' } },
			{ ...base, type: 'message', replyToken: 'rt-free', webhookEventId: 'ev-free', message: { type: 'text', id: 'm2', text: 'พรุ่งนี้กลับดึกนะคะ' } },
			{ ...base, type: 'message', replyToken: 'rt-sticker', webhookEventId: 'ev-sticker', message: { type: 'sticker', id: 'm3', packageId: '1', stickerId: '2', keywords: ['thanks'] } }
		];
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			MM_WORKER_SECRET: 'test123',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log',
			CAR_ADMIN_LINE_USER_IDS: 'Ustaff'
		};

		try {
			const ctx = createExecutionContext();
			const response = await worker.fetch(await buildSignedLineRequest(events), mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);

			const logs = fetchMock.mock.calls
				.filter(([url]) => String(url) === 'https://example.com/chat-log')
				.map(([, init]) => JSON.parse(String(init?.body)));
			const inbound = Object.fromEntries(
				logs.filter((l) => l.direction === 'IN').map((l) => [l.logId, l])
			);

			expect(inbound['ev-wifi'].handler).toBe('quick_keyword');
			expect(inbound['ev-free'].handler).toBe('unhandled');
			expect(inbound['ev-sticker']).toMatchObject({
				messageType: 'sticker',
				text: '(sticker 1/2 thanks)'
			});
			expect(inbound['ev-wifi'].raw).toBeUndefined();

			const wifiReply = logs.find((l) => l.direction === 'OUT' && l.inReplyTo === 'ev-wifi');
			expect(wifiReply).toMatchObject({
				eventType: 'reply',
				userId: 'Utenant-log',
				handler: 'quick_keyword',
				logId: 'ev-wifi:out1'
			});
			expect(wifiReply.text).toContain('WiFi');
			expect(logs.some((l) => l.direction === 'OUT' && l.inReplyTo === 'ev-free')).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('recognises repair reports without catching money or noise talk', () => {
		const yes = [
			'แจ้งซ่อม',
			'แอร์ห้องไม่เย็นค่ะ ช่วยดูหน่อย',
			'หลอดไฟหน้าห้องน้ำไฟไม่ติด แจ้งได้ในนี้เลยไหมคะ',
			'เมื่อคืนฝนตกหนักน้ำซึมเข้าหน้าต่างครับ',
			'วายฟายใช้ไม่ได้ครับ',
			'ห้อง A213 มีมดมาไม่หยุดเลยครับ'
		];
		const no = ['มีห้องว่างไหมคะ', 'ห้องแอร์ไหมคะ', 'เสียค่าอะไรเพิ่มไหมครับ', 'ขอบคุณค่ะ', 'หนูลืมกุญแจห้อง'];
		for (const t of yes) expect(__testables.detectRepairIntent(t), t).toBe(true);
		for (const t of no) expect(__testables.detectRepairIntent(t), t).toBe(false);
		expect(__testables.isUrgentRepairText('เหมือนจับเหรียญแล้วสัมผัสตัวเครื่องเลยโดนไฟดูด')).toBe(true);
		expect(__testables.parseRepairCommand('แจ้งซ่อม แอร์น้ำหยด')).toEqual({ seed: 'แอร์น้ำหยด' });
		expect(__testables.parseRepairCommand('ซ่อมแอร์')).toBeNull();
	});

	it('does not answer a repair report with the room-visit canned reply', async () => {
		expect(await __testables.quickKeywordReply('แอร์ห้องไม่เย็นค่ะ ช่วยดูหน่อย', {}, 'U1')).toBeNull();
	});

	it('walks a tenant through a repair ticket and pages the staff group with the photo', async () => {
		const staffGroup = 'Cstaff-repair';
		const tenant = 'Urepair-tenant';
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
			const url = String(input?.url || input);
			let body: any = null;
			try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch (_) { body = init?.body; }
			calls.push({ url, body });
			if (url === 'https://example.com/repair') {
				if (body.action === 'create') {
					return new Response(JSON.stringify({
						ok: true, ticketId: 'R260918-A602-1', roomId: 'A602', tenantName: 'ทดสอบ',
						lineUserId: tenant, category: body.category, categoryLabel: body.categoryLabel,
						description: body.description, entry: body.entry, urgent: body.urgent, status: 'OPEN'
					}), { status: 200 });
				}
				return new Response(JSON.stringify({
					ok: true, ticketId: body.ticketId, roomId: 'A602', lineUserId: tenant,
					category: 'FIX_AC', categoryLabel: 'แอร์', description: 'น้ำหยด', entry: 'APPOINT', status: 'ACCEPTED'
				}), { status: 200 });
			}
			if (url.includes('/v2/bot/group/')) {
				return new Response(JSON.stringify({ displayName: 'ช่างเอ' }), { status: 200 });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log',
			REPAIR_WEBHOOK_URL: 'https://example.com/repair',
			REPAIR_STAFF_GROUP_ID: staffGroup
		};
		let seq = 0;
		const send = async (event: Record<string, any>) => {
			seq += 1;
			const ctx = createExecutionContext();
			const res = await worker.fetch(await buildSignedLineRequest([{
				timestamp: Date.now(),
				webhookEventId: `ev-repair-${seq}`,
				replyToken: `rt-repair-${seq}`,
				source: { type: 'user', userId: tenant },
				...event
			}]), mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(res.status).toBe(200);
		};
		const lastReply = () => [...calls].reverse().find((c) => c.url.includes('/v2/bot/message/reply'))?.body;

		try {
			await send({ type: 'message', message: { type: 'text', id: '1001', text: 'แจ้งซ่อม' } });
			const categoryItems = lastReply().messages[0].quickReply.items.map((i: any) => i.action.data);
			expect(categoryItems).toContain('act=REPAIR_CAT&c=FIX_AC');

			await send({ type: 'postback', postback: { data: 'act=REPAIR_CAT&c=FIX_AC' } });
			expect(lastReply().messages[0].text).toContain('พิมพ์อาการ');

			// Would get the room-visit canned answer if the flow did not own it.
			await send({ type: 'message', message: { type: 'text', id: '1002', text: 'น้ำหยดจากแอร์ ช่วยดูหน่อยค่ะ' } });
			expect(lastReply().messages[0].quickReply.items.map((i: any) => i.action.data)).toContain('act=REPAIR_SUBMIT&e=ANYTIME');

			await send({ type: 'message', message: { type: 'image', id: '123456789012', contentProvider: { type: 'line' } } });
			expect(lastReply().messages[0].text).toContain('1 ไฟล์');

			await send({ type: 'postback', postback: { data: 'act=REPAIR_SUBMIT&e=APPOINT' } });
			const create = calls.find((c) => c.url === 'https://example.com/repair' && c.body.action === 'create')!.body;
			expect(create).toMatchObject({
				lineUserId: tenant,
				category: 'FIX_AC',
				description: 'น้ำหยดจากแอร์ ช่วยดูหน่อยค่ะ',
				entry: 'APPOINT',
				mediaCount: 1
			});
			expect(create.mediaUrls[0]).toMatch(/\/media\/line\/123456789012\?k=content&s=[0-9a-f]{24}$/);
			expect(lastReply().messages[0].text).toContain('R260918-A602-1');

			const staffPush = calls.find((c) => c.url.includes('/v2/bot/message/push') && c.body.to === staffGroup)!.body;
			expect(staffPush.messages[0].type).toBe('flex');
			expect(staffPush.messages[1]).toMatchObject({ type: 'image' });

			// Signed media proxy: wrong signature is refused, right one streams LINE content.
			const bad = await worker.fetch(new Request('http://example.com/media/line/123456789012?k=content&s=00'), mockEnv, createExecutionContext());
			expect(bad.status).toBe(403);
			const good = await worker.fetch(new Request(create.mediaUrls[0].replace(/^https?:\/\/[^/]+/, 'http://example.com')), mockEnv, createExecutionContext());
			expect(good.status).toBe(200);
			expect(calls.some((c) => c.url === 'https://api-data.line.me/v2/bot/message/123456789012/content')).toBe(true);

			// Staff accepts in the group → tenant is told.
			seq += 1;
			const ctx = createExecutionContext();
			await worker.fetch(await buildSignedLineRequest([{
				type: 'postback', timestamp: Date.now(), webhookEventId: 'ev-staff', replyToken: 'rt-staff',
				source: { type: 'group', groupId: staffGroup, userId: 'Ustaff1' },
				postback: { data: 'act=REPAIR_STAFF&t=R260918-A602-1&s=ACCEPT' }
			}]), mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			const update = calls.find((c) => c.url === 'https://example.com/repair' && c.body.action === 'update')!.body;
			expect(update).toMatchObject({ ticketId: 'R260918-A602-1', event: 'ACCEPT', actorName: 'ช่างเอ' });
			const tenantPush = calls.find((c) => c.url.includes('/v2/bot/message/push') && c.body.to === tenant)!.body;
			expect(tenantPush.messages[0].text).toContain('รับเรื่องแจ้งซ่อม R260918-A602-1');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('understands the ways tenants and leads actually phrase common requests', async () => {
		const kind = async (text: string) => {
			const fastReply = await __testables.quickKeywordReply(text, {}, 'Uphrase');
			return { route: __testables.classifyTextCommand(text, { fastReply })?.kind || null, fastReply: fastReply as any };
		};
		for (const t of ['ชำระค่าห้อง', 'ชำระค่าห้องค่ะ', 'จ่ายค่าเช่า a408', '#ชำระค่าเช่า A508', 'ชำระค่าเช่า\nห้อง B105', 'แจ้งชำระค่าเช่า', 'ชำระบิลค่าเช่า', 'จ่ายค่าหอ',
			'เดือน: พฤศจิกายน  2026\nพิมพ์เบอร์ห้อง A414', 'เดือน:  กันยายน 2026\nพิมพ์เบอร์ห้อง (เช่น A414)', 'เดือน: มิถุนายน 2026\nพิมพ์เบอร์ห้อง 111']) {
			expect((await kind(t)).route, t).toBe('pay_rent');
		}
		for (const t of ['ต้องจ่ายค่าห้องมั้ยคะ', 'กำลังจะโอนจ่ายค่าห้องพอดีเลยเห็น']) {
			expect((await kind(t)).route, t).not.toBe('pay_rent');
		}
		expect((await kind('จ่ายค่าลืมกุญแจ')).route).toBe('preset_payment');

		// Phrasings taken from LINE_CHAT_LOGS.
		const photoCarousel = (r: any) => r.fastReply?.find((m: any) => m.type === 'flex');
		const visitHours = (r: any) => r.fastReply?.some((m: any) => String(m.text || '').startsWith('สามารถมาเยี่ยมชม'));
		for (const t of ['ขอดูรูปห้องหน่อย', 'มีรูปไหมค่ะ', 'ขอดูรูปหน่อยคะ', 'มีภาพภายในมั้ยคะ', 'มีเป็นรูปมั้ยคะ พอดีอยู่ต่างจังหวัด',
			'สามารถถ่ายภาพห้องให้ดูได้มั้ยคะ', 'พี่สะดวกถ่ายห้องมาให้ดูคร่าวๆมั้ยคะ', 'ขอดูห้อง 360', 'room photos please']) {
			const photo = await kind(t);
			expect(photo.route, t).toBe('quick_keyword');
			const bubbles = photoCarousel(photo).contents.contents;
			expect(bubbles.map((b: any) => b.footer.contents[0].action.uri), t).toEqual([
				'https://mm-v2.pages.dev/tour#standard', 'https://mm-v2.pages.dev/tour#corner',
				'https://mm-v2.pages.dev/tour#bath', 'https://mm-v2.pages.dev/tour#building'
			]);
			expect(bubbles[0].hero.url).toBe('https://mm-v2.pages.dev/images/line/std-1-1024.jpg');
			expect(bubbles[0].body.contents[1].text).toBe('4,000 บาท/เดือน');
			expect(bubbles[1].body.contents[1].text).toBe('4,500 บาท/เดือน');
			expect(photo.fastReply.at(-1)).toEqual({
				type: 'image',
				originalContentUrl: 'https://mm-v2.pages.dev/images/line/price-sheet-v2.jpg',
				previewImageUrl: 'https://mm-v2.pages.dev/images/line/price-sheet-v2-preview.jpg'
			});
			expect(photo.fastReply.map((m: any) => m.type), t).toEqual(['flex', 'image']);
			expect(visitHours(photo), t).toBe(false);
		}
		// The rich menu's "รายละเอียดห้อง" and leads' own versions of it get
		// everything in one reply.
		const isDetailPack = (r: any) => r.fastReply?.length === 3 &&
			r.fastReply[2].type === 'text' && String(r.fastReply[2].text).startsWith('มามาแมนชั่น ฉลองกรุง 37');
		for (const t of ['รายละเอียดห้อง', 'ขอรายละเอียดหน่อยนะครับ', 'ขอดูรายละเอียดห้องพักหน่อยครับ',
			'สอบถามห้องพักค่ะ', 'ขออนุญาตสอบถามห้องค่ะ', 'สนใจห้องมาตรฐานค่ะ', 'อยากทราบข้อมูลหอพักคะ',
			'เพื่อนสนใจหอเลยรบกวนถามรายละเอียดค่าใช้จ่ายต่างๆค่ะ ขอบคุณค่ะ',
			'I am finding the room to rent per month and i would like to know more information.']) {
			const detail = await kind(t);
			expect(detail.route, t).toBe('quick_keyword');
			expect(detail.fastReply.map((m: any) => m.type), t).toEqual(['flex', 'image', 'text']);
			expect(photoCarousel(detail).contents.contents, t).toHaveLength(4);
			expect(isDetailPack(detail), t).toBe(true);
		}
		const info = (await kind('รายละเอียดห้อง')).fastReply[2].text;
		// Owner's own wording (10 Dec 2026), no "appliances 250/month" line.
		for (const line of ['ห้องมาตรฐาน (22 ตร.ม.) 4,000฿/เดือน', 'ห้องมุม (23 ตร.ม.) 4,500฿/เดือน',
			'ค่าส่วนกลาง 200฿/เดือน', 'รถยนต์ 800฿/เดือน', 'เข้าอยู่จ่าย 10,200-10,700฿', 'จองห้อง 2,000฿']) {
			expect(info).toContain(line);
		}
		expect(info).not.toContain('250');
		expect(info).not.toMatch(/\n +\S/);
		// Tenants, finished conversations, free-room and booking asks are not it.
		for (const t of ['ช่วยแจ้งรายละเอียดการแจ้งออกหน่อยค่ะ', 'กรอกข้อมูลเรียบร้อยแล้วค่ะ',
			'โอเคครับขอบคุณสำหรับรายละเอียดยังไงค่อยแจ้งผมอีกทีครับ', 'หนูขอรายละเอียดที่อยู่ได้มั้ยคะ',
			'สนใจค่ะ', 'สนใจจองห้องค่ะ', 'สนใจที่จอดรถครับ', 'สอบถามห้องพักค่ะ มีห้องว่างไหมคะ',
			'สนใจครับ การ์ดกับกุญแจ ครับ', 'พวกรายละเอียดการตรวจสอบ']) {
			expect(isDetailPack(await kind(t)), t).toBe(false);
		}
		// Chat "ขอดูห้อง" could mean either; a date or coming-over word means a visit.
		for (const t of ['ขอดูห้องหน่อยค่ะ', 'ขอดูห้องโดยประมาณได้มั้ยคะ', 'ขอดูตัวอย่างห้องค่ะ']) {
			const r = await kind(t);
			expect(visitHours(r) && !!photoCarousel(r), t).toBe(true);
			expect(r.fastReply.length, t).toBeLessThanOrEqual(5);
		}
		// A view request that also asks about distance/travel is the AI's to answer.
		for (const t of ['ขอดูห้องเพิ่มเติมได้ไหมคะ รายเดือน มีราคาเท่าไหร่บ้างคะ ห่างจากสนามบินสุวรรณภูมิกี่โลคะ',
			'ขอดูรูปห้องหน่อยค่ะ แล้วไป สจล. ไกลไหมคะ']) {
			expect(await __testables.quickKeywordReply(t, {}, 'Uphrase'), t).toBeNull();
		}
		for (const t of ['ขอไปดูห้องวันนี้ได้ไหมคะ', 'ขอดูห้องจริงที่จะเข้าอยู่ได้ไหมคะ', 'ผมขอดูสัญญาหออีกรอบได้ไหมครับ']) {
			expect(photoCarousel(await kind(t)), t).toBeUndefined();
		}
		for (const t of ['ถ่ายรูปห้องส่งให้แล้วนะคะ', 'ส่งรูปห้องไปแล้วค่ะ', 'สภาพห้องเป็นยังไงบ้าง', 'ไม่มีรูปเลยค่ะตอนนี้',
			'เดี๋ยวไว้ค่ำๆถึงหอแล้วจะถ่ายให้ดูนะคะ', 'มีภาพตู้เย็นไหมคะ',
			'พัสดุค่ะ ของหนูหายสองครั้งแล้ว ก็มาส่งที่หอค่ะ มีรูปว่าส่งแล้ว แต่ไม่มีของ มีใครหยิบผิดไปบ้างมั้ยคะ']) {
			expect(photoCarousel(await kind(t)), t).toBeUndefined();
		}

		const wifi = await kind('รหัสเน็ต');
		expect(wifi.fastReply[0].text).toContain('WiFi');

		for (const t of ['มีว่างไหมครับ', 'หอพักเต็มรึยังครับ', 'ยังมีก้องว่างไหมคะ', 'เต็มยังครับ', 'ห้องว่างตอนนี้มีอยู่มั้ยครับ']) {
			// Recognised as an availability ask, and a lead's ask is left to the AI.
			expect(__testables.isAvailabilityQuestion(t), t).toBe(true);
			expect((await kind(t)).fastReply, t).toBeNull();
		}
		for (const t of ['พี่ก้อยว่างวันไหนบ้างคะ', 'ว่างค่ะ', 'พรุ่งนี้ไม่ว่างค่ะ']) {
			expect(JSON.stringify((await kind(t)).fastReply || ''), t).not.toContain('MAMA MANSION | สอบถามห้องพัก');
		}

		for (const t of ['ราคาเท่าไหร่คะ', 'เดือนละเท่าไหร่คะ', 'ขอทราบราคาด้วยครับ', 'ราคาห้อง']) {
			expect((await kind(t)).fastReply?.[0]?.text, t).toContain('[ค่าเช่า]');
		}
		for (const t of ['ชำระค่าเช่า', 'ค่าเช่าอันนี้ต้องจ่ายแค่น้ำไฟหรือป่าวค่ะ', 'ถ้าเอารถยนต์มาจอด2-3วัน คิดราคาเท่าไหร่คะ', 'ยังสู้ราคาค่าหอไม่ไหวคับ', 'แต่ว่าจะเป็นห้องมุม ราคา 4,500 ใช่ไหมครับ']) {
			expect(String((await kind(t)).fastReply?.[0]?.text || ''), t).not.toContain('[ค่าเช่า]');
		}

		const forgot = await kind('หนูลืมกุญแจห้องไว้ในห้องต้องทำไงคะ');
		expect(forgot.fastReply[0].template.actions[0]).toMatchObject({ type: 'message', text: 'ชำระค่าลืมกุญแจ' });
		expect((await kind('ลืมกุญแจ')).fastReply).toBeNull();

		// The tenant move-out form is retired: tenants tell staff in chat instead.
		for (const t of ['B510ขอแจ้งย้ายออกสิ้นเดือนนี้ค่ะ', 'ไม่ใช่ว่าแจ้งออกก่อน1เดือนหรอคะ', 'แจ้งออก']) {
			expect(JSON.stringify((await kind(t)).fastReply || ''), t).not.toContain('แจ้งออกผ่านระบบ');
		}
		expect(JSON.stringify((await kind('ขอโลเคชั่นหน่อยค่ะ')).fastReply)).toContain('maps.app.goo.gl');
	});

	it('parses cleaning tenant and management commands', () => {
		expect(__testables.parseCleaningCommand('บริการทำความสะอาด')).toEqual({
			act: 'tenant',
			roomId: ''
		});
		expect(__testables.parseCleaningCommand('ทำความสะอาด a101')).toEqual({
			act: 'management',
			roomId: 'A101'
		});
		expect(__testables.parseCleaningCommand('ทำความสะอาดA101')).toEqual({
			act: 'management',
			roomId: 'A101'
		});
		expect(__testables.parseCleaningCommand('บริการอื่น')).toBeNull();
	});

	it('restricts cleaning management commands to approved line users', () => {
		expect(__testables.isCleaningManagementAllowedLineUserId('Ue90558b73d62863e2287ac32e69541a3')).toBe(true);
		expect(__testables.isCleaningManagementAllowedLineUserId('U193cae8dd9197f7d4bd6ada8046fd98b')).toBe(true);
		expect(__testables.isCleaningManagementAllowedLineUserId('U2855d93e108ccebbef7d1b55ec8827e5')).toBe(true);
		expect(__testables.isCleaningManagementAllowedLineUserId('U9293d43980e98649e20c8759a2c2d7f0')).toBe(true);
		expect(__testables.isCleaningManagementAllowedLineUserId('Ua3e2f84505daa64ee21b8608e8857c33')).toBe(false);
	});

	it('builds a room-specific cleaning management acknowledgement', () => {
		expect(__testables.buildCleaningManagementAckText('a101')).toBe(
			'รับคำสั่งทำความสะอาดห้อง A101 แล้วค่ะ กำลังส่งงานให้ทีมทำความสะอาด'
		);
	});

	it('normalizes cleaning payment reasons to dedicated action key', () => {
		expect(__testables.normalizePenaltyReason('จ่ายค่าทำความสะอาด')).toBe('CLEANING_PAYMENT');
		expect(__testables.normalizePenaltyReason('ชำระค่าทำความสะอาด')).toBe('CLEANING_PAYMENT');
	});

	it('groups optional payment services together and removes checkout payment', () => {
		const flex = __testables.buildPaymentOptionsFlex() as Record<string, any>;
		const serialized = JSON.stringify(flex);
		const sections = flex.contents.body.contents.slice(1) as Array<Record<string, any>>;
		const firstSection = JSON.stringify(sections[0]);
		const secondSection = JSON.stringify(sections[1]);

		expect(sections).toHaveLength(2);
		expect(sections[0].contents[0].text).toBe('ชำระบิลทั่วไป');
		expect(sections[1].contents[0].text).toBe('บริการเพิ่มเติม / เช่าเพิ่ม');
		expect(serialized).toContain('ลืม/ทำกุญแจหาย');
		expect(serialized).toContain('เช่ากุญแจเพิ่ม');
		expect(serialized).toContain('#DC2626');
		expect(serialized).toContain('#2563EB');
		expect(serialized).toContain('"text":"ชำระค่าลืมกุญแจ"');
		expect(serialized).toContain('"text":"เช่ากุญแจเพิ่ม"');
		expect(serialized).not.toContain('"text":"ชำระค่าเช่ากุญแจ"');
		expect(firstSection).not.toContain('ชำระค่าทำความสะอาด');
		expect(secondSection.indexOf('ชำระค่าทำความสะอาด')).toBeLessThan(secondSection.indexOf('ชำระค่าเช่าที่จอดรถ'));
		expect(secondSection.indexOf('ชำระค่าเช่าที่จอดรถ')).toBeLessThan(secondSection.indexOf('เช่ากุญแจเพิ่ม'));
		expect(serialized).not.toContain('ชำระค่าเช็คเอาท์');
		expect(serialized).not.toContain('ย้ายออกและเช็คเอาท์');
	});

	it('routes new key payment menu text to the same payment reasons', () => {
		expect(__testables.detectPresetOtherPaymentReason('ลืม/ทำกุญแจหาย')).toBe('KEY_FORGOT');
		expect(__testables.detectPresetOtherPaymentReason('เช่ากุญแจเพิ่ม')).toBe('KEY_RENT');
		expect(__testables.detectPresetOtherPaymentReason('ชำระค่าลืมกุญแจ')).toBe('KEY_FORGOT');
		expect(__testables.detectPresetOtherPaymentReason('ชำระค่าเช่ากุญแจ')).toBe('KEY_RENT');
	});

	it('maps internal payment reasons to Thai labels', () => {
		expect(__testables.paymentReasonLabel('KEY_RENT')).toBe('ค่าเช่ากุญแจ/คีย์การ์ดเพิ่ม');
		expect(__testables.paymentReasonLabel('KEY_FORGOT')).toBe('ค่าลืม/ทำกุญแจหาย');
		expect(__testables.paymentReasonLabel('CLEANING_PAYMENT')).toBe('ค่าทำความสะอาด');
	});

	it('clears all user payment states when starting a new payment flow', () => {
		const keys = __testables.getPaymentStateKeys({
			source: {
				type: 'user',
				userId: 'Utenant'
			}
		}) as string[];

		expect(keys).toContain('Utenant:Utenant:penalty_flow');
		expect(keys).toContain('Utenant:Utenant:payrent_flow');
		expect(keys).toContain('Utenant:Utenant:keyrent_flow');
		expect(keys).toContain('Utenant:Utenant:checkout_cash_flow');
		expect(keys).toContain('bill-manual:payment:Utenant');
	});

	it('uses OTHERS as the generic penalty slip type while preserving typed categories', () => {
		expect(__testables.normalizePenaltySlipType('penalty')).toBe('OTHERS');
		expect(__testables.normalizePenaltySlipType('Others_payment')).toBe('Others_payment');
		expect(__testables.normalizePenaltySlipReason('penalty', 'จอดรถ')).toBe('OTHERS');
		expect(__testables.normalizePenaltySlipReason('Others_payment', 'ชำระค่าทำความสะอาด')).toBe('CLEANING_PAYMENT');
		expect(__testables.normalizePenaltyFlowReason('จอดรถ')).toBe('จอดรถ');
		expect(__testables.normalizePenaltyFlowReason('ชำระค่าทำความสะอาด')).toBe('CLEANING_PAYMENT');
	});

	it('keeps key-forgot payment slips on the legacy Others_Slip webhook contract', () => {
		const envConfig = {
			N8N_KEY_FORGOT_WEBHOOK_URL: 'https://example.com/key-forgot',
			PENALTY_WEBHOOK_URL: 'https://example.com/penalty'
		};

		expect(__testables.getPenaltyWebhook(envConfig)).toBe('https://example.com/penalty');
		expect(__testables.getPenaltyWebhook(envConfig, 'key_forgot')).toBe('https://example.com/penalty');
		expect(__testables.normalizePenaltySlipType('Others_payment')).toBe('Others_payment');
		expect(__testables.normalizePenaltySlipReason('Others_payment', 'KEY_FORGOT')).toBe('KEY_FORGOT');
	});

	it('normalizes cleaning manager price postbacks', () => {
		const postbackData = 'act=CLEANING_MANAGER_PRICE&requestId=CLN-20260517-123456&roomId=A101&price=300&tenantLineUserId=Utenant&source=TENANT_LINE';
		const parsed = __testables.parseQueryString(postbackData);
		const payload = __testables.buildCleaningBillingPostbackPayload(
			{
				type: 'postback',
				replyToken: 'reply-token',
				webhookEventId: 'event-id',
				source: {
					type: 'group',
					groupId: 'CmanagerGroup',
					userId: 'Umanager'
				},
				postback: { data: postbackData }
			} as any,
			parsed,
			postbackData,
			'2026-05-17T00:00:00.000Z'
		) as Record<string, any>;

		expect(payload).toMatchObject({
			source: 'line_postback',
			intent: 'cleaning_billing',
			act: 'Billing',
			billingAction: 'CLEANING_MANAGER_PRICE',
			requestId: 'CLN-20260517-123456',
			roomId: 'A101',
			price: '300',
			tenantLineUserId: 'Utenant',
			cleaningSource: 'TENANT_LINE',
			lineUserId: 'Umanager',
			chatId: 'CmanagerGroup',
			sourceType: 'group',
			replyToken: 'reply-token',
			postbackData,
			webhookEventId: 'event-id',
			receivedAt: '2026-05-17T00:00:00.000Z'
		});
		expect(__testables.buildCleaningBillingAckText(parsed)).toBe(
			'Cleaning price selected (room A101, 300 THB). Sending the tenant bill now.'
		);
		expect(__testables.buildCleaningBillingAckText({})).toBe(
			'Cleaning price selected. Sending the tenant bill now.'
		);
	});

	it('normalizes cleaning tenant payment method postbacks', () => {
		const postbackData = 'act=CLEANING_TENANT_PAY_METHOD&cleaningId=CLNROW-1&requestId=CLN-20260517-123456&billId=BILL-9&roomId=A101&price=300&paymentMethod=CASH';
		const parsed = __testables.parseQueryString(postbackData);
		const payload = __testables.buildCleaningPaymentMethodPostbackPayload(
			{
				type: 'postback',
				replyToken: 'reply-token',
				webhookEventId: 'event-id',
				source: {
					type: 'user',
					userId: 'Utenant'
				},
				postback: { data: postbackData }
			} as any,
			parsed,
			postbackData,
			'2026-05-17T00:00:00.000Z'
		) as Record<string, any>;

		expect(payload).toMatchObject({
			source: 'line_postback',
			intent: 'cleaning_payment_method',
			act: 'CleaningPaymentMethod',
			paymentAction: 'CLEANING_TENANT_PAY_METHOD',
			cleaningId: 'CLNROW-1',
			requestId: 'CLN-20260517-123456',
			billId: 'BILL-9',
			roomId: 'A101',
			price: '300',
			paymentMethod: 'CASH',
			lineUserId: 'Utenant',
			chatId: 'Utenant',
			sourceType: 'user',
			replyToken: 'reply-token',
			postbackData,
			webhookEventId: 'event-id',
			receivedAt: '2026-05-17T00:00:00.000Z'
		});
		expect(__testables.buildCleaningPaymentMethodAckText(parsed)).toBe(
			'Payment selection completed (method CASH, room A101, 300 THB). Thank you.'
		);
		expect(__testables.buildCleaningPaymentMethodAckText({})).toBe(
			'Payment selection completed. Thank you.'
		);
	});

	it('normalizes cleaning cash confirmation postbacks', () => {
		const postbackData = 'act=CLEANING_CASH_CONFIRM&cleaningId=CLNROW-1&requestId=CLN-20260517-123456&billId=BILL-9&roomId=A101&price=300&tenantLineUserId=Utenant';
		const parsed = __testables.parseQueryString(postbackData);
		const payload = __testables.buildCleaningCashConfirmPostbackPayload(
			{
				type: 'postback',
				replyToken: 'reply-token',
				webhookEventId: 'event-id',
				source: {
					type: 'group',
					groupId: 'CmanagerGroup',
					userId: 'Umanager'
				},
				postback: { data: postbackData }
			} as any,
			parsed,
			postbackData,
			'2026-05-17T00:00:00.000Z'
		) as Record<string, any>;

		expect(payload).toMatchObject({
			source: 'line_postback',
			intent: 'cleaning_cash_confirm',
			act: 'CleaningCashConfirm',
			cashAction: 'CLEANING_CASH_CONFIRM',
			cleaningId: 'CLNROW-1',
			requestId: 'CLN-20260517-123456',
			billId: 'BILL-9',
			roomId: 'A101',
			price: '300',
			tenantLineUserId: 'Utenant',
			lineUserId: 'Umanager',
			chatId: 'CmanagerGroup',
			sourceType: 'group',
			replyToken: 'reply-token',
			postbackData,
			webhookEventId: 'event-id',
			receivedAt: '2026-05-17T00:00:00.000Z'
		});
		expect(__testables.buildCleaningCashConfirmAckText(parsed)).toBe(
			'Cash payment confirmed (room A101, 300 THB). Sending confirmation now.'
		);
		expect(__testables.buildCleaningCashConfirmAckText({})).toBe(
			'Cash payment confirmed. Sending confirmation now.'
		);
	});

	it('builds 10-minute bill manual payment state from BILL_PAY_CLICK postback', () => {
		const postbackData = 'action=BILL_PAY_CLICK&billId=BILL-20260602-4821&room=A101';
		const parsed = __testables.parseQueryString(postbackData);
		const state = __testables.buildBillManualPaymentState(
			{
				type: 'postback',
				replyToken: 'reply-token',
				webhookEventId: 'event-id',
				timestamp: 1780403946983,
				source: {
					type: 'user',
					userId: 'Utenant'
				},
				postback: { data: postbackData }
			} as any,
			parsed,
			postbackData,
			Date.parse('2026-06-02T15:30:00.000Z')
		) as Record<string, any>;

		expect(__testables.isBillManualPayClick(parsed)).toBe(true);
		expect(__testables.getBillManualPaymentStateKey('Utenant')).toBe('bill-manual:payment:Utenant');
		expect(__testables.BILL_MANUAL_PAYMENT_TTL_SECONDS).toBe(600);
		expect(state).toMatchObject({
			source: 'LINE_WORKER',
			stateType: 'bill_manual_payment',
			action: 'BILL_PAY_CLICK',
			lineUserId: 'Utenant',
			chatId: 'Utenant',
			sourceType: 'user',
			replyToken: 'reply-token',
			postbackData,
			billId: 'BILL-20260602-4821',
			room: 'A101',
			timestamp: 1780403946983,
			clickedAt: '2026-06-02T15:30:00.000Z',
			expiresAt: '2026-06-02T15:40:00.000Z',
			webhookEventId: 'event-id'
		});
	});

	it('builds bill manual slip webhook payload from active KV state', () => {
		const state = {
			action: 'BILL_PAY_CLICK',
			lineUserId: 'Utenant',
			billId: 'BILL-20260602-4821',
			room: 'A101',
			postbackData: 'action=BILL_PAY_CLICK&billId=BILL-20260602-4821&room=A101',
			clickedAt: '2026-06-02T15:30:00.000Z',
			expiresAt: '2026-06-02T15:40:00.000Z'
		};
		const payload = __testables.buildBillManualSlipPayload(
			{
				type: 'message',
				replyToken: 'reply-token',
				timestamp: 1780404246983,
				source: {
					type: 'user',
					userId: 'Utenant'
				},
				message: {
					type: 'image',
					id: 'image-message-id'
				}
			} as any,
			state,
			'2026-06-02T15:35:00.000Z'
		) as Record<string, any>;

		expect(payload).toMatchObject({
			source: 'LINE_WORKER',
			eventType: 'image',
			action: 'BILL_SLIP_RECEIVED',
			lineUserId: 'Utenant',
			chatId: 'Utenant',
			sourceType: 'user',
			replyToken: 'reply-token',
			imageMessageId: 'image-message-id',
			timestamp: 1780404246983,
			receivedAt: '2026-06-02T15:35:00.000Z',
			billId: 'BILL-20260602-4821',
			room: 'A101',
			clickedAt: '2026-06-02T15:30:00.000Z',
			expiresAt: '2026-06-02T15:40:00.000Z',
			postbackData: 'action=BILL_PAY_CLICK&billId=BILL-20260602-4821&room=A101'
		});
		expect(payload.event.message.id).toBe('image-message-id');
	});

	it('recognises renewal deposit buttons only with a well-formed task id', () => {
		const pay = __testables.getRenewalDepositAction({ action: 'RENEWAL_DEPOSIT_PAY', task: 'RTP-A204-RI-A204-2026-11-30' }) as Record<string, any>;
		expect(pay).toMatchObject({ action: 'RENEWAL_DEPOSIT_PAY', taskId: 'RTP-A204-RI-A204-2026-11-30', roomId: 'A204', inquiryId: 'RI-A204-2026-11-30' });
		expect(__testables.getRenewalDepositAction({ action: 'RENEWAL_DEPOSIT_APPROVE', task: 'RTP-B104-RI-B104-2026-11-30' })).toMatchObject({ roomId: 'B104' });
		expect(__testables.getRenewalDepositAction({ action: 'RENEWAL_DEPOSIT_PAY', task: 'RTI-A204-RI-A204-2026-11-30' })).toBeNull();
		expect(__testables.getRenewalDepositAction({ action: 'BILL_PAY_CLICK', task: 'RTP-A204-RI-A204-2026-11-30' })).toBeNull();
	});

	it('opens a 30-minute renewal deposit window and forwards the next image', () => {
		const task = __testables.parseRenewalDepositTaskId('RTP-A204-RI-A204-2026-11-30');
		const state = __testables.buildRenewalDepositState(
			{ source: { type: 'user', userId: 'Utenant' } } as any,
			task,
			Date.parse('2026-10-18T10:00:00.000Z')
		) as Record<string, any>;
		expect(__testables.getRenewalDepositStateKey('Utenant')).toBe('renewal-deposit:payment:Utenant');
		expect(__testables.RENEWAL_DEPOSIT_PAYMENT_TTL_SECONDS).toBe(1800);
		expect(state).toMatchObject({ taskId: 'RTP-A204-RI-A204-2026-11-30', roomId: 'A204', lineUserId: 'Utenant', chatId: 'Utenant', expiresAt: '2026-10-18T10:30:00.000Z' });

		const payload = __testables.buildRenewalDepositSlipPayload(
			{ source: { type: 'user', userId: 'Utenant' }, message: { type: 'image', id: 'img-1' } } as any,
			state,
			'2026-10-18T10:05:00.000Z'
		);
		expect(payload).toEqual({
			action: 'SLIP', source: 'LINE', taskId: 'RTP-A204-RI-A204-2026-11-30', inquiryId: 'RI-A204-2026-11-30',
			roomId: 'A204', lineUserId: 'Utenant', chatId: 'Utenant', imageMessageId: 'img-1', receivedAt: '2026-10-18T10:05:00.000Z'
		});
	});

	it('accepts maid board deposit records only when complete', () => {
		const base = { taskId: 'RTP-A207-RI-A207-2026-11-03', by: 'นิด' };
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'CASH' })).toMatchObject({
			ok: true, payload: { action: 'CASH', source: 'MAID_WEB', roomId: 'A207', inquiryId: 'RI-A207-2026-11-03', by: 'นิด' }
		});
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'UNPAID' })).toMatchObject({ ok: false });
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'UNPAID', note: 'ขอโอนพรุ่งนี้' })).toMatchObject({ ok: true, payload: { action: 'UNPAID' } });
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'TRANSFER' })).toMatchObject({ ok: false });
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'TRANSFER', imageBase64: 'data:image/jpeg;base64,QUJD' })).toMatchObject({
			ok: true, payload: { action: 'SLIP', imageBase64: 'QUJD' }
		});
		expect(__testables.buildMaidDepositPayload({ ...base, method: 'CASH', by: '' })).toMatchObject({ ok: false });
		expect(__testables.buildMaidDepositPayload({ ...base, taskId: 'RTI-A207-RI-A207-2026-11-03', method: 'CASH' })).toMatchObject({ ok: false });
	});

	it('uses bill-manual n8n webhook URL by default and env override when provided', () => {
		expect(__testables.getN8nBillManualWebhookUrl({} as any)).toBe(
			'https://n8n.srv1112305.hstgr.cloud/webhook/bill-manual-received'
		);
		expect(__testables.getN8nBillManualWebhookUrl({
			N8N_BILL_MANUAL_WEBHOOK_URL: 'https://example.com/custom-bill-manual'
		} as any)).toBe('https://example.com/custom-bill-manual');
	});

	it('builds cleaning tenant confirmation flex with postback button', () => {
		const flex = __testables.buildCleaningTenantConfirmFlex() as Record<string, any>;
		expect(flex.type).toBe('flex');
		expect(flex.altText).toContain('300-500');
		const bodyText = flex.contents.body.contents.map((item: Record<string, unknown>) => item.text).join('\n');
		expect(bodyText).toContain('300-500');
		const buttonAction = flex.contents.footer.contents[0].action;
		expect(buttonAction.type).toBe('postback');
		expect(buttonAction.data).toBe('act=CLEANING_TENANT_CONFIRM');
	});

	it('does not let checkin keycard fallback capture private reservation images', () => {
		const state = {
			mode: 'WAITING_CHECKIN_KEYCARD_PHOTO',
			groupId: 'C-manager-group',
			managerUserId: 'U-manager',
			roomId: 'A101',
			ts: Date.now()
		};

		expect(__testables.isCheckinKeycardWaitingPhotoStateForEvent(state, '', 'U-manager')).toBe(false);
		expect(__testables.isCheckinKeycardWaitingPhotoStateForEvent(state, 'C-manager-group', 'U-other')).toBe(false);
		expect(__testables.isCheckinKeycardWaitingPhotoStateForEvent(state, 'C-manager-group', 'U-manager')).toBe(true);
	});

	it('registers keycard photo work before waiting for the LINE acknowledgement', async () => {
		const groupId = 'C-keycard-background';
		const userId = 'U-keycard-background';
		const n8nUrl = 'https://example.com/checkin-keycard';
		const state = {
			mode: 'WAITING_CHECKIN_KEYCARD_PHOTO',
			groupId,
			managerUserId: userId,
			roomId: 'B308',
			flowId: 'checkin-B308',
			ts: Date.now()
		};
		let releaseLineReply!: () => void;
		const pendingLineReply = new Promise<Response>((resolve) => {
			releaseLineReply = () => resolve(new Response('{}', { status: 200 }));
		});
		const calls: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			calls.push(url);
			if (url.includes('/v2/bot/message/reply')) return pendingLineReply;
			if (url.includes('/v2/bot/message/') && url.endsWith('/content')) {
				return new Response(new Uint8Array([1, 2, 3]), {
					status: 200,
					headers: { 'content-type': 'image/jpeg' }
				});
			}
			return new Response('{"ok":true}', { status: 200 });
		});
		const mockKv = {
			get: async (key: string) => key.startsWith('checkin:keycard:waiting-photo:') ? state : null,
			put: async () => undefined,
			delete: async () => undefined
		};

		try {
			const request = await buildSignedLineRequest([{
				type: 'message',
				replyToken: 'reply-keycard-background',
				webhookEventId: 'evt-keycard-background',
				timestamp: Date.now(),
				source: { type: 'group', groupId, userId },
				message: { type: 'image', id: 'msg-keycard-background' }
			}]);
			const ctx = createExecutionContext();
			const responsePromise = worker.fetch(request, {
				...env,
				KV: mockKv,
				LINE_CHANNEL_SECRET: 'line-secret',
				LINE_ACCESS_TOKEN: 'line-token',
				N8N_CHECKIN_KEYCARD_PHOTO_URL: n8nUrl,
				WORKER_SECRET: 'worker-secret'
			} as any, ctx);
			const returnTiming = await Promise.race([
				responsePromise.then(() => 'returned'),
				new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 250))
			]);

			releaseLineReply();
			const response = await responsePromise;
			await waitOnExecutionContext(ctx);

			expect(returnTiming).toBe('returned');
			expect(response.status).toBe(200);
			expect(calls).toContain(n8nUrl);
		} finally {
			releaseLineReply();
			fetchMock.mockRestore();
		}
	});

	describe('checkin staff presses calc and keycard buttons together', () => {
		const groupId = 'C355d5b5c8a01d88bf61296b4e10f1575';
		const userId = 'U-checkin-both-buttons';
		const keycardState = (ts: number) => ({
			mode: 'WAITING_CHECKIN_KEYCARD_PHOTO',
			groupId,
			managerUserId: userId,
			roomId: 'A506',
			flowId: 'flow-A506',
			ts
		});

		async function sendPhotos(seed: Record<string, unknown>, count: number) {
			const store = new Map<string, unknown>(Object.entries(seed));
			const intents: string[] = [];
			const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
				const url = String(input);
				if (url.includes('/v2/bot/message/') && url.endsWith('/content')) {
					return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/jpeg' } });
				}
				if (typeof init?.body === 'string' && init.body.includes('"intent"')) {
					intents.push(JSON.parse(init.body).intent);
				}
				return new Response('{"ok":true}', { status: 200 });
			});
			const mockKv = {
				get: async (key: string) => store.get(key) ?? null,
				put: async (key: string, value: string) => {
					store.set(key, typeof value === 'string' ? JSON.parse(value) : value);
				},
				delete: async (key: string) => {
					store.delete(key);
				}
			};
			try {
				for (let i = 0; i < count; i++) {
					const request = await buildSignedLineRequest([{
						type: 'message',
						replyToken: `reply-both-${i}`,
						webhookEventId: `evt-both-${i}-${Date.now()}`,
						timestamp: Date.now(),
						source: { type: 'group', groupId, userId },
						message: { type: 'image', id: `10000000000${i}` }
					}]);
					const ctx = createExecutionContext();
					await worker.fetch(request, {
						...env,
						KV: mockKv,
						LINE_CHANNEL_SECRET: 'line-secret',
						LINE_ACCESS_TOKEN: 'line-token',
						N8N_CHECKIN_KEYCARD_PHOTO_URL: 'https://example.com/checkin-keycard',
						WORKER_SECRET: 'worker-secret'
					} as any, ctx);
					await waitOnExecutionContext(ctx);
				}
			} finally {
				fetchMock.mockRestore();
			}
			return intents;
		}

		const photoWaitKey = `checkin_photo_wait:${groupId}:${userId}`;
		const keycardKeys = [
			`checkin:keycard:waiting-photo:${groupId}:${userId}`,
			`checkin:keycard:waiting-photo:${groupId}:_latest`,
			`checkin:keycard:waiting-photo:user:${userId}`
		];

		it('sends the photo to keycard when keycard was pressed last, then calc gets the next one', async () => {
			const now = Date.now();
			const seed: Record<string, unknown> = {
				[photoWaitKey]: { kind: 'calc', roomId: 'A506', ts: now - 18_000 }
			};
			for (const key of keycardKeys) seed[key] = keycardState(now - 1_000);

			expect(await sendPhotos(seed, 2)).toEqual(['checkin_keycard_photo', 'checkin_calc_photo']);
		});

		it('keeps calc first when calc was pressed last, then keycard gets the next one', async () => {
			const now = Date.now();
			const seed: Record<string, unknown> = {
				[photoWaitKey]: { kind: 'calc', roomId: 'A506', ts: now - 1_000 }
			};
			for (const key of keycardKeys) seed[key] = keycardState(now - 18_000);

			expect(await sendPhotos(seed, 2)).toEqual(['checkin_calc_photo', 'checkin_keycard_photo']);
		});

		it('ignores a keycard press by someone else or an expired one', () => {
			const now = Date.now();
			const photoWait = { kind: 'calc', roomId: 'A506', ts: now - 18_000 };
			expect(__testables.isCheckinKeycardPressedAfterPhotoWait(keycardState(now - 1_000), photoWait, userId, now)).toBe(true);
			expect(__testables.isCheckinKeycardPressedAfterPhotoWait(keycardState(now - 1_000), photoWait, 'U-other', now)).toBe(false);
			expect(__testables.isCheckinKeycardPressedAfterPhotoWait(keycardState(now - 21 * 60_000), { ...photoWait, ts: now - 22 * 60_000 }, userId, now)).toBe(false);
			expect(__testables.isCheckinKeycardPressedAfterPhotoWait(null, photoWait, userId, now)).toBe(false);
		});
	});

	it('does not let another user key-rent photo state capture a checkin slip', () => {
		const state = {
			mode: 'WAITING_KEY_PHOTO',
			startedByUserId: 'U-key-rent-manager'
		};

		expect(__testables.isKeyRentWaitingPhotoStateForUser(state, 'U-checkin-manager')).toBe(false);
		expect(__testables.isKeyRentWaitingPhotoStateForUser(state, 'U-key-rent-manager')).toBe(true);
	});

	it('keeps checkin slip state active for 30 minutes', () => {
		const now = Date.now();
		expect(__testables.isCheckinFlowStateActive({ ts: now - (2 * 60 * 1000) }, now)).toBe(true);
		expect(__testables.isCheckinFlowStateActive({ ts: now - (30 * 60 * 1000) }, now)).toBe(false);
		expect(__testables.isCheckinFlowStateActive(null, now)).toBe(false);
	});

	it('uses MM_WORKER_SECRET to authenticate checkin keycard webhook requests', () => {
		expect(__testables.getWorkerForwardSecret({
			MM_WORKER_SECRET: 'checkin-secret'
		} as any)).toBe('checkin-secret');
		expect(__testables.getWorkerForwardSecret({
			WORKER_SECRET: 'primary-secret',
			MM_WORKER_SECRET: 'fallback-secret'
		} as any)).toBe('primary-secret');
	});

	it('embeds LINE image data in checkin keycard photo payloads', async () => {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = vi.fn(async () => new Response(
			new Uint8Array([1, 2, 3]),
			{ status: 200, headers: { 'content-type': 'image/png' } }
		)) as typeof fetch;

		try {
			const payload = await __testables.enrichCheckinKeycardPhotoPayload(
				{ LINE_ACCESS_TOKEN: 'line-token' } as any,
				{
					intent: 'checkin_keycard_photo',
					imageMessageId: 'image-message-id'
				}
			) as Record<string, any>;

			expect(payload.imageDataUrl).toBe('data:image/png;base64,AQID');
			expect(payload.imageContentType).toBe('image/png');
			expect(payload.image).toMatchObject({
				messageId: 'image-message-id',
				contentType: 'image/png',
				dataUrlField: 'imageDataUrl'
			});
			expect(globalThis.fetch).toHaveBeenCalledWith(
				'https://api-data.line.me/v2/bot/message/image-message-id/content',
				expect.objectContaining({
					headers: { Authorization: 'Bearer line-token' }
				})
			);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	it('clears only the current user workflow states before starting checkin', async () => {
		const currentUserId = 'U-current';
		const otherUserId = 'U-other';
		const groupId = 'C-manager-group';
		const currentStateKey = `${groupId}:${currentUserId}`;
		const values = new Map<string, any>([
			[`active_flow:${currentUserId}`, { phase: 'await_slip' }],
			[`booking_flow:${currentUserId}`, { phase: 'await_id' }],
			[`checkin_flow:${currentUserId}`, { roomId: 'A101' }],
			[`bill-manual:payment:${currentUserId}`, { billId: 'BILL-1' }],
			[`reg_id:${currentUserId}`, { action: 'ask_roomid' }],
			[`changeLine:${currentUserId}`, { state: 'WAIT_ROOM' }],
			[`parking:outsider-phone:${currentUserId}`, { state: 'WAITING_PARKING_OUTSIDER_PHONE' }],
			[`${currentStateKey}:moveout_flow`, { step: 'confirm' }],
			[`${currentStateKey}:penalty_flow`, { reason: 'OTHERS' }],
			[`${currentStateKey}:payrent_flow`, { ts: Date.now() }],
			[`${currentStateKey}:keyrent_flow`, { ts: Date.now() }],
			[`checkin:keycard:waiting-photo:user:${currentUserId}`, { managerUserId: currentUserId }],
			[`checkin:keycard:waiting-photo:${groupId}:${currentUserId}`, { managerUserId: currentUserId }],
			[`checkin:keycard:waiting-photo:${groupId}:_latest`, { managerUserId: currentUserId }],
			[`keyrent:waiting-photo:${groupId}`, { startedByUserId: currentUserId }],
			[`active_flow:${otherUserId}`, { phase: 'await_slip' }]
		]);
		const mockEnv = {
			KV: {
				get: async (key: string) => values.get(key) ?? null,
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};
		const event = {
			source: {
				type: 'group',
				groupId,
				userId: currentUserId
			}
		};

		const clearedKeys = await __testables.clearUserWorkflowStatesForCheckin(mockEnv, event);

		expect(clearedKeys).toContain(`active_flow:${currentUserId}`);
		expect(clearedKeys).toContain(`checkin:keycard:waiting-photo:${groupId}:_latest`);
		expect(clearedKeys).toContain(`keyrent:waiting-photo:${groupId}`);
		expect(values.has(`active_flow:${currentUserId}`)).toBe(false);
		expect(values.has(`active_flow:${otherUserId}`)).toBe(true);
	});

	it('does not clear a group payment state owned by another sender', async () => {
		const currentUserId = 'U-current';
		const otherUserId = 'U-other';
		const groupId = 'C-manager-group';
		const currentStateKey = `${groupId}:${currentUserId}`;
		const groupPaymentKey = `checkout2:waiting-slip:${groupId}`;
		const values = new Map<string, any>([
			[`${currentStateKey}:payrent_flow`, { ts: Date.now(), userId: currentUserId }],
			[groupPaymentKey, { ts: Date.now(), userId: otherUserId, reason: 'CHECKOUT2' }]
		]);
		const mockEnv = {
			KV: {
				get: async (key: string) => values.get(key) ?? null,
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};
		const event = {
			source: {
				type: 'group',
				groupId,
				userId: currentUserId
			}
		};

		const clearedKeys = await __testables.clearUserWorkflowStatesForEvent(
			mockEnv,
			event,
			'new_command'
		);

		expect(clearedKeys).not.toContain(groupPaymentKey);
		expect(values.has(`${currentStateKey}:payrent_flow`)).toBe(false);
		expect(values.get(groupPaymentKey)).toMatchObject({ userId: otherUserId });
	});

	it('clears stale image commands before starting a key-forgot payment', async () => {
		const userId = 'U-tenant';
		const stateKey = `${userId}:${userId}`;
		const values = new Map<string, any>([
			[`active_flow:${userId}`, { flowType: 'reservation', phase: 'await_slip' }],
			[`booking_flow:${userId}`, { phase: 'await_slip' }],
			[`checkin_flow:${userId}`, { roomId: 'B206', ts: Date.now() }],
			[`${stateKey}:payrent_flow`, { ts: Date.now() }],
			[`${stateKey}:keyrent_flow`, { ts: Date.now() }],
			[`${stateKey}:checkout_cash_flow`, { ts: Date.now() }],
			[`bill-manual:payment:${userId}`, { billId: 'BILL-1' }]
		]);
		const mockEnv = {
			KV: {
				get: async (key: string) => values.get(key) ?? null,
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};
		const event = { source: { type: 'user', userId } };

		const clearedKeys = await __testables.clearUserWorkflowStatesForEvent(
			mockEnv,
			event,
			'key_forgot'
		);

		expect(clearedKeys).toContain(`active_flow:${userId}`);
		expect(clearedKeys).toContain(`booking_flow:${userId}`);
		expect(clearedKeys).toContain(`checkin_flow:${userId}`);
		expect(clearedKeys).toContain(`${stateKey}:checkout_cash_flow`);
		expect(values.size).toBe(0);
	});

	it('acknowledges and arms canonical key-forgot flow when one legacy KV delete fails', async () => {
		const userId = 'U-key-forgot-delete-failure';
		const keyForgotUrl = 'https://example.com/key-forgot-delete-failure';
		const failedDeleteKey = `booking_flow:${userId}`;
		const failedMirrorKey = `${userId}:${userId}:penalty_flow`;
		const values = new Map<string, string>([
			[failedDeleteKey, JSON.stringify({ phase: 'await_slip' })]
		]);
		const calls: Array<{ url: string; body: any }> = [];
		const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			let body: any = {};
			try { body = JSON.parse(String(init?.body || '{}')); } catch { }
			calls.push({ url: String(input), body });
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			N8N_KEY_FORGOT_WEBHOOK_URL: keyForgotUrl,
			N8N_CHAT_LOG_URL: '',
			WORKER_SECRET: 'worker-secret',
			KV: {
				get: async (key: string) => {
					const raw = values.get(key);
					return raw ? JSON.parse(raw) : null;
				},
				put: async (key: string, value: string) => {
					if (key === failedMirrorKey) throw new Error('transient_kv_put_failure');
					values.set(key, value);
				},
				delete: async (key: string) => {
					if (key === failedDeleteKey) throw new Error('transient_kv_delete_failure');
					values.delete(key);
				}
			}
		};

		try {
			const request = await buildSignedLineRequest([{
				type: 'message',
				replyToken: 'reply-key-forgot-delete-failure',
				webhookEventId: 'evt-key-forgot-delete-failure',
				timestamp: Date.now(),
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-key-forgot-delete-failure', text: 'คีย์ A405 100' }
			}]);
			const ctx = createExecutionContext();
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);

			const activeFlow = await __testables.getActiveFlow(
				mockEnv,
				userId,
				{ source: { type: 'user', userId } }
			);
			expect(activeFlow).toMatchObject({
				flowType: 'key_forgot',
				phase: 'await_slip',
				context: { penaltyFlow: { roomId: 'A405', amount: 100, reason: 'KEY_FORGOT' } }
			});
			expect(calls.some((call) => (
				call.url.includes('/v2/bot/message/reply') &&
				call.body?.messages?.some((message: any) => String(message?.text || '').includes('รับข้อมูลคีย์ตึก A ห้อง 405 จำนวน 100'))
			))).toBe(true);
			expect(calls.some((call) => call.url === keyForgotUrl)).toBe(true);
			expect(warnSpy).toHaveBeenCalledWith(
				'user_workflow_state_cleanup_partial_failure',
				expect.objectContaining({
					userId,
					failedDeletes: expect.arrayContaining([
						expect.objectContaining({ key: failedDeleteKey })
					])
				})
			);
			expect(warnSpy).toHaveBeenCalledWith(
				'key_forgot_kv_mirror_partial_failure',
				expect.objectContaining({
					userId,
					failedMirrors: expect.arrayContaining([
						expect.objectContaining({ key: failedMirrorKey })
					])
				})
			);
		} finally {
			fetchMock.mockRestore();
			warnSpy.mockRestore();
		}
	});

	it('keeps key b410 20 alive when the LINE acknowledgement is slow', async () => {
		const userId = 'U-key-forgot-slow-line';
		const keyForgotUrl = 'https://example.com/key-forgot-slow-line';
		const calls: Array<{ url: string; body: any }> = [];
		const values = new Map<string, string>();
		let releaseLineReply!: () => void;
		const pendingLineReply = new Promise<Response>((resolve) => {
			releaseLineReply = () => resolve(new Response('{}', { status: 200 }));
		});
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			let body: any = {};
			try { body = JSON.parse(String(init?.body || '{}')); } catch { }
			calls.push({ url, body });
			if (url.includes('/v2/bot/message/reply')) return pendingLineReply;
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			N8N_KEY_FORGOT_WEBHOOK_URL: keyForgotUrl,
			N8N_CHAT_LOG_URL: '',
			WORKER_SECRET: 'worker-secret',
			KV: {
				get: async (key: string) => {
					const raw = values.get(key);
					return raw ? JSON.parse(raw) : null;
				},
				put: async (key: string, value: string) => {
					values.set(key, value);
				},
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};

		try {
			const request = await buildSignedLineRequest([{
				type: 'message',
				replyToken: 'reply-key-forgot-slow-line',
				webhookEventId: 'evt-key-forgot-slow-line',
				timestamp: Date.now(),
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-key-forgot-slow-line', text: 'key b410 20' }
			}]);
			const ctx = createExecutionContext();
			const responsePromise = worker.fetch(request, mockEnv, ctx);
			const returnTiming = await Promise.race([
				responsePromise.then(() => 'returned'),
				new Promise<string>((resolve) => setTimeout(() => resolve('blocked'), 500))
			]);

			releaseLineReply();
			const response = await responsePromise;
			await waitOnExecutionContext(ctx);

			expect(returnTiming).toBe('returned');
			expect(response.status).toBe(200);
			const keyForgotCall = calls.find((call) => call.url === keyForgotUrl);
			expect(keyForgotCall?.body).toEqual({
				building: 'B',
				room: '410',
				amount: 20,
				text: 'key b410 20',
				userId,
				chatId: userId,
				sourceType: 'user',
				messageId: 'msg-key-forgot-slow-line',
				flowId: expect.any(String),
				flowVersion: expect.any(String),
				version: expect.any(String),
				receivedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/)
			});
			expect(keyForgotCall?.body.flowId).toBeTruthy();
			expect(keyForgotCall?.body.flowVersion).toBe(keyForgotCall?.body.version);
			expect(calls.some((call) => call.url.includes('/v2/bot/message/reply'))).toBe(true);
		} finally {
			releaseLineReply();
			fetchMock.mockRestore();
		}
	});

	it('makes reservation confirmation replace stale payment image commands', async () => {
		const userId = 'U-booking';
		const stateKey = `${userId}:${userId}`;
		const values = new Map<string, any>([
			[`${stateKey}:payrent_flow`, { ts: Date.now() }],
			[`${stateKey}:penalty_flow`, { ts: Date.now(), reason: 'KEY_FORGOT' }],
			[`checkin_flow:${userId}`, { ts: Date.now(), roomId: 'A312' }]
		]);
		const mockEnv = {
			KV: {
				get: async (key: string) => {
					const value = values.get(key) ?? null;
					return typeof value === 'string' ? JSON.parse(value) : value;
				},
				put: async (key: string, value: string) => {
					values.set(key, value);
				},
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};
		const event = { source: { type: 'user', userId } };

		const flow = await __testables.replaceWithReservationFlow(mockEnv, event, {
			phase: 'await_slip',
			code: '#MM519'
		}) as Record<string, any>;

		expect(values.has(`${stateKey}:payrent_flow`)).toBe(false);
		expect(values.has(`${stateKey}:penalty_flow`)).toBe(false);
		expect(values.has(`checkin_flow:${userId}`)).toBe(false);
		expect(flow).toMatchObject({
			flowType: 'reservation',
			phase: 'await_slip',
			code: '#MM519',
			scopeType: 'user',
			userId
		});
	});

	it('parses contract renewal pipe postback format', async () => {
		const encoded = encodeURIComponent('renewal_reply|ans=CONTINUE&room=A101&end=2026-05-23&inq=RI-A101-2026-05-23&trig=60');
		const request = new Request<unknown, IncomingRequestCfProperties>(`http://example.com/debug/postback?data=${encoded}`);
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		const body = await response.json() as Record<string, unknown>;
		const parsed = body.parsed as Record<string, string>;
		expect(parsed.eventType).toBe('renewal_reply');
		expect(parsed.action).toBe('CONTINUE');
		expect(parsed.room).toBe('A101');
		expect(parsed.end).toBe('2026-05-23');
		expect(parsed.inq).toBe('RI-A101-2026-05-23');
		expect(parsed.td).toBe('60');
		expect(parsed.trig).toBe('60');
	});

	it('parses renewal admin pipe postback format', async () => {
		const encoded = encodeURIComponent('renewal_admin|action=ADMIN_SIGN_TEXT&inq=INQ123&room=A101&userId=Ue90558b73d62863e2287ac32e69541a3&end=2026-05-31&td=60');
		const request = new Request<unknown, IncomingRequestCfProperties>(`http://example.com/debug/postback?data=${encoded}`);
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(200);
		const body = await response.json() as Record<string, unknown>;
		const parsed = body.parsed as Record<string, string>;
		expect(parsed.eventType).toBe('renewal_admin');
		expect(parsed.action).toBe('ADMIN_SIGN_TEXT');
		expect(parsed.room).toBe('A101');
		expect(parsed.inq).toBe('INQ123');
		expect(parsed.userId).toBe('Ue90558b73d62863e2287ac32e69541a3');
		expect(parsed.end).toBe('2026-05-31');
		expect(parsed.td).toBe('60');
	});

	it('normalizes manager renewal decision postbacks for n8n routing', () => {
		const parsed = __testables.parsePostbackData('action=manager_renewal_decision&decision=APPROVE&roomId=A101&end=2026-05-08&inquiryId=RI-A101-2026-05-08&triggerDay=60');
		const meta = __testables.buildRenewalPostbackMeta(parsed, {
			source: {
				type: 'group',
				groupId: 'C-manager-group',
				userId: 'U-manager'
			}
		} as any);

		expect(meta.actionType).toBe('MANAGER_DECISION');
		expect(meta.action).toBe('APPROVE');
		expect(meta.managerDecision).toBe('APPROVE');
		expect(meta.inq).toBe('RI-A101-2026-05-08');
		expect(meta.room).toBe('A101');
		expect(meta.end).toBe('2026-05-08');
		expect(meta.td).toBe('60');
		expect(meta.managerDecisionBy).toBe('U-manager');
		expect(meta.managerChatId).toBe('C-manager-group');
		expect(meta.normalizedEventType).toBe('manager_renewal_decision');
	});

	it('marks tenant renewal replies with ActionType for downstream switch routing', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'CONTINUE',
			inquiryId: 'RI-A101-2026-05-08',
			roomId: 'A101',
			end: '2026-05-08',
			triggerDay: '60'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('CONTINUE');
		expect(meta.renewalUserId).toBe('U-tenant');
		expect(meta.td).toBe('60');
	});

	it('accepts CONTINUE_TERM_REPLY-style actions with roomId-only payload', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'RENEWAL_ACCEPT_TERMS',
			roomId: 'A101'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ACCEPT_TERMS');
		expect(meta.room).toBe('A101');
		expect(meta.inq).toBe('');
		expect(meta.renewalUserId).toBe('U-tenant');
	});

	it('marks renewal signing slot postbacks as tenant renewal replies', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'RENEWAL_SIGN_SLOT_CONFIRM',
			roomId: 'A101',
			InquiryId: 'RI-ALIAS-001',
			slotKey: 'SLOT-2026-04-12-1300'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_SIGN_SLOT_CONFIRM');
		expect(meta.inq).toBe('RI-ALIAS-001');
		expect(meta.slotKey).toBe('SLOT-2026-04-12-1300');
		expect(meta.renewalUserId).toBe('U-tenant');
	});

	it('marks admin datetime picker signing postback as renewal reply', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'RENEWAL_ADMIN_PICK_SIGNING',
			roomId: 'A101',
			InquiryId: 'RI-ALIAS-001',
			leaseId: 'LEASE-0099'
		}, {
			source: {
				type: 'group',
				groupId: 'C-admin-group',
				userId: 'U-admin'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ADMIN_PICK_SIGNING');
		expect(meta.inq).toBe('RI-ALIAS-001');
		expect(meta.leaseId).toBe('LEASE-0099');
		expect(meta.managerChatId).toBe('C-admin-group');
	});

	it('parses renewal action from Action alias key', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			Action: 'RENEWAL_ADMIN_PICK_SIGNING',
			roomId: 'A101',
			inquiryId: 'RI-ALIAS-001'
		}, {
			source: {
				type: 'group',
				groupId: 'C-admin-group',
				userId: 'U-admin'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ADMIN_PICK_SIGNING');
		expect(meta.inq).toBe('RI-ALIAS-001');
	});

	it('parses renewalId alias as inquiry identifier', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'RENEWAL_ASK_MORE',
			roomId: 'A101',
			renewalId: 'RI-000123'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ASK_MORE');
		expect(meta.inq).toBe('RI-000123');
	});

	it('parses InquiryId and LeaseID aliases for CONTINUE_TERM_REPLY payloads', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			action: 'RENEWAL_ACCEPT_TERMS',
			RoomID: 'A101',
			InquiryId: 'RI-ALIAS-001',
			LeaseID: 'LEASE-0099',
			ContractEndDateISO: '2027-05-30'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any);

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ACCEPT_TERMS');
		expect(meta.room).toBe('A101');
		expect(meta.inq).toBe('RI-ALIAS-001');
		expect(meta.leaseId).toBe('LEASE-0099');
		expect(meta.end).toBe('2027-05-30');
	});

	it('parses tenant flex renewal postback querystring payload and routes to CONTINUE_TERM_REPLY', () => {
		const parsed = __testables.parsePostbackData(
			'action=RENEWAL_ACCEPT_TERMS&InquiryId=RI-A101-2026-05-27&roomId=A101&leaseId=LSE-000157&contractEnd=2027-05-30'
		);
		const meta = __testables.buildRenewalPostbackMeta(parsed, {
			source: {
				type: 'user',
				userId: 'Ue90558b73d62863e2287ac32e69541a3'
			}
		} as any);
		const mockEnv = {
			N8N_RENEWAL_POSTBACK_URL: 'https://example.com/renewal-postback',
			N8N_CONTINUE_TERM_REPLY_URL: 'https://example.com/continue-term-reply'
		} as any;

		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.action).toBe('RENEWAL_ACCEPT_TERMS');
		expect(meta.inq).toBe('RI-A101-2026-05-27');
		expect(meta.room).toBe('A101');
		expect(meta.leaseId).toBe('LSE-000157');
		expect(meta.end).toBe('2027-05-30');
		expect(meta.renewalUserId).toBe('Ue90558b73d62863e2287ac32e69541a3');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, meta.action)).toBe('https://example.com/continue-term-reply');
	});

	it('normalizes admin followup picker action to renewal admin pick signing', () => {
		const parsed = __testables.parsePostbackData(
			'action=RENEWAL_ADMIN_PICK_SIGNING_FOLLOWUP&taskId=RTI-A312-RI-A312-2026-05-01&inquiryId=RI-A312-2026-05-01&roomId=A312'
		);
		const meta = __testables.buildRenewalPostbackMeta(parsed, {
			source: {
				type: 'group',
				groupId: 'C07e625728aee936d59df1bca18bed149',
				userId: 'U-admin'
			}
		} as any);
		const mockEnv = {
			N8N_RENEWAL_POSTBACK_URL: 'https://example.com/renewal-postback',
			N8N_CONTINUE_TERM_REPLY_URL: 'https://example.com/continue-term-reply'
		} as any;

		expect(meta.action).toBe('RENEWAL_ADMIN_PICK_SIGNING');
		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
		expect(meta.inq).toBe('RI-A312-2026-05-01');
		expect(meta.room).toBe('A312');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, meta.action)).toBe('https://example.com/continue-term-reply');
	});

	it('keeps renewal action when payload uses act alias with InquiryId', () => {
		const parsed = __testables.parsePostbackData(
			'act=ADMIN_SEND_SLOT&InquiryId=RI-A507-2026-05-02&roomId=A507&leaseId=LSE-000157'
		);
		const meta = __testables.buildRenewalPostbackMeta(parsed, {
			source: {
				type: 'group',
				groupId: 'C-admin-group',
				userId: 'U-admin'
			}
		} as any);

		expect(meta.action).toBe('ADMIN_SEND_SLOT');
		expect(meta.inq).toBe('RI-A507-2026-05-02');
		expect(meta.room).toBe('A507');
		expect(meta.leaseId).toBe('LSE-000157');
	});

	it('still prefers ans for renew_decision alias payloads', () => {
		const meta = __testables.buildRenewalPostbackMeta({
			act: 'renew_decision',
			ans: 'CONTINUE',
			inquiryId: 'RI-A101-2026-05-08',
			roomId: 'A101'
		}, {
			source: {
				type: 'user',
				userId: 'U-tenant'
			}
		} as any, 'renew_decision');

		expect(meta.action).toBe('CONTINUE');
		expect(meta.actionType).toBe('TENANT_RENEWAL_REPLY');
	});

	it('normalizes manager decision aliases', () => {
		expect(__testables.normalizeManagerDecision('approved')).toBe('APPROVE');
		expect(__testables.normalizeManagerDecision('decline')).toBe('REJECT');
		expect(__testables.normalizeManagerDecision('pending')).toBe('HOLD');
	});

	it('routes only new renewal flex actions to CONTINUE_TERM_REPLY webhook', () => {
		const mockEnv = {
			N8N_RENEWAL_POSTBACK_URL: 'https://example.com/renewal-postback',
			N8N_CONTINUE_TERM_REPLY_URL: 'https://example.com/continue-term-reply'
		} as any;

		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'RENEWAL_ACCEPT_TERMS')).toBe('https://example.com/continue-term-reply');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'RENEWAL_ASK_MORE')).toBe('https://example.com/continue-term-reply');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'RENEWAL_SIGN_SLOT_CONFIRM')).toBe('https://example.com/continue-term-reply');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'RENEWAL_SIGN_SLOT_CHANGE')).toBe('https://example.com/continue-term-reply');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'RENEWAL_ADMIN_PICK_SIGNING')).toBe('https://example.com/continue-term-reply');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'CONTINUE')).toBe('https://example.com/renewal-postback');
		expect(__testables.getRenewalPostbackWebhookUrl(mockEnv, 'LEAVE')).toBe('https://example.com/renewal-postback');
	});

	it('routes bare co room shortcuts to the checkout start webhook path', () => {
		const shortcut = __testables.parseCoAdminShortcut('co A101') as Record<string, unknown>;
		expect(shortcut).toBeTruthy();
		expect(shortcut.type).toBe('co');
		expect(shortcut.roomId).toBe('A101');
		expect(shortcut.outcome).toBe(null);
		expect(shortcut.normalizedCommand).toBe('co a101');
		expect(__testables.isCheckoutStartShortcut(shortcut)).toBe(true);
		expect(__testables.requiresCoAdminShortcutPermission(shortcut)).toBe(false);
		expect(__testables.isCoAdminAllowedLineUserId('U-not-on-admin-list')).toBe(false);
	});

	it('captures a free-text move-out reason after the co room', () => {
		const start = __testables.parseCoAdminShortcut('co A101 ย้ายไปทำงาน  ต่างจังหวัด') as Record<string, unknown>;
		expect(start.roomId).toBe('A101');
		expect(start.outcome).toBe(null);
		expect(start.reason).toBe('ย้ายไปทำงาน ต่างจังหวัด');
		expect(start.normalizedCommand).toBe('co a101');
		expect(__testables.isCheckoutStartShortcut(start)).toBe(true);

		const withOutcome = __testables.parseCoAdminShortcut('co a101 NO Bought a condo') as Record<string, unknown>;
		expect(withOutcome.outcome).toBe('no');
		expect(withOutcome.reason).toBe('Bought a condo');
		expect(withOutcome.normalizedCommand).toBe('co a101 no');
		expect(__testables.isCheckoutStartShortcut(withOutcome)).toBe(false);

		expect((__testables.parseCoAdminShortcut('co A101') as Record<string, unknown>).reason).toBe(null);
		expect((__testables.parseCoAdminShortcut('co A101 waive') as Record<string, unknown>).reason).toBe(null);
		expect(__testables.parseCoAdminShortcut('co ห้องA101 ย้าย')).toBe(null);
	});

	it('parses the staff move-out notice command', () => {
		const parse = __testables.parseMoveOutNoticeCommand;
		expect(parse('แจ้งออก a101 ย้ายไปทำงาน  ต่างจังหวัด')).toEqual({ roomId: 'A101', reason: 'ย้ายไปทำงาน ต่างจังหวัด' });
		expect(parse('แจ้งออกA101ซื้อบ้าน')).toEqual({ roomId: 'A101', reason: 'ซื้อบ้าน' });
		expect(parse('เเจ้งออก ห้อง B510')).toEqual({ roomId: 'B510', reason: '' });
		expect(parse('แจ้งออก')).toBe(null);
		expect(parse('แจ้งออก A10123')).toBe(null);
		expect(parse('ขอแจ้งออก A101')).toBe(null);
		expect(__testables.classifyTextCommand('แจ้งออก A101 ย้ายงาน')?.kind).toBe('moveout_notice');
		expect(__testables.classifyTextCommand('แจ้งออก')?.kind).toBe('moveout_notice');
		for (const t of ['แจ้งย้ายออก', 'ย้ายออกค่ะ', 'แจ้ง ย้าย ออก ครับ']) {
			expect(__testables.classifyTextCommand(t)?.kind, t).toBe('moveout_notice');
		}
		expect(__testables.classifyTextCommand('แจ้งย้ายออกสิ้นเดือนนี้ค่ะ')?.kind).not.toBe('moveout_notice');
	});

	it('parses the moveout calendar command and date picker postback', () => {
		const parse = __testables.parseMoveOutCalendarCommand;
		expect(parse('moveout a101')).toEqual({ roomId: 'A101' });
		expect(parse('Move out ห้อง B510')).toEqual({ roomId: 'B510' });
		expect(parse('move-out A101')).toEqual({ roomId: 'A101' });
		expect(parse('moveout A101 พรุ่งนี้')).toBe(null);
		expect(parse('moveout')).toBe(null);
		expect(parse('moveout A10123')).toBe(null);
		expect(__testables.classifyTextCommand('moveout a101')?.kind).toBe('moveout_calendar');

		const pb = __testables.parseMoveOutCalendarPostback;
		expect(pb({ act: 'MOVEOUT_DATE', room: 'a101' }, { date: '2026-10-31' })).toEqual({ roomId: 'A101', date: '2026-10-31' });
		expect(pb({ act: 'MOVEOUT_DATE', room: 'A101' }, {})).toEqual({ invalid: true });
		expect(pb({ act: 'LEAD_A' }, { date: '2026-10-31' })).toBe(null);

		const picker = __testables.buildMoveOutDatePicker('A101', new Date('2026-10-04T20:00:00Z')) as any;
		const action = picker.template.actions[0];
		expect(action).toMatchObject({ type: 'datetimepicker', mode: 'date', data: 'act=MOVEOUT_DATE&room=A101', initial: '2026-10-05' });
		expect(action.min < action.initial && action.initial < action.max).toBe(true);

		const reply = __testables.buildMoveOutCalendarReply;
		expect(reply({ ok: true, room: 'A101', date: '2026-10-31', updated: false })).toBe('✅ ลงปฏิทินแล้ว\nห้อง A101 ย้ายออก 31 ต.ค. 2569');
		expect(reply({ ok: true, room: 'A101', date: '2026-11-01', updated: true, previousDate: '2026-10-31' }))
			.toBe('✅ เลื่อนวันย้ายออก ห้อง A101 ในปฏิทินแล้ว\n31 ต.ค. 2569 → 1 พ.ย. 2569');
		expect(reply(null)).toContain('ไม่สำเร็จ');
	});

	it('parses the leave-reason quick reply and the typed reason', () => {
		const pb = __testables.parseLeaveReasonPostback;
		expect(pb({ action: 'LEAVE_REASON', inq: 'RI-A310-2026-11-30', room: 'a310', r: 'rent' }))
			.toEqual({ reason: 'RENT', inquiryId: 'RI-A310-2026-11-30', roomId: 'A310' });
		expect(pb({ action: 'LEAVE_REASON', inq: 'RI-A310-2026-11-30', room: 'A310', r: 'BOGUS' })).toEqual({ invalid: true });
		expect(pb({ action: 'LEAVE_REASON', room: 'A310', r: 'RENT' })).toEqual({ invalid: true });
		expect(pb({ action: 'manager_renewal_batch' })).toBe(null);

		const txt = __testables.parseLeaveReasonText;
		expect(txt('เหตุผลย้ายออก A310: ได้งาน  ที่เชียงใหม่')).toEqual({ roomId: 'A310', detail: 'ได้งาน ที่เชียงใหม่' });
		expect(txt('เหตุผลย้ายออก a310 ย้ายไปอยู่กับแฟน')).toEqual({ roomId: 'A310', detail: 'ย้ายไปอยู่กับแฟน' });
		expect(txt('เหตุผลย้ายออก A310: ')).toEqual({ roomId: 'A310', detail: '' });
		expect(txt('เหตุผลย้ายออก')).toBe(null);
		expect(txt('แจ้งออก A310 ย้ายงาน')).toBe(null);
		expect(__testables.classifyTextCommand('เหตุผลย้ายออก A310: ย้ายงาน')?.kind).toBe('leave_reason');
		expect(__testables.classifyTextCommand('แจ้งออก A310 ย้ายงาน')?.kind).toBe('moveout_notice');
	});

	it('parses the late-rent reason quick reply and the typed reason', () => {
		const pb = __testables.parseLateReasonPostback;
		expect(pb({ action: 'LATE_REASON', bill: '2026-11-a203', r: 'income' }))
			.toEqual({ reason: 'INCOME', billId: '2026-11-A203', roomId: 'A203' });
		expect(pb({ action: 'LATE_REASON', bill: '2026-11-A203', r: 'DEFER' })).toEqual({ invalid: true });
		expect(pb({ action: 'LATE_REASON', bill: 'A203', r: 'TODAY' })).toEqual({ invalid: true });
		expect(pb({ action: 'LEAVE_REASON' })).toBe(null);

		const txt = __testables.parseLateReasonText;
		expect(txt('เหตุผลจ่ายช้า A203: รอเงินคืนจาก  เพื่อน')).toEqual({ roomId: 'A203', detail: 'รอเงินคืนจาก เพื่อน' });
		expect(txt('เหตุผลจ่ายช้า A203: ')).toEqual({ roomId: 'A203', detail: '' });
		expect(txt('เหตุผลย้ายออก A203: ย้ายงาน')).toBe(null);
		expect(__testables.classifyTextCommand('เหตุผลจ่ายช้า A203: ป่วย')?.kind).toBe('late_reason');

		expect(pb({ action: 'LATE_REASON', bill: '2026-11-A203', r: 'ask' }))
			.toEqual({ reason: 'ASK', billId: '2026-11-A203', roomId: 'A203' });
		const ask = __testables.lateReasonAskMessage('2026-11-A203', 'A203');
		expect(ask.quickReply.items).toHaveLength(5);
		expect(ask.quickReply.items[4].action.fillInText).toBe('เหตุผลจ่ายช้า A203: ');
		for (const it of ask.quickReply.items) expect([...it.action.label].length).toBeLessThanOrEqual(20);
		const msg = __testables.payRentSlipPromptMessage();
		expect(msg.quickReply.items.map((i) => i.action.type)).toEqual(['cameraRoll', 'camera']);
	});

	it('parses flood water reports typed in the MM API group', () => {
		const parse = __testables.parseFloodCommand;
		expect(parse('น้ำขัง')).toEqual({ action: 'report', water: 'road', note: '' });
		expect(parse('น้ำขังหน้าหอ สูงครึ่งล้อ')).toEqual({ action: 'report', water: 'road', note: 'สูงครึ่งล้อ' });
		expect(parse('น้ำท่วมซอย')).toMatchObject({ action: 'report', water: 'soi' });
		expect(parse('น้ำเข้าหอ')).toMatchObject({ action: 'report', water: 'property' });
		expect(parse('น้ำลดแล้ว')).toMatchObject({ action: 'report', water: 'none' });
		expect(parse('สถานะน้ำ')).toMatchObject({ action: 'status' });
		expect(parse('น้ำขังเมื่อวานลดยัง')).toBe(null);
		expect(parse('ค่าน้ำเดือนนี้')).toBe(null);
		expect(__testables.isFloodGroupChat({}, 'Cdf017804cb8d6f4a8e02c831d700e4b5')).toBe(true);
		expect(__testables.isFloodGroupChat({}, 'C355d5b5c8a01d88bf61296b4e10f1575')).toBe(false);
		expect(__testables.FLOOD_POSTBACK_ACTIONS.FLOOD_ACK).toBe('ack');
	});

	it('forwards flood survey taps to n8n and replies with the next question', async () => {
		const parse = __testables.parseFloodSurveyPostback;
		expect(parse({ act: 'FSV', t: 'A601-abcdefgh23', q: 'transport', a: 'some' }))
			.toEqual({ token: 'A601-abcdefgh23', question: 'transport', answer: 'some' });
		expect(parse({ act: 'FLOOD_ACK', id: 'x' })).toBe(null);

		const tenant = 'Usurvey-tenant';
		const calls: Array<{ url: string; body: any }> = [];
		let surveyStatus = 200;
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
			const url = String(input?.url || input);
			let body: any = null;
			try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch (_) { body = init?.body; }
			calls.push({ url, body });
			if (url === 'https://example.com/flood-survey') {
				return new Response(JSON.stringify({ ok: true, messages: [{ type: 'text', text: 'ข้อ 2/4' }] }), { status: surveyStatus });
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200 });
		});
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			N8N_CHAT_LOG_URL: 'https://example.com/chat-log',
			N8N_FLOOD_SURVEY_URL: 'https://example.com/flood-survey'
		};
		const tap = async (seq: number) => {
			const ctx = createExecutionContext();
			const res = await worker.fetch(await buildSignedLineRequest([{
				type: 'postback', timestamp: Date.now(), webhookEventId: `ev-fsv-${seq}`, replyToken: `rt-fsv-${seq}`,
				source: { type: 'user', userId: tenant },
				postback: { data: 'act=FSV&t=A601-abcdefgh23&q=transport&a=some' }
			}]), mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(res.status).toBe(200);
		};
		const lastReply = () => [...calls].reverse().find((c) => c.url.includes('/v2/bot/message/reply'))?.body;

		try {
			await tap(1);
			const forwarded = calls.find((c) => c.url === 'https://example.com/flood-survey')!.body;
			expect(forwarded).toMatchObject({ token: 'A601-abcdefgh23', question: 'transport', answer: 'some', userId: tenant, eventId: 'ev-fsv-1' });
			expect(lastReply()).toMatchObject({ replyToken: 'rt-fsv-1', messages: [{ type: 'text', text: 'ข้อ 2/4' }] });

			surveyStatus = 500;
			await tap(2);
			expect(lastReply().messages[0].text).toContain('ระบบบันทึกคำตอบขัดข้อง');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('uses the inline co reason before asking n8n for a recorded notice', async () => {
		const realFetch = globalThis.fetch;
		const calls: any[] = [];
		globalThis.fetch = (async (_url: string, init: any) => {
			calls.push(JSON.parse(init.body));
			return new Response(JSON.stringify({ ok: true, route: 'lookup', reason: 'ซื้อคอนโด', notedAt: '2026-09-12T10:00:00+07:00' }), { status: 200 });
		}) as any;
		try {
			const inline = await __testables.resolveMoveOutReason({}, 'A101', 'ย้ายงาน');
			expect(inline).toMatchObject({ reason: 'ย้ายงาน', source: 'inline' });
			expect(calls.length).toBe(0);

			const fromNotice = await __testables.resolveMoveOutReason({}, 'A101', null);
			expect(calls[0]).toEqual({ action: 'lookup', roomId: 'A101' });
			expect(__testables.moveOutReasonLine('A101', fromNotice)).toBe('เหตุผลที่ย้ายออก: ซื้อคอนโด (แจ้งไว้ 12/9)');

			globalThis.fetch = (async () => { throw new Error('down'); }) as any;
			const failed = await __testables.resolveMoveOutReason({}, 'A101', '');
			expect(failed).toMatchObject({ reason: '', source: 'lookup_failed' });
			expect(__testables.moveOutReasonLine('A101', failed)).toContain('แจ้งออก A101 <เหตุผล>');
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	it('parses the check-in room command', () => {
		expect(__testables.parseCheckinCommand('เช็คอินห้อง A101')).toBe('A101');
		expect(__testables.parseCheckinCommand(' เช็คอินห้อง b514 ')).toBe('B514');
		expect(__testables.parseCheckinCommand('เช็กอินห้อง b111')).toBe('B111');
		expect(__testables.parseCheckinCommand('เช็คอิน A101')).toBeNull();
		// "ใหม่" ต่อท้าย = สั่งเริ่มรอบใหม่ ไม่ใช่คำสั่งเช็คอินปกติ (กันสร้างแถวซ้ำ)
		expect(__testables.parseCheckinCommand('เช็คอินห้อง A101 ใหม่')).toBeNull();
		expect(__testables.parseCheckinRestartCommand('เช็คอินห้อง a101 ใหม่')).toBe('A101');
		expect(__testables.parseCheckinCommand('เช็กอินห้อง b111 ใหม่')).toBeNull();
		expect(__testables.parseCheckinRestartCommand('เช็กอินห้อง b111 ใหม่')).toBe('B111');
		expect(__testables.parseCheckinRestartCommand('เช็คอินห้อง A101')).toBeNull();
		expect(__testables.buildCheckinStartGuardKey('b101')).toBe('checkin_started:B101');
		expect(__testables.isCheckinStartGuardActive({ ts: Date.now() })).toBe(true);
		expect(__testables.isCheckinStartGuardActive({ ts: Date.now() - 31 * 60 * 1000 })).toBe(false);
		expect(__testables.isCheckinStartGuardActive(null)).toBe(false);
	});

	it('arms CHECKOUT2 slip flow from postback button data', () => {
		const data = __testables.parseQueryString(
			'act=CHECKOUT2&Category=CHECKOUT2&category=CHECKOUT2&room=A101&roomId=A101&RoomID=A101&lineUserId=Utenant'
		);
		const event = {
			source: { type: 'user', userId: 'Utenant' }
		};
		const state = __testables.buildCheckout2PaymentFlowState(
			data,
			event,
			'act=CHECKOUT2&roomId=A101&lineUserId=Utenant',
			123456
		) as Record<string, unknown>;

		expect(__testables.isCheckout2PaymentPostback(data)).toBe(true);
		expect(state).toMatchObject({
			ts: 123456,
			chatId: 'Utenant',
			type: 'Others_payment',
			reason: 'CHECKOUT2',
			categories: 'CHECKOUT2',
			roomId: 'A101',
			userId: 'Utenant'
		});
	});

	it('falls back to the group CHECKOUT2 slip state when the image sender key is unavailable', () => {
		const now = 1784118600000;
		const groupEvent = {
			source: {
				type: 'group',
				groupId: 'C-manager-group'
			}
		};
		const groupFlow = {
			ts: now - 1000,
			chatId: 'C-manager-group',
			userId: 'U-manager',
			type: 'Others_payment',
			reason: 'CHECKOUT2',
			categories: 'CHECKOUT2',
			roomId: 'A101'
		};

		expect(__testables.getCheckout2GroupWaitingSlipKey(groupEvent)).toBe(
			'checkout2:waiting-slip:C-manager-group'
		);
		expect(__testables.selectPenaltyFlowForImage(null, groupFlow, 'C-manager-group', now)).toMatchObject({
			flow: groupFlow,
			active: true,
			directActive: false,
			checkout2GroupActive: true
		});
		expect(__testables.selectPenaltyFlowForImage(null, groupFlow, 'C-other-group', now).active).toBe(false);
	});

	it('arms regular checkout transfer under both user and group keys', async () => {
		const values = new Map<string, string>();
		const mockEnv = {
			KV: {
				get: async (key: string, type?: string) => {
					const value = values.get(key) ?? null;
					return type === 'json' && value ? JSON.parse(value) : value;
				},
				put: async (key: string, value: string) => {
					values.set(key, value);
				},
				delete: async (key: string) => {
					values.delete(key);
				}
			}
		};
		const event = {
			source: {
				type: 'group',
				groupId: 'C-manager-group',
				userId: 'U-manager'
			}
		};

		const result = await __testables.armCheckoutTransferSlipFlow(mockEnv, event, {
			reason: 'CHECKOUT',
			roomId: 'A101'
		}) as Record<string, any>;

		expect(result.flow).toMatchObject({
			chatId: 'C-manager-group',
			userId: 'U-manager',
			type: 'Others_payment',
			reason: 'CHECKOUT',
			categories: 'CHECKOUT',
			roomId: 'A101'
		});
		expect(JSON.parse(values.get('C-manager-group:U-manager:penalty_flow') || '{}')).toMatchObject({
			reason: 'CHECKOUT',
			roomId: 'A101'
		});
		expect(JSON.parse(values.get('checkout2:waiting-slip:C-manager-group') || '{}')).toMatchObject({
			reason: 'CHECKOUT',
			roomId: 'A101'
		});
	});

	it('parses CHECKOUT2 payment text with a room id', () => {
		expect(__testables.parseCheckoutPaymentText('ชำระค่าเช็คเอาท์สอง a101')).toMatchObject({
			reason: 'CHECKOUT2',
			roomId: 'A101'
		});
		expect(__testables.parseCheckoutPaymentText('จ่ายค่าcheckout2 room B514')).toMatchObject({
			reason: 'CHECKOUT2',
			roomId: 'B514'
		});
		expect(__testables.parseCheckoutPaymentText('ชำระค่าเช็คเอาท์ A202')).toMatchObject({
			reason: 'CHECKOUT',
			roomId: 'A202'
		});
		expect(__testables.parseCheckoutPaymentText('ชำระค่าเช็คเอาท์สอง')).toMatchObject({
			reason: 'CHECKOUT2',
			roomId: ''
		});
	});

	it('lets a fresh checkout keyword replace a poisoned newer-looking command and replies', async () => {
		const values = new Map<string, string>();
		const ownerCalls: Array<Record<string, any>> = [];
		let currentFlow: Record<string, any> | null = {
			flowId: 'reservation:poisoned-future-command',
			version: '1',
			flowVersion: '1',
			commandTs: Date.now() + (24 * 60 * 60 * 1000),
			commandEventId: 'poisoned-future-command',
			expiresAt: Date.now() + (24 * 60 * 60 * 1000)
		};
		const activeFlowOwner = {
			idFromName: (name: string) => name,
			get: () => ({
				fetch: async (_url: string, init: RequestInit) => {
					const body = JSON.parse(String(init.body || '{}'));
					ownerCalls.push(body);
					if (body.action === 'replace') {
						if (!body.force && Number(currentFlow?.commandTs || 0) > Number(body.flow?.commandTs || 0)) {
							return Response.json({
								ok: true,
								accepted: false,
								stale: true,
								flow: currentFlow
							});
						}
						currentFlow = body.flow;
						return Response.json({
							ok: true,
							accepted: true,
							idempotent: false,
							flow: currentFlow
						});
					}
					if (body.action === 'get') {
						return Response.json({ ok: true, flow: currentFlow });
					}
					return Response.json({ ok: true });
				}
			})
		};
		const mockEnv = {
			...env,
			ACTIVE_FLOW_OWNER: activeFlowOwner,
			KV: {
				get: async (key: string, type?: string) => {
					const value = values.get(key) ?? null;
					return type === 'json' && value ? JSON.parse(value) : value;
				},
				put: async (key: string, value: string) => {
					values.set(key, value);
				},
				delete: async (key: string) => {
					values.delete(key);
				}
			},
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const event = {
			type: 'message',
			replyToken: 'reply-token-checkout-b311',
			webhookEventId: 'event-checkout-b311',
			timestamp: Date.now(),
			deliveryContext: { isRedelivery: false },
			source: {
				type: 'group',
				groupId: 'C-manager-group',
				userId: 'U-manager'
			},
			message: {
				type: 'text',
				id: 'message-checkout-b311',
				text: 'ชำระค่าเช็คเอาท์ B311'
			}
		};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		try {
			const request = await buildSignedLineRequest([event]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);

			expect(response.status).toBe(200);
			expect(ownerCalls.find((call) => call.action === 'replace')).toMatchObject({
				force: true
			});
			expect(JSON.parse(values.get('C-manager-group:U-manager:penalty_flow') || '{}')).toMatchObject({
				reason: 'CHECKOUT',
				roomId: 'B311'
			});
			const replyCall = fetchMock.mock.calls.find(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			);
			expect(replyCall).toBeTruthy();
			const replyBody = JSON.parse(String(replyCall?.[1]?.body));
			expect(replyBody.replyToken).toBe('reply-token-checkout-b311');
			expect(replyBody.messages[0].text).toContain('ค่าเช็คเอาท์');
			expect(replyBody.messages[0].text).toContain('B311');
			expect(replyBody.messages[0].text).toContain('ส่งสลิป');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('acknowledges LINE before slow command state work and finishes the keyword in the background', async () => {
		const values = new Map<string, string>();
		let releaseOwner: (response: Response) => void = () => {};
		const ownerResponse = new Promise<Response>((resolve) => {
			releaseOwner = resolve;
		});
		let ownerStartedResolve: () => void = () => {};
		const ownerStarted = new Promise<void>((resolve) => {
			ownerStartedResolve = resolve;
		});
		const mockEnv = {
			...env,
			ACTIVE_FLOW_OWNER: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async (_url: string, init: RequestInit) => {
						const body = JSON.parse(String(init.body || '{}'));
						if (body.action === 'replace') {
							ownerStartedResolve();
							return ownerResponse;
						}
						return Response.json({ ok: true, flow: null });
					}
				})
			},
			KV: {
				get: async (key: string, type?: string) => {
					const value = values.get(key) ?? null;
					return type === 'json' && value ? JSON.parse(value) : value;
				},
				put: async (key: string, value: string) => {
					values.set(key, value);
				},
				delete: async (key: string) => {
					values.delete(key);
				}
			},
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const event = {
			type: 'message',
			replyToken: 'reply-token-fast-webhook',
			webhookEventId: 'event-fast-webhook',
			timestamp: Date.now(),
			deliveryContext: { isRedelivery: false },
			source: {
				type: 'group',
				groupId: 'C-fast-webhook',
				userId: 'U-fast-webhook'
			},
			message: {
				type: 'text',
				id: 'message-fast-webhook',
				text: 'ชำระค่าเช็คเอาท์ B311'
			}
		};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		try {
			const request = await buildSignedLineRequest([event]);
			const ctx = createExecutionContext();
			const response = await Promise.race([
				worker.fetch(request, mockEnv, ctx),
				new Promise<never>((_, reject) => {
					setTimeout(() => reject(new Error('LINE webhook acknowledgement was blocked by state work')), 250);
				})
			]);

			expect(response.status).toBe(200);
			expect(await response.text()).toBe('OK');
			await ownerStarted;
			expect(fetchMock.mock.calls.some(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			)).toBe(false);

			releaseOwner(Response.json({
				ok: true,
				accepted: true,
				idempotent: false,
				flow: {
					flowId: 'checkout_payment:event-fast-webhook',
					version: '1',
					flowVersion: '1'
				}
			}));
			await waitOnExecutionContext(ctx);

			expect(JSON.parse(values.get('C-fast-webhook:U-fast-webhook:penalty_flow') || '{}')).toMatchObject({
				reason: 'CHECKOUT',
				roomId: 'B311'
			});
			expect(fetchMock.mock.calls.some(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			)).toBe(true);
		} finally {
			releaseOwner(Response.json({ ok: false }));
			fetchMock.mockRestore();
		}
	});

	it('never leaves a recognized keyword silent when command ownership is unavailable', async () => {
		const mockEnv = {
			...env,
			ACTIVE_FLOW_OWNER: {
				idFromName: (name: string) => name,
				get: () => ({
					fetch: async () => {
						throw new Error('durable owner unavailable');
					}
				})
			},
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const event = {
			type: 'message',
			replyToken: 'reply-token-owner-failure',
			webhookEventId: 'event-owner-failure',
			timestamp: Date.now(),
			deliveryContext: { isRedelivery: false },
			source: {
				type: 'user',
				userId: 'U-owner-failure'
			},
			message: {
				type: 'text',
				id: 'message-owner-failure',
				text: 'เช่าคีย์การ์ด B513'
			}
		};
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			})
		);

		try {
			const request = await buildSignedLineRequest([event]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);

			expect(response.status).toBe(200);
			const replyCall = fetchMock.mock.calls.find(([url]) =>
				String(url).includes('/v2/bot/message/reply')
			);
			expect(replyCall).toBeTruthy();
			const replyBody = JSON.parse(String(replyCall?.[1]?.body));
			expect(replyBody.replyToken).toBe('reply-token-owner-failure');
			expect(replyBody.messages[0].text).toContain('รับคำสั่งแล้ว');
			expect(replyBody.messages[0].text).toContain('พิมพ์คำสั่งเดิมอีกครั้ง');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('arms checkout cash flow from postback button data and captures amount/image payload', () => {
		const postbackData = 'act=CHECKOUT_CASH&roomId=A101&lineUserId=Utenant';
		const data = __testables.parseQueryString(postbackData);
		const event = {
			type: 'postback',
			replyToken: 'reply-token',
			webhookEventId: 'event-postback',
			source: {
				type: 'group',
				groupId: 'CcheckoutGroup',
				userId: 'Uoperator'
			},
			postback: { data: postbackData }
		};
		const imageEvent = {
			type: 'message',
			replyToken: 'reply-token-2',
			webhookEventId: 'event-image',
			source: {
				type: 'group',
				groupId: 'CcheckoutGroup',
				userId: 'Uoperator'
			},
			message: {
				type: 'image',
				id: 'image-message-id'
			}
		};

		const flow = __testables.buildCheckoutCashFlowState(data, event, postbackData, 123456) as Record<string, any>;
		const nextFlow = __testables.buildCheckoutCashAmountState(flow, 1500, 123999) as Record<string, any>;
		const payload = __testables.buildCheckoutCashImagePayload(
			imageEvent,
			nextFlow,
			'2026-06-16T10:00:00.000Z'
		) as Record<string, any>;

		expect(__testables.isCheckoutCashPaymentPostback(data)).toBe(true);
		expect(flow).toMatchObject({
			mode: 'WAIT_CHECKOUT_CASH_AMOUNT',
			ts: 123456,
			chatId: 'CcheckoutGroup',
			userId: 'Uoperator',
			tenantLineUserId: 'Utenant',
			roomId: 'A101',
			action: 'CHECKOUT_CASH',
			checkoutType: 'CHECKOUT',
			categories: 'CHECKOUT',
			paymentMethod: 'CASH',
			postbackData
		});
		expect(__testables.parseCheckoutCashAmount('1500')).toBe(1500);
		expect(__testables.parseCheckoutCashAmount('1,500 บาท')).toBe(1500);
		expect(__testables.parseCheckoutCashAmount('abc')).toBe(null);
		expect(nextFlow).toMatchObject({
			mode: 'WAIT_CHECKOUT_CASH_IMAGE',
			amount: 1500,
			amountText: '1,500',
			ts: 123999
		});
		expect(payload).toMatchObject({
			source: 'line_message',
			intent: 'checkout_cash_payment_image',
			action: 'CHECKOUT_CASH',
			channel: 'checkout_cash',
			checkoutType: 'CHECKOUT',
			categories: 'CHECKOUT',
			paymentMethod: 'CASH',
			roomId: 'A101',
			room: 'A101',
			amount: 1500,
			amountText: '1,500',
			tenantLineUserId: 'Utenant',
			lineUserId: 'Uoperator',
			operatorLineUserId: 'Uoperator',
			chatId: 'CcheckoutGroup',
			sourceType: 'group',
			imageMessageId: 'image-message-id',
			postbackData,
			webhookEventId: 'event-image',
			receivedAt: '2026-06-16T10:00:00.000Z'
		});
	});

	it('routes CHECKOUT_CASH2 through checkout cash flow with CHECKOUT2 labels', () => {
		const postbackData = 'act=CHECKOUT_CASH2&roomId=A202&lineUserId=Utenant2';
		const data = __testables.parseQueryString(postbackData);
		const event = {
			type: 'postback',
			replyToken: 'reply-token',
			webhookEventId: 'event-postback-2',
			source: {
				type: 'group',
				groupId: 'CcheckoutGroup',
				userId: 'Uoperator'
			},
			postback: { data: postbackData }
		};
		const imageEvent = {
			type: 'message',
			replyToken: 'reply-token-3',
			webhookEventId: 'event-image-2',
			source: {
				type: 'group',
				groupId: 'CcheckoutGroup',
				userId: 'Uoperator'
			},
			message: {
				type: 'image',
				id: 'image-message-id-2'
			}
		};

		const flow = __testables.buildCheckoutCashFlowState(data, event, postbackData, 223456) as Record<string, any>;
		const nextFlow = __testables.buildCheckoutCashAmountState(flow, 2500, 223999) as Record<string, any>;
		const payload = __testables.buildCheckoutCashImagePayload(
			imageEvent,
			nextFlow,
			'2026-06-17T10:00:00.000Z'
		) as Record<string, any>;

		expect(__testables.isCheckoutCashPaymentPostback(data)).toBe(true);
		expect(flow).toMatchObject({
			mode: 'WAIT_CHECKOUT_CASH_AMOUNT',
			chatId: 'CcheckoutGroup',
			userId: 'Uoperator',
			tenantLineUserId: 'Utenant2',
			roomId: 'A202',
			action: 'CHECKOUT_CASH2',
			checkoutType: 'CHECKOUT2',
			categories: 'CHECKOUT2',
			paymentMethod: 'CASH',
			postbackData
		});
		expect(payload).toMatchObject({
			source: 'line_message',
			intent: 'checkout_cash_payment_image',
			action: 'CHECKOUT_CASH2',
			channel: 'checkout_cash',
			checkoutType: 'CHECKOUT2',
			categories: 'CHECKOUT2',
			paymentMethod: 'CASH',
			roomId: 'A202',
			room: 'A202',
			amount: 2500,
			amountText: '2,500',
			tenantLineUserId: 'Utenant2',
			lineUserId: 'Uoperator',
			operatorLineUserId: 'Uoperator',
			chatId: 'CcheckoutGroup',
			sourceType: 'group',
			imageMessageId: 'image-message-id-2',
			postbackData,
			webhookEventId: 'event-image-2',
			receivedAt: '2026-06-17T10:00:00.000Z'
		});
	});

	it('uses dedicated checkout cash webhook before penalty fallback', () => {
		expect(__testables.getCheckoutCashWebhook({
			N8N_CHECKOUT_CASH_WEBHOOK_URL: 'https://example.com/checkout-cash',
			PENALTY_WEBHOOK_URL: 'https://example.com/penalty'
		})).toBe('https://example.com/checkout-cash');
		expect(__testables.getCheckoutCashWebhook({
			N8N_CHECKOUT_CASH_WEBHOOK_URL: 'https://example.com/checkout-cash',
			N8N_CHECKOUT_CASH2_WEBHOOK_URL: 'https://example.com/co-admin-cash-receiver',
			PENALTY_WEBHOOK_URL: 'https://example.com/penalty'
		}, { action: 'CHECKOUT_CASH2' })).toBe('https://example.com/co-admin-cash-receiver');
		expect(__testables.getCheckoutCashWebhook({
			PENALTY_WEBHOOK_URL: 'https://example.com/penalty'
		})).toBe('https://example.com/penalty');
		expect(__testables.getCheckoutCashWebhook({}, { action: 'CHECKOUT_CASH2' }))
			.toBe('https://n8n.srv1112305.hstgr.cloud/webhook/co-admin-cash-receiver');
	});

	it('allows co admin shortcuts for configured LINE user IDs only', () => {
		expect(__testables.isCoAdminAllowedLineUserId('Ue90558b73d62863e2287ac32e69541a3')).toBe(true);
		expect(__testables.isCoAdminAllowedLineUserId('U2855d93e108ccebbef7d1b55ec8827e5')).toBe(true);
		expect(__testables.isCoAdminAllowedLineUserId('U9293d43980e98649e20c8759a2c2d7f0')).toBe(true);
		expect(__testables.isCoAdminAllowedLineUserId('Uxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx')).toBe(false);
		expect(__testables.isCoAdminAllowedLineUserId('')).toBe(false);
	});

	it('keeps non-start co admin shortcuts on the admin webhook path', () => {
		const coOutcomeShortcut = __testables.parseCoAdminShortcut('co A101 no') as Record<string, unknown>;
		const doneShortcut = __testables.parseCoAdminShortcut('co done A101 waive') as Record<string, unknown>;
		const statusShortcut = __testables.parseCoAdminShortcut('co status A101') as Record<string, unknown>;
		const readyShortcut = __testables.parseCoAdminShortcut('ready A101') as Record<string, unknown>;

		expect(coOutcomeShortcut.type).toBe('co');
		expect(doneShortcut.type).toBe('co_done');
		expect(statusShortcut.type).toBe('co_status');
		expect(readyShortcut.type).toBe('ready');
		expect(__testables.isCheckoutStartShortcut(coOutcomeShortcut)).toBe(false);
		expect(__testables.isCheckoutStartShortcut(doneShortcut)).toBe(false);
		expect(__testables.isCheckoutStartShortcut(statusShortcut)).toBe(false);
		expect(__testables.isCheckoutStartShortcut(readyShortcut)).toBe(false);
		expect(__testables.requiresCoAdminShortcutPermission(coOutcomeShortcut)).toBe(true);
		expect(__testables.requiresCoAdminShortcutPermission(doneShortcut)).toBe(true);
		expect(__testables.requiresCoAdminShortcutPermission(statusShortcut)).toBe(true);
		expect(__testables.requiresCoAdminShortcutPermission(readyShortcut)).toBe(true);
	});

	it('uses configured prebook webhook URL with production default fallback', () => {
		expect(__testables.getPrebookWebhookUrl({})).toBe('https://n8n.srv1112305.hstgr.cloud/webhook/prebook');
		expect(__testables.getPrebookWebhookUrl({
			N8N_PREBOOK_WEBHOOK_URL: 'https://example.com/prebook'
		})).toBe('https://example.com/prebook');
	});

	it('builds outsider parking phone state for a two minute wait window', () => {
		const postbackPayload = __testables.buildParkingPostbackPayload({
			lineUserId: 'Uparking',
			chatId: 'Uparking',
			customerType: 'outsider'
		}) as Record<string, unknown>;
		const tenantPayload = __testables.buildParkingPostbackPayload({
			lineUserId: 'Utenant',
			chatId: 'Utenant',
			customerType: 'tenant'
		}) as Record<string, unknown>;
		const state = __testables.buildParkingOutsiderPhoneState({
			lineUserId: 'Uparking',
			chatId: 'Uparking',
			requestData: postbackPayload
		}) as Record<string, any>;

		expect(__testables.PARKING_OUTSIDER_PHONE_TTL_SECONDS).toBe(120);
		expect(__testables.parkingOutsiderPhoneFlowKey('Uparking')).toBe('parking:outsider-phone:Uparking');
		expect(postbackPayload).toMatchObject({
			customerType: 'outsider',
			customerLabel: 'บุคคลภายนอก',
			pricePerMonth: 1000
		});
		expect(tenantPayload.customerType).toBeUndefined();
		expect(state).toMatchObject({
			state: __testables.PARKING_OUTSIDER_PHONE_STATE,
			type: 'parking',
			plan: 'parking',
			customerType: 'outsider',
			lineUserId: 'Uparking',
			chatId: 'Uparking',
			requestData: postbackPayload
		});
		expect(typeof state.ts).toBe('number');
	});

	it('normalizes and validates parking outsider phone replies', () => {
		expect(__testables.normalizeParkingPhone('081-234-5678')).toBe('0812345678');
		expect(__testables.normalizeParkingPhone('+66 81 234 5678')).toBe('+66812345678');
		expect(__testables.isValidParkingPhone('081-234-5678')).toBe(true);
		expect(__testables.isValidParkingPhone('+66 81 234 5678')).toBe(true);
		expect(__testables.isValidParkingPhone('12345')).toBe(false);
	});

	it('builds parking outsider phone payload for n8n', () => {
		const payload = __testables.buildParkingOutsiderPhonePayload(
			{
				source: {
					type: 'user',
					userId: 'Uparking'
				}
			} as any,
			'0812345678',
			{ chatId: 'Uparking' },
			'081-234-5678'
		) as Record<string, any>;

		expect(payload.source).toBe('line_message');
		expect(payload.channel).toBe('parking');
		expect(payload.data).toMatchObject({
			act: 'parking_outsider_phone_received',
			type: 'parking',
			plan: 'parking',
			customerType: 'outsider',
			customerLabel: 'บุคคลภายนอก',
			pricePerMonth: 1000,
			lineUserId: 'Uparking',
			chatId: 'Uparking',
			phone: '0812345678',
			rawPhoneText: '081-234-5678'
		});
	});

	it('parses direct key-rent command with mobile banking payment suffix', () => {
		const parsed = __testables.parseKeyRent('เช่าชุดกุญแจ A101 โอน') as Record<string, unknown>;
		expect(parsed).toBeTruthy();
		expect(parsed.mode).toBe('SET');
		expect(parsed.room).toBe('A101');
		expect(parsed.amount).toBe(600);
		expect(parsed.paymentMethod).toBe('MOBILE_BANKING');
	});

	it('parses direct key-rent command with cash payment suffix', () => {
		const parsed = __testables.parseKeyRent('เช่าคีย์การ์ด B514 สด') as Record<string, unknown>;
		expect(parsed).toBeTruthy();
		expect(parsed.mode).toBe('KEYCARD');
		expect(parsed.room).toBe('B514');
		expect(parsed.amount).toBe(100);
		expect(parsed.paymentMethod).toBe('CASH');
	});

	it('keeps direct key-rent command backward compatible when payment suffix is omitted', () => {
		const parsed = __testables.parseKeyRent('เช่ากุญแจ A102') as Record<string, unknown>;
		expect(parsed).toBeTruthy();
		expect(parsed.mode).toBe('KEY');
		expect(parsed.room).toBe('A102');
		expect(parsed.amount).toBe(500);
		expect(parsed.paymentMethod).toBeUndefined();
	});

	it('classifies every workflow-starting text command as a state replacement', () => {
		const examples = [
			['คีย์ A301 100', 'key_forgot'],
			['#MM521', 'booking_code'],
			['#pb123', 'prebook_code'],
			['ชำระค่าเช่าห้อง', 'pay_rent'],
			['ลงทะเบียนไอดี', 'registration'],
			['เปลี่ยนไอดีผู้เช่า', 'tenant_id_change']
		];

		for (const [text, kind] of examples) {
			expect(__testables.classifyTextCommand(text)).toMatchObject({
				kind,
				statePolicy: __testables.TEXT_COMMAND_REPLACE_FLOW
			});
		}
	});

	it('normalizes visually identical booking codes before command routing', () => {
		expect(__testables.normalizeCommandText('\u200B＃ＭＭ ５２１\u2060')).toBe('#MM 521');
		expect(__testables.parseBookingCodeCommand('\u200B＃ＭＭ ５２１\u2060')).toBe('#MM521');
		expect(__testables.classifyTextCommand('\u200B＃ＭＭ ５２１\u2060')).toMatchObject({
			kind: 'booking_code',
			statePolicy: __testables.TEXT_COMMAND_REPLACE_FLOW
		});
	});

	it('lets information keywords bypass a workflow without canceling it', () => {
		expect(__testables.classifyTextCommand('บริการที่จอดรถ')).toMatchObject({
			kind: 'parking_info',
			statePolicy: __testables.TEXT_COMMAND_BYPASS_FLOW
		});
		expect(__testables.classifyTextCommand('รหัส wifi', {
			fastReply: [{ type: 'text', text: 'wifi' }]
		})).toMatchObject({
			kind: 'quick_keyword',
			statePolicy: __testables.TEXT_COMMAND_BYPASS_FLOW
		});
		expect(__testables.classifyTextCommand('A301')).toBeNull();
	});

	it('allows states to consume only the exact input type they await', () => {
		const bookingRoute = __testables.classifyTextCommand('#MM521');

		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_CHECKOUT_AMOUNT,
			'1,500'
		)).toBe(true);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_CHECKOUT_AMOUNT,
			'คีย์ A301 100'
		)).toBe(false);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_CHECKOUT_IMAGE,
			'#MM521'
		)).toBe(false);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_PARKING_PHONE,
			'0812345678'
		)).toBe(true);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_REGISTRATION_ROOM,
			'A301'
		)).toBe(true);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_TENANT_CHANGE_ROOM,
			'B514'
		)).toBe(true);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_PENALTY_REASON,
			'เสียงดัง'
		)).toBe(true);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_PENALTY_REASON,
			'#MM521',
			bookingRoute
		)).toBe(false);
		expect(__testables.shouldTextStateConsumeInput(
			__testables.TEXT_STATE_PAYMENT_IMAGE,
			'ข้อความอะไรก็ได้'
		)).toBe(false);
	});

	it('replies to combined availability and room price questions', async () => {
		const messages = await __testables.quickKeywordReply(
			'สวัสดีครับ ขออนุญาตสอบถามตอนนี้ที่หอพักมีห้องว่างหรือกำลังจะว่างมั้ยครับ ราคาห้องอยู่ที่เท่าไหร่ต่อเดือนครับ',
			env,
			'Utest'
		) as Array<Record<string, unknown>>;

		// Leads' availability questions go to the AI (it knows the real free date).
		expect(messages).toBeNull();
	});

	it('leaves a screening answer that names KMITL and asks the price to the AI', async () => {
		const messages = await __testables.quickKeywordReply(
			'สถานศึกษา เจ้าคุณทหารลาดกระบัง\nเข้าพัก1คน\nไม่มีสัตว์เลี้ยง\n-ต้องการสอบถามห้องว่างค่ะ\n-และราคา+มัดจำทั้งหมดเท่าไหร่ค่ะ',
			env,
			'Utest'
		);
		expect(messages).toBeNull();
	});

	it('sends the new rate sheet first from the ภาพ + เรทราคา button', () => {
		const messages = __testables.buildRoomRentImageMessages('https://w.example') as Array<Record<string, string>>;
		expect(messages.map((m) => m.originalContentUrl)).toEqual([
			'https://mm-v2.pages.dev/images/line/price-sheet-v2.jpg',
			'https://w.example/media/room-rent/2?v=orig&rev=20260727-1',
			'https://w.example/media/room-rent/3?v=orig&rev=20260727-1'
		]);
		expect(messages[0].previewImageUrl).toBe('https://mm-v2.pages.dev/images/line/price-sheet-v2-preview.jpg');
	});

	it('answers ค่าน้ำ/ค่าไฟ with the rate card but leaves tenants\' bill questions to staff', async () => {
		const tenant = 'Uutiltenant0000000000000000000001';
		const lead = 'Uutillead00000000000000000000001';
		const db = (env as any).INBOX_DB;
		await db.prepare('INSERT INTO contacts (user_id, contact_type) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET contact_type = ?2')
			.bind(tenant, 'TENANT').run();
		await db.prepare('INSERT INTO contacts (user_id, contact_type) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET contact_type = ?2')
			.bind(lead, 'NON_TENANT').run();
		const reply = (t: string, u: string) => __testables.quickKeywordReply(t, env, u) as Promise<Array<Record<string, any>> | null>;

		const card = await reply('ค่าน้ำค่าไฟเท่าไหร่คะ', tenant);
		expect(card?.[0].text).toContain('[ค่าน้ำ-ไฟ/เน็ต]');
		expect(card?.[0].text).toContain('น้ำขั้นต่ำ 50 บาท');
		for (const t of ['ค่าน้ำค่าไฟ', 'สอบถามค่าไฟหน่อยครับ', 'ค่าไฟหน่วยละกี่บาทครับ', 'ค่าน้ำขั้นต่ำเท่าไหร่คะ']) {
			expect(await reply(t, tenant), t).not.toBeNull();
		}
		for (const t of ['ขอโทษนะคะ ปกติค่าน้ำขั้นต่ำ50บาทใช่มั้ยคะ', 'ค่าไฟเดือนนี้ทำไมเยอะจังคะ',
			'ค่าน้ำค่าไฟเท่าไหร่คะ ยอดเดือนนี้', 'โอนค่าน้ำค่าไฟแล้วค่ะ']) {
			expect(await reply(t, tenant), t).toBeNull();
		}
		// Leads and people the inbox does not know yet still get the card.
		expect(await reply('ขอโทษนะคะ ปกติค่าน้ำขั้นต่ำ50บาทใช่มั้ยคะ', lead)).not.toBeNull();
		expect(await reply('ขอโทษนะคะ ปกติค่าน้ำขั้นต่ำ50บาทใช่มั้ยคะ', 'Uutilunknown000000000000000000001')).not.toBeNull();
	});

	it('keeps an urgent repair report waiting in the inbox after the bot card, and does not treat a flood question as urgent', async () => {
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ ok: true, sentMessages: [] }));
		const db = (env as any).INBOX_DB;
		const mk = (u: string, id: string, text: string) => ({ type: 'message', replyToken: 'r-' + id, webhookEventId: 'ev-' + id, timestamp: Date.now(),
			source: { type: 'user', userId: u }, message: { type: 'text', id: 'm-' + id, text } });
		const urgentUser = 'Uurgentwait000000000000000000001';
		const askUser = 'Uurgentask0000000000000000000001';
		try {
			const ctx = createExecutionContext();
			const res = await worker.fetch(await buildSignedLineRequest([mk(urgentUser, 'u1', 'ท่อแตก น้ำท่วมห้องค่ะ'), mk(askUser, 'a1', 'อยากสอบถามว่าที่ซอยหอพัก ตอนนี้น้ำท่วมไหมคะ')]),
				{ ...env, LINE_CHANNEL_SECRET: 'line-secret', LINE_ACCESS_TOKEN: 'line-token', N8N_CHAT_LOG_URL: 'https://example.com/chat-log' }, ctx);
			expect(res.status).toBe(200);
			await waitOnExecutionContext(ctx);
			const replies = fetchMock.mock.calls.filter(([url]) => String(url).includes('/v2/bot/message/reply'))
				.map(([, init]) => JSON.parse(String((init as any)?.body || '{}')));
			expect(replies.filter((b) => b.replyToken === 'r-u1').length).toBe(1);
			expect(JSON.stringify(replies.filter((b) => b.replyToken === 'r-a1'))).not.toContain('แจ้งเหตุด่วน');
			const c = await db.prepare('SELECT last_ask_at, last_reply_at FROM contacts WHERE user_id = ?1').bind(urgentUser).first();
			expect(c.last_ask_at).toBeGreaterThan(c.last_reply_at || 0);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('replies to วิธีจอง with the screening form', async () => {
		const messages = await __testables.quickKeywordReply('วิธีจอง', env, '') as Array<Record<string, any>>;

		expect(messages).toHaveLength(1);
		expect(messages[0].text).toContain('รบกวนขอข้อมูลเบื้องต้นดังนี้ค่ะ');
		expect(messages[0].text).toContain('5. มีสัตว์เลี้ยงหรือไม่:');
		expect(messages[0]).not.toHaveProperty('quickReply');
	});

	it('validates repo format for /git/latest-commit before calling GitHub', async () => {
		const request = new Request<unknown, IncomingRequestCfProperties>('http://example.com/git/latest-commit?repo=invalid-repo-format');
		const ctx = createExecutionContext();
		const response = await worker.fetch(request, env, ctx);
		await waitOnExecutionContext(ctx);
		expect(response.status).toBe(500);
		const body = await response.json() as Record<string, unknown>;
		expect(body.ok).toBe(false);
		expect(String(body.error || '')).toContain('invalid GitHub repo format');
	});

	it('normalizes visually equivalent forgot-key commands', () => {
		expect(__testables.parseKeyKeyword('\u200BＫＥＹ　Ａ４０５　１００\u2060')).toEqual({
			building: 'A',
			room: '405',
			amount: 100
		});
	});

	it('guards active-flow updates and deletes from stale callback versions', async () => {
		const userId = 'U-version-guard';
		const values = new Map<string, string>();
		const mockEnv = {
			KV: {
				get: async (key: string) => {
					const raw = values.get(key);
					return raw ? JSON.parse(raw) : null;
				},
				put: async (key: string, value: string) => values.set(key, value),
				delete: async (key: string) => values.delete(key)
			}
		};
		const oldFlow = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'key_forgot',
			phase: 'await_slip',
			event: { timestamp: 100, webhookEventId: 'old-command' }
		});
		const latestFlow = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation',
			phase: 'await_slip',
			code: '#MM901',
			event: { timestamp: 200, webhookEventId: 'latest-command' }
		});

		expect(await __testables.updateActiveFlowIfCurrent(
			mockEnv,
			userId,
			oldFlow,
			{ phase: 'await_slip' }
		)).toBeNull();
		expect(await __testables.clearActiveFlowIfCurrent(mockEnv, userId, oldFlow)).toBe(false);
		expect(await __testables.getActiveFlow(mockEnv, userId)).toMatchObject({
			flowId: latestFlow.flowId,
			version: latestFlow.version,
			flowType: 'reservation',
			code: '#MM901'
		});
	});

	it('uses the exact GAS deadline and never stretches a near-expiry booking flow', async () => {
		const userId = 'U-near-expiry';
		const values = new Map<string, string>();
		const mockEnv = {
			KV: {
				get: async (key: string) => {
					const raw = values.get(key);
					return raw ? JSON.parse(raw) : null;
				},
				put: async (key: string, value: string) => values.set(key, value),
				delete: async (key: string) => values.delete(key)
			}
		};
		const original = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', phase: 'await_slip', code: '#MM901',
			event: { timestamp: Date.now(), webhookEventId: 'near-expiry-owner' }
		}) as Record<string, any>;
		const exactDeadline = Date.now() + 4500;
		const synced = await __testables.syncReservationFlowFromGasAck(mockEnv, userId, original, {
			reservationFlow: {
				flowPhase: 'confirm_slip',
				flowId: original.flowId,
				flowVersion: '2',
				reservationId: '#MM901',
				expiresAt: new Date(exactDeadline).toISOString(),
				flowTtlSeconds: 4
			}
		}) as Record<string, any>;

		expect(synced).toMatchObject({ phase: 'confirm_slip', version: '2' });
		expect(synced.expiresAt).toBe(exactDeadline);
		expect(__testables.getReservationFlowAck({
			flowPhase: 'await_slip', flowId: original.flowId, flowVersion: '2', flowTtlSeconds: 7
		})?.ttlSeconds).toBe(7);
	});

	it('does not run keycard KV retries for private images', async () => {
		let reads = 0;
		const timeoutSpy = vi.spyOn(globalThis, 'setTimeout');
		const mockEnv = {
			KV: {
				get: async () => {
					reads += 1;
					return null;
				}
			}
		};
		try {
			const result = await __testables.getCheckinKeycardWaitingPhotoState(
				mockEnv,
				'user-key',
				'group-key',
				'user-only-key',
				'',
				'U-private'
			);
			expect(result.state).toBeNull();
			expect(reads).toBe(3);
			expect(timeoutSpy).not.toHaveBeenCalled();
		} finally {
			timeoutSpy.mockRestore();
		}
	});

	it('routes an immediate #MM image only to reservation GAS and never AUTO_IMG', async () => {
		const reservationUrl = 'https://example.com/reservation';
		const autoImgUrl = 'https://example.com/auto-img';
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			let body: any = {};
			try { body = JSON.parse(String(init?.body || '{}')); } catch { }
			calls.push({ url, body });
			if (url === reservationUrl) {
				const messageType = body?.events?.[0]?.message?.type;
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM902',
						flowPhase: messageType === 'image' ? 'confirm_slip' : 'await_slip',
						flowId: body.flowId,
						flowVersion: body.flowVersion,
						flowTtlSeconds: 3600
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const userId = 'U-immediate-booking-image';
		const now = Date.now();
		const request = await buildSignedLineRequest([
			{
				type: 'message', replyToken: 'reply-code', webhookEventId: 'evt-code', timestamp: now,
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-code', text: '#MM902' }
			},
			{
				type: 'message', replyToken: 'reply-image', webhookEventId: 'evt-image', timestamp: now + 1,
				source: { type: 'user', userId },
				message: { type: 'image', id: 'msg-image' }
			}
		]);
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			AUTO_IMG_URL: autoImgUrl,
			N8N_CHAT_LOG_URL: '',
			MM_WORKER_SECRET: 'test123'
		};

		try {
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const reservationCalls = calls.filter((call) => call.url === reservationUrl);
			expect(reservationCalls).toHaveLength(2);
			expect(reservationCalls[1].body.events[0].message.type).toBe('image');
			expect(reservationCalls[1].body).toMatchObject({
				lineUserId: userId,
				bookingCode: '#MM902'
			});
			expect(reservationCalls[1].body.flowId).toBeTruthy();
			expect(reservationCalls[1].body.flowVersion).toBeTruthy();
			expect(calls.some((call) => call.url === autoImgUrl)).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('lets a latest forgot-key command replace booking and keeps both webhook contracts', async () => {
		const reservationUrl = 'https://example.com/reservation-switch';
		const keyForgotUrl = 'https://example.com/key-webhook';
		const penaltyUrl = 'https://example.com/others-slip';
		const autoImgUrl = 'https://example.com/auto-switch';
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			let body: any = {};
			try { body = JSON.parse(String(init?.body || '{}')); } catch { }
			calls.push({ url, body });
			if (url === reservationUrl) {
				const flow = body?.events?.[0]?.reservationFlow || body?.reservationFlow || {};
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM903',
						flowPhase: body?.events?.[0]?.message?.type === 'image' ? 'confirm_slip' : 'await_slip',
						flowId: flow.flowId,
						flowVersion: flow.flowVersion,
						flowTtlSeconds: 3600
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const userId = 'U-booking-to-key-forgot';
		const now = Date.now();
		const request = await buildSignedLineRequest([
			{
				type: 'message', replyToken: 'reply-booking', webhookEventId: 'evt-booking-old', timestamp: now,
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-booking-old', text: '#MM903' }
			},
			{
				type: 'message', replyToken: 'reply-key', webhookEventId: 'evt-key-new', timestamp: now + 1,
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-key-new', text: 'ＫＥＹ　Ａ４０５　１００' }
			},
			{
				type: 'message', replyToken: 'reply-slip', webhookEventId: 'evt-slip', timestamp: now + 2,
				source: { type: 'user', userId },
				message: { type: 'image', id: 'msg-slip' }
			}
		]);
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			N8N_KEY_FORGOT_WEBHOOK_URL: keyForgotUrl,
			PENALTY_WEBHOOK_URL: penaltyUrl,
			AUTO_IMG_URL: autoImgUrl,
			N8N_CHAT_LOG_URL: '',
			MM_WORKER_SECRET: 'test123'
		};

		try {
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const keyCall = calls.find((call) => call.url === keyForgotUrl);
			const penaltyCall = calls.find((call) => call.url === penaltyUrl);
			expect(keyCall?.body).toMatchObject({ building: 'A', room: '405', amount: 100 });
			expect(penaltyCall?.body).toMatchObject({
				type: 'Others_payment',
				reason: 'KEY_FORGOT',
				roomId: 'A405',
				amount: 100,
				imageMessageId: 'msg-slip'
			});
			expect(penaltyCall?.body.flowId).toBeTruthy();
			expect(calls.filter((call) => call.url === reservationUrl)).toHaveLength(1);
			expect(calls.some((call) => call.url === autoImgUrl)).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('lets a latest #MM command replace forgot-key so its image reaches reservation only', async () => {
		const reservationUrl = 'https://example.com/reservation-latest';
		const keyForgotUrl = 'https://example.com/key-latest';
		const penaltyUrl = 'https://example.com/penalty-should-not-run';
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			let body: any = {};
			try { body = JSON.parse(String(init?.body || '{}')); } catch { }
			calls.push({ url, body });
			if (url === reservationUrl) {
				const flow = body?.events?.[0]?.reservationFlow || body?.reservationFlow || {};
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM904',
						flowPhase: body?.events?.[0]?.message?.type === 'image' ? 'confirm_slip' : 'await_slip',
						flowId: flow.flowId,
						flowVersion: flow.flowVersion,
						flowTtlSeconds: 3600
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		const userId = 'U-key-to-booking';
		const now = Date.now();
		const request = await buildSignedLineRequest([
			{
				type: 'message', replyToken: 'reply-key-old', webhookEventId: 'evt-key-old', timestamp: now,
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-key-old', text: 'คีย์ B303 100' }
			},
			{
				type: 'message', replyToken: 'reply-booking-new', webhookEventId: 'evt-booking-new', timestamp: now + 1,
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-booking-new', text: '#MM904' }
			},
			{
				type: 'message', replyToken: 'reply-booking-image', webhookEventId: 'evt-booking-image', timestamp: now + 2,
				source: { type: 'user', userId },
				message: { type: 'image', id: 'msg-booking-image' }
			}
		]);
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			N8N_KEY_FORGOT_WEBHOOK_URL: keyForgotUrl,
			PENALTY_WEBHOOK_URL: penaltyUrl,
			N8N_CHAT_LOG_URL: '',
			MM_WORKER_SECRET: 'test123'
		};

		try {
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, mockEnv, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			expect(calls.filter((call) => call.url === keyForgotUrl)).toHaveLength(1);
			expect(calls.filter((call) => call.url === reservationUrl)).toHaveLength(2);
			expect(calls.filter((call) => call.url === reservationUrl)[1].body.events[0].message.id).toBe('msg-booking-image');
			expect(calls.some((call) => call.url === penaltyUrl)).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('keeps Worker flow identity through GAS confirm postback and syncs the returned phase/version', async () => {
		const reservationUrl = 'https://example.com/reservation-contract';
		const userId = 'U-contract-confirm';
		const flowId = 'reservation:evt-contract-code';
		const gasBodies: any[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			if (url === reservationUrl) {
				const body = JSON.parse(String(init?.body || '{}'));
				gasBodies.push(body);
				const isPostback = body?.events?.[0]?.type === 'postback';
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM920',
						flowPhase: isPostback ? 'await_slip' : 'await_confirm',
						flowId,
						flowVersion: isPostback ? '2' : '1',
						flowTtlSeconds: 3600
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response(JSON.stringify({ ok: true }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});

		try {
			const startRequest = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-contract-code', webhookEventId: 'evt-contract-code', timestamp: Date.now(),
				source: { type: 'user', userId },
				message: { type: 'text', id: 'msg-contract-code', text: '#MM920' }
			}]);
			const mockEnv = {
				...env,
				LINE_CHANNEL_SECRET: 'line-secret',
				LINE_ACCESS_TOKEN: 'line-token',
				CONFIRMBOOKING_URL: reservationUrl,
				WORKER_SECRET: 'worker-secret',
				N8N_CHAT_LOG_URL: ''
			};
			let ctx = createExecutionContext();
			expect((await worker.fetch(startRequest, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);

			const postbackRequest = await buildSignedLineRequest([{
				type: 'postback', replyToken: 'reply-contract-confirm', webhookEventId: 'evt-contract-confirm', timestamp: Date.now() + 1,
				source: { type: 'user', userId },
				postback: { data: `act=confirm&code=MM920&flowId=${encodeURIComponent(flowId)}&version=1` }
			}]);
			ctx = createExecutionContext();
			expect((await worker.fetch(postbackRequest, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);

			const current = await __testables.getActiveFlow(mockEnv, userId, { source: { type: 'user', userId } });
			expect(current).toMatchObject({ flowId, version: '2', phase: 'await_slip', code: '#MM920' });
			expect(gasBodies[0].events[0].reservationFlow).toMatchObject({
				flowId,
				flowVersion: '1',
				bookingCode: '#MM920'
			});
			expect(gasBodies[1].events[0].reservationFlow).toMatchObject({
				flowId,
				flowVersion: '1',
				phase: 'await_confirm'
			});
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('retains confirm_id after a nonterminal id_yes result and clears only an accepted terminal result', async () => {
		const reservationUrl = 'https://example.com/reservation-id-terminal';
		const userId = 'U-id-terminal';
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			WORKER_SECRET: 'worker-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const original = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', kind: 'reservation', phase: 'confirm_id', code: '#MM921',
			event: { timestamp: Date.now(), webhookEventId: 'evt-id-owner', source: { type: 'user', userId } },
			scopeType: 'user'
		}) as Record<string, any>;
		let gasCall = 0;
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			if (String(input) === reservationUrl) {
				gasCall += 1;
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: gasCall === 1 ? {
						reservationId: '#MM921', flowPhase: 'confirm_id', flowId: original.flowId, flowVersion: '2', outcome: 'retryable_failure'
					} : {
						reservationId: '#MM921', flowPhase: 'done', flowId: original.flowId, flowVersion: '3', outcome: 'accepted'
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});

		try {
			const sendIdYes = async (version: string, eventId: string) => {
				const request = await buildSignedLineRequest([{
					type: 'postback', replyToken: `reply-${eventId}`, webhookEventId: eventId, timestamp: Date.now(),
					source: { type: 'user', userId },
					postback: { data: `act=id_yes&code=MM921&flowId=${encodeURIComponent(original.flowId)}&version=${version}` }
				}]);
				const ctx = createExecutionContext();
				expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
				await waitOnExecutionContext(ctx);
			};
			await sendIdYes('1', 'evt-id-retry');
			expect(await __testables.getActiveFlow(mockEnv, userId, original)).toMatchObject({ phase: 'confirm_id', version: '2' });
			await sendIdYes('2', 'evt-id-done');
			expect(await __testables.getActiveFlow(mockEnv, userId, original)).toBeNull();
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('forwards a booking button newer than the stored flow to GAS and adopts its ack', async () => {
		const reservationUrl = 'https://example.com/reservation-button-ahead';
		const userId = 'U-button-ahead';
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			WORKER_SECRET: 'worker-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const stored = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', kind: 'reservation', phase: 'await_slip', code: '#MM961',
			flowId: 'flow-961', version: '2',
			event: { timestamp: Date.now(), webhookEventId: 'evt-961-owner', source: { type: 'user', userId } },
			scopeType: 'user'
		}) as Record<string, any>;
		let gasCalls = 0;
		const pushed: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			if (String(input) === reservationUrl) {
				gasCalls += 1;
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: { reservationId: '#MM961', flowPhase: 'await_id', flowId: 'flow-961', flowVersion: '4', outcome: 'accepted' }
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			if (String(input).includes('api.line.me')) pushed.push(String(init?.body || ''));
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([{
				type: 'postback', replyToken: 'reply-961', webhookEventId: 'evt-961-slip-yes', timestamp: Date.now(),
				source: { type: 'user', userId },
				postback: { data: 'act=slip_yes&code=MM961&flowId=flow-961&version=3' }
			}]);
			const ctx = createExecutionContext();
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);
			expect(gasCalls).toBe(1);
			expect(pushed.join(' ')).not.toContain('ปุ่มนี้เป็นขั้นตอนเก่า');
			expect(await __testables.getActiveFlow(mockEnv, userId, stored)).toMatchObject({ phase: 'await_id', flowId: 'flow-961', version: '4' });
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('adopts the GAS flow when a reservation image ack names a newer flow id', async () => {
		const reservationUrl = 'https://example.com/reservation-image-newer-flow';
		const userId = 'U-image-newer-flow';
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			WORKER_SECRET: 'worker-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const stored = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', kind: 'reservation', phase: 'await_slip', code: '#MM962',
			flowId: 'flow-962-old', version: '1',
			event: { timestamp: Date.now(), webhookEventId: 'evt-962-owner', source: { type: 'user', userId } },
			scopeType: 'user'
		}) as Record<string, any>;
		const pushed: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			if (String(input) === reservationUrl) {
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: { reservationId: '#MM962', flowPhase: 'confirm_slip', flowId: 'flow-962-new', flowVersion: '3' }
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			if (String(input).includes('api.line.me')) pushed.push(String(init?.body || ''));
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-962', webhookEventId: 'evt-962-image', timestamp: Date.now(),
				source: { type: 'user', userId },
				message: { type: 'image', id: 'img-962' }
			}]);
			const ctx = createExecutionContext();
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);
			expect(pushed.join(' ')).not.toContain('ระบบยังไม่ยืนยันขั้นตอน');
			expect(await __testables.getActiveFlow(mockEnv, userId, stored)).toMatchObject({ phase: 'confirm_slip', flowId: 'flow-962-new', version: '3' });
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('CAS-clears the exact booking owner when GAS explicitly returns clearActiveFlow', async () => {
		const reservationUrl = 'https://example.com/reservation-expired-clear';
		const userId = 'U-expired-clear';
		const mockEnv = {
			...env,
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			WORKER_SECRET: 'worker-secret',
			N8N_CHAT_LOG_URL: ''
		};
		const original = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', kind: 'reservation', phase: 'confirm_id', code: '#MM922',
			event: { timestamp: Date.now(), webhookEventId: 'evt-expired-owner', source: { type: 'user', userId } },
			scopeType: 'user'
		}) as Record<string, any>;
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			if (String(input) === reservationUrl) {
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM922',
						flowId: original.flowId,
						flowVersion: '2',
						clearActiveFlow: true,
						outcome: 'expired'
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});

		try {
			const request = await buildSignedLineRequest([{
				type: 'postback', replyToken: 'reply-expired-clear', webhookEventId: 'evt-expired-clear', timestamp: Date.now(),
				source: { type: 'user', userId },
				postback: { data: `act=id_yes&code=MM922&flowId=${encodeURIComponent(original.flowId)}&version=1` }
			}]);
			const ctx = createExecutionContext();
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);
			expect(await __testables.getActiveFlow(mockEnv, userId, original)).toBeNull();
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('keeps await_slip alive for the 24-hour payment window so a slip after three hours still routes', async () => {
		expect(__testables.BOOKING_PAYMENT_FLOW_TTL_SECONDS).toBe(24 * 60 * 60);
		expect(__testables.getReservationFlowTtlSecondsByPhase('await_slip')).toBe(24 * 60 * 60);

		const reservationUrl = 'https://example.com/reservation-three-hours';
		const userId = 'U-three-hour-slip';
		const values = new Map<string, string>();
		const mockEnv = {
			LINE_CHANNEL_SECRET: 'line-secret',
			LINE_ACCESS_TOKEN: 'line-token',
			CONFIRMBOOKING_URL: reservationUrl,
			WORKER_SECRET: 'worker-secret',
			N8N_CHAT_LOG_URL: '',
			KV: {
				get: async (key: string) => {
					const raw = values.get(key);
					return raw ? JSON.parse(raw) : null;
				},
				put: async (key: string, value: string) => values.set(key, value),
				delete: async (key: string) => values.delete(key)
			}
		};
		const startedAt = Date.now();
		const original = await __testables.setActiveFlow(mockEnv, userId, {
			flowType: 'reservation', kind: 'reservation', phase: 'await_slip', code: '#MM923',
			event: { timestamp: startedAt, webhookEventId: 'evt-three-hour-owner', source: { type: 'user', userId } },
			scopeType: 'user'
		}) as Record<string, any>;
		expect(original.expiresAt - original.ts).toBe(24 * 60 * 60 * 1000);

		const calls: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			calls.push(url);
			if (url === reservationUrl) {
				const body = JSON.parse(String(init?.body || '{}'));
				return new Response(JSON.stringify({
					ok: true,
					reservationFlow: {
						reservationId: '#MM923',
						flowPhase: 'confirm_slip',
						flowId: body.flowId,
						flowVersion: body.flowVersion,
						flowTtlSeconds: 3600
					}
				}), { status: 200, headers: { 'content-type': 'application/json' } });
			}
			return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
		});
		const dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(startedAt + (3 * 60 * 60 * 1000));

		try {
			const request = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-three-hour-slip', webhookEventId: 'evt-three-hour-slip', timestamp: Date.now(),
				source: { type: 'user', userId },
				message: { type: 'image', id: 'msg-three-hour-slip' }
			}]);
			const ctx = createExecutionContext();
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await waitOnExecutionContext(ctx);
			expect(calls.filter((url) => url === reservationUrl)).toHaveLength(1);
		} finally {
			dateNowSpy.mockRestore();
			fetchMock.mockRestore();
		}
	});

	it('never forwards an unclaimed image to reservation GAS', async () => {
		const reservationUrl = 'https://example.com/reservation-must-not-run';
		const autoImgUrl = 'https://example.com/auto-only';
		const calls: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			calls.push(String(input));
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const userId = 'U-unclaimed-image';
			const request = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-unclaimed', webhookEventId: 'evt-unclaimed', timestamp: Date.now(),
				source: { type: 'user', userId }, message: { type: 'image', id: 'msg-unclaimed' }
			}]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, {
				...env,
				LINE_CHANNEL_SECRET: 'line-secret', LINE_ACCESS_TOKEN: 'line-token',
				CONFIRMBOOKING_URL: reservationUrl, AUTO_IMG_URL: autoImgUrl,
				WORKER_SECRET: 'worker-secret'
			}, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			expect(calls.filter((url) => url === autoImgUrl)).toHaveLength(1);
			expect(calls.some((url) => url === reservationUrl)).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('exposes the deployed active-flow contract through read-only health', async () => {
		const response = await worker.fetch(
			new Request<unknown, IncomingRequestCfProperties>('http://example.com/health'),
			env,
			createExecutionContext()
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			ok: true,
			bookingFlowContract: 'latest-command-v2',
			activeFlowVersioned: true,
			claimedImageSingleRoute: true
		});
	});

	it('integration: default non-POST path still returns OK', async () => {
		const request = new Request('http://example.com/message');
		const response = await SELF.fetch(request);
		expect(await response.text()).toBe('OK');
	});
});

describe('parseVehicleToken', () => {
	it('normalises every VehicleID shape staff might type', () => {
		const { parseVehicleToken } = __testables;
		expect(parseVehicleToken('VEH-00041')).toBe('VEH-00041');
		expect(parseVehicleToken('veh-41')).toBe('VEH-00041');
		expect(parseVehicleToken('VEH41')).toBe('VEH-00041');
		expect(parseVehicleToken(' VEH-1 ')).toBe('VEH-00001');
	});

	it('rejects anything that is not a VehicleID', () => {
		const { parseVehicleToken } = __testables;
		expect(parseVehicleToken('A101')).toBeNull();
		expect(parseVehicleToken('MM-414')).toBeNull();
		expect(parseVehicleToken('VEH-')).toBeNull();
		expect(parseVehicleToken('VEHICLE-41')).toBeNull();
		expect(parseVehicleToken('')).toBeNull();
	});
});

describe('parseCarCommand with a VehicleID', () => {
	const { parseCarCommand } = __testables;

	it('issues a sticker for an outsider by VehicleID', () => {
		expect(parseCarCommand('ออกสติกเกอร์ VEH-00041 โอน')).toEqual({
			kind: 'car_sticker',
			action: 'issue',
			roomId: null,
			vehicleId: 'VEH-00041',
			paymentMethod: 'MOBILE_BANKING'
		});
	});

	it('lets staff release a slip they have checked', () => {
		expect(parseCarCommand('ออกสติกเกอร์ B510 ผ่านสลิป')).toEqual({
			kind: 'car_sticker',
			action: 'issue',
			roomId: 'B510',
			vehicleId: null,
			paymentMethod: 'SLIP_APPROVED'
		});
	});

	it('still issues by room number, with no vehicleId attached', () => {
		expect(parseCarCommand('ออกสติกเกอร์ A101 เงินสด')).toEqual({
			kind: 'car_sticker',
			action: 'issue',
			roomId: 'A101',
			vehicleId: null,
			paymentMethod: 'CASH'
		});
	});

	it('looks a sticker up by VehicleID', () => {
		expect(parseCarCommand('รับสติกเกอร์ veh-41')).toEqual({
			kind: 'car_sticker',
			action: 'lookup',
			roomId: null,
			vehicleId: 'VEH-00041'
		});
	});

	it('does not treat a plain word as a VehicleID', () => {
		// "รถ <plate>" must still win, and an unparseable token must not become a command.
		expect(parseCarCommand('ออกสติกเกอร์ ห้องไหนก็ได้')).toBeNull();
	});
});

describe('horganice ห้อง <RoomID>', () => {
	const { parseCheckinHorganiceCommand, parseCarCommand } = __testables;

	it('confirms a Horganice setup for a room', () => {
		expect(parseCheckinHorganiceCommand('horganice ห้อง A101')).toEqual({
			kind: 'checkin_horganice',
			roomId: 'A101',
			note: ''
		});
	});

	it('keeps a trailing note and uppercases the room', () => {
		expect(parseCheckinHorganiceCommand('horganice room b512 ค่าเช่า+ส่วนกลาง+ที่จอด')).toEqual({
			kind: 'checkin_horganice',
			roomId: 'B512',
			note: 'ค่าเช่า+ส่วนกลาง+ที่จอด'
		});
	});

	it('rejects a token that is not a room', () => {
		expect(parseCheckinHorganiceCommand('horganice ห้อง VEH-00041')).toBeNull();
		expect(parseCheckinHorganiceCommand('horganice ห้อง C101')).toBeNull();
	});

	it('does not collide with the car sticker Horganice command', () => {
		// สองคำสั่งขึ้นต้นด้วย horganice เหมือนกัน ต้องไม่กินคำสั่งของกันเอง
		expect(parseCheckinHorganiceCommand('horganice เปิด VEH-00041')).toBeNull();
		expect(parseCarCommand('horganice ห้อง A101')).toBeNull();
	});
});

describe('ขอที่จอดคนนอก', () => {
	const { parseCarCommand } = __testables;

	it('takes no argument and routes to its own intent', () => {
		expect(parseCarCommand('ขอที่จอดคนนอก')).toEqual({ kind: 'car_outsider_request' });
		expect(parseCarCommand('ขอที่จอด คนนอก')).toEqual({ kind: 'car_outsider_request' });
	});

	it('does not shadow the tenant request', () => {
		expect(parseCarCommand('ขอที่จอด A101')).toEqual({
			kind: 'car_slot_request',
			roomId: 'A101',
			confirm: false
		});
		expect(parseCarCommand('ขอที่จอด A101 ยืนยัน')).toEqual({
			kind: 'car_slot_request',
			roomId: 'A101',
			confirm: true
		});
	});
});

describe('เลิกจอด', () => {
	const { parseCarCommand } = __testables;

	it('releases by VehicleID', () => {
		expect(parseCarCommand('เลิกจอด VEH-00047')).toEqual({
			kind: 'car_release',
			roomId: null,
			vehicleId: 'VEH-00047'
		});
	});

	it('releases by room number for a tenant who sold their car', () => {
		expect(parseCarCommand('เลิกจอด A101')).toEqual({
			kind: 'car_release',
			roomId: 'A101',
			vehicleId: null
		});
	});

	it('ignores an unusable target rather than guessing', () => {
		expect(parseCarCommand('เลิกจอด ทั้งหมด')).toBeNull();
		expect(parseCarCommand('เลิกจอด')).toBeNull();
	});
});

describe('ID card window opened by the customer', () => {
	const sendIdEvent = (source: Record<string, any>) => ({
		type: 'postback',
		replyToken: 'reply-send-id',
		webhookEventId: 'evt-send-id',
		timestamp: Date.now(),
		source,
		postback: { data: 'act=send_id&code=MM526' }
	});

	const workerEnv = {
		LINE_CHANNEL_SECRET: 'line-secret',
		LINE_ACCESS_TOKEN: 'line-token',
		CONFIRMBOOKING_URL: 'https://example.com/reservation',
		AUTO_IMG_URL: 'https://example.com/auto-img',
		WORKER_SECRET: 'worker-secret',
		ADMIN_API_KEY: 'admin-key'
	};

	it('forwards the tapped code to reservation GAS from a 1:1 chat', async () => {
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			let body: any = null;
			try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
			calls.push({ url: String(input), body });
			return new Response(JSON.stringify({
				ok: true,
				reservationFlow: {
					flowType: 'reservation', reservationId: '#MM526', flowPhase: 'await_id',
					flowId: 'flow-1', flowVersion: 2, flowTtlSeconds: 1800
				}
			}), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([sendIdEvent({ type: 'user', userId: 'U-booker' })]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, { ...env, ...workerEnv } as any, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const forwarded = calls.find((call) => call.url.startsWith('https://example.com/reservation'));
			expect(forwarded).toBeTruthy();
			expect(JSON.stringify(forwarded?.body)).toContain('MM526');
			expect(calls.some((call) => call.url === 'https://example.com/auto-img')).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('refuses the button in a group so a booking row cannot be rebound', async () => {
		const calls: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			calls.push(String(input));
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([
				sendIdEvent({ type: 'group', groupId: 'C-group', userId: 'U-someone-else' })
			]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, { ...env, ...workerEnv } as any, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			expect(calls.some((url) => url.startsWith('https://example.com/reservation'))).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('offers the button instead of feeding a late ID card to generic OCR', async () => {
		const calls: string[] = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			const url = String(input);
			calls.push(url);
			if (url.includes('reservation_pending_id')) {
				return new Response(JSON.stringify({ ok: true, pending: true, reservationId: '#MM526', room: 'B106' }), {
					status: 200, headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-late-id', webhookEventId: 'evt-late-id', timestamp: Date.now(),
				source: { type: 'user', userId: 'U-late-id' }, message: { type: 'image', id: 'msg-late-id' }
			}]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, { ...env, ...workerEnv } as any, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			expect(calls.some((url) => url.includes('reservation_pending_id'))).toBe(true);
			expect(calls.some((url) => url === 'https://example.com/auto-img')).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('forwards the slip button as an await_slip resume', async () => {
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			let body: any = null;
			try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
			calls.push({ url: String(input), body });
			return new Response(JSON.stringify({
				ok: true,
				reservationFlow: {
					flowType: 'reservation', reservationId: '#MM526', flowPhase: 'await_slip',
					flowId: 'flow-slip', flowVersion: 1, flowTtlSeconds: 3600
				}
			}), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([{
				type: 'postback', replyToken: 'reply-send-slip', webhookEventId: 'evt-send-slip', timestamp: Date.now(),
				source: { type: 'user', userId: 'U-booker-slip' }, postback: { data: 'act=send_slip&code=MM526' }
			}]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, { ...env, ...workerEnv } as any, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const forwarded = calls.find((call) => call.url.startsWith('https://example.com/reservation'));
			expect(forwarded).toBeTruthy();
			expect(JSON.stringify(forwarded?.body)).toContain('await_slip');
		} finally {
			fetchMock.mockRestore();
		}
	});

	it('offers the slip button when the missing document is the slip', async () => {
		const calls: Array<{ url: string; body: any }> = [];
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
			const url = String(input);
			let body: any = null;
			try { body = init?.body ? JSON.parse(String(init.body)) : null; } catch { body = null; }
			calls.push({ url, body });
			if (url.includes('reservation_pending_id')) {
				return new Response(JSON.stringify({ ok: true, pending: true, kind: 'slip', reservationId: '#MM530' }), {
					status: 200, headers: { 'content-type': 'application/json' }
				});
			}
			return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
		});
		try {
			const request = await buildSignedLineRequest([{
				type: 'message', replyToken: 'reply-late-slip', webhookEventId: 'evt-late-slip', timestamp: Date.now(),
				source: { type: 'user', userId: 'U-late-slip' }, message: { type: 'image', id: 'msg-late-slip' }
			}]);
			const ctx = createExecutionContext();
			const response = await worker.fetch(request, { ...env, ...workerEnv } as any, ctx);
			await waitOnExecutionContext(ctx);
			expect(response.status).toBe(200);
			const lineCall = calls.find((call) => String(call.url).includes('api.line.me'));
			expect(JSON.stringify(lineCall?.body)).toContain('act=send_slip');
			expect(calls.some((call) => call.url === 'https://example.com/auto-img')).toBe(false);
		} finally {
			fetchMock.mockRestore();
		}
	});
});

describe('staff job list commands', () => {
	it('reads one job with a room, one without, and ignores other text', () => {
		expect(__testables.parseStaffTaskAdd('จด b112 มุ้งลวดขาด')).toEqual({ items: [{ room: 'B112', detail: 'มุ้งลวดขาด', batch: '' }] });
		expect(__testables.parseStaffTaskAdd('จด ตู้ไฟตึก A น้ำหยด')).toEqual({ items: [{ room: '', detail: 'ตู้ไฟตึก A น้ำหยด', batch: '' }] });
		expect(__testables.parseStaffTaskAdd('จดมิเตอร์แล้ว')).toBeNull();
		expect(__testables.parseStaffTaskAdd('จด')).toBeNull();
	});

	it('splits a pasted list and uses an unnumbered first line as its heading', () => {
		const parsed = __testables.parseStaffTaskAdd('จด งานมุ้งลวดตึก b\n1 b 112 มุ้งลวดขาด\n2 b108 หน้าต่างน้ำไหล\n3 203 ลูกยางหลุด');
		expect(parsed.items).toEqual([
			{ room: 'B112', detail: 'มุ้งลวดขาด', batch: 'งานมุ้งลวดตึก b' },
			{ room: 'B108', detail: 'หน้าต่างน้ำไหล', batch: 'งานมุ้งลวดตึก b' },
			{ room: '', detail: '203 ลูกยางหลุด', batch: 'งานมุ้งลวดตึก b' },
		]);
	});

	it('keeps a three digit number that is not list numbering', () => {
		expect(__testables.parseStaffTaskAdd('จด 203 ลูกยางหลุด').items[0].detail).toBe('203 ลูกยางหลุด');
	});

	it('reads status words with one or many numbers', () => {
		expect(__testables.parseStaffTaskSet('เสร็จ 12')).toEqual({ status: 'DONE', nos: [12] });
		expect(__testables.parseStaffTaskSet('รอช่าง #3, 4 5')).toEqual({ status: 'WAITING', nos: [3, 4, 5] });
		expect(__testables.parseStaffTaskSet('ไว้ก่อน 7')).toEqual({ status: 'LATER', nos: [7] });
		expect(__testables.parseStaffTaskSet('เสร็จแล้วครับ')).toBeNull();
		expect(__testables.parseStaffTaskSet('เสร็จ 12 แล้ว')).toBeNull();
	});

	it('is open to the staff group and staff in 1:1 only', () => {
		const env = { STAFF_LINE_USER_IDS: 'Ustaff' };
		const staffGroup = { source: { type: 'group', groupId: 'C355d5b5c8a01d88bf61296b4e10f1575' } };
		const otherGroup = { source: { type: 'group', groupId: 'Cother' } };
		const oneToOne = { source: { type: 'user', userId: 'Ustaff' } };
		expect(__testables.canUseStaffTasks(env, staffGroup, staffGroup.source.groupId, 'Uanyone')).toBe(true);
		expect(__testables.canUseStaffTasks(env, otherGroup, 'Cother', 'Ustaff')).toBe(false);
		expect(__testables.canUseStaffTasks(env, oneToOne, 'Ustaff', 'Ustaff')).toBe(true);
		expect(__testables.canUseStaffTasks(env, oneToOne, 'Utenant', 'Utenant')).toBe(false);
	});
});

describe('maid room relay parser', () => {
	it('parses building + room + message from a staff group line', () => {
		expect(__testables.parseMaidRoomRelay('B214 ขอให้เช็ดห้องน้ำก่อนบ่ายสอง')).toEqual({
			building: 'B',
			roomId: 'B214',
			message: 'ขอให้เช็ดห้องน้ำก่อนบ่ายสอง'
		});
		expect(__testables.parseMaidRoomRelay('a-101   ลูกค้าขอเปลี่ยนผ้า')?.roomId).toBe('A101');
	});

	it('ignores lines without a message or outside buildings A/B', () => {
		expect(__testables.parseMaidRoomRelay('B214')).toBeNull();
		expect(__testables.parseMaidRoomRelay('C301 ข้อความ')).toBeNull();
		expect(__testables.parseMaidRoomRelay('งาน')).toBeNull();
	});
});

describe('maid room relay group gate', () => {
	it('accepts only the MM เจ้าหน้าที่ group', () => {
		const groupEv = { source: { type: 'group', groupId: 'C355d5b5c8a01d88bf61296b4e10f1575', userId: 'U1' } };
		expect(__testables.isMaidRelayGroup(groupEv, groupEv.source.groupId)).toBe(true);

		const otherGroup = { source: { type: 'group', groupId: 'Cdf017804cb8d6f4a8e02c831d700e4b5' } };
		expect(__testables.isMaidRelayGroup(otherGroup, otherGroup.source.groupId)).toBe(false);

		const oneToOne = { source: { type: 'user', userId: 'U1' } };
		expect(__testables.isMaidRelayGroup(oneToOne, 'U1')).toBe(false);
	});
});

describe('เงินสดเช็คอิน <RoomID> [ยอด]', () => {
	const { parseCheckinCashCommand, parseCheckinCashAmount, parseCheckinCommand } = __testables;

	it('parses room with and without amount', () => {
		expect(parseCheckinCashCommand('เงินสดเช็คอิน A505 9550')).toEqual({ kind: 'checkin_cash', roomId: 'A505', amount: 9550, flow: 'checkin' });
		expect(parseCheckinCashCommand('เงินสดเช็คอิน ห้อง b101 9,550 บาท')).toEqual({ kind: 'checkin_cash', roomId: 'B101', amount: 9550, flow: 'checkin' });
		expect(parseCheckinCashCommand('เงินสดเช็คอิน A505')).toEqual({ kind: 'checkin_cash', roomId: 'A505', amount: null, flow: 'checkin' });
	});

	it('treats an out-of-range amount as missing so the bot asks again', () => {
		expect(parseCheckinCashCommand('เงินสดเช็คอิน A505 50')?.amount).toBeNull();
		expect(parseCheckinCashCommand('เงินสดเช็คอิน A505 9999999')?.amount).toBeNull();
		expect(parseCheckinCashAmount('95.5')).toBeNull();
		expect(parseCheckinCashAmount('9,550')).toBe(9550);
	});

	it('rejects non-rooms and does not collide with the normal check-in command', () => {
		expect(parseCheckinCashCommand('เงินสดเช็คอิน C101 9550')).toBeNull();
		expect(parseCheckinCashCommand('เช็คอินห้อง A505')).toBeNull();
		expect(parseCheckinCommand('เงินสดเช็คอิน A505 9550')).toBeNull();
	});
});

describe('เงินสดเช็คเอาท์ <RoomID> [ยอด]', () => {
	const { parseCheckinCashCommand, parseStaffCashAmount, parseCheckoutPaymentText, buildCheckinCashConfirmMessage } = __testables;

	it('accepts the usual spellings and small amounts', () => {
		expect(parseCheckinCashCommand('เงินสดเช็คเอาท์ A406 735')).toEqual({ kind: 'checkin_cash', roomId: 'A406', amount: 735, flow: 'checkout' });
		expect(parseCheckinCashCommand('เงินสดเช็กเอาต์ ห้อง b210 1,240 บาท')).toEqual({ kind: 'checkin_cash', roomId: 'B210', amount: 1240, flow: 'checkout' });
		expect(parseCheckinCashCommand('เงินสดเช็คเอาต์ A406')).toEqual({ kind: 'checkin_cash', roomId: 'A406', amount: null, flow: 'checkout' });
		expect(parseCheckinCashCommand('เงินสด checkout A406 50')?.amount).toBe(50);
	});

	it('keeps the check-in minimum for check-in only', () => {
		expect(parseStaffCashAmount('50', 'checkout')).toBe(50);
		expect(parseStaffCashAmount('50', 'checkin')).toBeNull();
		expect(parseStaffCashAmount('0', 'checkout')).toBeNull();
		expect(parseStaffCashAmount('9999999', 'checkout')).toBeNull();
	});

	it('adds the staff name to checkout form links and refuses other hosts', () => {
		const { buildStaffFormUrl } = __testables;
		expect(buildStaffFormUrl('https://checkout-lac.vercel.app/?flowId=CO-A101-X&token=abc', 'พี่ก้อย')).toBe(
			'https://checkout-lac.vercel.app/?flowId=CO-A101-X&token=abc&by=%E0%B8%9E%E0%B8%B5%E0%B9%88%E0%B8%81%E0%B9%89%E0%B8%AD%E0%B8%A2'
		);
		expect(buildStaffFormUrl('https://evil.example.com/?flowId=1', 'Ma')).toBe('');
		expect(buildStaffFormUrl('http://checkout-lac.vercel.app/', 'Ma')).toBe('');
		expect(buildStaffFormUrl('not a url', 'Ma')).toBe('');
	});

	it('checkout calc photo prompt opens camera via quick reply', () => {
		const { buildCheckoutCalcPhotoPrompt } = __testables;
		const msg = buildCheckoutCalcPhotoPrompt('A101');
		expect(msg.text).toContain('A101');
		const types = msg.quickReply.items.map((x) => x.action.type);
		expect(types).toEqual(['camera', 'cameraRoll']);
		for (const x of msg.quickReply.items) expect([...x.action.label].length).toBeLessThanOrEqual(20);
	});

	it('asks how the tenant pays after the calc photo, with the transfer button still routed as CHECKOUT2', () => {
		const { buildCheckoutPayMethodMessage } = __testables;
		const msg = buildCheckoutPayMethodMessage('A406');
		const actions = msg.contents.body.contents.filter((c) => c.type === 'button').map((c) => c.action);
		expect(actions.map((a) => a.data)).toEqual([
			'act=checkout_cashin_start&room=A406',
			'act=CHECKOUT2&Category=CHECKOUT2&paymentMethod=TRANSFER&room=A406&roomId=A406'
		]);
		for (const a of actions) expect(a.data.length).toBeLessThanOrEqual(300);
	});

	it('does not collide with the transfer checkout commands', () => {
		expect(parseCheckoutPaymentText('เงินสดเช็คเอาท์ A406 735')).toBeNull();
		expect(parseCheckinCashCommand('จ่ายค่าเช็คเอาท์ A406')).toBeNull();
	});

	it('labels the confirm card for checkout', () => {
		const msg = buildCheckinCashConfirmMessage('A406', 735, 'abc123def456', 'checkout');
		expect(msg.contents.body.contents[0].text).toBe('ยืนยันรับเงินสดเช็คเอาท์');
		expect(msg.contents.footer.contents[0].action.data).toBe('act=checkin_cash_ok&n=abc123def456');
	});
});

describe('การ์ดเช็คอินในกลุ่มเจ้าหน้าที่', () => {
	const { buildCheckinStaffStartCard, buildCheckinCashConfirmMessage, readCheckinRentNotice } = __testables;

	it.each([
		['2026-12-05', '2026-12-05', '31 ธ.ค. 2569 รวม 27 วัน'],
		['2027-01-03', '2026-12-30', '31 ธ.ค. 2569 รวม 2 วัน'],
		['2028-02-29', '2028-02-28', '29 ก.พ. 2571 รวม 2 วัน'],
		['2026-12-31', '2026-12-31', '31 ธ.ค. 2569 รวม 1 วัน']
	])('counts the first rental month inclusively for move-in %s and rent start %s', async (moveIn, rentStart, expected) => {
		const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ ok: true, change: { moveIn, rentStart } }));
		try {
			const notice = await readCheckinRentNotice({ MM_WEBHOOK_URL: 'https://example.com', WORKER_SECRET: 'test' }, 'B111', 'Utest');
			expect(notice).toContain(expected);
		} finally {
			mock.mockRestore();
		}
	});

	it('omits the notice only for a verified unchanged booking and prompts for a manual check on failure', async () => {
		const mock = vi.spyOn(globalThis, 'fetch')
			.mockResolvedValueOnce(Response.json({ ok: true, change: null }))
			.mockResolvedValueOnce(Response.json({ ok: false }))
			.mockResolvedValueOnce(Response.json({ ok: true, change: { moveIn: '2026-03-03', rentStart: '2026-02-30' } }))
			.mockRejectedValueOnce(new Error('timeout'));
		const config = { MM_WEBHOOK_URL: 'https://example.com', WORKER_SECRET: 'test' };
		try {
			expect(await readCheckinRentNotice(config, 'B111', 'Utest')).toBe('');
			for (let i = 0; i < 3; i++) {
				expect(await readCheckinRentNotice(config, 'B111', 'Utest')).toContain('ตรวจวันเข้าอยู่และวันเริ่มคิดค่าเช่า');
			}
		} finally {
			mock.mockRestore();
		}
	});

	it('carries the room on both buttons', () => {
		const card = buildCheckinStaffStartCard('A505', '10:31');
		const data = card.contents.footer.contents.map((b) => b.action.data);
		expect(data).toEqual(['act=checkin_calc_start&room=A505', 'act=checkin_cash_start&room=A505']);
	});

	it('puts the one-time nonce on the confirm and cancel buttons', () => {
		const msg = buildCheckinCashConfirmMessage('A505', 9550, 'abc123def456');
		const actions = msg.contents.footer.contents.map((b) => b.action);
		expect(actions[0].data).toBe('act=checkin_cash_ok&n=abc123def456');
		expect(actions[0].label).toBe('ยืนยัน 9,550');
		expect(actions[1].data).toBe('act=checkin_cash_no&n=abc123def456');
	});
});

describe('signed tenant check-in with a later move-in date', () => {
	it.each(['เช็กอินห้อง b111', 'เช็คอินห้อง b111'])('keeps the tenant reply immediate and gives staff the billing dates for %s', async (text) => {
		const gasUrl = 'https://example.com/checkin-rent';
		const flowUrl = 'https://example.com/checkin-flow';
		const mockEnv = {
			...env,
			LINE_ACCESS_TOKEN: 'line-token',
			LINE_CHANNEL_SECRET: 'line-secret',
			WORKER_SECRET: 'worker-test-secret',
			MM_WEBHOOK_URL: gasUrl,
			N8N_CHECKIN_FLOW_URL: flowUrl,
			CHECKIN_WEB_ROOMS: 'A999' // สายการ์ด LINE เดิม
		};
		let releaseLookup!: () => void;
		const lookupGate = new Promise<void>((resolve) => { releaseLookup = resolve; });
		const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
			if (String(input) === gasUrl) {
				await lookupGate;
				return Response.json({ ok: true, change: { moveIn: '2026-12-19', rentStart: '2026-12-15', changeFee: 300 } });
			}
			return Response.json({ ok: true });
		});
		const bodiesFor = (url: string) => fetchMock.mock.calls
			.filter(([input]) => String(input) === url)
			.map(([, init]) => JSON.parse(String(init?.body)));
		const replyUrl = 'https://api.line.me/v2/bot/message/reply';
		const pushUrl = 'https://api.line.me/v2/bot/message/push';
		const ctx = createExecutionContext();
		try {
			const request = await buildSignedLineRequest([{
				type: 'message',
				replyToken: 'checkin-tenant-reply',
				webhookEventId: 'checkin-notice-' + text,
				timestamp: Date.now(),
				source: { type: 'user', userId: 'U-checkin-notice' },
				message: { type: 'text', id: 'checkin-message-' + text, text }
			}]);
			expect((await worker.fetch(request, mockEnv, ctx)).status).toBe(200);
			await vi.waitFor(() => {
				expect(bodiesFor(gasUrl)).toEqual([expect.objectContaining({
					act: 'checkin_rent_notice', roomId: 'B111', lineUserId: 'U-checkin-notice'
				})]);
				expect(bodiesFor(replyUrl)).toEqual([expect.objectContaining({
					replyToken: 'checkin-tenant-reply',
					messages: [expect.objectContaining({ type: 'text', text: expect.stringContaining('ส่งสลิปในแชทนี้ภายใน 30 นาที') })]
				})]);
			});
			expect(bodiesFor(pushUrl)).toHaveLength(0);
			releaseLookup();
			await waitOnExecutionContext(ctx);
			expect(bodiesFor(flowUrl)).toEqual([expect.objectContaining({ intent: 'checkin_start', roomId: 'B111' })]);
			const pushes = bodiesFor(pushUrl);
			expect(pushes).toHaveLength(1);
			expect(pushes[0].to).toBe('C355d5b5c8a01d88bf61296b4e10f1575');
			const [card] = pushes[0].messages;
			expect(card.type).toBe('flex');
			const staffText = card.contents.body.contents.map((item: { text: string }) => item.text).join('\n');
			expect(staffText).toContain('เข้าอยู่ตามนัดใหม่ 19 ธ.ค. 2569');
			expect(staffText).toContain('เริ่มคิดค่าเช่า 15 ธ.ค. 2569');
			expect(staffText).toContain('31 ธ.ค. 2569 รวม 17 วัน');
			expect(staffText).toContain('เก็บค่าเปลี่ยนวันเช็คอิน 300 บาท');
			expect(card.contents.footer.contents.map((button: { action: { data: string } }) => button.action.data)).toEqual([
				'act=checkin_calc_start&room=B111', 'act=checkin_cash_start&room=B111'
			]);
		} finally {
			releaseLookup();
			try {
				await waitOnExecutionContext(ctx);
			} finally {
				fetchMock.mockRestore();
			}
		}
	});
});
